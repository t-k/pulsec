#ifndef TMT_COMPILER_BUNDLER_INTERNAL_H
#define TMT_COMPILER_BUNDLER_INTERNAL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "bundler.h"
#include "fast-strip.h"
#include "minifier.h"
#include "pal.h"

/* -------------------------------------------------------------------------
 * Hashing & Safe Buffer / Vector Utilities
 * ------------------------------------------------------------------------- */

static inline uint64_t bnd_fnv1a(_array const uint8_t *p, size_t n)
  _requires(p._length == n)
  _ensures(return != 0ULL)
{
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; i++)
    _invariant(_live(i) && _live(h) && i <= n && p._length == n)
  {
    h ^= (uint64_t)p[i];
    h *= 1099511628211ULL;
  }
  return h ? h : 1ULL;
}

static inline uint8_t bnd_ascii_lower(uint8_t ch)
  _ensures((ch >= 65U && ch <= 90U) ==> (uint32_t)return == (uint32_t)ch + 32U)
  _ensures((ch < 65U || ch > 90U) ==> return == ch)
{
  if (ch >= 65U && ch <= 90U) return (uint8_t)((uint32_t)ch + 32U);
  return ch;
}

static inline uint64_t bnd_fnv1a_cstr(const char *s) {
  return bnd_fnv1a((const uint8_t *)s, strlen(s));
}

typedef struct {
  uint64_t *keys;
  uint32_t count;
  uint32_t cap;
} bnd_u64_set_t;

/* Names of the fixed runtime helpers of a bundle (`__esmR`, `__esmNS`, `__commonJS`, `__toESM`). They keep these
 * names unless some module mentions one (it may read a global of that name): then all four take a suffix `_<n>` that
 * no module mentions. */
typedef struct {
  char esmR[24];
  char esmNS[24];
  char commonJS[24];
  char toESM[24];
  bool renamed;
  /* Every helper-shaped identifier of every module (`runtime_names_in_source` of all), for names picked late */
  const bnd_u64_set_t *src_names;
} bnd_helper_names_t;

static inline void bnd_u64_set_free(bnd_u64_set_t *s) {
  free(s->keys);
  s->keys = NULL;
  s->count = 0;
  s->cap = 0;
}

#ifndef BND_SET_INIT_CAP
#define BND_SET_INIT_CAP 64U
#endif

static inline uint32_t bnd_next_ht_cap(uint32_t cur_cap)
  _requires(cur_cap <= 0x40000000U)
  _ensures(return >= 64U && return >= cur_cap)
{
  if (cur_cap < 32U) return 64U;
  return cur_cap * 2U;
}

static inline uint32_t bnd_bitset_words(uint32_t root_count)
  _requires(root_count <= 0xFFFFFFC0U)
  _ensures(return >= 1U && (uint64_t)return * 64ULL >= (uint64_t)root_count)
{
  if (root_count == 0) return 1U;
  return (root_count + 63U) / 64U;
}

/* Tree Shaking worklist growth contract (unbounded FStar/Pulse proof via C with PAL) */
static inline uint32_t bnd_ts_next_wq_cap(uint32_t cur_cap)
  _requires(cur_cap <= 0x20000000U)
  _ensures(return >= 256U && return > cur_cap)
{
  if (cur_cap < 128U) return 256U;
  return cur_cap * 2U;
}

/* Tree Shaking monotonic statement live-bit mark (unbounded FStar/Pulse memory-safety & monotonicity proof) */
static inline bool bnd_ts_mark_live_bit(_array uint8_t *live_flags, uint32_t len, uint32_t idx)
  _requires(live_flags._length >= len && idx < len)
  _ensures(live_flags._length == _old(live_flags._length) && live_flags[idx] == 1U)
{
  if (idx >= len) return false;
  uint8_t prev = live_flags[idx];
  live_flags[idx] = 1U;
  return prev == 0U;
}

static inline bool bnd_u64_set_grow(bnd_u64_set_t *s) {
  if (s->cap > 0x40000000U) return false;
#if BND_SET_INIT_CAP != 64U
  uint32_t ncap = (s->cap == 0) ? BND_SET_INIT_CAP : (s->cap * 2U);
#else
  uint32_t ncap = bnd_next_ht_cap(s->cap);
#endif
  if (ncap > (uint32_t)(0x3FFFFFFFU / sizeof(uint64_t))) return false;
  uint64_t *nk = (uint64_t *)calloc(ncap, sizeof(uint64_t));
  if (!nk) return false;
  uint32_t mask = ncap - 1U;
  for (uint32_t i = 0; i < s->cap; i++) {
    uint64_t k = s->keys[i];
    if (!k) continue;
    uint32_t idx = (uint32_t)k & mask;
    for (uint32_t probe = 0; probe < ncap; probe++) {
      if (!nk[idx]) { nk[idx] = k; break; }
      idx = (idx + 1U) & mask;
    }
  }
  free(s->keys);
  s->keys = nk;
  s->cap = ncap;
  return true;
}

static inline bool bnd_u64_set_add(bnd_u64_set_t *s, uint64_t h) {
  if (!h) h = 1ULL;
  if (s->count * 2U >= s->cap) {
    if (!bnd_u64_set_grow(s)) return false;
  }
  uint32_t mask = s->cap - 1U;
  uint32_t idx = (uint32_t)h & mask;
  for (uint32_t probe = 0; probe < s->cap; probe++) {
    uint64_t cur = s->keys[idx];
    if (cur == h) return true;
    if (!cur) {
      s->keys[idx] = h;
      s->count++;
      return true;
    }
    idx = (idx + 1U) & mask;
  }
  return false;
}

static inline bool bnd_u64_set_probe_has(_array const uint64_t *keys, uint32_t cap, uint64_t h)
  _requires(keys._length == cap && cap > 0U)
  _ensures(return ==> _exists(uint32_t j, j < cap && keys[j] == (h ? h : 1ULL)))
{
  const uint64_t key = h ? h : 1ULL;
  const uint32_t mask = cap - 1U;
  uint32_t idx = (uint32_t)key & mask;
  if (idx >= cap) idx = 0U;
  for (uint32_t probe = 0; probe < cap; probe++)
    _invariant(_live(probe) && _live(idx) && _live(key))
    _invariant(probe <= cap && idx < cap && key == (h ? h : 1ULL) && keys._length == cap)
    _decreases(cap - probe)
  {
    const uint64_t cur = keys[idx];
    if (cur == key) return true;
    if (cur == 0ULL) return false;
    idx = (idx + 1U) & mask;
    if (idx >= cap) idx = 0U;
  }
  return false;
}

static inline bool bnd_u64_set_has(const bnd_u64_set_t *s, uint64_t h) {
  if (!s->keys || !s->cap) return false;
  return bnd_u64_set_probe_has(s->keys, s->cap, h);
}

/* -------------------------------------------------------------------------
 * JSON scanning (package.json fields and the top-level keys of a bundled .json module)
 * ------------------------------------------------------------------------- */

static inline bool json_skip_ws(_array const char *s, size_t len, size_t *pos)
  _requires(s._length == len && *pos <= len)
  _ensures(*pos <= len && (return == (*pos < len)))
{
  size_t p = *pos;
  while (p < len && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r'))
    _invariant(_live(p) && p <= len && s._length == len)
  {
    p++;
  }
  *pos = p;
  return p < len;
}

static inline int json_hex_val(char c)
  _ensures(return >= -1 && return <= 15)
  _ensures((c >= 48 && c <= 57) ==> return == (int)(c - 48))
  _ensures((c >= 97 && c <= 102) ==> return == (int)(c - 87))
  _ensures((c >= 65 && c <= 70) ==> return == (int)(c - 55))
  _ensures((return == -1) == !((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)))
{
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

static inline void json_skip_string(_array const char *s, size_t len, size_t *pos)
  _requires(s._length == len && *pos <= len)
  _ensures(*pos >= _old(*pos) && *pos <= len)
{
  size_t p = *pos;
  if (p >= len || s[p] != '"') return;
  p++;
  while (p < len && s[p] != '"')
    _invariant(_live(p) && p >= _old(*pos) && p <= len && s._length == len)
  {
    if (s[p] == '\\' && len - p > 1U) p += 2U;
    else p++;
  }
  if (p < len && s[p] == '"') p++;
  *pos = p;
}

static inline void json_skip_value(_array const char *s, size_t len, size_t *pos)
  _requires(s._length == len && *pos <= len)
  _ensures(*pos <= len)
{
  if (!json_skip_ws(s, len, pos)) return;
  size_t p = *pos;
  char c = s[p];
  if (c == '"') {
    json_skip_string(s, len, pos);
    return;
  }
  if (c == '{' || c == '[') {
    char open = c, close = (c == '{') ? '}' : ']';
    size_t depth = 1U;
    p++;
    while (p < len && depth > 0U)
      _invariant(_live(p) && _live(depth) && p <= len && depth <= p && s._length == len)
    {
      if (s[p] == '"') {
        *pos = p;
        json_skip_string(s, len, pos);
        p = *pos;
        continue;
      }
      if (s[p] == open)
        _ensures(depth <= p + 1U && s._length == len)
      {
        depth++;
      } else if (s[p] == close) {
        depth--;
      }
      p++;
    }
    *pos = p;
    return;
  }
  while (p < len && s[p] != ',' && s[p] != '}' && s[p] != ']' &&
         s[p] != ' ' && s[p] != '\t' && s[p] != '\n' && s[p] != '\r')
    _invariant(_live(p) && p <= len && s._length == len)
  {
    p++;
  }
  *pos = p;
}

/* -------------------------------------------------------------------------
 * Module Intermediate Representation (Zero Full-AST, Flat Arrays)
 * ------------------------------------------------------------------------- */

typedef enum {
  BND_REQ_IMPORT = 1,
  BND_REQ_REEXPORT = 2,
  BND_REQ_DYNAMIC_IMPORT = 3,
  BND_REQ_REQUIRE = 4,
} bnd_req_kind_t;

typedef struct {
  bnd_req_kind_t kind;
  char *specifier;
  uint32_t start;          /* statement or expression byte offset in `js` */
  uint32_t end;
  uint32_t spec_start;     /* string literal quote-inclusive start */
  uint32_t spec_end;
  int32_t target_mod;      /* resolved module index, or -1 if external/unresolved */
  bool is_external;
  bool is_star_reexport;   /* export * from '...' */
  char *ns_alias;          /* export * as ns from '...' (or NULL) */
  char *resolved_path;     /* pre-resolved in parallel Stage 1 worker (disk mode) */
  bool ext_star_ns;        /* external `export *` whose namespace `__ext_star_m<mod>_<req>` is needed at runtime */
  bool ext_is_esm;         /* true when external specifier resolves to an ES module (needs TDZ `let` in CJS output) */
  char *ext_reexp_holder;  /* unique holder name for CJS output external named re-export (avoids inner shadowing) */
  char *ext_ns_canon_spec; /* canonical external specifier key for shared `__esmNS.l`/`__esmNS.x` identity across subpath aliases */
} bnd_req_t;

typedef struct {
  char *local_name;        /* local identifier in this module */
  uint64_t local_hash;     /* precomputed FNV-1a hash for O(1) fast reject */
  uint32_t local_len;
  char *imported_name;     /* "default", "*", or named export */
  uint32_t req_idx;        /* index into `reqs[]` */
  bool is_namespace;
  bool is_default;
  bool ns_direct_only;     /* true when every ref is a direct non-mutating `ns.prop` read to an existing ESM decl */
  bool ns_hoisted;         /* true when CJS namespace binding was hoisted before module bodies in chunk */
  /* Linked target (resolved during Stage 2): */
  int32_t origin_mod;      /* defining module index, or -1 if external/CJS */
  int32_t origin_decl_sym; /* index into origin_mod->decls[], or -1 */
  char *origin_export_name;
  char *cjs_imp_name;      /* collision-free snapshot identifier for CJS imports */
  char ns_local_name[48];  /* namespace import: the local that holds the namespace (`__ns_m<mid>_<import>[$n]`) */
  bool needs_ns_check;     /* validate imported_name in target's merged namespace before consumer runs */
} bnd_import_binding_t;

typedef enum {
  BND_DECL_VAR = 1,
  BND_DECL_LET = 2,
  BND_DECL_CONST = 3,
  BND_DECL_FUNCTION = 4,
  BND_DECL_CLASS = 5,
  BND_DECL_DEFAULT_EXPR = 6,
} bnd_decl_kind_t;

typedef struct {
  char *name;              /* original top-level identifier (or synthetic default name) */
  uint64_t name_hash;
  bnd_decl_kind_t kind;
  uint32_t stmt_idx;       /* owning top-level statement index */
  uint32_t name_start;     /* byte offset of declaration name in `js` (or UINT32_MAX) */
  uint32_t name_len;
  uint32_t anon_init_end;  /* keepNames: `name = <anonymous function or class>` and nothing else: byte end of that
                            * definition in `js`; 0 when the initializer is anything else */
  uint8_t anon_init_kind;  /* 1 = function or arrow function, 2 = class */
  char *canonical_name;    /* final scope-hoisted name (assigned in Stage 5) */
  bool is_exported;
  bool is_shorthand;       /* shorthand object destructuring binding `{ a }` -> `{ a: a$1 }` */
  bool hoist_to_chunk_top; /* eager-evaluated lazy TLA export hoisted to top-level `let` for live re-exports (Sol R4 #1) */
  bool has_write_ref;      /* true if any write/update reference targets this decl (precomputed in O(R)) */
  bool ext_multi_star;     /* name imported through several external `export *` of this module: picked at runtime */
  bool from_ns_prop;       /* name materialized from this module's merged CJS/external `export *` namespace */
  bool is_star_synth;      /* synthetic decl materialized from `export *` during Stage 2 pre-pass */
  bool ext_needs_ns_check; /* live external re-export that must also pass merged-namespace conflict check at load time */
  uint32_t ns_check_mod_plus1; /* 1-based barrel module index whose merged namespace validates `ext_needs_ns_check` */
  uint32_t ext_reexport_idx_plus1; /* 1-based index into `exports[]` for a single external named re-export, or 0 */
  uint32_t cjs_reexport_idx_plus1; /* 1-based index into `exports[]` for a named re-export from an internal CJS module, or 0 */
  uint32_t esm_ext_imp_plus1;      /* 1-based index into `imports[]` for `import ... from '<ext>'; export { ... }` in ESM */
  char *ext_reexp_val_name;   /* unique binding name for ESM entry re-export of `ext_multi_star` */
  uint32_t redecl_prev_plus1;  /* 1-based index of the declaration of the same variable before this one, or 0 */
  uint32_t redecl_last_plus1;  /* on the first declaration of a variable: 1-based index of its last one, or 0 */
  uint32_t block_var_kw_start_plus1; /* 1-based byte offset of `var` keyword for a block-scoped `var` decl in BND_STMT_OTHER, or 0 */
  bool block_var_is_destr;     /* true when that block-level `var` declaration uses destructuring */
} bnd_decl_t;

typedef struct {
  char *exported_name;     /* "default" or named export */
  char *local_name;        /* local binding name (NULL if re-export) */
  int32_t decl_idx;        /* index into `decls[]`, or -1 if re-export/import-export */
  int32_t reexport_req;    /* index into `reqs[]` if re-export, else -1 */
  char *reexport_imported; /* imported name in re-export source */
  bool is_default;
  bool is_star_synth;      /* synthetic export materialized from `export *` during Stage 2 pre-pass */
  bool is_ns_reexport;     /* synthesized from `import * as ns from '<ext>'; export { ns }` */
  bool needs_ns_check;     /* validate reexport_imported in target's merged namespace before consumer runs */
} bnd_export_t;

typedef enum {
  BND_STMT_IMPORT = 1,
  BND_STMT_EXPORT_DECL = 2,
  BND_STMT_EXPORT_DEFAULT = 3,
  BND_STMT_EXPORT_LIST = 4,
  BND_STMT_REEXPORT = 5,
  BND_STMT_DECL = 6,
  BND_STMT_OTHER = 7,
} bnd_stmt_kind_t;

typedef struct {
  bnd_stmt_kind_t kind;
  uint32_t start;          /* byte start in `js` */
  uint32_t end;            /* byte end in `js` */
  uint32_t strip_prefix_end; /* for `export const x = 1`, byte offset right after `export ` */
  uint32_t default_expr_start; /* for `export default <expr>`, start of `<expr>` */
  bool has_side_effect;
  bool is_default_fn_or_class;
  bool is_anon_default_fn; /* `export default function() {}` -> hoistable named function */
  bool is_external_import; /* `import ... from 'external'` -> keep in output */
  bool is_live;            /* marked by Tree Shaking (Stage 3) */
  bool has_tla;            /* contains top-level `await` (lexical scan of an ES module) */
  bool has_import_meta;    /* contains `import.meta` */
  /* Indices of top-level identifiers referenced by this statement (for DCE propagation): */
  uint32_t *ref_decls;     /* local decl indices referenced */
  uint32_t ref_decl_count;
  uint32_t ref_decl_cap;
  uint32_t *ref_imports;   /* local import binding indices referenced */
  uint32_t ref_import_count;
  uint32_t ref_import_cap;
} bnd_stmt_t;

enum {
  BND_REF_SHORTHAND   = 1U << 0, /* `{ y }` -> `{ y: renamed }` */
  BND_REF_NS_CALL     = 1U << 1, /* `ns.f()` -> preserve `this` */
  BND_REF_IS_IMPORT   = 1U << 2, /* refers to `imports[target_idx]` instead of `decls[target_idx]` */
  BND_REF_PREV_UPDATE = 1U << 3, /* preceded (unwrapping parens) by prefix `++` or `--` */
  BND_REF_PREV_DELETE = 1U << 4, /* preceded (unwrapping parens) by `delete` */
  BND_REF_PREV_NEW    = 1U << 5, /* preceded (unwrapping parens) by `new` */
  BND_REF_PREV_LPAREN = 1U << 6, /* preceded (unwrapping parens) by `(` / `]` / `}` */
  BND_REF_FREE_ARGUMENTS = 1U << 16, /* unbound in the source module, target_idx = UINT32_MAX */
  BND_REF_TYPEOF_ARGUMENTS = 1U << 17, /* bare operand of typeof */
  BND_REF_ARGUMENTS_TYPEOF_OPERATOR = 1U << 18, /* typeof keyword paired with the bare operand */
  /* Bits 8-15: 0, or 1 + the number of brackets between a reference inside a template substitution and the
   * `}` that ends the substitution (see `bnd_is_write_or_update_ref`). */
  BND_REF_TMPL_REL_SHIFT = 8U,
  BND_REF_TMPL_REL_MASK  = 0xFFU,
};

typedef struct {
  uint32_t start;          /* byte offset in `js` */
  uint32_t len;
  uint32_t stmt_idx;       /* owning top-level statement */
  uint32_t target_idx;     /* index into `decls[]` or `imports[]` */
  uint32_t flags;
} bnd_ref_t;

typedef struct {
  uint32_t out;
  uint32_t src;
  uint32_t length;
} bnd_ts_run_t;

typedef struct {
  const char *ename;
  int32_t mod_id;
  int32_t decl_idx;
} bnd_ns_export_t;

typedef struct {
  uint32_t emitted_line; /* 0-based line within m->emitted */
  uint32_t emitted_col;  /* 0-based UTF-16 column within m->emitted line */
  uint32_t orig_line;    /* 0-based line within m->js */
  uint32_t orig_col;     /* 0-based UTF-16 column within m->js line */
  uint8_t is_patch;      /* 1 = start of patched span (pin to orig_col), 0 = 1:1 span */
} bnd_sm_anchor_t;

/* What the scans for destructuring targets found out about the brackets of one module, so that a module that reads an
 * import thousands of times in one literal is scanned once, not once per read. Owned by the thread that works on the
 * module. */
typedef struct {
  uint8_t *outcome; /* per byte of `js`, for a `,`, `]` or `}`: BND_DESTR_*, or 0 for not known */
  uint32_t *path;   /* pairs of the running scan: a position it passed at its own depth, brackets closed before it */
  uint32_t path_cap;
} bnd_destr_memo_t;

enum {
  BND_DESTR_NO     = 1U, /* no assignment target holds an element that is followed by this byte */
  BND_DESTR_DEEP   = 2U, /* nested too deep to tell */
  BND_DESTR_TARGET = 3U, /* `BND_DESTR_TARGET + n`: a pattern that is assigned ends at the (n + 1)th bracket closed from here */
};

typedef struct {
  uint32_t id;             /* deterministic module index */
  char *path;              /* normalized canonical path */
  uint8_t *raw_src;        /* original loaded source (UTF-8) */
  uint32_t raw_len;
  uint8_t *js;             /* immutable owned JS after TS/TSX strip (NEVER points to worker scratch!) */
  uint32_t js_len;
  uint32_t *esc_ident_starts; /* ascending `js` offsets of the identifiers that were written with a Unicode escape */
  uint32_t esc_ident_count;
  bnd_ts_run_t *ts_runs;   /* optional TS/TSX lowering runs (out->src byte offset map for 3-stage SourceMaps) */
  uint32_t ts_run_count;
  bool is_cjs;             /* uses free `require`, `module.exports`, or `exports.*` */
  bool has_int_cjs_star;   /* ESM module transitively `export *`s an internal CJS module */
  bool has_ext_star;       /* ESM module transitively `export *`s an external module */
  char *ext_star_same_keys_js; /* precomputed runtime same_keys entries for direct multi-external `export *` */
  char *aux_ns_exp_name;   /* collision-free auxiliary export name for `__ns_exp_m<id>` */
  uint32_t runtime_name_id; /* suffix shared by the collision-free module helpers (`__require_m<id>`,
                             * `__get_ns_m<id>`, `__lazy_ns_m<id>`, `__ns_ext_m<id>`, `__import_m<id>`, ...) */
  char *aux_ns_get_name;   /* collision-free auxiliary export name for `__get_ns_m<id>` */
  char *dyn_ns_chunk_name; /* wrapper chunk for splitting dynamic import of CJS-star barrel */
  bool is_json;
  bool has_esm;
  bool has_eval_or_with;
  bool may_use_top_this;   /* `this` may appear outside every function and method body (arrows and class bodies included):
                            * the ES module code then needs a function called without a receiver. Over-reports. */
  bool top_eval_reads_this;      /* such an eval is given a string literal that names `this` */
  bool top_eval_reads_arguments; /* ... or `arguments` */
  bool has_top_direct_eval; /* a direct eval outside every function and method body, where a wrapper's `arguments` is in scope */
  bool has_direct_eval;    /* calls `eval(...)` directly: the names in scope must keep their spelling */
  bool cjs_names_live;     /* CommonJS module whose names (not only the default) a live import, re-export or `export *` of
                            * an eagerly evaluated ES module reads: its slot call also takes the ES module view (`.m()`) */
  bool eval_at_import_slot; /* CommonJS module that an ES module imports before anything requires it: Node runs it at its
                             * place among the imported modules, so the bundle calls it there */
  bool has_tla;            /* top-level `await` outside functions/arrows/classes */
  bool has_import_meta;    /* `import.meta` appears anywhere in the module */
  bool side_effects;       /* from package.json sideEffects (default true) */
  bool eval_live;          /* module evaluation required (Stage 3) */
  bool any_live;           /* at least one stmt or eval is live */
  bool parse_failed;
  bool exports_incomplete; /* an export may be missing from `exports` (out of memory): no name is provably absent */
  char *parse_error;

  /* Original-order static/dynamic/require module requests (Astra Must Fix #2) */
  bnd_req_t *reqs;
  uint32_t req_count;
  uint32_t req_cap;

  bnd_import_binding_t *imports;
  uint32_t import_count;
  uint32_t import_cap;

  bnd_decl_t *decls;
  uint32_t decl_count;
  uint32_t decl_cap;

  bnd_export_t *exports;
  uint32_t export_count;
  uint32_t export_cap;

  bnd_stmt_t *stmts;
  uint32_t stmt_count;
  uint32_t stmt_cap;

  bnd_ref_t *refs;
  uint32_t ref_count;
  uint32_t ref_cap;

  /* All local/parameter and unbound global name hashes in this module (Astra Must Fix #3) */
  bnd_u64_set_t inner_and_global_names;
  bnd_u64_set_t runtime_names_in_source; /* candidate helper names found at any lexical depth */

  /* Cached transitive resolved exports table (built once per module, read-only in parallel Stage 5) */
  bnd_ns_export_t *resolved_exports;
  uint32_t resolved_export_count;
  bool resolved_exports_ready;

  /* Emitted module bytes (populated in parallel in Stage 5) */
  tmt_min_buf_t emitted;
  uint32_t *emitted_orig_lines; /* 0-based original source line per emitted line */
  uint32_t *emitted_orig_cols;  /* 0-based UTF-16 column offset in original line */
  uint32_t emitted_line_count;
  uint32_t emitted_line_cap;
  bnd_sm_anchor_t *emitted_anchors;
  uint32_t emitted_anchor_count;
  uint32_t emitted_anchor_cap;
  bool emit_failed;
  bool uses_args_helper;
  bool uses_val_helper;
  bool uses_write_trap;
  bool uses_ext_snap;
  int32_t chunk_id;        /* assigned chunk index in Stage 4 */
  const bnd_helper_names_t *hn; /* the bundle's helper names (NULL: the fixed names) */
  bnd_destr_memo_t destr_memo;
} bnd_mod_t;

/* Parse and strip a single module (thread-safe, operates strictly on `m` with local scratch). */
bool bnd_parse_and_strip_module(bnd_mod_t *m, bool want_sm, const tmt_bnd_options_t *opts);
bool bnd_neutralize_arguments_identifiers(uint8_t *code, uint32_t len);

/* The export names that Node's CommonJS lexer (cjs-module-lexer) finds in a CommonJS module, read the same way:
 * `exports.a =`, `module.exports["a"] =`, `Object.defineProperty(exports, "a", { value | get })`,
 * `module.exports = { a, b: c, ...require("x") }` and `module.exports = require("x")`. A re-export is recorded
 * as the byte offset of its `require` in `js` (the `start` of the request). `dynamic_reason` is set when the
 * module may also write names into its exports that the lexer cannot read (computed keys, `exports` passed to
 * other code): its names are then known only at run time. A module that assigns `module.exports` a value the lexer
 * reads only in part has no other names, as in Node. */
typedef struct {
  char **names;
  uint32_t count;
  uint32_t cap;
  uint32_t *reexport_starts;
  uint32_t reexport_count;
  uint32_t reexport_cap;
  const char *dynamic_reason; /* static string, or NULL */
  bool oom;
  const bnd_mod_t *mod;       /* the module being scanned (borrowed) */
} bnd_cjs_names_t;
void bnd_scan_cjs_export_names(const bnd_mod_t *m, bnd_cjs_names_t *out);
void bnd_cjs_names_free(bnd_cjs_names_t *n);
void bnd_mod_free(bnd_mod_t *m);

/* Helper: duplicate substring as NUL-terminated C string. */
static inline char *bnd_strndup(const char *s, size_t n) {
  char *out = (char *)malloc(n + 1U);
  if (!out) return NULL;
  if (n > 0) memcpy(out, s, n);
  out[n] = '\0';
  return out;
}

static inline char *bnd_strdup(const char *s) {
  return s ? bnd_strndup(s, strlen(s)) : NULL;
}

#endif
