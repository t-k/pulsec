#include "snapshot.h"
#include "pal.h"
#include "v2-snapshot.h"
#include <string.h>
#include <strings.h>

const uint32_t v2_stride[] = {1, sizeof(V2Atom), sizeof(V2File), sizeof(V2AstNode), 4,
                             sizeof(V2Symbol), sizeof(V2Declaration), 4, 2};

/* Four independent lanes avoid a byte-at-a-time dependency chain. */
uint32_t v2_checksum(const void *data, size_t size) {
  uint32_t lanes[4] = {1, 2, 3, 4};
  const unsigned char *p = data;
  size_t i = 0;
  for (; size - i >= 16; i += 16) {
    uint32_t words[4];
    memcpy(words, p + i, sizeof words);
    if (i == (offsetof(V2Header, checksum) & ~(size_t)15))
      words[offsetof(V2Header, checksum) % 16 / 4] = 0;
    for (unsigned j = 0; j < 4; j++)
      lanes[j] = (lanes[j] ^ words[j]) * 16777619u;
  }
  for (; i < size; i += 4) {
    uint32_t x = 0;
    if (i != offsetof(V2Header, checksum))
      memcpy(&x, p + i, size - i < 4 ? size - i : 4);
    unsigned lane = i / 4 % 4;
    lanes[lane] = (lanes[lane] ^ x) * 16777619u;
  }
  return lanes[0] + 31 * (lanes[1] + 31 * (lanes[2] + 31 * lanes[3]));
}

static bool v2_valid_string_offset(_array const char *strings, uint32_t str_count, uint32_t i)
  _requires(strings._length >= str_count)
  _ensures(return == (i < str_count && (i == 0u || strings[i - 1u] == 0)))
{
  return i < str_count && (i == 0u || strings[i - 1u] == 0);
}

static bool v2_file_range_valid(uint32_t file_first, uint32_t file_count, uint32_t expected_node, uint32_t total_nodes)
  _ensures(return == (file_first == expected_node && file_count > 0u &&
                      expected_node <= total_nodes && file_count <= total_nodes - expected_node))
{
  return file_first == expected_node && file_count > 0u &&
         expected_node <= total_nodes && file_count <= total_nodes - expected_node;
}

static bool v2_node_span_valid(uint32_t pos, uint32_t end, uint32_t atom_start, uint32_t atom_len, size_t source_size)
  _ensures(return == (pos <= end && (size_t)end <= source_size &&
                      (size_t)atom_start <= source_size &&
                      (size_t)atom_len <= source_size - (size_t)atom_start))
{
  return pos <= end && (size_t)end <= source_size &&
         (size_t)atom_start <= source_size &&
         (size_t)atom_len <= source_size - (size_t)atom_start;
}

static bool v2_child_order_valid(uint32_t k, uint32_t first, uint32_t node, uint32_t j, uint32_t prev)
  _ensures(return == (k >= first && k < node && (j == 0u || k > prev)))
{
  return k >= first && k < node && (j == 0u || k > prev);
}

static bool v2_decl_in_file_valid(uint32_t decl_file, uint32_t file_count, uint32_t decl_node,
                                  uint32_t file_first, uint32_t file_node_count, uint32_t spaces)
  _ensures(return == (decl_file < file_count && decl_node >= file_first &&
                      decl_node - file_first < file_node_count &&
                      spaces >= 1u && spaces <= 7u))
{
  return decl_file < file_count && decl_node >= file_first &&
         decl_node - file_first < file_node_count &&
         spaces >= 1u && spaces <= 7u;
}

static uint32_t v2_bucket_index(uint32_t hash, uint32_t bucket_count)
  _requires(bucket_count > 0u)
  _ensures(return < bucket_count && return == hash % bucket_count)
{
  return hash % bucket_count;
}

static bool valid_string(const V2Snapshot *s, uint32_t i) {
  return v2_valid_string_offset(s->strings, s->header->section[STRINGS].count, i);
}

static bool contains(_array const uint64_t *mask, uint32_t id)
  _requires(mask._length >= 2u)
  _ensures((id >= 128u ==> !return) &&
           (id < 64u ==> return == (((mask[0] >> id) & 1ULL) != 0ULL)) &&
           (id >= 64u && id < 128u ==> return == (((mask[1] >> (id - 64u)) & 1ULL) != 0ULL)))
{
  return pulsec_v2_mask128_contains(mask[0], mask[1], id);
}

bool v2_snapshot_validate(V2Snapshot *out, const void *data, size_t length) {
  if (!out || !data || length > UINT32_MAX || (uintptr_t)data % 8)
    return false;
  if (length < sizeof(V2Header))
    return false;
  const V2Header *h = data;
  if (!pulsec_v2_validate_header(h->magic, h->endian, h->version, h->alignment,
                                 h->size, h->reserved, (uint32_t)sizeof(V2Header),
                                 (uint32_t)length))
    return false;
  const V2Section *sections = h->section;
  uint32_t offsets[SECTION_COUNT], counts[SECTION_COUNT];
  for (unsigned i = 0; i < SECTION_COUNT; i++) {
    offsets[i] = sections[i].offset;
    counts[i] = sections[i].count;
  }
  if (!pulsec_v2_validate_layout(offsets, counts, v2_stride, SECTION_COUNT,
                                 (uint32_t)sizeof(V2Header), (uint32_t)length))
    return false;
#define COUNT(k) sections[k].count
#define PART(k) (const void *)((const char *)data + sections[k].offset)
  if (!pulsec_v2_validate_counts(COUNT(STRINGS), COUNT(FILES), COUNT(GLOBALS),
                                 COUNT(ATOMS), COUNT(NODES), COUNT(HIGH_FLAGS)) ||
      h->checksum != v2_checksum(data, length))
    return false;
  V2Snapshot s = {h, PART(STRINGS), PART(ATOMS), PART(FILES), PART(NODES), PART(CHILDREN),
                  PART(SYMBOLS), PART(DECLARATIONS), PART(GLOBALS), PART(HIGH_FLAGS)};
  if (s.strings[COUNT(STRINGS) - 1] || !valid_string(&s, h->lib_version))
    return false;
  uint32_t node = 0, edge = 0;
  for (uint32_t i = 0; i < COUNT(FILES); i++) {
    V2File f = s.files[i];
    if (!valid_string(&s, f.name) || !valid_string(&s, f.source) ||
        !v2_file_range_valid(f.first, f.count, node, COUNT(NODES)) || !contains(f.mask, i))
      return false;
    for (uint32_t j = 0; j < 128; j++)
      if (contains(f.mask, j) &&
          (j >= COUNT(FILES) ||
           !pulsec_v2_mask128_subset(s.files[j].mask[0], s.files[j].mask[1], f.mask[0], f.mask[1])))
        return false;
    size_t size = strlen(s.strings + f.source);
    uint32_t root = node + f.count - 1;
    for (; node <= root; node++) {
      V2AstNode n = s.nodes[node];
      V2Atom a = s.atoms[node];
      if (!v2_node_span_valid(n.pos, n.end, a.start, a.length, size) ||
          n.kind > KSourceFile || n.first_child != edge || n.child_count > COUNT(CHILDREN) - edge ||
          (node == root ? n.parent != V2_NONE || n.kind != KSourceFile : n.parent <= node || n.parent > root))
        return false;
      uint32_t prev = 0;
      for (uint32_t j = 0; j < n.child_count; j++) {
        uint32_t k = s.children[edge++];
        if (!v2_child_order_valid(k, f.first, node, j, prev) || s.nodes[k].parent != node)
          return false;
        prev = k;
      }
    }
  }
  if (node != COUNT(NODES) || edge != COUNT(CHILDREN) || edge + COUNT(FILES) != node)
    return false;
  uint32_t symbols = 0, decls = 0;
  for (uint32_t i = 0; i < COUNT(GLOBALS); i++) {
    for (uint32_t j = s.globals[i]; j != V2_NONE; j = s.symbols[j].next) {
      if (j >= COUNT(SYMBOLS) || ++symbols > COUNT(SYMBOLS))
        return false;
      V2Symbol sym = s.symbols[j];
      if (!valid_string(&s, sym.name) || v2_bucket_index(v2_hash_name(s.strings + sym.name), COUNT(GLOBALS)) != i ||
          sym.first_decl == V2_NONE || (sym.next != V2_NONE && sym.next >= j))
        return false;
      for (uint32_t k = sym.first_decl; k != V2_NONE; k = s.decls[k].next) {
        if (k >= COUNT(DECLARATIONS) || ++decls > COUNT(DECLARATIONS))
          return false;
        V2Declaration d = s.decls[k];
        if (d.file >= COUNT(FILES) ||
            !v2_decl_in_file_valid(d.file, COUNT(FILES), d.node, s.files[d.file].first, s.files[d.file].count, d.spaces) ||
            (d.next != V2_NONE && d.next >= k))
          return false;
      }
    }
  }
  if (symbols != COUNT(SYMBOLS) || decls != COUNT(DECLARATIONS))
    return false;
  *out = s;
  return true;
#undef PART
#undef COUNT
}

bool v2_activate(const V2Snapshot *s, const char *name, uint64_t active[2]) {
  if (!strcasecmp(name, "es6"))
    name = "es2015";
  for (uint32_t i = 0; i < s->header->section[FILES].count; i++) {
    const V2File *f = s->files + i;
    if (!strcasecmp(name, s->strings + f->name)) {
      active[0] |= f->mask[0];
      active[1] |= f->mask[1];
      return true;
    }
  }
  return false;
}

const V2Symbol *v2_lookup(const V2Snapshot *s, const char *name) {
  uint32_t bucket = v2_bucket_index(v2_hash_name(name), s->header->section[GLOBALS].count);
  for (uint32_t i = s->globals[bucket]; i != V2_NONE; i = s->symbols[i].next)
    if (!strcmp(s->strings + s->symbols[i].name, name))
      return s->symbols + i;
  return NULL;
}

uint32_t v2_spaces(const V2Snapshot *s, const V2Symbol *sym, const uint64_t active[2]) {
  uint32_t spaces = 0;
  if (sym)
    for (uint32_t i = sym->first_decl; i != V2_NONE; i = s->decls[i].next)
      if (contains(active, s->decls[i].file))
        spaces |= s->decls[i].spaces;
  return spaces;
}

#ifndef V2_GENERATOR
extern const unsigned char v2_image[], v2_image_end[];
bool v2_embedded(V2Snapshot *s) {
  return v2_snapshot_validate(s, v2_image, (uintptr_t)v2_image_end - (uintptr_t)v2_image);
}
#endif
