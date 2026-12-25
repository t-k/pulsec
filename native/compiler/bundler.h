#ifndef TMT_COMPILER_BUNDLER_H
#define TMT_COMPILER_BUNDLER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "minifier.h"

/*
 * Ultra-fast native C11 + SIMD JavaScript/TypeScript bundler core.
 * Single N-API call end-to-end: parallel resolution & disk/virtual I/O,
 * parallel TS/TSX fast-strip, zero-AST scope/statement extraction,
 * O(V+E) Tree Shaking, Code Splitting, Scope Hoisting, CJS Interop,
 * parallel module emit, and zero-copy inline minification.
 */

typedef enum {
  TMT_BND_FMT_ESM  = 0,
  TMT_BND_FMT_CJS  = 1,
  TMT_BND_FMT_IIFE = 2,
} tmt_bnd_format_t;

typedef enum {
  TMT_BND_JSX_AUTOMATIC = 0,
  TMT_BND_JSX_CLASSIC   = 1,
  TMT_BND_JSX_SOLID     = 3,
} tmt_bnd_jsx_mode_t;

/* The environment that the bundle runs in: decides the package entry that a bare specifier takes. */
typedef enum {
  TMT_BND_PLATFORM_NODE    = 0, /* condition `node`; main fields `module`, `main` */
  TMT_BND_PLATFORM_BROWSER = 1, /* condition `browser`; main fields `browser`, `module`, `main` */
  TMT_BND_PLATFORM_NEUTRAL = 2, /* only the conditions of the caller; main fields `module`, `main` */
} tmt_bnd_platform_t;

/* Marks an entry of `externals` that is an export condition (see `tmt_bundle_run`). No specifier starts with it. The
 * escape is octal, because a hexadecimal one would take the `c` as a digit. */
#define TMT_BND_CONDITION_PREFIX "\001condition:"

enum {
  TMT_BND_OPT_TREESHAKE      = 1U << 0,
  TMT_BND_OPT_MINIFY         = 1U << 1,
  TMT_BND_OPT_SPLITTING      = 1U << 2,
  TMT_BND_OPT_SOURCEMAP      = 1U << 3,
  TMT_BND_OPT_KEEP_NAMES     = 1U << 4,
  TMT_BND_OPT_KEEP_LEGAL     = 1U << 5,
  TMT_BND_OPT_RESOLVE_NM     = 1U << 6, /* resolve node_modules */
  TMT_BND_OPT_DISK_OVERLAY   = 1U << 8,
  TMT_BND_OPT_HMR_RUNTIME    = 1U << 7, /* emit HMR-capable module registry */
  TMT_BND_OPT_PLATFORM_BROWSER = 1U << 9, /* sets `platform` */
  TMT_BND_OPT_PLATFORM_NEUTRAL = 1U << 10,
};

typedef struct {
  const char *path;
  uint32_t path_len;
  const uint8_t *data;
  uint32_t data_len;
} tmt_bnd_vfile_t;

typedef struct {
  const char *const *entries;
  uint32_t entry_count;
  const char *cwd;
  const tmt_bnd_vfile_t *vfiles;
  uint32_t vfile_count;
  const char *const *externals;
  uint32_t external_count;
  /* tsconfig `paths` and `baseUrl`: `path_pair_count` pairs of a pattern and an absolute target, each with at most one
   * `*`. Patterns come in the order they are tried, the targets of one pattern side by side, `baseUrl` last as `*`. */
  const char *const *path_pairs;
  uint32_t path_pair_count;
  const tmt_min_define_t *defines;
  uint32_t define_count;
  const char *global_name;
  tmt_bnd_format_t format;
  uint32_t flags;
  uint32_t concurrency;
  tmt_bnd_jsx_mode_t jsx_mode;
  const char *jsx_import_source; /* NULL => "react" */
  const char *jsx_error;         /* non-NULL => fail with this message if any .tsx/.jsx module is processed */
  tmt_bnd_platform_t platform;
  const char *const *conditions; /* export conditions besides those of the platform and the kind of request */
  uint32_t condition_count;
} tmt_bnd_options_t;

typedef struct {
  char *file_name;
  char *entry_point; /* NULL for shared/dynamic chunks */
  uint8_t *code;
  size_t code_len;
  uint8_t *map;      /* NULL if sourcemap disabled */
  size_t map_len;
  bool is_entry;
  bool is_dynamic_entry;
  char **imports;    /* chunk filenames imported by this chunk */
  uint32_t import_count;
  char **exports;    /* exported symbol names */
  uint32_t export_count;
} tmt_bnd_chunk_t;

/* A statement of a `cjs`/`iife` build that reaches the output and, by the bundler's lexical scan, uses
 * syntax that output cannot express: top-level `await` or `import.meta`. The caller has a JavaScript
 * parser at hand and confirms the finding on `code` before it fails the build with `message`. */
typedef enum {
  TMT_BND_SUSPECT_TLA = 1,
  TMT_BND_SUSPECT_IMPORT_META = 2,
} tmt_bnd_suspect_kind_t;

typedef struct {
  tmt_bnd_suspect_kind_t kind;
  char *message;        /* the build error, naming the construct, the module and the format */
  char *code;           /* source of the statement without `export` / `export default` (not NUL-terminated text: use code_len) */
  size_t code_len;
  bool is_expression;   /* `code` is the expression of an `export default` */
  bool is_esm;          /* the module is known to be an ES module (not merely not CommonJS) */
} tmt_bnd_format_suspect_t;

typedef struct {
  tmt_bnd_chunk_t *chunks;
  uint32_t chunk_count;
  char *error_message; /* non-NULL on error */
  tmt_bnd_format_suspect_t *format_suspects; /* in module and statement order */
  uint32_t format_suspect_count;
  uint32_t total_modules;
  uint32_t live_modules;
} tmt_bnd_result_t;

void tmt_bnd_result_init(tmt_bnd_result_t *res);
void tmt_bnd_result_free(tmt_bnd_result_t *res);

/*
 * Execute a full native bundle build.
 * Returns true on success, false on error (details in `out->error_message`).
 */
bool tmt_bundle_run(const tmt_bnd_options_t *opts, tmt_bnd_result_t *out);

#endif
