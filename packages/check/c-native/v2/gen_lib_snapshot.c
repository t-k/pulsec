#include "snapshot.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { void *data; uint32_t count, capacity; } Buffer;
static Buffer buffers[SECTION_COUNT];
static uint32_t file_id, node_base;

static void require(bool ok, const char *message) {
  if (!ok) {
    fprintf(stderr, "gen_lib_snapshot: %s\n", message);
    exit(1);
  }
}

static uint32_t append(unsigned section, const void *data, size_t count) {
  Buffer *b = buffers + section;
  size_t stride = v2_stride[section];
  require(count <= UINT32_MAX / stride - b->count, "section too large");
  uint32_t start = b->count;
  b->count += count;
  if (b->count > b->capacity) {
    b->capacity = b->count < UINT32_MAX / 2 ? 2 * b->count : b->count;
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
  f.mask[file_id / 64] = UINT64_C(1) << (file_id % 64);
  append(FILES, &f, 1);
  require(v2_bind(&a, text, declare, NULL), path);
  for (uint32_t i = 0; i < a.nodes_len; i++) {
    if (a.nodes[i].parent != V2_NONE)
      a.nodes[i].parent += node_base;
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
      files[i].mask[j / 64] |= UINT64_C(1) << (j % 64);
    }
  }
  for (uint32_t j = 0; j < file_id; j++)
    for (uint32_t i = 0; i < file_id; i++)
      if (files[i].mask[j / 64] & (UINT64_C(1) << (j % 64))) {
        files[i].mask[0] |= files[j].mask[0];
        files[i].mask[1] |= files[j].mask[1];
      }
}

int main(int argc, char **argv) {
  require(argc >= 5 && argc <= 259 && argc % 2, "expected output version [path name]...");
  V2Header h = {.magic = V2_MAGIC, .version = 1, .endian = V2_ENDIAN, .alignment = 8,
                .lib_version = string(argv[2])};
  for (unsigned i = 0; i < 8192; i++)
    append(GLOBALS, &(uint32_t){V2_NONE}, 1);
  for (int i = 3; i < argc; i += 2, file_id++)
    parse_file(argv[i], argv[i + 1]);
  closure();
  size_t size = sizeof h;
  for (unsigned i = 0; i < SECTION_COUNT; i++) {
    size = (size + 7) & ~(size_t)7;
    h.section[i] = (V2Section){size, buffers[i].count};
    size += (size_t)buffers[i].count * v2_stride[i];
    require(size <= UINT32_MAX, "image too large");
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
