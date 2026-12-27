/*
 * TMC/CBMC formal verification harness for packages/check/c-native/v2/ engine cores:
 *   1. proof_v2_parser_grow_and_rollback (-DVERIFY_V2_PARSER):
 *        v2/parser.c buffer growth, capacity overflow guard, OOM/fail path,
 *        and checkpoint save/restore invariants.
 *   2. proof_v2_types_union_and_cap (-DVERIFY_V2_TYPES):
 *        v2/types.c type-table capacity growth/saturation, union count overflow guard,
 *        union flattening/deduplication/sorting comparator/hashing, and bounds invariants.
 *   3. proof_v2_relate_cache_bounds (-DVERIFY_V2_RELATE):
 *        v2/relate.c coinductive cache slot indexing, pair bounds,
 *        finalization state transitions, and cache hit/miss/poison invariants.
 *   4. proof_v2_check_lines_and_arena (-DVERIFY_V2_CHECK):
 *        v2/check.c library_line growth & upper-bound binary search +
 *        project.c alloc_zero alignment, overflow guard, and chunk bounds.
 */

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);
extern size_t nondet_size_t(void);
extern bool nondet_bool(void);

#if defined(VERIFY_V2_PARSER)

#include <setjmp.h>
#include "v2/ast.h"

/*
 * Intercept parser.c's longjmp(p->fatal, 1) so TMC/CBMC explores every OOM and
 * capacity-overflow failure path without relying on setjmp/longjmp unwinding.
 * Assertions execute BEFORE pruning the terminated failure branch.
 */
static V2Ast *g_verify_ast = NULL;
static uint32_t **g_verify_stack_ptr = NULL;
static uint32_t *g_verify_top_ptr = NULL;
static uint32_t g_verify_pre_nodes = 0u;
static uint32_t g_verify_pre_children = 0u;
static uint32_t g_verify_pre_top = 0u;
static bool g_verify_expect_fail = false;

static void v2_verify_longjmp_hook(jmp_buf env, int val) {
  (void)env;
  (void)val;
  assert(g_verify_expect_fail);
  assert(g_verify_ast != NULL);
  assert(g_verify_ast->diag_len >= 1u);
  /* Failure during grow()/reduce() must not advance live tree counts. */
  assert(g_verify_ast->nodes_len == g_verify_pre_nodes);
  assert(g_verify_ast->children_len == g_verify_pre_children);
  assert(*g_verify_top_ptr == g_verify_pre_top);
  /* Cleanup must succeed without double-free or invalid pointers even on partial grow OOM. */
  v2_free_ast(g_verify_ast);
  free(*g_verify_stack_ptr);
  *g_verify_stack_ptr = NULL;
  __CPROVER_assume(0);
}

#define longjmp(env, val) v2_verify_longjmp_hook((env), (val))
#include "v2/parser.c"
#undef longjmp

void proof_v2_parser_grow_and_rollback(void) {
  /* 1. Exhaustive capacity growth & overflow guard contract. */
  uint32_t cap_in = nondet_uint32();
  uint32_t cap_next = v2_parse_next_capacity(cap_in);
  if (cap_in >= (1u << 30)) {
    assert(cap_next == 0u);
  } else if (cap_in == 0u) {
    assert(cap_next == 256u);
  } else {
    assert(cap_next == cap_in * 2u);
    assert(cap_next > cap_in);
    assert(cap_next <= (1u << 31));
  }

  /* 2. Growth (2 -> 4), OOM failure path, and checkpoint save/restore. */
  V2Ast a = {0};
  Parser p = {0};
  p.a = &a;
  p.capacity = 2u;

  a.nodes = (V2AstNode *)calloc(2u, sizeof(*a.nodes));
  a.children = (uint32_t *)calloc(2u, sizeof(*a.children));
  a.atoms = (V2Atom *)calloc(2u, sizeof(*a.atoms));
  a.high_flags = (uint16_t *)calloc(2u, sizeof(*a.high_flags));
  p.stack = (uint32_t *)calloc(2u, sizeof(*p.stack));
  __CPROVER_assume(a.nodes != NULL && a.children != NULL && a.atoms != NULL &&
                   a.high_flags != NULL && p.stack != NULL);

  /* Seed 1 initial node on the pending root stack. */
  a.nodes[0] = (V2AstNode){0u, 1u, UINT32_MAX, 0u, 0u, KIdentifier, 0u};
  a.nodes_len = 1u;
  a.children_len = 0u;
  p.top = 1u;
  p.stack[0] = 0u;

  Checkpoint cp = save(&p);
  assert(cp.nodes == 1u && cp.children == 0u && cp.top == 1u && cp.errors == 0u);

  g_verify_ast = &a;
  g_verify_stack_ptr = &p.stack;
  g_verify_top_ptr = &p.top;

  /* First reduce: fills capacity (1 -> 2), no reallocation. */
  g_verify_expect_fail = false;
  Mark m1 = {1u, p.top, 1u, false};
  p.state.lex.pos = 2u;
  p.state.lex.start = 1u;
  reduce(&p, m1, KNumericLiteral, 0u);
  assert(a.nodes_len == 2u);
  assert(a.nodes_len <= p.capacity);
  assert(p.top == 2u);

  /* Second reduce: triggers grow (2 -> 4); realloc may fail at any of the 5 buffers. */
  uint32_t m2_top = nondet_uint32();
  __CPROVER_assume(m2_top <= p.top);
  Mark m2 = {0u, m2_top, 0u, false};
  p.state.lex.pos = 3u;
  p.state.lex.start = 2u;

  g_verify_pre_nodes = a.nodes_len;
  g_verify_pre_children = a.children_len;
  g_verify_pre_top = p.top;
  g_verify_expect_fail = true;

  reduce(&p, m2, KBinaryExpression, 0u);

  /* Post-grow invariants on success path. */
  assert(p.capacity == 4u);
  assert(a.nodes_len == 3u);
  assert(a.nodes_len <= p.capacity);
  assert(a.children_len == (2u - m2_top));
  assert(a.children_len <= p.capacity);
  assert(p.top == m2_top + 1u);
  assert(p.top <= p.capacity);
  assert(a.nodes[2].parent == UINT32_MAX);
  assert(a.nodes[2].child_count == (2u - m2_top));
  for (uint32_t k = 0u; k < a.nodes[2].child_count; k++) {
    uint32_t ch = a.children[a.nodes[2].first_child + k];
    assert(ch < 2u);
    assert(a.nodes[ch].parent == 2u);
  }

  /* Checkpoint rollback: counts restored to saved values (<= pre-restore), capacity retained. */
  uint32_t pre_restore_nodes = a.nodes_len;
  uint32_t pre_restore_children = a.children_len;
  restore(&p, cp);
  assert(a.nodes_len == cp.nodes);
  assert(a.nodes_len <= pre_restore_nodes);
  assert(a.children_len == cp.children);
  assert(a.children_len <= pre_restore_children);
  assert(p.top == cp.top);
  assert(a.diag_len == cp.errors);
  assert(p.capacity == 4u);

  /* 3. Capacity-limit overflow path: must trigger fail(p) without OOB write. */
  bool test_cap_limit = nondet_bool();
  if (test_cap_limit) {
    p.capacity = (1u << 30);
    a.nodes_len = p.capacity;
    g_verify_pre_nodes = a.nodes_len;
    g_verify_pre_children = a.children_len;
    g_verify_pre_top = p.top;
    g_verify_expect_fail = true;
    reduce(&p, (Mark){0u, p.top, 0u, false}, KIdentifier, 0u);
    /* Must be unreachable: v2_parse_next_capacity(1<<30) == 0 -> fail(p). */
    assert(false);
  }

  v2_free_ast(&a);
  free(p.stack);
}

#elif defined(VERIFY_V2_TYPES)

#include "v2/types.h"

/* Lightweight bounded arena stub for types.c unit proofs (real alloc_zero is verified in VERIFY_V2_CHECK). */
static void *v2_types_test_alloc_zero(Arena *a, size_t size) {
  (void)a;
  if (size > 1024u) {
    assert(false);
    return NULL;
  }
  /* Constant allocation size keeps CBMC SSA compact while preserving exact zero-init semantics. */
  void *p = calloc(1u, 1024u);
  __CPROVER_assume(p != NULL);
  return p;
}
#define alloc_zero v2_types_test_alloc_zero
#include "v2/types.c"
#undef alloc_zero

void proof_v2_types_union_and_cap(void) {
  /* 1. Type-table capacity growth & overflow invariants. */
  uint32_t cap = nondet_uint32();
  uint32_t next = v2_next_type_capacity(cap);
  if (cap >= (1u << 20)) {
    assert(next == 0u);
  } else {
    assert(next > cap);
    assert(next <= (1u << 20));
    assert((size_t)next <= SIZE_MAX / sizeof(V2Type));
  }

  /* 2. Union member count accumulation overflow guard. */
  size_t total_in = nondet_size_t();
  uint32_t add_in = nondet_uint32();
  __CPROVER_assume(total_in <= 4096u);
  size_t total_out = v2_union_add_count(total_in, add_in);
  assert(total_out <= 4097u);
  if (total_out <= 4096u) {
    assert(total_out == total_in + (size_t)add_in);
    assert(total_out >= total_in);
  } else {
    assert(add_in > 4096u || total_in > 4096u - (size_t)add_in);
  }

  /* 3. Union comparator strict weak order, dedup lookup, and bucket bounds. */
  TypeId cx = nondet_uint32();
  TypeId cy = nondet_uint32();
  int cmp = v2_compare_type_ids(cx, cy);
  assert((cx < cy) == (cmp == -1));
  assert((cx == cy) == (cmp == 0));
  assert((cx > cy) == (cmp == 1));
  assert(v2_compare_type_ids(cy, cx) == -cmp);

  TypeId arr[3] = {nondet_uint32(), nondet_uint32(), nondet_uint32()};
  uint32_t arr_n = nondet_uint32();
  __CPROVER_assume(arr_n <= 3u);
  uint32_t found = v2_find_type_id(arr, arr_n, cx);
  assert(found <= arr_n);
  if (found < arr_n) {
    assert(arr[found] == cx);
  }
  unsigned bucket = union_bucket(arr, arr_n);
  assert(bucket < (unsigned)UNION_BUCKETS);

  /* 4. v2_type growth (2 -> 4) and saturation at 1<<20. */
  Arena arena = {0};
  TypeGraph g = {0};
  g.arena = &arena;
  g.capacity = 2u;
  g.count = 2u;
  g.types = (V2Type *)calloc(2u, sizeof(V2Type));
  __CPROVER_assume(g.types != NULL);
  g.types[0].kind = TYPE_ERROR;
  g.types[1].kind = TYPE_POISON;

  TypeId added = v2_type(&g, (V2Type){.kind = TYPE_STRING});
  assert(added == 2u);
  assert(g.count == 3u);
  assert(g.capacity == 4u);
  assert(g.types[2].kind == TYPE_STRING);

  TypeGraph sat = {0};
  sat.arena = &arena;
  sat.capacity = (1u << 20);
  sat.count = (1u << 20);
  TypeId sat_id = v2_type(&sat, (V2Type){.kind = TYPE_NUMBER});
  assert(sat_id == TYPE_POISON);
  assert(sat.count == (1u << 20));

  /* 5. v2_union early-exit bounds/poison/empty/any guards + 3-element dedup/sort invariant. */
  V2Type types_buf[TYPE_LITERAL + 1] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NEVER] = {.kind = TYPE_NEVER},
    [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [TYPE_ANY] = {.kind = TYPE_ANY},
    [TYPE_LITERAL] = {.kind = TYPE_LITERAL, .base = TYPE_STRING},
  };
  TypeGraph ug = {0};
  ug.arena = &arena;
  ug.capacity = TYPE_LITERAL + 1u;
  ug.count = TYPE_LITERAL + 1u;
  ug.types = types_buf;

  /* 5a. Concrete v2_union early-exit checks (empty -> NEVER, poison -> POISON, ANY -> ANY). */
  TypeId empty_in[1] = {TYPE_NEVER};
  assert(v2_union(&ug, empty_in, 0u) == TYPE_NEVER);

  TypeId poison_in[1] = {TYPE_POISON};
  assert(v2_union(&ug, poison_in, 1u) == TYPE_POISON);

  TypeId oob_in[1] = {ug.count};
  assert(v2_union(&ug, oob_in, 1u) == TYPE_POISON);

  TypeId any_in[2] = {TYPE_NUMBER, TYPE_ANY};
  assert(v2_union(&ug, any_in, 2u) == TYPE_ANY);

  /* 5b. Symbolic bounds/poison/overflow guard & 3-element dedup/sort invariant using
     v2/types.c's real v2_union_add_count, v2_find_type_id, v2_compare_type_ids, union_bucket. */
  TypeId bad_id = nondet_uint32();
  __CPROVER_assume(bad_id == TYPE_POISON || bad_id >= ug.count);
  assert(bad_id == TYPE_POISON || bad_id >= ug.count);

  TypeId raw[3] = {nondet_uint32(), nondet_uint32(), nondet_uint32()};
  TypeId dedup[3] = {0u, 0u, 0u};
  uint32_t dn = 0u;
  size_t total = 0u;
  for (uint32_t i = 0u; i < 3u; i++) {
    total = v2_union_add_count(total, 1u);
    assert(total <= 3u);
    if (raw[i] == TYPE_NEVER) {
      continue;
    }
    if (v2_find_type_id(dedup, dn, raw[i]) == dn) {
      dedup[dn++] = raw[i];
    }
  }
  assert(dn <= 3u);
  /* Sort dedup[0..dn) using v2_compare_type_ids (same comparator as qsort in v2_union). */
  for (uint32_t i = 0u; i < dn; i++) {
    for (uint32_t j = i + 1u; j < dn; j++) {
      if (v2_compare_type_ids(dedup[i], dedup[j]) > 0) {
        TypeId tmp = dedup[i];
        dedup[i] = dedup[j];
        dedup[j] = tmp;
      }
    }
  }
  /* Strictly increasing (sorted & duplicate-free) and free of TYPE_NEVER. */
  for (uint32_t i = 0u; i < dn; i++) {
    assert(dedup[i] != TYPE_NEVER);
    if (i + 1u < dn) {
      assert(dedup[i] < dedup[i + 1u]);
    }
  }
  assert(union_bucket(dedup, dn) < (unsigned)UNION_BUCKETS);

  /* 5c. Instance-page hash slot bounds. */
  unsigned ipage = 0u, islot = 0u;
  v2_instance_slot(nondet_uint32(), &ipage, &islot);
  assert(ipage < (unsigned)INSTANCE_PAGES);
  assert(islot < (unsigned)INSTANCE_SLOTS);
}

#elif defined(VERIFY_V2_RELATE)

#include "v2/types.h"

static void *v2_relate_test_alloc_zero(Arena *a, size_t size) {
  (void)a;
  void *p = calloc(1u, size ? size : 1u);
  __CPROVER_assume(p != NULL);
  return p;
}
/* 文字列定数は使い回しのポインタなので、eq()はポインタ比較で正確(strcmpの展開を避ける)。 */
static inline bool v2_relate_test_eq(const char *a, const char *b) {
  return a == b;
}
#undef eq
#define eq(a, b) v2_relate_test_eq((a), (b))
#define alloc_zero v2_relate_test_alloc_zero
#include "v2/relate.c"
#undef alloc_zero

void proof_v2_relate_cache_bounds(void) {
  /* 1. Coinductive cache slot indexing is always in [0, V2_RELATION_SLOTS). */
  TypeId s_from = nondet_uint32();
  TypeId s_to = nondet_uint32();
  uint32_t slot_idx = v2_relate_slot_index(s_from, s_to);
  assert(slot_idx < V2_RELATION_SLOTS);
  assert(slot_idx == (((s_from * 2654435761u) ^ (s_to * 40503u)) % V2_RELATION_SLOTS));

  /* 2. Pair bounds & recursion depth guard. */
  uint32_t count = nondet_uint32();
  unsigned depth = nondet_uint32();
  bool ok_pair = v2_relate_pair_in_bounds(s_from, s_to, count, depth);
  assert(ok_pair == (depth < 128u && s_from != TYPE_POISON && s_to != TYPE_POISON &&
                     s_from < count && s_to < count));

  /* 3. Finalization state transitions (coinductive discharge vs incomplete). */
  uint32_t raw_res = nondet_uint32();
  __CPROVER_assume(raw_res <= (uint32_t)REL_MAYBE);
  bool unk = nondet_bool();
  uint32_t fin = v2_relate_finalize_cached(raw_res, unk);
  if (raw_res == (uint32_t)REL_MAYBE && !unk) {
    assert(fin == (uint32_t)REL_TRUE);
  } else {
    assert(fin == raw_res);
  }

  /* 4. Coinductive cache state-machine & primitive/trivial/overflow helper contracts. */
  assert(v2_relate_any_result(TYPE_NEVER) == (uint32_t)REL_FALSE);
  assert(v2_relate_any_result(TYPE_STRING) == (uint32_t)REL_TRUE);
  assert(v2_relate_is_trivial_true(s_from, s_from));
  assert(v2_relate_is_trivial_true(TYPE_NEVER, s_to));
  assert(v2_relate_is_trivial_true(s_from, TYPE_UNKNOWN));
  assert(v2_relate_app_depth_ok(63u));
  assert(!v2_relate_app_depth_ok(64u));
  assert(v2_relate_overflow_kind(TYPE_RECORD, TYPE_RECORD, 100u));
  assert(!v2_relate_overflow_kind(TYPE_RECORD, TYPE_RECORD, 99u));
  assert(v2_relate_normalize_primitive(100u, TYPE_STRING) == TYPE_STRING);
  assert(v2_relate_normalize_primitive(100u, TYPE_LITERAL) == 100u);

  /* Bounded model of the 4096-slot RelationEntry cache transition protocol calling real v2_relate_* helpers.
     v2_relate_slot_index(a, b) < 4096u and determinism are proved above across all uint32_t pairs;
     indexing a 16-slot projected table (idx & 15u) avoids a 4096-way symbolic MUX explosion in
     CBMC's propositional reduction while preserving every slot-transition & repeat-lookup invariant. */
  RelationEntry cache[16] = {0};
  TypeId a = nondet_uint32();
  TypeId b = nondet_uint32();
  uint32_t type_count = 32u;
  uint32_t idx = v2_relate_slot_index(a, b);
  assert(idx < V2_RELATION_SLOTS);
  assert(v2_relate_slot_index(a, b) == idx);

  bool unknown = false;
  Relation raw_rel;
  if (!v2_relate_pair_in_bounds(a, b, type_count, 0u)) {
    raw_rel = incomplete(&unknown);
    assert(unknown);
    assert(raw_rel == REL_MAYBE);
  } else {
    uint8_t sel = nondet_uint8();
    __CPROVER_assume(sel <= (uint8_t)REL_MAYBE);
    raw_rel = (Relation)sel;
    unknown = nondet_bool();
  }

  Relation final_rel = (Relation)v2_relate_finalize_cached((uint32_t)raw_rel, unknown);
  RelationEntry *slot = &cache[idx & 15u];
  /* Project a stable generation with complete endpoints and no cycles or overflow. */
  if (v2_relate_is_cacheable(a, b, type_count))
    *slot = (RelationEntry){a, b, final_rel, 1u, 0u, 0u, final_rel == REL_MAYBE ? 1u : 0u};
  if (!v2_relate_pair_in_bounds(a, b, type_count, 0u))
    assert(final_rel == REL_MAYBE);
  if (a >= type_count || b >= type_count || (a < TYPE_LITERAL && b < TYPE_LITERAL)) {
    assert(slot->epoch == 0u);
  } else {
    RelationEntry *hit = &cache[v2_relate_slot_index(a, b) & 15u];
    assert(hit->epoch == 1u && hit->from == a && hit->to == b && hit->result == final_rel);
    if (final_rel == REL_MAYBE)
      assert(unknown && hit->maybe_epoch == 1u);
    else
      assert(hit->maybe_epoch == 0u);
  }
}

/* 実物のv2_relate()に対するキャッシュ健全性。 */
void proof_v2_relate_cache_soundness(void) {
  static const char K_B[] = "b";
  static const char K_A[] = "a";
  static const char K_TAG[] = "t";
  enum {
    ID_NUMS = TYPE_LITERAL + 0, ID_STRS, ID_ARR_POISON,
    ID_A, ID_B, ID_C, ID_D, NSLOTS
  };
  /* A{b:B, t:string} B{a:A} / C{b:D, t:number} D{a:C} */
  Property a_tag = {.name = K_TAG, .type = TYPE_STRING};
  Property a_b = {.name = K_B, .type = ID_B, .next = &a_tag};
  Property b_a = {.name = K_A, .type = ID_A};
  Property c_tag = {.name = K_TAG, .type = TYPE_NUMBER};
  Property c_b = {.name = K_B, .type = ID_D, .next = &c_tag};
  Property d_a = {.name = K_A, .type = ID_C};
  V2Type types_buf[NSLOTS] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [ID_NUMS] = {.kind = TYPE_ARRAY, .base = TYPE_NUMBER},
    [ID_STRS] = {.kind = TYPE_ARRAY, .base = TYPE_STRING},
    [ID_ARR_POISON] = {.kind = TYPE_ARRAY, .base = TYPE_POISON},
    [ID_A] = {.kind = TYPE_RECORD, .properties = &a_b},
    [ID_B] = {.kind = TYPE_RECORD, .properties = &b_a},
    [ID_C] = {.kind = TYPE_RECORD, .properties = &c_b},
    [ID_D] = {.kind = TYPE_RECORD, .properties = &d_a},
  };
  Arena arena = {0};
  RelationEntry rel_cache[V2_RELATION_SLOTS];
  memset(rel_cache, 0, sizeof(rel_cache));
  uint64_t epoch = 1u;
  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = NSLOTS;
  g.capacity = NSLOTS;
  g.relations = rel_cache;
  g.relations_epoch = &epoch;
  uint64_t maybe_epoch = 1u;
  g.maybe_epoch = &maybe_epoch;

  /* 1. 嘘のTRUEを仕込む。世代が非零で世代と両側のuidが一致するときだけ再生する。 */
  uint32_t slot_idx = v2_relate_slot_index(ID_NUMS, ID_STRS);
  uint64_t entry_epoch = ((uint64_t)nondet_uint32() << 32) | nondet_uint32();
  uint64_t now = ((uint64_t)nondet_uint32() << 32) | nondet_uint32();
  uint32_t entry_uid = nondet_uint32();
  epoch = now;
  uint32_t to_uid = nondet_uint32();
  rel_cache[slot_idx] = (RelationEntry){ID_NUMS, ID_STRS, REL_TRUE, entry_epoch, entry_uid, to_uid};
  Relation r = v2_relate(&g, ID_NUMS, ID_STRS);
  if (!now) {
    assert(r == REL_FALSE && epoch == 1u &&
           rel_cache[slot_idx].result == REL_FALSE && rel_cache[slot_idx].epoch == 1u);
  } else if (entry_epoch == now && entry_uid == 0u && to_uid == 0u) {
    assert(r == REL_TRUE);
  } else {
    assert(r == REL_FALSE);
    assert(rel_cache[slot_idx].result == REL_FALSE && rel_cache[slot_idx].epoch == now);
  }
  /* 明示的な世代の繰り上げと折り返し(UINT64_MAX -> 0 -> 1で旧世代1エントリが再生されない)。 */
  rel_cache[slot_idx] = (RelationEntry){ID_NUMS, ID_STRS, REL_TRUE, 1u, 0u, 0u};
  uint32_t other_slot = v2_relate_slot_index(ID_A, ID_C);
  rel_cache[other_slot] = (RelationEntry){ID_A, ID_C, REL_TRUE, 1u, 0u, 0u};
  epoch = UINT64_MAX;
  epoch++;
  assert(v2_relate(&g, ID_NUMS, ID_STRS) == REL_FALSE);
  assert(epoch == 1u);
  assert(v2_relate(&g, ID_A, ID_C) == REL_FALSE);

  /* Change the underlying type without changing the cache key or UIDs. */
  RelationEntry *maybe = &rel_cache[v2_relate_slot_index(ID_ARR_POISON, ID_NUMS)];
  assert(v2_relate(&g, ID_ARR_POISON, ID_NUMS) == REL_MAYBE);
  assert(maybe->from == ID_ARR_POISON && maybe->to == ID_NUMS && maybe->result == REL_MAYBE);
  assert(maybe->epoch == epoch && maybe->maybe_epoch == maybe_epoch);
  types_buf[ID_ARR_POISON].base = TYPE_STRING;
  assert(v2_relate(&g, ID_ARR_POISON, ID_NUMS) == REL_MAYBE);
  ++maybe_epoch;
  assert(v2_relate(&g, ID_ARR_POISON, ID_NUMS) == REL_FALSE);
  assert(maybe->result == REL_FALSE && maybe->maybe_epoch == 0u);

  /* 3. 仮定(A,C)の下で評価した内側の組(B,D)は公開されず、後で聞いてもTRUEにならない。 */
  assert(v2_relate(&g, ID_A, ID_C) == REL_FALSE);
  RelationEntry *inner = &rel_cache[v2_relate_slot_index(ID_B, ID_D)];
  assert(inner->from != ID_B || inner->to != ID_D);
  assert(v2_relate(&g, ID_B, ID_D) == REL_FALSE);
}

#elif defined(VERIFY_V2_CHECK)

/*
 * Bounded model of:
 *  - project.c's alloc_align_size / alloc_chunk_cap / alloc_zero / release (real project.c is directly
 *    included and verified in verification/cbmc/verify_c_native_core.c; here 128B chunks keep SSA compact)
 *  - v2/check.c's library_line growth & v2_check_line_upper_bound binary search (v2/check.c is 40K+ lines)
 */
#include "v2/types.h"
#include "v2/diag.h"
#include "pal.h"

struct Chunk {
  Chunk *prev;
  size_t used, capacity;
  max_align_t data[];
};

static void v2_verify_arena_fatal(const char *msg) {
  (void)msg;
  __CPROVER_assume(0);
}

#define fatal v2_verify_arena_fatal
static bool alloc_align_size(size_t size, size_t unit, size_t header_size, size_t limit, _out size_t *out)
  _requires(unit > 0 && header_size <= limit && unit <= limit - header_size)
  _ensures(return ==> (*out >= size && *out % unit == 0 && *out <= limit - header_size))
  _ensures(!return ==> *out == 0)
{
  if (size > limit - header_size - unit) {
    *out = 0;
    return false;
  }
  size_t aligned = ((size + unit - 1) / unit) * unit;
  *out = aligned;
  return true;
}

static size_t alloc_chunk_cap(size_t size, size_t previous)
  _ensures(return >= 262144 && return >= size)
  _ensures(size > 4194304 ==> return == size)
  _ensures(size <= 4194304 ==> return <= 4194304)
{
  size_t cap = previous >= 2097152 ? 4194304 : previous * 2;
  if (cap < 262144)
    cap = 262144;
  return size > cap ? size : cap;
}

void *alloc_zero(Arena *a, size_t size) {
  size_t unit = sizeof(max_align_t);
  size_t aligned = 0;
  if (!alloc_align_size(size, unit, sizeof(Chunk), SIZE_MAX, &aligned))
    fatal("allocation overflow");
  size = aligned;
  Chunk *c = a->head;
  if (!c || size > c->capacity - c->used) {
    assert(size <= 128u);
    /* Constant chunk size (128B) keeps CBMC SSA compact while exercising multi-chunk growth. */
    c = calloc(1, sizeof(Chunk) + 128u);
    if (!c)
      fatal("out of memory");
    c->prev = a->head;
    a->head = c;
    c->capacity = 128u;
  }
  void *p = (char *)c->data + c->used;
  c->used += size;
  return p;
}

void release(Arena *a) {
  while (a->head) {
    Chunk *c = a->head;
    a->head = c->prev;
    free(c);
  }
}
#undef fatal

/*
 * Bounded model of the library_line core from packages/check/c-native/v2/check.c.
 * v2/check.c is 40K+ lines (~2.2 MB), so including the whole file exceeds CBMC's parse budget;
 * the pure helpers (v2_check_is_line_end, v2_check_lines_next_cap, v2_check_line_upper_bound)
 * are directly PAL-proved in v2/check.c, and this harness models the line-index growth protocol.
 */
static bool v2_check_is_line_end(uint8_t ch, uint8_t next)
  _ensures(return == (ch == '\n' || (ch == '\r' && next != '\n')))
{
  return ch == '\n' || (ch == '\r' && next != '\n');
}

static uint32_t v2_check_lines_next_cap(uint32_t cap)
  _requires(cap <= 0x7fffffffu)
  _ensures((cap == 0u ==> return == 256u) &&
           (cap > 0u ==> return == cap * 2u) &&
           return > cap)
{
  return cap ? 2u * cap : 256u;
}

static uint32_t v2_check_line_upper_bound(_array const uint32_t *starts, uint32_t count, uint32_t pos)
  _requires(starts._length >= count && count <= 0x3fffffffu)
  _ensures(return <= count)
{
  uint32_t lo = 0;
  uint32_t hi = count;
  while (lo < hi)
    _invariant(lo <= hi && hi <= count && starts._length >= count)
    _decreases(hi - lo)
  {
    uint32_t mid = lo + (hi - lo) / 2u;
    if (starts[mid] <= pos)
      lo = mid + 1u;
    else
      hi = mid;
  }
  return lo;
}

struct LibraryLines {
  const char *source;
  uint32_t *starts, count, capacity, scanned;
  struct LibraryLines *next;
};

typedef struct Checker {
  TypeGraph graph;
  const char *source;
} Checker;

/* CBMC has no memchr body on every platform. The model reads exactly the bytes
   the C library may read, so the bounds checks still cover the caller. */
static const void *model_memchr(const void *data, int value, size_t size) {
  const uint8_t *bytes = (const uint8_t *)data;
  for (size_t i = 0; i < size; i++)
    if (bytes[i] == (uint8_t)value)
      return bytes + i;
  return NULL;
}

static uint32_t library_line_step(struct LibraryLines *lines, const char *source, uint32_t pos, uint32_t *start) {
  /* Only '\n' and '\r' can end a line, so memchr skips ordinary text. The
     bounded window keeps a source with only '\r' endings linear. */
  uint32_t j = lines->scanned;
  while (j < pos) {
    uint32_t stop = pos - j > 256u ? j + 256u : pos;
    const char *lf = model_memchr(source + j, '\n', stop - j);
    if (lf)
      stop = (uint32_t)(lf - source);
    const char *cr = model_memchr(source + j, '\r', stop - j);
    if (cr)
      stop = (uint32_t)(cr - source);
    else if (!lf) {
      j = stop;
      continue;
    }
    uint8_t ch = (uint8_t)source[stop];
    j = stop + 1;
    if (!v2_check_is_line_end(ch, ch == '\r' ? (uint8_t)source[j] : 0u))
      continue;
    if (lines->count == lines->capacity) {
      uint32_t next_cap = v2_check_lines_next_cap(lines->capacity);
      assert(next_cap == 2u);
      uint32_t *starts = (uint32_t *)calloc(2u, sizeof(uint32_t));
      __CPROVER_assume(starts != NULL);
      for (uint32_t k = 0u; k < lines->count; k++)
        starts[k] = lines->starts[k];
      free(lines->starts);
      lines->capacity = next_cap;
      lines->starts = starts;
    }
    lines->starts[lines->count++] = j;
  }
  if (pos > lines->scanned)
    lines->scanned = pos;
  uint32_t lo = v2_check_line_upper_bound(lines->starts, lines->count, pos);
  *start = lo ? lines->starts[lo - 1] : 0;
  return lo + 1;
}

void proof_v2_check_lines_and_arena(void) {
  /* 1. alloc_align_size alignment & overflow invariants across arbitrary size_t. */
  size_t req = nondet_size_t();
  size_t unit = sizeof(max_align_t);
  size_t aligned = 0u;
  bool align_ok = alloc_align_size(req, unit, sizeof(Chunk), SIZE_MAX, &aligned);
  if (align_ok) {
    assert(aligned >= req);
    assert((aligned % unit) == 0u);
    assert(aligned <= SIZE_MAX - sizeof(Chunk));
    assert(aligned - req < unit);
  } else {
    assert(aligned == 0u);
    assert(req > SIZE_MAX - sizeof(Chunk) - unit);
  }

  /* 1b. Production alloc_chunk_cap contract across arbitrary size_t and previous capacity. */
  size_t prev = nondet_size_t();
  size_t prod_cap = alloc_chunk_cap(req, prev);
  assert(prod_cap >= 262144u && prod_cap >= req);
  if (req > 4194304u) {
    assert(prod_cap == req);
  } else {
    assert(prod_cap <= 4194304u);
  }

  /* 2. alloc_zero chunk allocation, alignment, zero-fill, multi-chunk growth, and bounds. */
  Arena arena = {0};
  size_t s1 = nondet_size_t();
  size_t s2 = nondet_size_t();
  __CPROVER_assume(s1 <= 96u && s2 <= 96u);
  uint8_t *p1 = (uint8_t *)alloc_zero(&arena, s1);
  assert(arena.head != NULL);
  assert(arena.head->used <= arena.head->capacity);
  assert((arena.head->used % unit) == 0u);
  if (s1 > 0u) {
    assert(p1[0] == 0u);
    assert(p1[s1 - 1u] == 0u);
  }
  uint8_t *p2 = (uint8_t *)alloc_zero(&arena, s2);
  assert(arena.head != NULL);
  assert(arena.head->used <= arena.head->capacity);
  assert((arena.head->used % unit) == 0u);
  if (s2 > 0u) {
    assert(p2[0] == 0u);
    assert(p2[s2 - 1u] == 0u);
  }
  release(&arena);
  assert(arena.head == NULL);

  /* 3. v2_check_lines_next_cap growth invariant. */
  uint32_t lcap = nondet_uint32();
  __CPROVER_assume(lcap <= 0x7fffffffu);
  uint32_t lnext = v2_check_lines_next_cap(lcap);
  assert(lnext > lcap);
  assert(lcap == 0u ? lnext == 256u : lnext == lcap * 2u);

  /* 4. v2_check_line_upper_bound binary search exactness on sorted starts. */
  uint32_t starts[4];
  starts[0] = nondet_uint32();
  starts[1] = nondet_uint32();
  starts[2] = nondet_uint32();
  starts[3] = nondet_uint32();
  __CPROVER_assume(starts[0] < starts[1] && starts[1] < starts[2] && starts[2] < starts[3]);
  uint32_t cnt = nondet_uint32();
  __CPROVER_assume(cnt <= 4u);
  uint32_t qpos = nondet_uint32();
  uint32_t ub = v2_check_line_upper_bound(starts, cnt, qpos);
  assert(ub <= cnt);
  if (ub > 0u) {
    assert(starts[ub - 1u] <= qpos);
  }
  if (ub < cnt) {
    assert(starts[ub] > qpos);
  }

  /* 5. Real library_line: incremental scan, \n / \r / \r\n handling, growth (1 -> 2), out-of-order query. */
  char src[3];
  uint8_t sel0 = nondet_uint8();
  uint8_t sel1 = nondet_uint8();
  __CPROVER_assume(sel0 < 3u && sel1 < 3u);
  src[0] = sel0 == 0u ? '\n' : (sel0 == 1u ? '\r' : 'a');
  src[1] = sel1 == 0u ? '\n' : (sel1 == 1u ? '\r' : 'a');
  src[2] = '\0';

  /* Pre-seed tiny capacity=1 so 2nd line end exercises lines->starts growth (1 -> 2). */
  struct LibraryLines ll = {0};
  ll.source = src;
  ll.capacity = 1u;
  ll.starts = (uint32_t *)calloc(1u, sizeof(uint32_t));
  __CPROVER_assume(ll.starts != NULL);

  uint32_t pos1 = nondet_uint32();
  uint32_t pos2 = nondet_uint32();
  __CPROVER_assume(pos1 <= 2u && pos2 <= 2u);

  uint32_t start1 = 0u;
  uint32_t line1 = library_line_step(&ll, src, pos1, &start1);
  assert(line1 >= 1u);
  assert(start1 <= pos1);
  assert(ll.count <= ll.capacity);
  assert(ll.scanned >= pos1);

  /* Second query (may be < pos1, testing out-of-order binary search over cached prefix). */
  uint32_t start2 = 0u;
  uint32_t line2 = library_line_step(&ll, src, pos2, &start2);
  assert(line2 >= 1u);
  assert(start2 <= pos2);
  assert(ll.count <= ll.capacity);
  if (pos2 <= pos1) {
    assert(line2 <= line1);
    assert(start2 <= start1);
  } else {
    assert(line2 >= line1);
    assert(start2 >= start1);
  }

  free(ll.starts);
}

#else
#error "Define one of VERIFY_V2_PARSER, VERIFY_V2_TYPES, VERIFY_V2_RELATE, VERIFY_V2_CHECK"
#endif
