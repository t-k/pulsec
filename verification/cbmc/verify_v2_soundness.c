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
 *          MUST return REL_MAYBE and MUST NOT pollute the coinductive cache.
 *        - Structural poison propagation: Array<POISON> vs Array<number> (both
 *          directions) MUST return REL_MAYBE and leave cache unpolluted.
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
  enum { NTYPES = TYPE_LITERAL + 2, ID_PARAM_T = TYPE_LITERAL + 0 };

  V2Type types_buf[NTYPES] = {
    [TYPE_ERROR] = {.kind = TYPE_ERROR},
    [TYPE_POISON] = {.kind = TYPE_POISON},
    [TYPE_NEVER] = {.kind = TYPE_NEVER},
    [TYPE_UNKNOWN] = {.kind = TYPE_UNKNOWN},
    [TYPE_NUMBER] = {.kind = TYPE_NUMBER},
    [TYPE_STRING] = {.kind = TYPE_STRING},
    [TYPE_ANY] = {.kind = TYPE_ANY},
    [ID_PARAM_T] = {.kind = TYPE_PARAMETER, .base = TYPE_UNKNOWN},
  };

  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 1u;
  g.capacity = NTYPES;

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
  TypeMapper oob_arg = {.parameter = ID_PARAM_T, .argument = g.count, .next = NULL};
  assert(v2_instantiate(&g, ID_PARAM_T, oob_arg) == TYPE_POISON);
  TypeMapper poison_param = {.parameter = TYPE_POISON, .argument = TYPE_NUMBER, .next = NULL};
  assert(v2_instantiate(&g, ID_PARAM_T, poison_param) == TYPE_POISON);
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

  RelationEntry rel_cache[4096];
  memset(rel_cache, 0, sizeof(rel_cache));

  uint64_t rel_epoch = 1u;
  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 5u;
  g.capacity = NTYPES;
  g.relations = rel_cache;
  g.relations_epoch = &rel_epoch;

  /* 1. ANY pair with TYPE_POISON or OOB MUST return REL_MAYBE and NEVER pollute cache.
   *    Zero recursion needed (--unwind 1) because v2_relate_pair_in_bounds rejects at depth 0. */
  TypeId r_from = nondet_uint32();
  TypeId r_to = nondet_uint32();
  bool from_bad = nondet_bool();
  if (from_bad) {
    __CPROVER_assume(r_from == TYPE_POISON || r_from >= g.count);
    __CPROVER_assume(r_to <= g.count + 2u);
  } else {
    __CPROVER_assume(r_from <= g.count + 2u);
    __CPROVER_assume(r_to == TYPE_POISON || r_to >= g.count);
  }
  assert(v2_relate(&g, r_from, r_to) == REL_MAYBE);
  RelationEntry *slot = &g.relations[v2_relate_slot_index(r_from, r_to)];
  assert(slot->from == 0u && slot->to == 0u && slot->result == REL_FALSE);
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

  RelationEntry rel_cache[4096];
  memset(rel_cache, 0, sizeof(rel_cache));

  uint64_t rel_epoch = 1u;
  TypeGraph g = {0};
  g.arena = &arena;
  g.types = types_buf;
  g.count = TYPE_LITERAL + 5u;
  g.capacity = NTYPES;
  g.relations = rel_cache;
  g.relations_epoch = &rel_epoch;

  /* 2. Structural poison propagation: Array<POISON> vs Array<number> -> REL_MAYBE, uncached. */
  assert(v2_relate(&g, ID_ARR_POISON, ID_ARR_NUMBER) == REL_MAYBE);
  assert(v2_relate(&g, ID_ARR_NUMBER, ID_ARR_POISON) == REL_MAYBE);
  assert(g.relations[v2_relate_slot_index(ID_ARR_POISON, ID_ARR_NUMBER)].from == 0u);
  assert(g.relations[v2_relate_slot_index(ID_ARR_NUMBER, ID_ARR_POISON)].from == 0u);

  /* 3. Incomplete record MUST NOT silently pass as REL_TRUE against a concrete record. */
  assert(v2_relate(&g, ID_REC_INCOMPLETE, ID_REC_A) != REL_TRUE);
  assert(v2_relate(&g, ID_REC_A, ID_REC_INCOMPLETE) != REL_TRUE);

  /* 4. Coinductive cycle (recursive A vs B) discharges cleanly to REL_TRUE and populates cache. */
  assert(v2_relate(&g, ID_REC_A, ID_REC_B) == REL_TRUE);
  RelationEntry *cyc_slot = &g.relations[v2_relate_slot_index(ID_REC_A, ID_REC_B)];
  assert(cyc_slot->from == ID_REC_A && cyc_slot->to == ID_REC_B && cyc_slot->result == REL_TRUE);
}

#endif
