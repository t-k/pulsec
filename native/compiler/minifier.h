#ifndef TMT_COMPILER_MINIFIER_H
#define TMT_COMPILER_MINIFIER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Ultra-fast C11 + SIMD JavaScript minifier.
 * Supports whitespace/comment stripping, syntax shortening, constant folding,
 * scope-aware `define` replacement, and scope-aware identifier mangling.
 */

#define TMT_MIN_MAX_SOURCE_SIZE 0x3FFFFFFFU

/* Option flags for `tmt_minify_opts_t.flags`. */
enum {
  TMT_MIN_WHITESPACE      = 1U << 0, /* strip whitespace & comments */
  TMT_MIN_SYNTAX          = 1U << 1, /* true->!0, false->!1, dead branches, redundant semis */
  TMT_MIN_IDENTIFIERS     = 1U << 2, /* scope-aware local/private identifier mangling */
  TMT_MIN_KEEP_LEGAL      = 1U << 3, /* preserve bang and @license/@preserve comments */
  TMT_MIN_MODULE          = 1U << 4, /* ES module mode (safe to mangle non-exported top-level decls) */
  TMT_MIN_KEEP_NAMES      = 1U << 5, /* preserve function/class .name bindings */
  TMT_MIN_DEFINE_FOLD     = 1U << 6, /* without TMT_MIN_SYNTAX: fold conditions that a `define` made constant */
};

typedef struct {
  const char *key;
  uint32_t key_len;
  const char *value;
  uint32_t value_len;
} tmt_min_define_t;

typedef struct {
  uint32_t flags;
  const tmt_min_define_t *defines;
  uint32_t define_count;
} tmt_minify_opts_t;

typedef struct {
  uint8_t *data;
  size_t len;
  size_t cap;
  bool oom;
} tmt_min_buf_t;

void tmt_min_buf_init(tmt_min_buf_t *b);
void tmt_min_buf_free(tmt_min_buf_t *b);
bool tmt_min_buf_reserve(tmt_min_buf_t *b, size_t extra);
bool tmt_min_buf_append(tmt_min_buf_t *b, const uint8_t *src, size_t n);
bool tmt_min_buf_push(tmt_min_buf_t *b, uint8_t ch);

typedef struct {
  uint32_t gen_line;
  uint32_t gen_col;
  uint32_t src_line;
  uint32_t src_col;
} tmt_min_map_entry_t;

typedef struct {
  tmt_min_map_entry_t *entries;
  uint32_t count;
  uint32_t cap;
  bool oom;
} tmt_min_map_t;

void tmt_min_map_init(tmt_min_map_t *m);
void tmt_min_map_free(tmt_min_map_t *m);

/*
 * Minify UTF-8 JavaScript source into `out`.
 * When `out_map` is non-NULL, records token-level generated->source position mappings
 * for SourceMap v3 composition (zero overhead when `out_map == NULL`).
 * Returns true on success, false on OOM or invalid input size.
 */
bool tmt_minify_js_mapped(const uint8_t *src, uint32_t len, const tmt_minify_opts_t *opts,
                          tmt_min_buf_t *out, tmt_min_map_t *out_map);
bool tmt_minify_js(const uint8_t *src, uint32_t len, const tmt_minify_opts_t *opts, tmt_min_buf_t *out);

#endif
