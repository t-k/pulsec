/*
 * CBMC/TMC soundness harness for packages/check/c-native/v2/ core type engine:
 *   1. proof_v2_soundness_types (-DVERIFY_V2_SOUNDNESS_TYPES):
 *        - Real v2_union(): TYPE_POISON or out-of-bounds TypeId is NEVER absorbed
 *          by TYPE_ANY, TYPE_UNKNOWN, or TYPE_NEVER.
 *        - Real v2_instantiate(): TYPE_POISON or out-of-bounds TypeId ALWAYS
 *          propagates TYPE_POISON.
 *   2. proof_v2_soundness_relate (-DVERIFY_V2_SOUNDNESS_RELATE):
 *        - Real v2_relate(): ANY pair with TYPE_POISON or OOB (even against
 *          TYPE_ANY, TYPE_UNKNOWN, TYPE_NEVER, or TYPE_POISON == TYPE_POISON)
 *          MUST return REL_MAYBE with storage gated by cacheability and completeness.
 *        - Structural poison propagation: Array<POISON> vs Array<number> (both
 *          directions) MUST return REL_MAYBE with a generation-scoped cache entry.
 *        - Incomplete/unsupported record types MUST NOT silently pass as REL_TRUE.
 *        - Coinductive cycle (recursive record A -> A vs B -> B) terminates cleanly
 *          and populates the cache with REL_TRUE.
 */

#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "v2/types.h"

extern uint8_t nondet_uint8(void);
extern uint32_t nondet_uint32(void);
extern bool nondet_bool(void);

static void *v2_soundness_alloc_zero(Arena *a, size_t size) {
  (void)a;
  void *p = calloc(1u, size ? size : 1u);
  __CPROVER_assume(p != NULL);
  return p;
}

#if defined(VERIFY_V2_SOUNDNESS_TYPES)

#define alloc_zero v2_soundness_alloc_zero
#include "v2/types.c"
#undef alloc_zero

void proof_v2_soundness_types(void) {
  Arena arena = {0};
  enum { NTYPES = TYPE_LITERAL + 3, ID_PARAM_T = TYPE_LITERAL + 0, ID_ARR_POISON_T = TYPE_LITERAL + 1 };

  V2Type types_buf[NTYPES] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NEVER] = {.kind = TYPE_NEVER},
    [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [TYPE_ANY] = {.kind = TYPE_ANY},
    [ID_PARAM_T] = {.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN},
    [ID_ARR_POISON_T] = {.kind = TYPE_ARRAY, .base = TYPE_POISON},
  };

  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 2u;
  g.capacity = NTYPES;

  types_buf[g.count++].kind = TYPE_POISON;
  TypeId poisoned[] = {TYPE_ANY, NTYPES - 1u};
  assert(v2_union(&g, poisoned, 2u) == TYPE_POISON);
  poisoned[0] = TYPE_UNKNOWN;
  assert(v2_union(&g, poisoned, 2u) == TYPE_POISON);
  g.count--;

  /* 1. v2_union: TYPE_POISON or OOB is NEVER absorbed by TYPE_ANY / TYPE_UNKNOWN / TYPE_NEVER. */
  TypeId u_a = nondet_uint32();
  TypeId u_b = nondet_uint32();
  bool poison_first = nondet_bool();
  if (poison_first) {
    __CPROVER_assume(u_a == TYPE_POISON || u_a >= g.count);
    __CPROVER_assume(u_b <= g.count);
  } else {
    __CPROVER_assume(u_a <= g.count);
    __CPROVER_assume(u_b == TYPE_POISON || u_b >= g.count);
  }
  TypeId pair_u[2] = {u_a, u_b};
  assert(v2_union(&g, pair_u, 2u) == TYPE_POISON);

  /* 2. v2_instantiate: TYPE_POISON or OOB source/argument/parameter always yields TYPE_POISON
   *    and leaves g.instances unpolluted (NULL). */
  TypeMapper mapper = {.parameter = ID_PARAM_T, .argument = TYPE_NUMBER, .next = NULL};
  assert(v2_instantiate(&g, TYPE_POISON, mapper) == TYPE_POISON);
  assert(v2_instantiate(&g, g.count, mapper) == TYPE_POISON);
  TypeMapper poison_arg = {.parameter = ID_PARAM_T, .argument = TYPE_POISON, .next = NULL};
  assert(v2_instantiate(&g, ID_PARAM_T, poison_arg) == TYPE_POISON);
  /* 置換先に仮引数が現れなくても、poisonの実引数は結果を汚染する。 */
  assert(v2_instantiate(&g, TYPE_NUMBER, poison_arg) == TYPE_POISON);
  TypeMapper oob_arg = {.parameter = ID_PARAM_T, .argument = g.count, .next = NULL};
  assert(v2_instantiate(&g, ID_PARAM_T, oob_arg) == TYPE_POISON);
  TypeMapper poison_param = {.parameter = TYPE_POISON, .argument = TYPE_NUMBER, .next = NULL};
  assert(v2_instantiate(&g, ID_PARAM_T, poison_param) == TYPE_POISON);
  /* Array<POISON>の置換はpoisonを含んだままで、健全な型に化けない。 */
  TypeId nested = v2_instantiate(&g, ID_ARR_POISON_T, mapper);
  assert(nested == TYPE_POISON ||
         (nested == ID_ARR_POISON_T && g.types[nested].base == TYPE_POISON));
  assert(g.instances == NULL);
}

#elif defined(VERIFY_V2_SOUNDNESS_RELATE)

/* Harness uses interned string constants (no string-literal parsing), so pointer equality
 * is exact for eq() and avoids bit-blasting 40+ strcmp loops in relate.c. */
static inline bool v2_soundness_eq_ptr(const char *a, const char *b) {
  return a == b;
}
#undef eq
#define eq(a, b) v2_soundness_eq_ptr((a), (b))
#define alloc_zero v2_soundness_alloc_zero
#include "v2/relate.c"
#undef alloc_zero

#define ASSERT_MAYBE(x, y) do { \
  assert(v2_relate(&g, (x), (y)) == REL_MAYBE); \
  const RelationEntry *entry = &g.relations[v2_relate_slot_index((x), (y))]; \
  assert(entry->from == (x) && entry->to == (y) && entry->result == REL_MAYBE); \
  assert(entry->epoch == rel_epoch && entry->maybe_epoch == maybe_epoch); \
} while (0)

static const char K_PROP_NEXT[] = "n";

void proof_v2_soundness_relate(void) {
  Arena arena = {0};
  enum {
    NTYPES = TYPE_LITERAL + 6,
    ID_ARR_POISON = TYPE_LITERAL + 0,
    ID_ARR_NUMBER = TYPE_LITERAL + 1,
    ID_REC_INCOMPLETE = TYPE_LITERAL + 2,
    ID_REC_A = TYPE_LITERAL + 3,
    ID_REC_B = TYPE_LITERAL + 4,
  };

  Property prop_a = {.name = K_PROP_NEXT, .type = ID_REC_A, .next = NULL};
  Property prop_b = {.name = K_PROP_NEXT, .type = ID_REC_B, .next = NULL};

  V2Type types_buf[NTYPES] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NEVER] = {.kind = TYPE_NEVER},
    [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [TYPE_ANY] = {.kind = TYPE_ANY},
    [ID_ARR_POISON] = {.kind = TYPE_ARRAY, .base = TYPE_POISON},
    [ID_ARR_NUMBER] = {.kind = TYPE_ARRAY, .base = TYPE_NUMBER},
    [ID_REC_INCOMPLETE] = {.kind = TYPE_RECORD, .incomplete = true},
    [ID_REC_A] = {.kind = TYPE_RECORD, .properties = &prop_a},
    [ID_REC_B] = {.kind = TYPE_RECORD, .properties = &prop_b},
  };

  RelationEntry rel_cache[V2_RELATION_SLOTS];
  memset(rel_cache, 0, sizeof(rel_cache));

  uint64_t rel_epoch = 1u, maybe_epoch = 1u;
  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 5u;
  g.capacity = NTYPES;
  g.relations = rel_cache;
  g.maybe_epoch = &maybe_epoch;
  g.relations_epoch = &rel_epoch;

  /* Check every cache field at an arbitrary slot, independently of the OOB pair. */
  if (nondet_bool()) {
    TypeId sym_from = nondet_uint32(), sym_to = nondet_uint32();
    __CPROVER_assume(sym_from >= g.count || sym_to >= g.count);
    assert(!v2_relate_is_cacheable(sym_from, sym_to, g.count));
    assert(!v2_relate_pair_in_bounds(sym_from, sym_to, g.count, 0));
    assert(v2_relate(&g, g.count, TYPE_NUMBER) == REL_MAYBE);
    assert(v2_relate(&g, TYPE_NUMBER, g.count) == REL_MAYBE);
    assert(v2_relate(&g, UINT32_MAX, TYPE_ANY) == REL_MAYBE);
    assert(v2_relate(&g, TYPE_ANY, UINT32_MAX) == REL_MAYBE);
    uint32_t index = nondet_uint32();
    __CPROVER_assume(index < V2_RELATION_SLOTS);
    const RelationEntry *entry = &rel_cache[index];
    assert(entry->from == 0u && entry->to == 0u && entry->result == 0);
    assert(entry->epoch == 0u && entry->maybe_epoch == 0u);
    assert(entry->from_uid == 0u && entry->to_uid == 0u);
    return;
  }

  /* Keep both arguments constant on every path that can publish a cache entry. */
  TypeId other = nondet_uint32();
  __CPROVER_assume(other < g.count);
  switch (other) {
#define CHECK_POISON_PAIR(id) case id: \
    if (nondet_bool()) { ASSERT_MAYBE(TYPE_POISON, id); } \
    else { ASSERT_MAYBE(id, TYPE_POISON); } \
    break
    CHECK_POISON_PAIR(ID_ARR_POISON);
    CHECK_POISON_PAIR(ID_ARR_NUMBER);
    CHECK_POISON_PAIR(ID_REC_A);
    CHECK_POISON_PAIR(ID_REC_B);
#undef CHECK_POISON_PAIR
    default:
      assert(other < TYPE_LITERAL || other == ID_REC_INCOMPLETE);
      if (nondet_bool()) {
        assert(v2_relate(&g, TYPE_POISON, other) == REL_MAYBE);
        assert(rel_cache[v2_relate_slot_index(TYPE_POISON, other)].epoch == 0u);
      } else {
        assert(v2_relate(&g, other, TYPE_POISON) == REL_MAYBE);
        assert(rel_cache[v2_relate_slot_index(other, TYPE_POISON)].epoch == 0u);
      }
  }
}

void proof_v2_soundness_relate_struct(void) {
  Arena arena = {0};
  enum {
    NTYPES = TYPE_LITERAL + 6,
    ID_ARR_POISON = TYPE_LITERAL + 0,
    ID_ARR_NUMBER = TYPE_LITERAL + 1,
    ID_REC_INCOMPLETE = TYPE_LITERAL + 2,
    ID_REC_A = TYPE_LITERAL + 3,
    ID_REC_B = TYPE_LITERAL + 4,
  };

  Property prop_a = {.name = K_PROP_NEXT, .type = ID_REC_A, .next = NULL};
  Property prop_b = {.name = K_PROP_NEXT, .type = ID_REC_B, .next = NULL};

  V2Type types_buf[NTYPES] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NEVER] = {.kind = TYPE_NEVER},
    [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [TYPE_ANY] = {.kind = TYPE_ANY},
    [ID_ARR_POISON] = {.kind = TYPE_ARRAY, .base = TYPE_POISON},
    [ID_ARR_NUMBER] = {.kind = TYPE_ARRAY, .base = TYPE_NUMBER},
    [ID_REC_INCOMPLETE] = {.kind = TYPE_RECORD, .incomplete = true},
    [ID_REC_A] = {.kind = TYPE_RECORD, .properties = &prop_a},
    [ID_REC_B] = {.kind = TYPE_RECORD, .properties = &prop_b},
  };

  RelationEntry rel_cache[V2_RELATION_SLOTS];
  memset(rel_cache, 0, sizeof(rel_cache));

  uint64_t rel_epoch = 1u, maybe_epoch = 1u;
  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 5u;
  g.capacity = NTYPES;
  g.relations = rel_cache;
  g.maybe_epoch = &maybe_epoch;
  g.relations_epoch = &rel_epoch;

  ASSERT_MAYBE(ID_ARR_POISON, ID_ARR_NUMBER);
  ASSERT_MAYBE(ID_ARR_NUMBER, ID_ARR_POISON);

  /* Reset cache so hash collisions at smaller CBMC slot counts cannot mask incomplete-record non-caching. */
  memset(rel_cache, 0, sizeof(rel_cache));
  assert(v2_relate(&g, ID_REC_INCOMPLETE, ID_REC_A) == REL_MAYBE);
  assert(g.relations[v2_relate_slot_index(ID_REC_INCOMPLETE, ID_REC_A)].epoch == 0u);
  assert(v2_relate(&g, ID_REC_A, ID_REC_INCOMPLETE) == REL_MAYBE);
  assert(g.relations[v2_relate_slot_index(ID_REC_A, ID_REC_INCOMPLETE)].epoch == 0u);

  /* 4. Coinductive cycle (recursive A vs B) discharges cleanly to REL_TRUE and populates cache. */
  assert(v2_relate(&g, ID_REC_A, ID_REC_B) == REL_TRUE);
  RelationEntry *cyc_slot = &g.relations[v2_relate_slot_index(ID_REC_A, ID_REC_B)];
  assert(cyc_slot->from == ID_REC_A && cyc_slot->to == ID_REC_B && cyc_slot->result == REL_TRUE);
}

/* ---- 以下、未対応kind・入れ子のpoison・再帰型 ---- */

static const char K_A[] = "a";
static const char K_B[] = "b";
static const char K_TAG[] = "t";
static const char K_BAD[] = "x";

enum {
  ID_R0 = TYPE_LITERAL + 0, /* 再帰レコード、または任意kindのスロット */
  ID_R1 = TYPE_LITERAL + 1,
  ID_R2 = TYPE_LITERAL + 2,
  ID_R3 = TYPE_LITERAL + 3,
  NSLOTS = TYPE_LITERAL + 4,
};

#define BASE_TYPES \
  [TYPE_ERROR] = {.kind = TYPE_ERROR}, [TYPE_POISON] = {.kind = TYPE_POISON}, \
  [TYPE_NEVER] = {.kind = TYPE_NEVER}, [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN}, \
  [TYPE_VOID] = {.kind = TYPE_VOID}, [TYPE_UNDEFINED] = {.kind = TYPE_UNDEFINED}, \
  [TYPE_NUMBER] = {.kind = TYPE_NUMBER}, [TYPE_STRING] = {.kind = TYPE_STRING}, \
  [TYPE_ANY] = {.kind = TYPE_ANY}

#define GRAPH(types_buf) \
  Arena arena = {0}; \
  RelationEntry rel_cache[V2_RELATION_SLOTS]; \
  memset(rel_cache, 0, sizeof(rel_cache)); \
  uint64_t rel_epoch = 1u, maybe_epoch = 1u; \
  TypeGraph g = {0}; \
  g.arena = &arena; \
  g.types = types_buf; \
  g.count = NSLOTS; \
  g.capacity = NSLOTS; \
  g.relations = rel_cache; \
  g.maybe_epoch = &maybe_epoch; \
  g.relations_epoch = &rel_epoch

static bool slot_is_empty(const TypeGraph *g, TypeId from, TypeId to) {
  const RelationEntry *e = &g->relations[v2_relate_slot_index(from, to)];
  return e->from != from || e->to != to;
}

/* 列挙外のV2TypeKindは、どちらの側でもREL_TRUEにならない。
   relate.cはkindを==と< TYPE_LITERALでしか比較しないので、列挙の直後と型幅の上端近くの2値を
   代表にする(kindを任意値にすると独立エンジンの経路が爆発する)。
   現行実装の戻り値はREL_MAYBEではなくREL_FALSEになる経路があるため、!= REL_TRUEを主張する。 */
static void unsupported_kind(int k) {
  V2Type types_buf[NSLOTS] = {BASE_TYPES,
    [ID_R0] = {.kind = (V2TypeKind)k},
    [ID_R1] = {.kind = TYPE_ARRAY, .base = TYPE_NUMBER},
  };
  GRAPH(types_buf);
  assert(v2_relate(&g, ID_R0, TYPE_NUMBER) != REL_TRUE);
  assert(v2_relate(&g, TYPE_NUMBER, ID_R0) != REL_TRUE);
  assert(v2_relate(&g, ID_R0, ID_R1) != REL_TRUE);
  assert(v2_relate(&g, ID_R1, ID_R0) != REL_TRUE);
}

void proof_v2_soundness_relate_unsupported(void) {
  unsupported_kind((int)TYPE_APPLICATION + 1);
  unsupported_kind(255);
}

/* unionの中のpoison。一致する腕が別にあるtarget unionはTRUEでよいが、
   poisonの腕だけが頼りの判定は世代付きのMAYBE。 */
void proof_v2_soundness_relate_union_poison(void) {
  Property source = {.name = K_BAD, .type = TYPE_NUMBER};
  Property target = {.name = K_BAD, .type = TYPE_NUMBER};
  TypeId pending[2] = {TYPE_NUMBER, ID_R3};
  TypeId with_poison[2] = {TYPE_NUMBER, TYPE_POISON};
  TypeId str_poison[2] = {TYPE_STRING, TYPE_POISON};
  V2Type types_buf[NSLOTS + 1] = {BASE_TYPES,
    [ID_R0] = {.kind = TYPE_UNION, .members = with_poison, .count = 2u},
    [ID_R1] = {.kind = TYPE_UNION, .members = str_poison, .count = 2u},
    [NSLOTS] = {.kind = TYPE_UNION, .members = pending, .count = 2u},
    [ID_R2] = {.kind = TYPE_RECORD, .properties = &source},
    [ID_R3] = {.kind = TYPE_RECORD, .incomplete = true},
  };
  GRAPH(types_buf);
  ASSERT_MAYBE(ID_R0, TYPE_NUMBER);
  ASSERT_MAYBE(TYPE_NUMBER, ID_R1);
  /* 契約: any/unknownの受け側は内部を調べない。 */
  assert(v2_relate(&g, ID_R0, TYPE_ANY) == REL_TRUE);
  assert(v2_relate(&g, ID_R0, TYPE_UNKNOWN) == REL_TRUE);

  /* Use a fresh comparison pair and preserve both UIDs and the relation epoch. */
  g.count = g.capacity = NSLOTS + 1;
  ASSERT_MAYBE(ID_R2, NSLOTS);
  assert(g.union_scratch != NULL);
  const UnionEntry *cached = &g.union_scratch->slots[v2_relate_union_slot(ID_R2, NSLOTS)];
  assert(cached->from == ID_R2 && cached->to == NSLOTS && cached->result == REL_MAYBE);
  assert(cached->epoch == rel_epoch && cached->maybe_epoch == maybe_epoch);
  types_buf[ID_R3].properties = &target;
  types_buf[ID_R3].incomplete = false;
  ++maybe_epoch;
  assert(v2_relate(&g, ID_R2, NSLOTS) == REL_TRUE);
}

void proof_v2_soundness_relate_poison_slot(void) {
  V2Type types_buf[NSLOTS] = {BASE_TYPES,
    [ID_R2] = {.kind = TYPE_POISON},
    [ID_R3] = {.kind = TYPE_POISON},
  };
  GRAPH(types_buf);
  ASSERT_MAYBE(ID_R2, TYPE_ANY);
  ASSERT_MAYBE(ID_R2, TYPE_UNKNOWN);
  ASSERT_MAYBE(ID_R2, ID_R3);
  ASSERT_MAYBE(TYPE_NUMBER, ID_R2);
  ASSERT_MAYBE(ID_R2, TYPE_NUMBER);
  /* Keep UIDs fixed to distinguish a cache hit from a fresh comparison. */
  types_buf[ID_R2].kind = TYPE_NUMBER;
  ASSERT_MAYBE(ID_R2, TYPE_NUMBER);
  ++maybe_epoch;
  assert(v2_relate(&g, ID_R2, TYPE_NUMBER) == REL_TRUE);
  types_buf[ID_R3].incomplete = true;
  assert(v2_relate(&g, ID_R3, TYPE_NUMBER) == REL_MAYBE);
  assert(slot_is_empty(&g, ID_R3, TYPE_NUMBER));
  assert(v2_relate(&g, TYPE_NUMBER, ID_R3) == REL_MAYBE);
  assert(slot_is_empty(&g, TYPE_NUMBER, ID_R3));
}

/* 相互再帰 A{b:B} B{a:A} と C{b:D} D{a:C} は停止してREL_TRUE。 */
void proof_v2_soundness_relate_mutual(void) {
  Property pa = {.name = K_B, .type = ID_R1};
  Property pb = {.name = K_A, .type = ID_R0};
  Property pc = {.name = K_B, .type = ID_R3};
  Property pd = {.name = K_A, .type = ID_R2};
  V2Type types_buf[NSLOTS] = {BASE_TYPES,
    [ID_R0] = {.kind = TYPE_RECORD, .properties = &pa},
    [ID_R1] = {.kind = TYPE_RECORD, .properties = &pb},
    [ID_R2] = {.kind = TYPE_RECORD, .properties = &pc},
    [ID_R3] = {.kind = TYPE_RECORD, .properties = &pd},
  };
  GRAPH(types_buf);
  assert(v2_relate(&g, ID_R0, ID_R2) == REL_TRUE);
  /* 公開されるのは根の組だけ。 */
  assert(slot_is_empty(&g, ID_R1, ID_R3));
  assert(v2_relate(&g, ID_R1, ID_R3) == REL_TRUE);
}

/* A{next:A, <second>:ta} と B{next:B, <second>:tb}。プロパティは両方の順序で確かめる。 */
static void self_cycle(TypeId ta, TypeId tb, Relation expected, bool next_first) {
  Property a_next = {.name = K_A, .type = ID_R0};
  Property b_next = {.name = K_A, .type = ID_R1};
  Property a_second = {.name = K_TAG, .type = ta};
  Property b_second = {.name = K_TAG, .type = tb};
  if (next_first) {
    a_next.next = &a_second;
    b_next.next = &b_second;
  } else {
    a_second.next = &a_next;
    b_second.next = &b_next;
  }
  V2Type types_buf[NSLOTS] = {BASE_TYPES,
    [ID_R0] = {.kind = TYPE_RECORD, .properties = next_first ? &a_next : &a_second},
    [ID_R1] = {.kind = TYPE_RECORD, .properties = next_first ? &b_next : &b_second},
  };
  GRAPH(types_buf);
  Relation first = v2_relate(&g, ID_R0, ID_R1);
  assert(first == expected);
  if (expected == REL_MAYBE)
    assert(slot_is_empty(&g, ID_R0, ID_R1));
  /* 2回目(キャッシュ経由を含む)も同じ判定。 */
  assert(v2_relate(&g, ID_R0, ID_R1) == expected);
}

void proof_v2_soundness_relate_cycle_mismatch(void) {
  self_cycle(TYPE_STRING, TYPE_NUMBER, REL_FALSE, true);
  self_cycle(TYPE_STRING, TYPE_NUMBER, REL_FALSE, false);
}

void proof_v2_soundness_relate_cycle_poison(void) {
  self_cycle(TYPE_POISON, TYPE_NUMBER, REL_MAYBE, true);
  self_cycle(TYPE_POISON, TYPE_NUMBER, REL_MAYBE, false);
}

#endif
