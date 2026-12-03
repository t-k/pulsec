#ifndef TMT_COMPILER_ANALYZER_H
#define TMT_COMPILER_ANALYZER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Fast single-pass C11 + SIMD import/export and dependency analyzer.
 * Produces flat 8-word (32-byte) records with zero AST allocation.
 */

#define TMT_AN_RECORD_WORDS 8U
#define TMT_AN_HEADER_WORDS 2U
#define TMT_AN_NONE 0xFFFFFFFFU
#define TMT_AN_MAX_SOURCE_SIZE 0x7FFFFFFFU

/* Record kinds (stored in word[0] & 0xFF). */
enum {
  TMT_AN_REC_IMPORT = 1,
  TMT_AN_REC_IMPORT_BINDING = 2,
  TMT_AN_REC_EXPORT = 3,
  TMT_AN_REC_REEXPORT = 4,
  TMT_AN_REC_REEXPORT_BINDING = 5,
  TMT_AN_REC_DYNAMIC_IMPORT = 6,
  TMT_AN_REC_REQUIRE = 7,
  TMT_AN_REC_CJS_EXPORT = 8,
  TMT_AN_REC_IMPORT_META = 9,
};

/* Record flags (stored in word[0] >> 8). */
enum {
  TMT_AN_FLAG_TYPE_ONLY       = 1U << 0,  /* import type / export type / inline type */
  TMT_AN_FLAG_SIDE_EFFECT     = 1U << 1,  /* import 'mod' (no bindings) */
  TMT_AN_FLAG_DEFAULT         = 1U << 2,  /* default binding or export default */
  TMT_AN_FLAG_NAMED           = 1U << 3,  /* named binding */
  TMT_AN_FLAG_NAMESPACE       = 1U << 4,  /* * as ns */
  TMT_AN_FLAG_STAR            = 1U << 5,  /* export * from 'mod' */
  TMT_AN_FLAG_DYNAMIC         = 1U << 6,  /* dynamic specifier expression */
  TMT_AN_FLAG_REQUIRE_RESOLVE = 1U << 7,  /* require.resolve(...) */
  TMT_AN_FLAG_TS_IMPORT_EQ    = 1U << 8,  /* import x = require('...') */
  TMT_AN_FLAG_MODULE_EXPORTS  = 1U << 9,  /* module.exports = ... */
  TMT_AN_FLAG_EXPORTS_PROP    = 1U << 10, /* exports.foo / module.exports.foo */
  TMT_AN_FLAG_DEFER           = 1U << 11, /* import defer * as ns */
  TMT_AN_FLAG_SOURCE          = 1U << 12, /* import source mod */
  TMT_AN_FLAG_META_URL        = 1U << 13, /* import.meta.url */
  TMT_AN_FLAG_META_RESOLVE    = 1U << 14, /* import.meta.resolve */
  TMT_AN_FLAG_META_DIRNAME    = 1U << 15, /* import.meta.dirname */
  TMT_AN_FLAG_META_FILENAME   = 1U << 16, /* import.meta.filename */
  TMT_AN_FLAG_HAS_ATTRS       = 1U << 17, /* with { ... } / assert { ... } */
  TMT_AN_FLAG_STRING_NAME     = 1U << 18, /* string-literal import/export name */
  TMT_AN_FLAG_META_HOT        = 1U << 19, /* import.meta.hot */
};

/* Export declaration kinds (stored in word[7] of TMT_AN_REC_EXPORT). */
enum {
  TMT_AN_DECL_NONE = 0,
  TMT_AN_DECL_VAR = 1,
  TMT_AN_DECL_LET = 2,
  TMT_AN_DECL_CONST = 3,
  TMT_AN_DECL_FUNCTION = 4,
  TMT_AN_DECL_CLASS = 5,
  TMT_AN_DECL_ENUM = 6,
  TMT_AN_DECL_NAMESPACE = 7,
  TMT_AN_DECL_INTERFACE = 8,
  TMT_AN_DECL_TYPE = 9,
  TMT_AN_DECL_NAMED = 10,
  TMT_AN_DECL_DEFAULT = 11,
  TMT_AN_DECL_EXPORT_ASSIGN = 12,
  TMT_AN_DECL_AS_NAMESPACE = 13,
};

/* Module-level summary flags (stored in header word[0]). */
enum {
  TMT_AN_MOD_HAS_ESM          = 1U << 0,
  TMT_AN_MOD_HAS_CJS          = 1U << 1,
  TMT_AN_MOD_FACADE           = 1U << 2,
  TMT_AN_MOD_SIDE_EFFECT_FREE = 1U << 3,
  TMT_AN_MOD_NON_ASCII        = 1U << 4,
  TMT_AN_MOD_HAS_IMPORT_META  = 1U << 5,
  TMT_AN_MOD_META_URL         = 1U << 6,
  TMT_AN_MOD_META_RESOLVE     = 1U << 7,
  TMT_AN_MOD_META_DIRNAME     = 1U << 8,
  TMT_AN_MOD_META_FILENAME    = 1U << 9,
  TMT_AN_MOD_HAS_TOP_LEVEL_IMPORT = 1U << 10,
  TMT_AN_MOD_SIDE_EFFECT_UNKNOWN  = 1U << 11,
  TMT_AN_MOD_META_HOT             = 1U << 12,
};

/* Analysis input flags. */
enum {
  TMT_AN_OPT_TSX         = 1U << 0,
  TMT_AN_OPT_UTF16_OFFS  = 1U << 1, /* convert output offsets from UTF-8 bytes to UTF-16 code units */
  TMT_AN_OPT_CJS         = 1U << 2, /* detect require / module.exports / exports.* (default on) */
  TMT_AN_OPT_HAS_NON_ASCII = 1U << 3, /* caller already knows input contains non-ASCII bytes */
};

#ifndef TMT_AN_STACK_RECS
#define TMT_AN_STACK_RECS 128U
#endif

/* Growable flat uint32_t buffer with inline stack storage for zero-malloc fast path. */
typedef struct {
  uint32_t *data;
  uint32_t count;      /* number of records (each TMT_AN_RECORD_WORDS uint32_t) */
  uint32_t cap;        /* capacity in records */
  bool heap;           /* true if `data` was heap-allocated */
  bool oom;            /* true if an allocation failed */
  uint32_t stack_buf[TMT_AN_STACK_RECS * TMT_AN_RECORD_WORDS];
} tmt_an_buf_t;

typedef struct {
  tmt_an_buf_t buf;
  uint32_t module_flags;
} tmt_an_result_t;

/* Initialize and release an analysis result buffer. */
void tmt_an_result_init(tmt_an_result_t *res);
void tmt_an_result_free(tmt_an_result_t *res);

/*
 * Analyze a single UTF-8 TypeScript/TSX/JavaScript/JSX module in one pass.
 * Returns true on success, false on OOM.
 */
bool tmt_analyze_module(const uint8_t *src, uint32_t len, uint32_t opts, tmt_an_result_t *out);

/*
 * Batch analysis item for parallel C11 execution (in-memory or disk-backed).
 */
typedef struct {
  /* Input: either `source` (in-memory) or `path` (disk file, when `source == NULL`). */
  const uint8_t *source;
  uint32_t size;
  const char *path;
  uint32_t opts;
  /* Output: heap-allocated flat uint32_t array [module_flags, record_count, rec0..., recN...]. */
  uint32_t *words;
  uint32_t word_count;
  uint8_t *loaded_source; /* populated when read from disk and `keep_source` is true */
  uint32_t loaded_size;
  bool keep_source;
  int32_t error_code;     /* 0 on success, errno or -1 on error */
} tmt_an_batch_item_t;

/*
 * Run analysis across `count` items in parallel using C11 worker threads.
 * Safe for both in-memory buffers and disk file paths.
 */
void tmt_analyze_batch(tmt_an_batch_item_t *items, size_t count, uint32_t concurrency);

/* Free all heap outputs owned by `items[0..count)`. */
void tmt_analyze_batch_free(tmt_an_batch_item_t *items, size_t count);

#endif
