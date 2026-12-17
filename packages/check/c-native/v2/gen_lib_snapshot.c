#include "snapshot.h"
#include "pal.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { void *data; uint32_t count, capacity; } Buffer;
static Buffer buffers[SECTION_COUNT];
static uint32_t file_id, node_base;

static bool v2_gen_argc_valid(int argc)
  _ensures(return == (argc >= 5 && argc <= 259 && (argc % 2) != 0))
{
  return argc >= 5 && argc <= 259 && (argc % 2) != 0;
}

static bool v2_gen_append_fits(uint32_t cur_count, size_t add_count, size_t stride)
  _requires(stride > 0u)
  _ensures(return == ((size_t)cur_count <= (size_t)(UINT32_MAX / stride) &&
                      add_count <= (size_t)(UINT32_MAX / stride) - (size_t)cur_count))
{
  size_t limit = (size_t)UINT32_MAX / stride;
  return (size_t)cur_count <= limit && add_count <= limit - (size_t)cur_count;
}

static uint32_t v2_gen_next_capacity(uint32_t count)
  _ensures(return >= count &&
           (count < 2147483647u ==> return == count * 2u) &&
           (count >= 2147483647u ==> return == count))
{
  return count < UINT32_MAX / 2u ? count * 2u : count;
}

static size_t v2_gen_align8(size_t size)
  _requires(size <= 4294967288u)
  _ensures(return >= size && return <= size + 7u && (return % 8u) == 0u)
{
  size_t rem = size % 8u;
  return rem == 0u ? size : size + (8u - rem);
}

static uint32_t v2_gen_mask_word(uint32_t id)
  _requires(id < 128u)
  _ensures(return < 2u && return == id / 64u)
{
  return id / 64u;
}

static uint64_t v2_gen_mask_bit(uint32_t id)
  _requires(id < 128u)
  _ensures(return == ((uint64_t)1u << (id % 64u)))
{
  return UINT64_C(1) << (id % 64u);
}

static uint32_t v2_gen_relocate_parent(uint32_t parent, uint32_t base)
  _requires(parent == V2_NONE || parent <= UINT32_MAX - base)
  _ensures((parent == V2_NONE ==> return == V2_NONE) &&
           (parent != V2_NONE ==> return == parent + base))
{
  return parent != V2_NONE ? parent + base : V2_NONE;
}

static bool v2_gen_section_fits(size_t aligned_offset, uint32_t count, uint32_t stride)
  _requires(aligned_offset <= UINT32_MAX)
  _ensures(return == ((uint64_t)count * (uint64_t)stride <= (uint64_t)UINT32_MAX - (uint64_t)aligned_offset))
{
  uint64_t bytes = (uint64_t)count * (uint64_t)stride;
  return bytes <= (uint64_t)UINT32_MAX - (uint64_t)aligned_offset;
}

static void require(bool ok, const char *message) {
  if (!ok) {
    fprintf(stderr, "gen_lib_snapshot: %s\n", message);
    exit(1);
  }
}

static uint32_t append(unsigned section, const void *data, size_t count) {
  Buffer *b = buffers + section;
  size_t stride = v2_stride[section];
  require(v2_gen_append_fits(b->count, count, stride), "section too large");
  uint32_t start = b->count;
  b->count += count;
  if (b->count > b->capacity) {
    b->capacity = v2_gen_next_capacity(b->count);
    b->data = realloc(b->data, stride * b->capacity);
    require(b->data != NULL, "allocation failed");
  }
  if (count)
    memcpy((char *)b->data + stride * start, data, stride * count);
  return start;
}

static uint32_t string(const char *s) {
  return append(STRINGS, s, strlen(s) + 1);
}

static bool declare(void *unused, V2Binding binding) {
  (void)unused;
  char *key = strndup(binding.name, binding.length);
  require(key != NULL, "allocation failed");
  uint32_t *head = (uint32_t *)buffers[GLOBALS].data + v2_hash_name(key) % buffers[GLOBALS].count;
  V2Symbol *symbols = buffers[SYMBOLS].data;
  uint32_t id = *head;
  while (id != V2_NONE && strcmp((char *)buffers[STRINGS].data + symbols[id].name, key))
    id = symbols[id].next;
  if (id == V2_NONE) {
    V2Symbol sym = {string(key), V2_NONE, *head};
    *head = id = append(SYMBOLS, &sym, 1);
    symbols = buffers[SYMBOLS].data;
  }
  free(key);
  V2Declaration d = {file_id, node_base + binding.node, binding.spaces, binding.flags, symbols[id].first_decl};
  symbols[id].first_decl = append(DECLARATIONS, &d, 1);
  return true;
}

static void parse_file(const char *path, const char *name) {
  FILE *in = fopen(path, "rb");
  require(in && !fseek(in, 0, SEEK_END), path);
  long size = ftell(in);
  require(size >= 0 && size < UINT32_MAX, path);
  rewind(in);
  char *text = malloc(size + 1);
  require(text && fread(text, 1, size, in) == (size_t)size && !fclose(in), path);
  text[size] = 0;
  V2Ast a;
  if (!v2_parse(&a, text, size, false, true)) {
    fprintf(stderr, "%s:%u: %.80s\n", path, a.error_offset, text + a.error_offset);
    exit(1);
  }
  node_base = buffers[NODES].count;
  V2File f = {.name = string(name), .source = string(text + (!strncmp(text, "\xef\xbb\xbf", 3) ? 3 : 0)),
              .first = node_base, .count = a.nodes_len};
  f.mask[v2_gen_mask_word(file_id)] = v2_gen_mask_bit(file_id);
  append(FILES, &f, 1);
  require(v2_bind(&a, text, declare, NULL), path);
  for (uint32_t i = 0; i < a.nodes_len; i++) {
    a.nodes[i].parent = v2_gen_relocate_parent(a.nodes[i].parent, node_base);
    a.nodes[i].first_child += buffers[CHILDREN].count;
  }
  for (uint32_t i = 0; i < a.children_len; i++)
    a.children[i] += node_base;
  append(NODES, a.nodes, a.nodes_len);
  append(ATOMS, a.atoms, a.nodes_len);
  append(HIGH_FLAGS, a.high_flags, a.nodes_len);
  append(CHILDREN, a.children, a.children_len);
  v2_free_ast(&a);
  free(text);
}

static void closure(void) {
  V2File *files = buffers[FILES].data;
  const char *strings = buffers[STRINGS].data;
  const char prefix[] = "/// <reference lib=\"";
  for (uint32_t i = 0; i < file_id; i++) {
    const char *p = strings + files[i].source;
    while ((p = strstr(p, prefix))) {
      p += sizeof prefix - 1;
      size_t len = strcspn(p, "\"");
      uint32_t j = 0;
      for (; j < file_id; j++) {
        const char *name = strings + files[j].name;
        if (strlen(name) == len && !memcmp(name, p, len))
          break;
      }
      require(j < file_id, p);
      files[i].mask[v2_gen_mask_word(j)] |= v2_gen_mask_bit(j);
    }
  }
  for (uint32_t j = 0; j < file_id; j++)
    for (uint32_t i = 0; i < file_id; i++)
      if (files[i].mask[v2_gen_mask_word(j)] & v2_gen_mask_bit(j)) {
        files[i].mask[0] |= files[j].mask[0];
        files[i].mask[1] |= files[j].mask[1];
      }
}

int main(int argc, char **argv) {
  require(v2_gen_argc_valid(argc), "expected output version [path name]...");
  V2Header h = {.magic = V2_MAGIC, .version = 1, .endian = V2_ENDIAN, .alignment = 8,
                .lib_version = string(argv[2])};
  for (unsigned i = 0; i < 8192; i++)
    append(GLOBALS, &(uint32_t){V2_NONE}, 1);
  for (int i = 3; i < argc; i += 2, file_id++)
    parse_file(argv[i], argv[i + 1]);
  closure();
  size_t size = sizeof h;
  for (unsigned i = 0; i < SECTION_COUNT; i++) {
    require(size <= UINT32_MAX - 7u, "image too large");
    size = v2_gen_align8(size);
    h.section[i] = (V2Section){size, buffers[i].count};
    require(v2_gen_section_fits(size, buffers[i].count, v2_stride[i]), "image too large");
    size += (size_t)buffers[i].count * v2_stride[i];
  }
  h.size = size;
  unsigned char *image = calloc(1, size);
  require(image != NULL, "allocation failed");
  memcpy(image, &h, sizeof h);
  for (unsigned i = 0; i < SECTION_COUNT; i++) {
    if (buffers[i].count)
      memcpy(image + h.section[i].offset, buffers[i].data, buffers[i].count * v2_stride[i]);
    free(buffers[i].data);
  }
  ((V2Header *)image)->checksum = v2_checksum(image, size);
  V2Snapshot s;
  require(v2_snapshot_validate(&s, image, size), "invalid image");
  FILE *out = fopen(argv[1], "wb");
  require(out && fwrite(image, 1, size, out) == size && !fclose(out), argv[1]);
  free(image);
}
