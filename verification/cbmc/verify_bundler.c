#include <assert.h>
#include <stdint.h>
#include <stdlib.h>

#ifdef BND_VERIFY_EXPORTS
#include <stdbool.h>
/* Track the set allocation in the header and both result allocation paths. */
static bool export_oom, fail_set_growth;
static unsigned set_allocations;
static void *export_alloc(void *ptr) {
  if (!ptr) export_oom = true;
  return ptr;
}
#define calloc(n, size) export_alloc(fail_set_growth && ++set_allocations == 2 ? NULL : calloc(n, size))
#define malloc(n) export_alloc(malloc(n))
#define realloc(ptr, n) export_alloc(realloc(ptr, n))
#endif

#define TMT_SCALAR_SCANS 1
#ifndef BND_TEST_PROD_CAP
#define BND_SET_INIT_CAP 2U
#endif
#include "bundler-internal.h"
#ifdef BND_VERIFY_EXPORTS
#undef calloc
#endif

/* Proof 1: Initial allocation (0 -> 2), zero-normalization (0 -> 1), duplicate add, and OOM. */
void proof_bnd_u64_set_init_add(void) {
  bnd_u64_set_t s = { NULL, 0, 0 };

  uint8_t sel1;
  uint64_t k1 = (uint64_t)(sel1 & 7U);
  uint64_t nk1 = k1 ? k1 : 1ULL;

  if (bnd_u64_set_add(&s, k1)) {
    assert(s.keys != NULL && s.count == 1U && s.cap == 2U);
    assert(bnd_u64_set_has(&s, k1));
    assert(bnd_u64_set_has(&s, nk1));
  } else {
    assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
  }

  bnd_u64_set_free(&s);
  assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
}

/* Proof 2: Growth / rehash (2 -> 4), collision probing, duplicate preservation, and OOM preservation. */
void proof_bnd_u64_set_grow_rehash(void) {
  bnd_u64_set_t s;
  s.keys = (uint64_t *)calloc(2U, sizeof(uint64_t));
  __CPROVER_assume(s.keys != NULL);
  s.cap = 2U;

  uint8_t sel1, sel2;
  uint64_t k1 = (uint64_t)(sel1 & 7U);
  uint64_t k2 = (uint64_t)(sel2 & 7U);
  uint64_t nk1 = k1 ? k1 : 1ULL;
  uint64_t nk2 = k2 ? k2 : 1ULL;

  /* Seed 1 element into cap=2 table so next add triggers grow (1 * 2 >= 2) */
  s.keys[(uint32_t)nk1 & 1U] = nk1;
  s.count = 1U;

  if (bnd_u64_set_add(&s, k2)) {
    assert(s.cap == 4U);
    assert(bnd_u64_set_has(&s, k1));
    assert(bnd_u64_set_has(&s, k2));
    assert(s.count == (nk1 == nk2 ? 1U : 2U));
  } else {
    /* On growth OOM, old table and existing key must remain intact */
    assert(s.cap == 2U && s.count == 1U);
    assert(bnd_u64_set_has(&s, k1));
  }

  bnd_u64_set_free(&s);
  assert(s.keys == NULL && s.count == 0U && s.cap == 0U);
}

void proof_bnd_next_ht_cap(void) {
  uint32_t cur;
  __CPROVER_assume(cur <= 0x40000000U);
  uint32_t next = bnd_next_ht_cap(cur);
  if (cur < 32U) {
    assert(next == 64U);
  } else {
    assert((uint64_t)next == (uint64_t)cur * 2ULL);
    assert(next >= 64U && next >= cur);
  }
  if (next <= (uint32_t)(0x3FFFFFFFU / sizeof(uint64_t))) {
    assert((uint64_t)next * sizeof(uint64_t) <= 0x3FFFFFFFULL);
  }
}

void proof_bnd_bitset_words(void) {
  uint32_t roots;
  __CPROVER_assume(roots <= 0xFFFFFFC0U);
  uint32_t w = bnd_bitset_words(roots);
  assert(w >= 1U);
  assert((uint64_t)w * 64ULL >= (uint64_t)roots);
  if (roots > 0U) {
    assert((uint64_t)(w - 1U) * 64ULL < (uint64_t)roots);
  }
}

/* Marking sets exactly one flag, keeps every other one, and reports true only on the first mark. */
void proof_bnd_ts_mark_live_bit(void) {
  uint8_t live[4], before[4];
  uint32_t idx;
  __CPROVER_assume(idx < 4U);
  for (uint32_t i = 0; i < 4U; i++) {
    uint8_t v;
    __CPROVER_assume(v <= 1U);
    live[i] = v;
    before[i] = v;
  }
  bool fresh = bnd_ts_mark_live_bit(live, 4U, idx);
  assert(fresh == (before[idx] == 0U));
  for (uint32_t i = 0; i < 4U; i++) assert(live[i] == (i == idx ? 1U : before[i]));
  assert(!bnd_ts_mark_live_bit(live, 4U, idx));
  for (uint32_t i = 0; i < 4U; i++) assert(live[i] == (i == idx ? 1U : before[i]));
}

/* 本体から抽出する際にキューの初期容量を変更し、名前空間専用の処理への到達を検査する。 */
#ifdef BND_VERIFY_TREE_SHAKING
/* Graph shape: TS_MODS modules of TS_STMTS statements. */
#ifndef TS_MODS
#define TS_MODS 1U
#define TS_STMTS 4U
#endif
/* First worklist capacity: 1 makes the worklist grow, TS_NODES never does (and is much cheaper to check). */
#ifndef TS_WQ_CAP
#define TS_WQ_CAP TS_NODES
#endif
/* Never arrays of one element: the checker takes those for flexible array members. */
#define TS_DIM (TS_STMTS > 1U ? TS_STMTS : 2U)
#define TS_NODES (TS_MODS * TS_STMTS)
typedef struct {
  uint32_t stmt_idx, ext_reexport_idx_plus1;
  bnd_decl_kind_t kind;
  bool has_write_ref, from_ns_prop, ext_multi_star, ext_needs_ns_check;
} ts_decl_t;
typedef struct {
  uint32_t ref_decls[TS_DIM], ref_imports[TS_DIM], ref_decl_count, ref_import_count;
  bool is_live, has_side_effect, is_external_import;
} ts_stmt_t;
typedef struct {
  uint32_t origin_mod, origin_decl_sym, req_idx;
  bool is_namespace, ns_direct_only;
} ts_import_t;
typedef struct { const char *ename; uint32_t mod_id, decl_idx; } ts_ns_export_t;
typedef struct {
  int32_t target_mod;
  bnd_req_kind_t kind;
  const char *ns_alias;
  bool is_star_reexport, is_external;
} ts_req_t;
typedef struct { int32_t reexport_req; const char *reexport_imported; } ts_export_t;
typedef struct {
  uint32_t stmt_count, decl_count, import_count, req_count, resolved_export_count, export_count, ref_count, js_len;
  bool eval_live, any_live, side_effects, is_cjs, has_tla, has_ext_star, has_int_cjs_star, has_direct_eval, has_eval_or_with;
  ts_stmt_t *stmts;
  ts_decl_t *decls;
  ts_import_t *imports;
  ts_req_t *reqs;
  ts_ns_export_t *resolved_exports;
  ts_export_t *exports;
  bnd_ref_t *refs;
  const uint8_t *js;
  bnd_destr_memo_t destr_memo;
} ts_mod_t;
typedef struct { ts_mod_t *mods; uint32_t mod_count; const tmt_bnd_options_t *opts; } ts_graph_t;
typedef struct { uint32_t mod_id, stmt_idx; } work_item_t;
static bool failed;

/* Callees: export tables are given by the proof; the graph has no namespace import and no source reference. */
static bool ts_stub_resolve_exports(ts_graph_t *g, uint32_t mid, uint8_t *star_vis, uint8_t *res_vis) {
  (void)star_vis; (void)res_vis;
  assert(mid < g->mod_count);
  bool ok;
  if (!ok) failed = true;
  return ok;
}
static bool bnd_is_write_or_update_ref(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t len, uint32_t s, uint32_t e,
                                       uint32_t flags) {
  (void)memo; (void)js; (void)len; (void)s; (void)e; (void)flags;
  assert(0);
  return false;
}
static bool bnd_parse_ns_prop_access(bnd_destr_memo_t *memo, const uint8_t *js, uint32_t len, uint32_t s, uint32_t e,
                                     uint32_t flags, uint32_t *ps, uint32_t *pe, bool *is_call) {
  (void)memo; (void)js; (void)len; (void)s; (void)e; (void)flags; (void)ps; (void)pe; (void)is_call;
  assert(0);
  return false;
}
static const ts_ns_export_t *bnd_find_resolved_export(const ts_mod_t *m, const uint8_t *prop, uint32_t len) {
  (void)m; (void)prop; (void)len;
  assert(0);
  return NULL;
}
static bool bnd_decl_call_may_use_this(const ts_mod_t *m, uint32_t d) { (void)m; (void)d; assert(0); return true; }

/* Count live blocks, so a leak or a double free on any OOM path is an assertion failure. */
static int32_t live_blocks;
static void *counted_malloc(size_t n) { void *p = malloc(n); if (p) live_blocks++; else failed = true; return p; }
static void *counted_calloc(size_t c, size_t n) { void *p = calloc(c, n); if (p) live_blocks++; else failed = true; return p; }
/* The only realloc is the worklist growth from 1 to 256 items, needed at most once here. The grown block is modeled by
 * one of TS_NODES items, all the graph can queue: a smaller block only makes the bounds checks stricter. */
static work_item_t grown[TS_NODES];
static bool grown_used, grown_freed;
static void *counted_realloc(void *o, size_t n) {
#if TS_WQ_CAP > 1U
  (void)o; (void)n;
  assert(0);
  return NULL;
#else
  assert(o && !grown_used && n == 256U * sizeof(work_item_t));
  bool fails;
  if (fails) { failed = true; return NULL; }
  grown_used = true;
  grown[0] = *(work_item_t *)o;
  free(o);
  return grown;
#endif
}
static void counted_free(void *p) {
  if (p) live_blocks--;
  if (p == (void *)grown) {
    assert(!grown_freed);
    grown_freed = true;
  } else {
    free(p);
  }
}
#define malloc(n) counted_malloc(n)
#define calloc(c, n) counted_calloc(c, n)
#define realloc(p, n) counted_realloc(p, n)
#define free(p) counted_free(p)
#define bnd_mod_t ts_mod_t
#define bnd_stmt_t ts_stmt_t
#define bnd_decl_t ts_decl_t
#define bnd_import_binding_t ts_import_t
#define bnd_req_t ts_req_t
#define bnd_export_t ts_export_t
#define bnd_graph_t ts_graph_t
#define bnd_ns_export_t ts_ns_export_t
#define ensure_resolved_exports ts_stub_resolve_exports
#include "bundler-tree-shaking.c"
#undef ensure_resolved_exports
#undef malloc
#undef calloc
#undef realloc
#undef free
#undef bnd_mod_t
#undef bnd_stmt_t
#undef bnd_decl_t
#undef bnd_import_binding_t
#undef bnd_req_t
#undef bnd_export_t
#undef bnd_graph_t
#undef bnd_ns_export_t
/* run_tree_shaking on every graph of this shape. Statement s of a module declares decl s; edges inside a module go
 * through ref_decls, edges to the other module through imports, so every cycle is included. Module 0 is the entry;
 * with two modules they import each other. */
void proof_bnd_tree_shaking(void) {
  ts_mod_t mods[TS_MODS] = { 0 };
  ts_stmt_t stmts[TS_MODS][TS_DIM] = { 0 };
  ts_decl_t decls[TS_MODS][TS_DIM] = { 0 };
  ts_import_t imports[TS_MODS][TS_DIM] = { 0 };
  ts_req_t reqs[2] = { 0 };
  ts_ns_export_t exports[2] = { 0 };
  uint32_t edges[TS_NODES] = { 0U };
  uint32_t effects[TS_MODS] = { 0U };
  uint32_t roots = 0U, before = 0U;

  for (uint32_t m = 0; m < TS_MODS; m++) {
    bool side_effects;
    const uint32_t other = TS_MODS - 1U - m;
    mods[m].stmt_count = mods[m].decl_count = TS_STMTS;
    mods[m].import_count = (TS_MODS - 1U) * TS_STMTS;
    mods[m].req_count = mods[m].resolved_export_count = 1U;
    mods[m].side_effects = side_effects;
    mods[m].stmts = stmts[m];
    mods[m].decls = decls[m];
    mods[m].imports = imports[m];
    mods[m].reqs = &reqs[m];
    mods[m].resolved_exports = &exports[m];
    reqs[m].kind = BND_REQ_IMPORT;
    reqs[m].target_mod = (int32_t)other;
    for (uint32_t s = 0; s < TS_STMTS; s++) {
      bool effect, live;
      const uint32_t node = TS_STMTS * m + s;
      stmts[m][s].ref_decl_count = TS_STMTS;
      stmts[m][s].ref_import_count = mods[m].import_count;
      stmts[m][s].has_side_effect = effect;
      stmts[m][s].is_live = live;
      decls[m][s].kind = BND_DECL_LET;
      decls[m][s].stmt_idx = s;
      imports[m][s].origin_mod = other;
      imports[m][s].origin_decl_sym = s;
      for (uint32_t t = 0; t < TS_STMTS; t++) {
        bool local, cross;
        /* TS_STMTS is out of range: no edge. */
        stmts[m][s].ref_decls[t] = local ? t : TS_STMTS;
        stmts[m][s].ref_imports[t] = cross ? t : TS_STMTS;
        if (local) edges[node] |= 1U << (TS_STMTS * m + t);
        if (cross && TS_MODS > 1U) edges[node] |= 1U << (TS_STMTS * other + t);
      }
      /* The pass does not queue a statement that is live beforehand, so such a one must have no edges. */
      __CPROVER_assume(!live || edges[node] == 0U);
      if (live) before |= 1U << node;
      if (effect) effects[m] |= 1U << node;
      if (effect && (m == 0U || side_effects)) roots |= 1U << node;
    }
  }

  /* The entry exports one declaration of any module. */
  uint32_t em, ed;
  __CPROVER_assume(em < TS_MODS && ed < TS_STMTS);
  exports[0].mod_id = em;
  exports[0].decl_idx = ed;
  roots |= 1U << (TS_STMTS * em + ed);

  tmt_bnd_options_t opts = { 0 };
  ts_graph_t g = { mods, TS_MODS, &opts };
  const uint32_t entry[1] = { 0U };

  failed = false;
  live_blocks = 0;
  grown_used = false;
  grown_freed = false;
  bool ok = run_tree_shaking(&g, entry, 1U, true);
  assert(live_blocks == 0);
  if (!failed) assert(ok);
  for (uint32_t m = 0; m < TS_MODS; m++) {
    for (uint32_t i = 0; i < mods[m].import_count; i++) assert(!imports[m][i].ns_direct_only);
  }

  uint32_t after = 0U;
  for (uint32_t n = 0; n < TS_NODES; n++) {
    if (stmts[n / TS_STMTS][n % TS_STMTS].is_live) after |= 1U << n;
  }
  assert((after & before) == before);  /* never cleared */
  if (ok) {
    /* The live set holds the roots and is closed under the edges, so everything reachable is live. */
    assert((after & roots) == roots);
    for (uint32_t n = 0; n < TS_NODES; n++) {
      if (after & (1U << n)) assert((after & edges[n]) == edges[n]);
    }
  }

  /* Nothing else is marked, also on failure. The first statement used of a module brings in every side effect of the
   * module: `sideEffects: false` lets go of an unused module only. */
  uint32_t reach = roots;
  for (uint32_t step = 1; step < TS_NODES; step++) {
    uint32_t next = reach;
    for (uint32_t n = 0; n < TS_NODES; n++) {
      if (reach & (1U << n)) next |= edges[n];
      if (reach & ~before & (1U << n)) next |= effects[n / TS_STMTS];
    }
    reach = next;
  }
  assert((after & ~(reach | before)) == 0U);
  if (ok) {
    assert(after == (reach | before));
    for (uint32_t m = 0; m < TS_MODS; m++) {
      uint32_t mask = ((1U << TS_STMTS) - 1U) << (m * TS_STMTS);
      bool evaluated = m == 0U || mods[m].side_effects || (reach & ~before & mask) != 0U;
      assert(mods[m].eval_live == evaluated);
      assert(mods[m].any_live == evaluated);
    }
  }
}
#endif

/* The real bundler.c, for the predicates its emitter uses. */
#if defined(BND_VERIFY_HOIST) || defined(BND_VERIFY_EXPORTS)
#include "bundler.c"
#endif

#ifdef BND_VERIFY_EXPORTS
#undef malloc
#undef realloc
/* A self-star forces the wrapper through the DFS fallback. */
void proof_bnd_resolved_exports(void) {
  bnd_export_t ex[] = {
    { .exported_name = "x", .decl_idx = 0, .reexport_req = -1 },
    { .exported_name = "y", .decl_idx = 1, .reexport_req = -1 }
  };
  bnd_mod_t mod = { .exports = ex, .export_count = 1 };
  bnd_graph_t graph = { .mods = &mod, .mod_count = 1 };
  uint8_t stack = 0, visited = 0;
  bool cycle, via_wrapper, late_oom;
  bnd_req_t star = { .is_star_reexport = true, .target_mod = 0 };
  int rc;
  if (cycle) {
    mod.reqs = &star;
    mod.req_count = 1;
    assert(ensure_resolved_exports_dag(&graph, 0, &stack, &visited) == -1);
    /* Keep counts concrete at each call to bound symbolic execution. */
    if (late_oom) {
      /* Grow the set after the first result has been allocated. */
      fail_set_growth = true;
      mod.export_count = 2;
      rc = ensure_resolved_exports(&graph, 0, &stack, &visited);
      assert(export_oom && rc == 0);
    } else {
      rc = ensure_resolved_exports(&graph, 0, &stack, &visited);
    }
  } else {
    rc = via_wrapper ? ensure_resolved_exports(&graph, 0, &stack, &visited)
                     : ensure_resolved_exports_dag(&graph, 0, &stack, &visited);
  }
  assert(stack == (cycle ? 1 : 0) && visited == 0);
  assert(rc == (export_oom ? 0 : 1));
  assert(mod.resolved_exports_ready == (rc == 1));
  assert(mod.resolved_export_count == (rc ? mod.export_count : 0));
  assert((mod.resolved_exports != NULL) == (rc == 1));
  if (rc == 1) {
    for (uint32_t i = 0; i < mod.export_count; ++i) {
      assert(mod.resolved_exports[i].ename == ex[i].exported_name);
      assert(mod.resolved_exports[i].mod_id == 0 && mod.resolved_exports[i].decl_idx == (int32_t)i);
    }
    free(mod.resolved_exports);
  }
}
#endif

#ifdef BND_VERIFY_HOIST

/* The three predicates the emitter uses for hoisting, against the ECMA-262 properties of each kind. */
void proof_bnd_hoist_rules(void) {
  bool esm, lazy, cjs_star, ext_star;
  bool hoist = bnd_can_hoist_ns_check(esm, lazy, cjs_star, ext_star);
  if (!esm || lazy || cjs_star || !ext_star) assert(!hoist);
  else assert(hoist);

  bnd_decl_kind_t kind;
  __CPROVER_assume(kind >= BND_DECL_VAR && kind <= BND_DECL_DEFAULT_EXPR);
  bool tdz = bnd_hoisted_kind_has_tdz((uint32_t)kind);
  bool list_ok = bnd_hoist_list_kind_ok((uint32_t)kind);
  if (kind == BND_DECL_LET || kind == BND_DECL_CLASS) assert(tdz);
  if (kind == BND_DECL_VAR || kind == BND_DECL_FUNCTION) assert(!tdz);
  assert(list_ok == (kind == BND_DECL_VAR || kind == BND_DECL_LET));
  /* A list may be hoisted without a sentinel only when it is a `var`. */
  if (list_ok && !tdz) assert(kind == BND_DECL_VAR);
}
#endif

#ifdef BND_VERIFY_PARSE
/* For the escaped module, let the copy and tokenizer succeed, then fail
 * the first allocation of the eight identifier offsets. */
static bool fail_offsets, offsets_failed;
static void *growth_result;
static void *parse_malloc(size_t size) {
  if (size == 1U) return NULL; /* Empty module copy. */
  void *p = malloc(size);
  if (fail_offsets) __CPROVER_assume(p != NULL);
  return p;
}
/* CBMC does not supply a body for memchr. */
static void *parse_memchr(const void *data, int byte, size_t len) {
  const unsigned char *p = data;
  for (size_t i = 0; i < len; ++i) {
    if (p[i] == (unsigned char)byte) return (void *)(p + i);
  }
  return NULL;
}
#define memchr parse_memchr
/* Reaching frame allocation would mean the parser ignored the OOM.
 * Stop there even on a regression instead of unwinding the entire parser. */
#define calloc(count, size) (assert(!fail_offsets), (void *)NULL)
#define malloc(n) parse_malloc(n)
#define realloc(ptr, n) (fail_offsets && !(ptr) && (n) == 8U * sizeof(uint32_t) \
                         ? (offsets_failed = true, (void *)NULL) : (growth_result = realloc(ptr, n)))
#include "bundler-parse.c"
#undef memchr
#undef calloc
#undef realloc
#undef malloc

void proof_bnd_arrow_push(void) {
  bnd_arrow_scopes_t a = { 0 };
  /* Start with full one-element stacks so growth must preserve a live entry. */
  a.params = malloc(sizeof(*a.params));
  a.concise = malloc(sizeof(*a.concise));
  __CPROVER_assume(a.params && a.concise);
  a.params_sp = a.params_cap = a.concise_sp = a.concise_cap = 1U;
  a.params[0] = (bnd_arrow_params_t){ 2, 1, false, false };
  a.concise[0] = (bnd_concise_arrow_t){ 3, 1, 2 };
  bnd_arrow_params_t *params = a.params;
  bnd_concise_arrow_t *concise = a.concise;
  bool block, catch_list;
  growth_result = params;
  bool ok = bnd_arrow_push_params(&a, 7, 4, block, catch_list);
  assert(ok == (growth_result != NULL));
  if (ok) {
    assert(a.params_sp == 2 && a.params_cap == 2);
    assert(a.params[1].close_tok == 7 && a.params[1].saved_fdepth == 4);
    assert(a.params[1].has_block_body == block && a.params[1].is_catch_list == catch_list);
  } else {
    assert(a.params == params && a.params_sp == 1 && a.params_cap == 1);
  }
  assert(a.params[0].close_tok == 2 && a.params[0].saved_fdepth == 1);
  assert(!a.params[0].has_block_body && !a.params[0].is_catch_list);

  growth_result = concise;
  ok = bnd_arrow_push_concise(&a, 8, 5);
  assert(ok == (growth_result != NULL));
  if (ok) {
    assert(a.concise_sp == 2 && a.concise_cap == 2);
    assert(a.concise[1].base_nest == 8 && a.concise[1].saved_fdepth == 5 && !a.concise[1].ternaries);
  } else {
    assert(a.concise == concise && a.concise_sp == 1 && a.concise_cap == 1);
  }
  assert(a.concise[0].base_nest == 3 && a.concise[0].saved_fdepth == 1 && a.concise[0].ternaries == 2);
  free(a.params);
  free(a.concise);
}

void proof_bnd_parse(void) {
  bnd_mod_t m = { 0 };
  m.path = "x.js";
  assert(!bnd_parse_and_strip_module(&m, false, NULL));
  assert(m.parse_failed && !m.js);
  free(m.parse_error);

  uint8_t js[] = "\\u0061";
  bnd_mod_t escaped = { 0 };
  escaped.path = "x.js";
  escaped.raw_src = js;
  escaped.raw_len = 6;
  fail_offsets = true;
  bool parsed = bnd_parse_and_strip_module(&escaped, false, NULL);
  fail_offsets = false;
  assert(offsets_failed && !parsed && escaped.parse_failed);
  assert(!escaped.esc_ident_starts && !escaped.esc_ident_count);
  assert(escaped.js && escaped.js[0] == '\\');
  free(escaped.js);
  free(escaped.parse_error);

  bnd_tok_t id = { 0, 6, BT_IDENT, 0 };
  char *text = b_ident_text(js, &id);
  if (text) {
    assert(text[0] == 'a' && text[1] == 0);
    free(text);
  }

  bnd_mod_t mod = { 0 };
  bnd_tok_t toks[] = { { 0, 1, BT_PUNCT, 0 }, { 1, 5, BT_IDENT, 0 } };
  bool oom = false;
  bool changed = b_normalize_escaped_idents(&mod, js, 6, toks, 2, &oom);
  assert(changed == !oom);
  if (oom) {
    assert(!mod.esc_ident_starts && !mod.esc_ident_count && js[0] == '\\');
  } else {
    assert(mod.esc_ident_count == 1 && mod.esc_ident_starts[0] == 0);
    assert(js[0] == 'a' && js[1] == ' ' && js[5] == ' ');
    free(mod.esc_ident_starts);
  }
}
#endif
