/* Split-chunk evaluation-order planning for `splitting: true` ESM output.
 *
 * Native ESM evaluates modules in DFS post-order of the static import graph. A chunk evaluates all of its
 * imports first and then all of its module bodies, so a chunk partition can reorder side effects. Instead of
 * pattern-matching individual graph shapes, this file:
 *   1. computes each chunk's ordered import list (shared with the emitter, so the model is what gets emitted),
 *   2. simulates the chunk-level evaluation from every root and compares it with the module-level order,
 *   3. splits the offending chunk at the first divergence and repeats until every root matches.
 * CommonJS wrappers that are used across chunks (or must run at an exact import position) are moved into
 * definition-only chunks, and position-sensitive executions go through tiny stub chunks, so importing a
 * wrapper definition never executes anything early. */
#ifndef TMT_BUNDLER_SPLIT_ORDER_H
#define TMT_BUNDLER_SPLIT_ORDER_H

#include "bundler-internal.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  uint32_t *mods;
  uint32_t mod_count;
  uint32_t mod_cap;
  int32_t entry_mod; /* >=0 if static or dynamic entry */
  bool is_entry;
  bool is_dynamic;
  uint32_t stub_cjs_mod_plus1; /* >0 if this chunk is an eager-CJS stub for module (val - 1) */
  char *file_name;
} bnd_chunk_plan_t;

/* One ordered import of a chunk: 0 = another chunk, 1 = external import statement, 2 = external re-export request */
typedef struct {
  uint8_t kind;
  uint32_t id;  /* kind 0: chunk index; kind 1/2: owning module */
  uint32_t idx; /* kind 1: statement index; kind 2: request index */
  uint32_t req; /* kind 1/2: request index */
} bnd_split_imp_t;

typedef struct {
  bnd_split_imp_t *items;
  uint32_t len;
  uint32_t cap;
} bnd_split_imp_list_t;

typedef struct {
  uint32_t *m_stamp; /* per module */
  uint32_t *c_stamp; /* per chunk */
  uint32_t *dfs_m;
  uint32_t *dfs_r;
  uint32_t stamp;
  uint32_t chunk_cap;
} bnd_split_scratch_t;

static inline void bnd_split_scratch_free(bnd_split_scratch_t *sc) {
  free(sc->m_stamp); free(sc->c_stamp); free(sc->dfs_m); free(sc->dfs_r);
  memset(sc, 0, sizeof(*sc));
}

static inline bool bnd_split_scratch_init(bnd_split_scratch_t *sc, uint32_t mod_count, uint32_t chunk_cap) {
  memset(sc, 0, sizeof(*sc));
  sc->m_stamp = (uint32_t *)calloc((size_t)mod_count + 1U, sizeof(uint32_t));
  sc->c_stamp = (uint32_t *)calloc((size_t)chunk_cap + 1U, sizeof(uint32_t));
  sc->dfs_m = (uint32_t *)malloc(((size_t)mod_count + 1U) * sizeof(uint32_t));
  sc->dfs_r = (uint32_t *)malloc(((size_t)mod_count + 1U) * sizeof(uint32_t));
  sc->chunk_cap = chunk_cap;
  if (!sc->m_stamp || !sc->c_stamp || !sc->dfs_m || !sc->dfs_r) { bnd_split_scratch_free(sc); return false; }
  return true;
}

static inline bool bnd_split_is_static_req(const bnd_req_t *rq)
  _ensures(return == (rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT))
{
  return rq->kind == BND_REQ_IMPORT || rq->kind == BND_REQ_REEXPORT;
}

static inline int32_t bnd_split_find_ext_import_stmt(_array const bnd_stmt_t *stmts, uint32_t stmt_count, uint32_t req_start)
  _requires(stmts._length == stmt_count && stmt_count <= 0x7FFFFFFFU)
  _ensures(return >= -1 && return < (int32_t)stmt_count)
  _ensures(return >= 0 ==> (stmts[return].start == req_start && stmts[return].is_live &&
                            stmts[return].kind == BND_STMT_IMPORT && stmts[return].is_external_import))
{
  /* Statements are stored in source order: binary search for the one starting at the request */
  uint32_t lo = 0, hi = stmt_count;
  while (lo < hi)
    _invariant(_live(lo) && _live(hi) && lo <= hi && hi <= stmt_count && stmts._length == stmt_count)
    _decreases(hi - lo)
  {
    uint32_t mid = lo + (hi - lo) / 2U;
    if (stmts[mid].start < req_start) lo = mid + 1U;
    else hi = mid;
  }
  if (lo < stmt_count && stmts[lo].start == req_start && stmts[lo].is_live &&
      stmts[lo].kind == BND_STMT_IMPORT && stmts[lo].is_external_import) return (int32_t)lo;
  return -1;
}

/* Live external `import` statement that the emitter hoists for request `ri` of module `m`, or -1. */
static inline int32_t bnd_split_ext_import_stmt(const bnd_mod_t *m, uint32_t ri) {
  return bnd_split_find_ext_import_stmt(m->stmts, m->stmt_count, m->reqs[ri].start);
}

/* An ESM `import` of a CommonJS module normally runs the wrapper at the start of the importer's body, which is
 * only the native position when no ESM/external import follows it in the same module. Otherwise the wrapper has
 * to run at the import position through a stub chunk. */
static inline bool bnd_cjs_import_needs_stub(const bnd_graph_t *g, const bnd_mod_t *m, uint32_t ri) {
  const bnd_req_t *rq = &m->reqs[ri];
  if (!bnd_split_is_static_req(rq) || rq->target_mod < 0 || !g->mods[rq->target_mod].is_cjs) return false;
  for (uint32_t k = ri + 1U; k < m->req_count; k++) {
    const bnd_req_t *nx = &m->reqs[k];
    if (!bnd_split_is_static_req(nx)) continue;
    if (nx->is_external) return true;
    if (nx->target_mod >= 0 && !g->mods[nx->target_mod].is_cjs) return true;
  }
  if (rq->kind == BND_REQ_IMPORT) {
    for (uint32_t p = 0U; p < ri; p++) {
      const bnd_req_t *pr = &m->reqs[p];
      if (pr->kind == BND_REQ_IMPORT && !pr->is_external && pr->target_mod == rq->target_mod) {
        for (uint32_t k = p + 1U; k < m->req_count; k++) {
          const bnd_req_t *nx = &m->reqs[k];
          if (!bnd_split_is_static_req(nx)) continue;
          if (nx->is_external) return true;
          if (nx->target_mod >= 0 && !g->mods[nx->target_mod].is_cjs) return true;
        }
        break;
      }
    }
  }
  return false;
}

static inline uint32_t bnd_split_imp_next_cap(uint32_t cap)
  _requires(cap <= 0x40000000U)
  _ensures(return >= 8U && return > cap)
{
  if (cap < 4U) return 8U;
  return cap * 2U;
}

static inline bool bnd_split_imp_push(bnd_split_imp_list_t *l, uint8_t kind, uint32_t id, uint32_t idx, uint32_t req) {
  if (l->len >= l->cap) {
    if (l->cap > 0x40000000U) return false;
    uint32_t nc = bnd_split_imp_next_cap(l->cap);
    bnd_split_imp_t *na = (bnd_split_imp_t *)realloc(l->items, (size_t)nc * sizeof(bnd_split_imp_t));
    if (!na) return false;
    l->items = na;
    l->cap = nc;
  }
  l->items[l->len++] = (bnd_split_imp_t){ kind, id, idx, req };
  return true;
}

/* Cross-chunk + external static imports of chunk `ci` in exact DFS pre-order from the chunk head.
 * Modules without a chunk (tree-shaken away) are transparent: their static imports are followed in place, so a
 * dead re-export barrel never moves its live dependencies behind later imports.
 * After the call, `sc->m_stamp[m] == sc->stamp` marks visited modules and `sc->c_stamp[c] == sc->stamp` marks
 * chunks already listed (including `ci` itself). */
static inline bool bnd_split_collect_imports(const bnd_graph_t *g, const bnd_chunk_plan_t *cplans,
                                             const int32_t *mod_to_chunk, const int32_t *stub_of_mod,
                                             uint32_t ci, bool hoist_ext, bnd_split_scratch_t *sc,
                                             bnd_split_imp_list_t *out) {
  const bnd_chunk_plan_t *cp = &cplans[ci];
  out->len = 0;
  uint32_t stamp = ++sc->stamp;
  sc->c_stamp[ci] = stamp;
  if (cp->stub_cjs_mod_plus1 != 0U) return true;
  uint32_t start_count = (cp->entry_mod >= 0) ? 1U : cp->mod_count;
  for (uint32_t si = 0; si < start_count; si++) {
    uint32_t sm = (cp->entry_mod >= 0) ? (uint32_t)cp->entry_mod : cp->mods[cp->mod_count - 1U - si];
    if (sc->m_stamp[sm] == stamp) continue;
    uint32_t sp = 0;
    sc->m_stamp[sm] = stamp;
    sc->dfs_m[sp] = sm;
    sc->dfs_r[sp] = 0U;
    sp++;
    while (sp > 0U) {
      uint32_t cur = sc->dfs_m[sp - 1U];
      uint32_t rpos = sc->dfs_r[sp - 1U];
      const bnd_mod_t *cm = &g->mods[cur];
      if (rpos >= cm->req_count) { sp--; continue; }
      sc->dfs_r[sp - 1U] = rpos + 1U;
      const bnd_req_t *rq = &cm->reqs[rpos];
      bool cur_in_chunk = mod_to_chunk[cur] == (int32_t)ci;
      if (hoist_ext && rq->kind == BND_REQ_IMPORT && rq->is_external) {
        int32_t s = cur_in_chunk ? bnd_split_ext_import_stmt(cm, rpos) : -1;
        if (s >= 0 && !bnd_split_imp_push(out, 1U, cur, (uint32_t)s, rpos)) return false;
        continue;
      }
      if (hoist_ext && rq->kind == BND_REQ_REEXPORT && rq->is_external && rq->specifier) {
        if (cur_in_chunk && !bnd_split_imp_push(out, 2U, cur, rpos, rpos)) return false;
        continue;
      }
      if (!bnd_split_is_static_req(rq) || rq->target_mod < 0) continue;
      uint32_t tm = (uint32_t)rq->target_mod;
      int32_t tc = mod_to_chunk[tm];
      if (tc == (int32_t)ci || tc < 0) {
        if (sc->m_stamp[tm] != stamp) {
          sc->m_stamp[tm] = stamp;
          sc->dfs_m[sp] = tm;
          sc->dfs_r[sp] = 0U;
          sp++;
        }
        continue;
      }
      /* Run a position-sensitive CommonJS import through its stub chunk at this exact source position */
      if (cur_in_chunk && stub_of_mod && stub_of_mod[tm] >= 0 && bnd_cjs_import_needs_stub(g, cm, rpos)) {
        uint32_t stub_ci = (uint32_t)stub_of_mod[tm];
        if (sc->c_stamp[stub_ci] != stamp) {
          sc->c_stamp[stub_ci] = stamp;
          if (!bnd_split_imp_push(out, 0U, stub_ci, 0U, 0U)) return false;
        }
      }
      if (sc->c_stamp[tc] != stamp) {
        sc->c_stamp[tc] = stamp;
        if (!bnd_split_imp_push(out, 0U, (uint32_t)tc, 0U, 0U)) return false;
      }
    }
  }
  return true;
}

/* -------------------------------------------------------------------------
 * Evaluation-order model
 * ------------------------------------------------------------------------- */

/* Upper bound for module / request / chunk counts handled by the planner (keeps 32-bit size arithmetic exact) */
#define BND_SPLIT_MAX_ITEMS 0x0FFFFFFFU

static inline uint32_t bnd_split_evt_cap(uint32_t mod_count, uint32_t total_reqs)
  _requires(mod_count <= BND_SPLIT_MAX_ITEMS && total_reqs <= BND_SPLIT_MAX_ITEMS)
  _ensures(return == mod_count * 2U + total_reqs + 8U && return >= 8U)
{
  return mod_count * 2U + total_reqs + 8U;
}

static inline uint32_t bnd_split_chunk_cap(uint32_t cplan_count, uint32_t mod_count)
  _requires(cplan_count <= BND_SPLIT_MAX_ITEMS && mod_count <= BND_SPLIT_MAX_ITEMS)
  _ensures(return == cplan_count + 2U * mod_count + 4U && return >= 4U)
{
  return cplan_count + 2U * mod_count + 4U;
}

#define BND_EVT_BODY 0ULL
#define BND_EVT_CJS (1ULL << 62)
#define BND_EVT_EXT (2ULL << 62)
#define BND_EVT_KIND(e) ((e) & (3ULL << 62))
#define BND_EVT_ID(e) ((uint32_t)((e) & 0xFFFFFFFFULL))

typedef struct {
  const bnd_graph_t *g;
  bnd_chunk_plan_t *cplans;
  uint32_t cplan_count;
  uint32_t chunk_cap;
  int32_t *mod_to_chunk;
  int32_t *stub_of_mod;
  uint32_t *req_base;      /* per module: offset of its requests in `req_ext_id` */
  uint32_t *req_ext_id;    /* per request: dense id of the external specifier (or UINT32_MAX) */
  uint32_t ext_count;
  bnd_split_imp_list_t *lists; /* per chunk, `chunk_cap` entries */
  bnd_split_scratch_t sc;
  uint32_t *ext_stamp;     /* per external id */
  uint32_t *cjs_stamp;     /* per module */
  uint32_t *vis_stamp;     /* per module (native DFS) */
  uint32_t *cvis_stamp;    /* per chunk (chunk DFS) */
  uint32_t *cvis_evt;      /* per chunk: number of chunk events emitted before the chunk was first visited */
  uint32_t *frame_ci;
  uint32_t *frame_pos;
  uint64_t *nat;
  uint64_t *chk;
  uint32_t *chk_ci;        /* per chunk event: the chunk whose evaluation produced it */
  uint8_t *nat_brk;        /* per native event: CommonJS call that runs at its import position (through a stub) */
  uint32_t *run_of;        /* per module: index of its native run inside its chunk (bnd_split_runs) */
  uint32_t *run_cnt;       /* per chunk: last run index seen (bnd_split_runs) */
  uint32_t evt_cap;
  uint32_t stamp;
  uint8_t *flag;           /* per module scratch */
} bnd_split_model_t;

static inline void bnd_split_model_free(bnd_split_model_t *md) {
  if (md->lists) {
    for (uint32_t i = 0; i < md->chunk_cap; i++) free(md->lists[i].items);
  }
  free(md->lists); free(md->req_base); free(md->req_ext_id); free(md->ext_stamp); free(md->cjs_stamp);
  free(md->vis_stamp); free(md->cvis_stamp); free(md->cvis_evt); free(md->frame_ci); free(md->frame_pos);
  free(md->nat); free(md->chk); free(md->chk_ci); free(md->flag);
  free(md->nat_brk); free(md->run_of); free(md->run_cnt);
  bnd_split_scratch_free(&md->sc);
}

static inline bool bnd_split_model_init(bnd_split_model_t *md, const bnd_graph_t *g, uint32_t chunk_cap) {
  uint32_t n = g->mod_count;
  md->g = g;
  md->chunk_cap = chunk_cap;
  md->req_base = (uint32_t *)malloc(((size_t)n + 1U) * sizeof(uint32_t));
  if (!md->req_base) return false;
  uint32_t total = 0;
  for (uint32_t m = 0; m < n; m++) {
    md->req_base[m] = total;
    /* Keep every size computed below (`total * 2`, `n * 2 + total`) far from wrapping */
    if (g->mods[m].req_count > BND_SPLIT_MAX_ITEMS - total) return false;
    total += g->mods[m].req_count;
  }
  md->req_base[n] = total;
  md->req_ext_id = (uint32_t *)malloc(((size_t)total + 1U) * sizeof(uint32_t));
  /* Dense ids for external specifiers (same specifier text == same external module instance) */
  uint32_t tcap = 16U;
  while (tcap < total * 2U + 2U) tcap *= 2U;
  uint64_t *keys = (uint64_t *)calloc(tcap, sizeof(uint64_t));
  uint32_t *vals = (uint32_t *)malloc((size_t)tcap * sizeof(uint32_t));
  if (!md->req_ext_id || !keys || !vals) { free(keys); free(vals); return false; }
  for (uint32_t m = 0; m < n; m++) {
    const bnd_mod_t *mm = &g->mods[m];
    for (uint32_t r = 0; r < mm->req_count; r++) {
      const bnd_req_t *rq = &mm->reqs[r];
      uint32_t id = UINT32_MAX;
      if (rq->is_external && rq->specifier && bnd_split_is_static_req(rq)) {
        uint64_t h = bnd_fnv1a_cstr(rq->specifier);
        if (!h) h = 1ULL;
        uint32_t idx = (uint32_t)h & (tcap - 1U);
        while (keys[idx] && keys[idx] != h) idx = (idx + 1U) & (tcap - 1U);
        if (!keys[idx]) { keys[idx] = h; vals[idx] = md->ext_count++; }
        id = vals[idx];
      }
      md->req_ext_id[md->req_base[m] + r] = id;
    }
  }
  free(keys);
  free(vals);
  md->evt_cap = bnd_split_evt_cap(n, total);
  md->lists = (bnd_split_imp_list_t *)calloc((size_t)chunk_cap + 1U, sizeof(bnd_split_imp_list_t));
  md->ext_stamp = (uint32_t *)calloc((size_t)md->ext_count + 1U, sizeof(uint32_t));
  md->cjs_stamp = (uint32_t *)calloc((size_t)n + 1U, sizeof(uint32_t));
  md->vis_stamp = (uint32_t *)calloc((size_t)n + 1U, sizeof(uint32_t));
  md->cvis_stamp = (uint32_t *)calloc((size_t)chunk_cap + 1U, sizeof(uint32_t));
  md->cvis_evt = (uint32_t *)calloc((size_t)chunk_cap + 1U, sizeof(uint32_t));
  md->frame_ci = (uint32_t *)malloc(((size_t)chunk_cap + 1U) * sizeof(uint32_t));
  md->frame_pos = (uint32_t *)malloc(((size_t)chunk_cap + 1U) * sizeof(uint32_t));
  md->nat = (uint64_t *)malloc((size_t)md->evt_cap * sizeof(uint64_t));
  md->chk = (uint64_t *)malloc((size_t)md->evt_cap * sizeof(uint64_t));
  md->chk_ci = (uint32_t *)malloc((size_t)md->evt_cap * sizeof(uint32_t));
  md->flag = (uint8_t *)calloc((size_t)n + 1U, 1U);
  md->nat_brk = (uint8_t *)calloc((size_t)md->evt_cap, 1U);
  md->run_of = (uint32_t *)calloc((size_t)n + 1U, sizeof(uint32_t));
  md->run_cnt = (uint32_t *)calloc((size_t)chunk_cap + 1U, sizeof(uint32_t));
  if (!md->nat_brk || !md->run_of || !md->run_cnt) return false;
  if (!md->lists || !md->ext_stamp || !md->cjs_stamp || !md->vis_stamp || !md->cvis_stamp || !md->cvis_evt ||
      !md->frame_ci || !md->frame_pos || !md->nat || !md->chk || !md->chk_ci || !md->flag) return false;
  return bnd_split_scratch_init(&md->sc, n, chunk_cap);
}

static inline void bnd_split_evt_ext(bnd_split_model_t *md, uint64_t *evts, uint32_t *len, uint32_t ext_id) {
  if (ext_id == UINT32_MAX || md->ext_stamp[ext_id] == md->stamp) return;
  md->ext_stamp[ext_id] = md->stamp;
  if (*len < md->evt_cap) evts[(*len)++] = BND_EVT_EXT | ext_id;
}

static inline void bnd_split_evt_cjs(bnd_split_model_t *md, uint64_t *evts, uint32_t *len, uint32_t mid) {
  if (md->cjs_stamp[mid] == md->stamp) return;
  md->cjs_stamp[mid] = md->stamp;
  if (*len < md->evt_cap) evts[(*len)++] = BND_EVT_CJS | mid;
}

/* Module-level (native ESM) evaluation order from `root`. */
static inline uint32_t bnd_split_native_order(bnd_split_model_t *md, uint32_t root) {
  const bnd_graph_t *g = md->g;
  uint32_t len = 0;
  uint32_t stamp = ++md->stamp;
  if (g->mods[root].is_cjs) {
    bnd_split_evt_cjs(md, md->nat, &len, root);
    return len;
  }
  uint32_t sp = 0;
  md->vis_stamp[root] = stamp;
  md->sc.dfs_m[sp] = root;
  md->sc.dfs_r[sp] = 0U;
  sp++;
  while (sp > 0U) {
    uint32_t cur = md->sc.dfs_m[sp - 1U];
    uint32_t rpos = md->sc.dfs_r[sp - 1U];
    const bnd_mod_t *cm = &g->mods[cur];
    bool cur_live = md->mod_to_chunk[cur] >= 0;
    if (rpos >= cm->req_count) {
      if (cur_live && len < md->evt_cap) md->nat[len++] = BND_EVT_BODY | cur;
      sp--;
      continue;
    }
    md->sc.dfs_r[sp - 1U] = rpos + 1U;
    const bnd_req_t *rq = &cm->reqs[rpos];
    if (!bnd_split_is_static_req(rq)) continue;
    if (rq->is_external) {
      if (!cur_live) continue;
      if (rq->kind == BND_REQ_IMPORT ? bnd_split_ext_import_stmt(cm, rpos) >= 0 : rq->specifier != NULL) {
        bnd_split_evt_ext(md, md->nat, &len, md->req_ext_id[md->req_base[cur] + rpos]);
      }
      continue;
    }
    if (rq->target_mod < 0) continue;
    uint32_t tm = (uint32_t)rq->target_mod;
    if (g->mods[tm].is_cjs) {
      if (cur_live && md->mod_to_chunk[tm] >= 0) {
        uint32_t before = len;
        bnd_split_evt_cjs(md, md->nat, &len, tm);
        if (len > before) md->nat_brk[before] = bnd_cjs_import_needs_stub(g, cm, rpos) ? 1U : 0U;
      }
      continue;
    }
    if (md->vis_stamp[tm] != stamp) {
      md->vis_stamp[tm] = stamp;
      md->sc.dfs_m[sp] = tm;
      md->sc.dfs_r[sp] = 0U;
      sp++;
    }
  }
  return len;
}

/* Chunk-level evaluation order from chunk `rc`, exactly as the emitted chunks import each other.
 * Must be called right after `bnd_split_native_order` for the same root (shares the stamp epoch boundary). */
static inline uint32_t bnd_split_chunk_order(bnd_split_model_t *md, uint32_t rc) {
  const bnd_graph_t *g = md->g;
  uint32_t len = 0;
  uint32_t stamp = ++md->stamp;
  uint32_t fp = 0;
  md->cvis_stamp[rc] = stamp;
  md->cvis_evt[rc] = 0U;
  md->frame_ci[fp] = rc;
  md->frame_pos[fp] = 0U;
  fp++;
  while (fp > 0U) {
    uint32_t ci = md->frame_ci[fp - 1U];
    const bnd_split_imp_list_t *l = &md->lists[ci];
    uint32_t pos = md->frame_pos[fp - 1U];
    if (pos < l->len) {
      md->frame_pos[fp - 1U] = pos + 1U;
      const bnd_split_imp_t *it = &l->items[pos];
      if (it->kind != 0U) {
        uint32_t before = len;
        bnd_split_evt_ext(md, md->chk, &len, md->req_ext_id[md->req_base[it->id] + it->req]);
        if (len > before) md->chk_ci[before] = ci;
        continue;
      }
      const bnd_chunk_plan_t *ocp = &md->cplans[it->id];
      if (ocp->stub_cjs_mod_plus1 != 0U) {
        uint32_t before = len;
        bnd_split_evt_cjs(md, md->chk, &len, ocp->stub_cjs_mod_plus1 - 1U);
        if (len > before) md->chk_ci[before] = ci;
        continue;
      }
      if (md->cvis_stamp[it->id] != stamp) {
        md->cvis_stamp[it->id] = stamp;
        md->cvis_evt[it->id] = len;
        md->frame_ci[fp] = it->id;
        md->frame_pos[fp] = 0U;
        fp++;
      }
      continue;
    }
    const bnd_chunk_plan_t *cp = &md->cplans[ci];
    if (cp->entry_mod >= 0 && g->mods[cp->entry_mod].is_cjs && md->mod_to_chunk[cp->entry_mod] != (int32_t)ci &&
        (cp->is_entry || cp->is_dynamic)) {
      /* CommonJS entry facade: the wrapper lives in a definition chunk and is run here */
      uint32_t before = len;
      bnd_split_evt_cjs(md, md->chk, &len, (uint32_t)cp->entry_mod);
      if (len > before) md->chk_ci[before] = ci;
    }
    for (uint32_t i = 0; i < cp->mod_count; i++) {
      uint32_t mid = cp->mods[i];
      const bnd_mod_t *m = &g->mods[mid];
      if (m->is_cjs) {
        if (cp->entry_mod == (int32_t)mid && (cp->is_entry || cp->is_dynamic)) {
          uint32_t before = len;
          bnd_split_evt_cjs(md, md->chk, &len, mid);
          if (len > before) md->chk_ci[before] = ci;
        }
        continue;
      }
      for (uint32_t r = 0; r < m->req_count; r++) {
        const bnd_req_t *rq = &m->reqs[r];
        if (bnd_split_is_static_req(rq) && rq->target_mod >= 0 && g->mods[rq->target_mod].is_cjs &&
            md->mod_to_chunk[rq->target_mod] >= 0) {
          uint32_t before = len;
          bnd_split_evt_cjs(md, md->chk, &len, (uint32_t)rq->target_mod);
          if (len > before) md->chk_ci[before] = ci;
        }
      }
      if (len < md->evt_cap) { md->chk_ci[len] = ci; md->chk[len++] = BND_EVT_BODY | mid; }
    }
    fp--;
  }
  return len;
}

/* -------------------------------------------------------------------------
 * Chunk surgery
 * ------------------------------------------------------------------------- */

/* Append an empty non-entry chunk named after `name_mod` (unique among existing chunk names). */
static inline int32_t bnd_split_new_chunk(bnd_split_model_t *md, uint32_t name_mod, const char *suffix) {
  if (md->cplan_count >= md->chunk_cap) return -1;
  uint32_t ci = md->cplan_count;
  bnd_chunk_plan_t *cp = &md->cplans[ci];
  memset(cp, 0, sizeof(*cp));
  cp->entry_mod = -1;
  char name[96];
  uint64_t h = bnd_fnv1a_cstr(md->g->mods[name_mod].path);
  uint32_t h32 = (uint32_t)(h ^ (h >> 32));
  snprintf(name, sizeof(name), "chunk-%08x%s.js", h32, suffix);
  uint32_t seq = 2U;
  for (;;) {
    bool clash = false;
    for (uint32_t k = 0; k < ci; k++) {
      if (md->cplans[k].file_name && strcmp(md->cplans[k].file_name, name) == 0) { clash = true; break; }
    }
    if (!clash) break;
    snprintf(name, sizeof(name), "chunk-%08x%s-%u.js", h32, suffix, seq++);
  }
  cp->file_name = bnd_strdup(name);
  if (!cp->file_name) return -1;
  md->cplan_count = ci + 1U;
  return (int32_t)ci;
}

/* Move every module of chunk `src` whose `md->flag[m] == want` into a new chunk, keeping relative order.
 * Returns the new chunk index, or -1 on allocation failure / exhausted chunk capacity. Clears `md->flag`. */
static inline int32_t bnd_split_move_flagged(bnd_split_model_t *md, uint32_t src, uint8_t want, const char *suffix) {
  bnd_chunk_plan_t *sp = &md->cplans[src];
  uint32_t moved = 0, first = 0;
  for (uint32_t k = 0; k < sp->mod_count; k++) {
    if (md->flag[sp->mods[k]] == want) { if (!moved) first = sp->mods[k]; moved++; }
  }
  int32_t dst = -1;
  /* A CommonJS entry chunk may hand over all of its modules: it stays behind as a facade that imports the
   * wrapper and runs it. */
  bool facade = want == 1U && sp->entry_mod >= 0 && md->g->mods[sp->entry_mod].is_cjs && md->flag[sp->entry_mod] == 1U;
  if (moved > 0U && (moved < sp->mod_count || facade)) dst = bnd_split_new_chunk(md, first, suffix);
  if (dst >= 0) {
    bnd_chunk_plan_t *dp = &md->cplans[dst];
    sp = &md->cplans[src];
    dp->mods = (uint32_t *)malloc((size_t)moved * sizeof(uint32_t));
    if (!dp->mods) {
      free(dp->file_name);
      dp->file_name = NULL;
      md->cplan_count--;
      dst = -1;
    } else {
      dp->mod_cap = moved;
      uint32_t w = 0;
      for (uint32_t k = 0; k < sp->mod_count; k++) {
        uint32_t mid = sp->mods[k];
        if (md->flag[mid] == want) {
          dp->mods[dp->mod_count++] = mid;
          md->mod_to_chunk[mid] = dst;
        } else {
          sp->mods[w++] = mid;
        }
      }
      sp->mod_count = w;
    }
  }
  sp = &md->cplans[src];
  for (uint32_t k = 0; k < sp->mod_count; k++) md->flag[sp->mods[k]] = 0U;
  if (dst >= 0) {
    for (uint32_t k = 0; k < md->cplans[dst].mod_count; k++) md->flag[md->cplans[dst].mods[k]] = 0U;
  }
  return dst;
}

static inline uint32_t bnd_split_esm_count(const bnd_split_model_t *md, uint32_t ci) {
  uint32_t n = 0;
  for (uint32_t k = 0; k < md->cplans[ci].mod_count; k++) {
    if (!md->g->mods[md->cplans[ci].mods[k]].is_cjs) n++;
  }
  return n;
}

/* Split the chunk responsible for the first divergence between native order `nat` and chunk order `chk`.
 * Returns 1 when a chunk was split, 0 when the divergence cannot be repaired by splitting, -1 on failure. */
static inline int bnd_split_repair(bnd_split_model_t *md, uint32_t nat_len, uint32_t chk_len, uint32_t at) {
  /* A CommonJS call made at the start of an importer's body belongs to that body, and an external import that
   * should run now belongs to the next module whose body follows it: look through both to find the module whose
   * chunk hoisted something over it. On the chunk side only look through leading calls. */
  uint32_t a_at = at, b_at = at;
  while (a_at + 1U < nat_len && BND_EVT_KIND(md->nat[a_at]) != BND_EVT_BODY) a_at++;
  while (b_at + 1U < chk_len && BND_EVT_KIND(md->chk[b_at]) == BND_EVT_CJS) b_at++;
  uint64_t a = md->nat[a_at], b = md->chk[b_at];
  /* 1. The module that should run now sits in a chunk that is already being evaluated (its imports were hoisted
   *    over it, or a later sibling ran first): move the native run starting at it into its own chunk. */
  if (BND_EVT_KIND(a) == BND_EVT_BODY) {
    uint32_t am = BND_EVT_ID(a);
    int32_t ca = md->mod_to_chunk[am];
    if (ca >= 0 && md->cvis_stamp[ca] == md->stamp && md->cvis_evt[ca] <= at) {
      uint32_t run = 0;
      bool run_has_entry = false;
      for (uint32_t j = a_at; j < nat_len; j++) {
        uint64_t e = md->nat[j];
        if (e == b || e == md->chk[at]) break; /* already ran on the chunk side: the run ends here */
        if (BND_EVT_KIND(e) == BND_EVT_CJS) continue;
        if ( BND_EVT_KIND(e) != BND_EVT_BODY || md->mod_to_chunk[BND_EVT_ID(e)] != ca) break;
        md->flag[BND_EVT_ID(e)] = 1U;
        if ((int32_t)BND_EVT_ID(e) == md->cplans[ca].entry_mod) run_has_entry = true;
        run++;
      }
      if (run > 0U && run < bnd_split_esm_count(md, (uint32_t)ca)) {
        int32_t dst = bnd_split_move_flagged(md, (uint32_t)ca, run_has_entry ? 0U : 1U, "");
        return dst >= 0 ? 1 : -1;
      }
      for (uint32_t k = 0; k < md->cplans[ca].mod_count; k++) md->flag[md->cplans[ca].mods[k]] = 0U;
    }
  }
  /* 2. The module that ran too early is dragged along by its chunk: cut the chunk in front of it. */
  if (BND_EVT_KIND(b) == BND_EVT_BODY) {
    uint32_t bm = BND_EVT_ID(b);
    int32_t cb = md->mod_to_chunk[bm];
    if (cb >= 0 && bnd_split_esm_count(md, (uint32_t)cb) > 1U) {
      const bnd_chunk_plan_t *cp = &md->cplans[cb];
      bool seen_b = false, esm_before = false, has_entry = false;
      for (uint32_t k = 0; k < cp->mod_count; k++) {
        uint32_t mid = cp->mods[k];
        if (mid == bm) seen_b = true;
        else if (!seen_b && !md->g->mods[mid].is_cjs) esm_before = true;
      }
      seen_b = false;
      for (uint32_t k = 0; k < cp->mod_count; k++) {
        uint32_t mid = cp->mods[k];
        if (mid == bm) seen_b = true;
        bool take = esm_before ? seen_b : (mid == bm);
        md->flag[mid] = take ? 1U : 0U;
        if (take && (int32_t)mid == cp->entry_mod) has_entry = true;
      }
      int32_t dst = bnd_split_move_flagged(md, (uint32_t)cb, has_entry ? 0U : 1U, "");
      return dst >= 0 ? 1 : -1;
    }
  }
  /* 3. Neither side is a splittable body: the chunk that produced the early event has more than one way in
   *    (e.g. a cycle entered from two roots). Peel off its module that natively runs first. */
  uint32_t fc = md->chk_ci[at];
  if (bnd_split_esm_count(md, fc) > 1U) {
    for (uint32_t j = at; j < nat_len; j++) {
      uint64_t e = md->nat[j];
      if (BND_EVT_KIND(e) != BND_EVT_BODY || md->mod_to_chunk[BND_EVT_ID(e)] != (int32_t)fc) continue;
      bool is_entry = (int32_t)BND_EVT_ID(e) == md->cplans[fc].entry_mod;
      md->flag[BND_EVT_ID(e)] = 1U;
      int32_t dst = bnd_split_move_flagged(md, fc, is_entry ? 0U : 1U, "");
      return dst >= 0 ? 1 : -1;
    }
  }
  /* 4. Last resort: give one of the modules involved a chunk of its own (the module that should run now, else
   *    the one that ran early). Single-module chunks import each other exactly like the modules do, so each
   *    such split moves the plan toward native order and the number of chunks bounds the number of splits. */
  for (uint32_t side = 0; side < 2U; side++) {
    uint64_t e = side == 0U ? a : b;
    if (BND_EVT_KIND(e) != BND_EVT_BODY) continue;
    uint32_t xm = BND_EVT_ID(e);
    int32_t xc = md->mod_to_chunk[xm];
    if (xc < 0 || bnd_split_esm_count(md, (uint32_t)xc) < 2U) continue;
    bool is_entry = (int32_t)xm == md->cplans[xc].entry_mod;
    for (uint32_t k = 0; k < md->cplans[xc].mod_count; k++) {
      uint32_t mid = md->cplans[xc].mods[k];
      /* keep CommonJS wrappers with the modules that stay behind */
      md->flag[mid] = (mid == xm || (is_entry && md->g->mods[mid].is_cjs)) ? 1U : 0U;
    }
    int32_t dst = bnd_split_move_flagged(md, (uint32_t)xc, is_entry ? 0U : 1U, "");
    return dst >= 0 ? 1 : -1;
  }
  /*    Both are alone in their chunks: the order is broken by a chunk further up that hoists its imports over
   *    its bodies (e.g. a shared chunk inside a cycle through several entries). Peel the next module to run
   *    natively out of such a chunk, preferring chunks already being evaluated at the divergence. */
  for (uint32_t pass = 0; pass < 2U; pass++) {
    for (uint32_t j = at; j < nat_len; j++) {
      uint64_t e = md->nat[j];
      if (BND_EVT_KIND(e) != BND_EVT_BODY) continue;
      uint32_t xm = BND_EVT_ID(e);
      int32_t xc = md->mod_to_chunk[xm];
      if (xc < 0 || bnd_split_esm_count(md, (uint32_t)xc) < 2U) continue;
      if (pass == 0U && !(md->cvis_stamp[xc] == md->stamp && md->cvis_evt[xc] <= at)) continue;
      bool is_entry = (int32_t)xm == md->cplans[xc].entry_mod;
      for (uint32_t k = 0; k < md->cplans[xc].mod_count; k++) {
        uint32_t mid = md->cplans[xc].mods[k];
        md->flag[mid] = (mid == xm || (is_entry && md->g->mods[mid].is_cjs)) ? 1U : 0U;
      }
      int32_t dst = bnd_split_move_flagged(md, (uint32_t)xc, is_entry ? 0U : 1U, "");
      return dst >= 0 ? 1 : -1;
    }
  }
  return 0;
}

/* The bodies of one chunk always run back to back. Modules of a chunk that natively run with something in
 * between (the body of another chunk, an external module, a CommonJS call made at its import position) can
 * therefore never share it: split every chunk into its native runs as seen from `root`. This settles in one
 * pass what bnd_split_repair would otherwise find one divergence at a time.
 * Returns 1 when a chunk was split, 0 when nothing changed, -1 on failure. */
static inline int bnd_split_runs(bnd_split_model_t *md, uint32_t root) {
  uint32_t nat_len = bnd_split_native_order(md, root);
  uint32_t stamp = ++md->sc.stamp;
  int32_t prev = -1;
  bool any = false;
  for (uint32_t j = 0; j < nat_len; j++) {
    uint64_t e = md->nat[j];
    if (BND_EVT_KIND(e) == BND_EVT_EXT) { prev = -1; continue; }
    if (BND_EVT_KIND(e) == BND_EVT_CJS) { if (md->nat_brk[j]) prev = -1; continue; }
    uint32_t m = BND_EVT_ID(e);
    int32_t c = md->mod_to_chunk[m];
    if (c < 0) continue;
    if (md->sc.c_stamp[c] != stamp) {
      md->sc.c_stamp[c] = stamp;
      md->run_cnt[c] = 0U;
    } else if (prev != c) {
      md->run_cnt[c]++;
      any = true;
    }
    md->sc.m_stamp[m] = stamp;
    md->run_of[m] = md->run_cnt[c];
    prev = c;
  }
  if (!any) return 0;
  uint32_t old_count = md->cplan_count;
  for (uint32_t ci = 0; ci < old_count; ci++) {
    if (md->sc.c_stamp[ci] != stamp || md->run_cnt[ci] == 0U) continue;
    uint32_t runs = md->run_cnt[ci] + 1U;
    int32_t em = md->cplans[ci].entry_mod;
    uint32_t keep = (em >= 0 && md->sc.m_stamp[em] == stamp) ? md->run_of[em] : 0U;
    for (uint32_t r = 0; r < runs; r++) {
      if (r == keep) continue;
      const bnd_chunk_plan_t *cp = &md->cplans[ci];
      for (uint32_t k = 0; k < cp->mod_count; k++) {
        uint32_t mid = cp->mods[k];
        md->flag[mid] = (md->sc.m_stamp[mid] == stamp && md->run_of[mid] == r) ? 1U : 0U;
      }
      if (bnd_split_move_flagged(md, ci, 1U, "") < 0) return -1;
    }
  }
  return 1;
}

/* Move CommonJS wrappers that are required/imported from another chunk, or that must run through a stub, out of
 * every chunk that also evaluates code, so importing a wrapper definition has no side effects. */
static inline int bnd_split_isolate_cjs(bnd_split_model_t *md, const uint8_t *needs_stub, uint8_t *cross_used,
                                        uint32_t *queue) {
  const bnd_graph_t *g = md->g;
  memset(cross_used, 0, g->mod_count);
  for (uint32_t u = 0; u < g->mod_count; u++) {
    int32_t uc = md->mod_to_chunk[u];
    if (uc < 0) continue;
    const bnd_mod_t *um = &g->mods[u];
    for (uint32_t r = 0; r < um->req_count; r++) {
      const bnd_req_t *rq = &um->reqs[r];
      if ((!bnd_split_is_static_req(rq) && rq->kind != BND_REQ_REQUIRE) || rq->target_mod < 0) continue;
      int32_t tc = md->mod_to_chunk[rq->target_mod];
      if (tc >= 0 && tc != uc && g->mods[rq->target_mod].is_cjs) cross_used[rq->target_mod] = 1U;
    }
  }
  int changed = 0;
  uint32_t old_count = md->cplan_count;
  for (uint32_t ci = 0; ci < old_count; ci++) {
    bnd_chunk_plan_t *cp = &md->cplans[ci];
    if (cp->stub_cjs_mod_plus1 != 0U) continue;
    bool evaluates = cp->entry_mod >= 0;
    for (uint32_t k = 0; k < cp->mod_count && !evaluates; k++) {
      if (!g->mods[cp->mods[k]].is_cjs) evaluates = true;
    }
    if (!evaluates) continue;
    uint32_t qh = 0, qt = 0;
    for (uint32_t k = 0; k < cp->mod_count; k++) {
      uint32_t mid = cp->mods[k];
      if (!g->mods[mid].is_cjs) continue;
      /* The entry's own wrapper only has to leave when another chunk requires it: that chunk must be able to
       * load the definition without running the entry (`require()` cycles through a CommonJS entry). */
      if ((int32_t)mid == cp->entry_mod ? cross_used[mid] : (cross_used[mid] || needs_stub[mid])) {
        md->flag[mid] = 1U;
        queue[qt++] = mid;
      }
    }
    if (qt == 0U) continue;
    while (qh < qt) {
      const bnd_mod_t *um = &g->mods[queue[qh++]];
      for (uint32_t r = 0; r < um->req_count; r++) {
        const bnd_req_t *rq = &um->reqs[r];
        if (rq->kind != BND_REQ_REQUIRE || rq->target_mod < 0) continue;
        uint32_t dep = (uint32_t)rq->target_mod;
        if (md->mod_to_chunk[dep] != (int32_t)ci || !g->mods[dep].is_cjs || md->flag[dep]) continue;
        md->flag[dep] = 1U;
        queue[qt++] = dep;
      }
    }
    int32_t dst = bnd_split_move_flagged(md, ci, 1U, "-cjs");
    if (dst < 0) return -1;
    changed = 1;
  }
  return changed;
}

/* Entry chunks never export bindings of their non-entry modules (the entry's public namespace stays clean), so a
 * non-entry module that another chunk references has to leave the entry chunk. */
static inline int bnd_split_extract_stranded(bnd_split_model_t *md) {
  const bnd_graph_t *g = md->g;
  bool any = false;
  for (uint32_t u = 0; u < g->mod_count; u++) {
    int32_t uc = md->mod_to_chunk[u];
    if (uc < 0) continue;
    const bnd_mod_t *um = &g->mods[u];
    for (uint32_t r = 0; r < um->req_count; r++) {
      const bnd_req_t *rq = &um->reqs[r];
      if ((!bnd_split_is_static_req(rq) && rq->kind != BND_REQ_REQUIRE) || rq->target_mod < 0) continue;
      int32_t dc = md->mod_to_chunk[rq->target_mod];
      if (dc >= 0 && dc != uc && md->cplans[dc].entry_mod >= 0 && rq->target_mod != md->cplans[dc].entry_mod) {
        md->flag[rq->target_mod] = 1U;
        any = true;
      }
    }
    for (uint32_t i = 0; i < um->import_count; i++) {
      int32_t om = um->imports[i].origin_mod;
      if (om < 0) continue;
      int32_t dc = md->mod_to_chunk[om];
      if (dc >= 0 && dc != uc && md->cplans[dc].entry_mod >= 0 && om != md->cplans[dc].entry_mod) {
        md->flag[om] = 1U;
        any = true;
      }
    }
  }
  if (!any) return 0;
  uint32_t old_count = md->cplan_count;
  for (uint32_t ci = 0; ci < old_count; ci++) {
    const bnd_chunk_plan_t *cp = &md->cplans[ci];
    bool has = false;
    for (uint32_t k = 0; k < cp->mod_count && !has; k++) has = md->flag[cp->mods[k]] != 0U;
    if (has && bnd_split_move_flagged(md, ci, 1U, "") < 0) return -1;
  }
  return 1;
}

/* Refine the chunk plan until every root evaluates its modules in native ESM order.
 * `*cplans_io` is reallocated; `stub_of_mod` (one entry per module) receives the stub chunk of each CommonJS
 * module that needs one, or -1. Returns false only on allocation failure. */
static inline bool bnd_split_plan_order(const bnd_graph_t *g, bnd_chunk_plan_t **cplans_io, uint32_t *cplan_count_io,
                                        int32_t *mod_to_chunk, int32_t *stub_of_mod) {
  uint32_t n = g->mod_count;
  if (n > BND_SPLIT_MAX_ITEMS || *cplan_count_io > BND_SPLIT_MAX_ITEMS) return false;
  uint32_t chunk_cap = bnd_split_chunk_cap(*cplan_count_io, n);
  bnd_chunk_plan_t *grown = (bnd_chunk_plan_t *)realloc(*cplans_io, (size_t)chunk_cap * sizeof(bnd_chunk_plan_t));
  if (!grown) return false;
  memset(&grown[*cplan_count_io], 0, (size_t)(chunk_cap - *cplan_count_io) * sizeof(bnd_chunk_plan_t));
  *cplans_io = grown;

  bnd_split_model_t md;
  memset(&md, 0, sizeof(md));
  md.cplans = grown;
  md.cplan_count = *cplan_count_io;
  md.mod_to_chunk = mod_to_chunk;
  md.stub_of_mod = stub_of_mod;
  uint8_t *needs_stub = (uint8_t *)calloc((size_t)n + 1U, 1U);
  uint8_t *cross_used = (uint8_t *)calloc((size_t)n + 1U, 1U);
  uint32_t *queue = (uint32_t *)malloc(((size_t)n + 1U) * sizeof(uint32_t));
  bool ok = needs_stub && cross_used && queue && bnd_split_model_init(&md, g, chunk_cap);
  if (ok) {
    for (uint32_t m = 0; m < n; m++) {
      const bnd_mod_t *mm = &g->mods[m];
      if (mod_to_chunk[m] < 0 || mm->is_cjs) continue;
      for (uint32_t r = 0; r < mm->req_count; r++) {
        if (bnd_cjs_import_needs_stub(g, mm, r)) needs_stub[mm->reqs[r].target_mod] = 1U;
      }
    }
  }
  for (uint32_t ci = 0, roots = md.cplan_count; ok && ci < roots; ci++) {
    if (md.cplans[ci].entry_mod >= 0 && bnd_split_runs(&md, (uint32_t)md.cplans[ci].entry_mod) < 0) ok = false;
  }
  uint32_t next_root = 0;
  uint32_t max_iter = chunk_cap + 8U;
  for (uint32_t iter = 0; ok && iter < max_iter; iter++) {
    int rc = bnd_split_isolate_cjs(&md, needs_stub, cross_used, queue);
    if (rc < 0) { ok = false; break; }
    for (uint32_t c = 0; c < n && ok; c++) {
      int32_t cc = mod_to_chunk[c];
      if (!needs_stub[c] || cc < 0 || stub_of_mod[c] >= 0 || md.cplans[cc].entry_mod == (int32_t)c) continue;
      int32_t sci = bnd_split_new_chunk(&md, c, "-cjs-run");
      if (sci < 0) { ok = false; break; }
      md.cplans[sci].stub_cjs_mod_plus1 = c + 1U;
      stub_of_mod[c] = sci;
    }
    if (!ok) break;
    rc = bnd_split_extract_stranded(&md);
    if (rc < 0) { ok = false; break; }
    if (rc > 0) continue;
    for (uint32_t ci = 0; ci < md.cplan_count && ok; ci++) {
      ok = bnd_split_collect_imports(g, md.cplans, mod_to_chunk, stub_of_mod, ci, true, &md.sc, &md.lists[ci]);
    }
    if (!ok) break;
    bool changed = false;
    for (uint32_t k = 0; k < md.cplan_count && !changed; k++) {
      uint32_t ci = (next_root + k) % md.cplan_count;
      if (md.cplans[ci].entry_mod < 0) continue;
      uint32_t nat_len = bnd_split_native_order(&md, (uint32_t)md.cplans[ci].entry_mod);
      uint32_t chk_len = bnd_split_chunk_order(&md, ci);
      uint32_t lim = nat_len < chk_len ? nat_len : chk_len;
      for (uint32_t i = 0; i < lim; i++) {
        if (md.nat[i] == md.chk[i]) continue;
        int rr = bnd_split_repair(&md, nat_len, chk_len, i);
        if (rr < 0) ok = false;
        if (rr > 0) { changed = true; next_root = ci; }
        break;
      }
    }
    if (!changed) break;
  }
  *cplan_count_io = md.cplan_count;
  md.cplans = NULL;
  free(needs_stub); free(cross_used); free(queue);
  bnd_split_model_free(&md);
  return ok;
}

#endif
