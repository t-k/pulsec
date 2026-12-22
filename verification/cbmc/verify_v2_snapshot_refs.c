/* 参照を変更するたびにチェックサムを更新し、構造検査を通す。 */
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define V2_GENERATOR 1 /* v2_embedded()と埋め込みイメージを除外する */
#include "v2/snapshot.c"
#include "v2-snapshot.c"
#include "PulsecV2Snapshot.c"

/* 単一バケットなのでハッシュ値は結果に影響しない。 */
uint32_t v2_hash_name(const char *name) {
  (void)name;
  return 0u;
}

extern uint32_t nondet_uint32(void);
extern size_t nondet_size_t(void);
extern uint64_t nondet_uint64(void);
void proof_v2_snapshot_ref_helpers(void) {
  /* 文字列オフセット: 受理されるのはテーブル内のNUL直後(または先頭)だけ。 */
  const char strings[4] = {0, 'a', 0, 'b'};
  uint32_t off = nondet_uint32();
  if (v2_valid_string_offset(strings, 4u, off))
    assert(off == 0u || off == 1u || off == 3u);
  else
    assert(off != 0u && off != 1u && off != 3u);

  /* 範囲検査は64bitで書いた仕様と一致する(32bit加算の折り返しを許さない)。 */
  uint32_t first = nondet_uint32(), count = nondet_uint32();
  uint32_t node = nondet_uint32(), total = nondet_uint32();
  if (v2_file_range_valid(first, count, node, total))
    assert(first == node && count > 0u && (uint64_t)node + count <= (uint64_t)total);

  uint32_t pos = nondet_uint32(), end = nondet_uint32();
  uint32_t start = nondet_uint32(), len = nondet_uint32();
  size_t size = nondet_size_t();
  __CPROVER_assume(size <= UINT32_MAX);
  if (v2_node_span_valid(pos, end, start, len, size))
    assert(pos <= end && end <= size && (uint64_t)start + len <= (uint64_t)size);
  else
    assert(pos > end || end > size || (uint64_t)start + len > (uint64_t)size);

  uint32_t k = nondet_uint32(), lo = nondet_uint32(), parent = nondet_uint32();
  uint32_t j = nondet_uint32(), prev = nondet_uint32();
  if (v2_child_order_valid(k, lo, parent, j, prev))
    assert(k >= lo && k < parent && (j == 0u || k > prev));

  uint32_t df = nondet_uint32(), files = nondet_uint32(), dn = nondet_uint32();
  uint32_t ff = nondet_uint32(), fn = nondet_uint32(), spaces = nondet_uint32();
  if (v2_decl_in_file_valid(df, files, dn, ff, fn, spaces))
    assert(df < files && dn >= ff && (uint64_t)dn < (uint64_t)ff + fn &&
           spaces >= 1u && spaces <= 7u);
}

typedef struct {
  V2Header h;
  char strings[8];
  V2Atom atoms[2];
  V2File files[1];
  V2AstNode nodes[2];
  uint32_t children[1];
  uint32_t pad_symbols;
  V2Symbol symbols[2];
  V2Declaration decls[2];
  uint32_t globals[1];
  uint32_t pad_high;
  uint16_t high[2];
} Image;

static bool image_string_start(const Image *im, uint32_t off) {
  return off < 8u && (off == 0u || im->strings[off - 1u] == 0);
}

void proof_v2_snapshot_corrupt_refs(void) {
  Image im;
  memset(&im, 0, sizeof im);
  uint32_t length = (uint32_t)(offsetof(Image, high) + sizeof im.high);
  const char strings[8] = {0, 'f', 0, 'a', 'b', 0, 'g', 0};
  memcpy(im.strings, strings, sizeof strings);
  im.h = (V2Header){.magic = V2_MAGIC, .version = 1u, .endian = V2_ENDIAN, .alignment = 8u,
                    .size = length, .lib_version = 0u};
#define SECTION(k, field, n) im.h.section[k] = (V2Section){(uint32_t)offsetof(Image, field), n}
  SECTION(STRINGS, strings, 8u);
  SECTION(ATOMS, atoms, 2u);
  SECTION(FILES, files, 1u);
  SECTION(NODES, nodes, 2u);
  SECTION(CHILDREN, children, 1u);
  SECTION(SYMBOLS, symbols, 2u);
  SECTION(DECLARATIONS, decls, 2u);
  SECTION(GLOBALS, globals, 1u);
  SECTION(HIGH_FLAGS, high, 2u);
#undef SECTION
  im.files[0] = (V2File){.mask = {1u, 0u}, .name = 1u, .source = 3u, .first = 0u, .count = 2u};
  im.nodes[0] = (V2AstNode){0u, 2u, 1u, 0u, 0u, KIdentifier, 0u};
  im.nodes[1] = (V2AstNode){0u, 2u, V2_NONE, 0u, 1u, KSourceFile, 0u};
  im.atoms[0] = (V2Atom){0u, 2u};
  im.children[0] = 0u;
  im.symbols[0] = (V2Symbol){6u, 0u, V2_NONE};
  im.decls[0] = (V2Declaration){0u, 0u, 1u, 0u, V2_NONE};
  im.symbols[1] = (V2Symbol){1u, 1u, 0u};
  im.decls[1] = im.decls[0];
  im.globals[0] = 1u;

  /* 健全なイメージは受理される(以降の含意が空虚でないことの確認)。 */
  V2Snapshot out;
  im.h.checksum = v2_checksum(&im, length);
  assert(v2_snapshot_validate(&out, &im, length));

  /* 訪問総数は同じでも宣言0の共有と宣言1の欠落を拒否する。 */
  im.symbols[1].first_decl = 0u;
  im.h.checksum = v2_checksum(&im, length);
  assert(!v2_snapshot_validate(&out, &im, length));
  im.symbols[1].first_decl = 1u;

  /* 追加した鎖を固定し、元の相互参照を任意値にする。 */
  im.h.lib_version = nondet_uint32();
  im.files[0].name = nondet_uint32();
  im.files[0].source = nondet_uint32();
  im.files[0].first = nondet_uint32();
  im.files[0].count = nondet_uint32();
  for (uint32_t i = 0; i < 2u; i++) {
    im.nodes[i].pos = nondet_uint32();
    im.nodes[i].end = nondet_uint32();
    im.nodes[i].parent = nondet_uint32();
    im.nodes[i].first_child = nondet_uint32();
    im.nodes[i].child_count = nondet_uint32();
    im.atoms[i].start = nondet_uint32();
    im.atoms[i].length = nondet_uint32();
  }
  im.children[0] = nondet_uint32();
  im.symbols[0] = (V2Symbol){nondet_uint32(), nondet_uint32(), nondet_uint32()};
  im.decls[0] = (V2Declaration){nondet_uint32(), nondet_uint32(), nondet_uint32(), 0u, nondet_uint32()};
  im.globals[0] = nondet_uint32();
  im.h.checksum = v2_checksum(&im, length);

  if (!v2_snapshot_validate(&out, &im, length))
    return;
  assert(image_string_start(&im, im.h.lib_version));
  assert(image_string_start(&im, im.files[0].name));
  assert(image_string_start(&im, im.files[0].source));
  assert(im.files[0].first == 0u && im.files[0].count == 2u);
  size_t source_size = strlen(im.strings + im.files[0].source);
  for (uint32_t i = 0; i < 2u; i++) {
    assert(im.nodes[i].pos <= im.nodes[i].end && im.nodes[i].end <= source_size);
    assert((uint64_t)im.atoms[i].start + im.atoms[i].length <= source_size);
  }
  assert(im.nodes[1].parent == V2_NONE && im.nodes[0].parent == 1u);
  assert(im.nodes[0].child_count == 0u && im.nodes[1].child_count == 1u);
  assert(im.nodes[0].first_child == 0u && im.nodes[1].first_child == 0u);
  assert(im.children[0] == 0u);
  assert(im.globals[0] == 1u);
  assert(image_string_start(&im, im.symbols[0].name));
  assert(im.symbols[0].first_decl == 0u && im.symbols[0].next == V2_NONE);
  assert(im.decls[0].file == 0u && im.decls[0].node < 2u && im.decls[0].next == V2_NONE);
  assert(im.decls[0].spaces >= 1u && im.decls[0].spaces <= 7u);
}
