#include <assert.h>
#include <stdbool.h>
#include <stdint.h>

#include "type-ir.h"
#include "type-ops.h"

extern uint8_t nondet_u8(void);
extern uint32_t nondet_u32(void);
extern uint64_t nondet_u64(void);

#define MAX_TYPES 6U
#define MAX_ELEMS 4U
#define MAX_PROPS 2U
#define MAX_ARGS  2U

void proof_check_type_ops(void) {
  /* Deterministic semantic checks: lookup_prop, check_call (overload + rest), binary_op, check_index. */
  uint8_t kinds[MAX_TYPES] = {
    PULSEC_TK_PRIM,     /* 0: number (mask 16) */
    PULSEC_TK_PRIM,     /* 1: string (mask 32) */
    PULSEC_TK_RECORD,   /* 2: { key1: number, [string]: string } */
    PULSEC_TK_FUNCTION, /* 3: (number) => string */
    PULSEC_TK_ARRAY,    /* 4: string[] */
    PULSEC_TK_LITERAL   /* 5: string literal key1 */
  };
  uint8_t flags[MAX_TYPES] = { 0, 0, 0, 0, 0, 0 };
  uint64_t masks[MAX_TYPES] = { 16ULL, 32ULL, 0ULL, 1ULL, 0ULL, 32ULL };
  uint32_t data_a[MAX_TYPES] = { 0U, 0U, 0U, 0U, 1U, 10U };
  uint32_t data_b[MAX_TYPES] = { 0U, 0U, 2U, 1U, 0U, 0U };
  uint32_t elems[MAX_ELEMS] = { 0U, 1U, 0U, 0U }; /* fn(0: number) => 1: string */
  uint32_t prop_keys[MAX_PROPS] = { 10U, PULSEC_KEY_INDEX_STRING };
  uint32_t prop_types[MAX_PROPS] = { 0U, 1U };
  uint8_t prop_flags[MAX_PROPS] = { 0U, 0U };

  uint32_t out_t = 0U;
  uint8_t out_f = 0U;

  /* Exact property hit */
  assert(pulsec_check_lookup_prop(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, 2U, 10U, 2U, &out_t, &out_f));
  assert(out_t == 0U);

  /* Index signature fallback */
  assert(pulsec_check_lookup_prop(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, 2U, 99U, 2U, &out_t, &out_f));
  assert(out_t == 1U);

  /* Valid call: fn(number) => string */
  uint32_t args_ok[1] = { 0U };
  uint32_t ret_t = 0U;
  assert(pulsec_check_call(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    args_ok, 1U, MAX_TYPES, MAX_ELEMS, MAX_PROPS, 1U, 3U, 2U, &ret_t));
  assert(ret_t == 1U);

  /* Invalid call: fn(string) rejected */
  uint32_t args_bad[1] = { 1U };
  assert(!pulsec_check_call(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    args_bad, 1U, MAX_TYPES, MAX_ELEMS, MAX_PROPS, 1U, 3U, 2U, &ret_t));

  /* Binary op: number - number valid; number === string rejected (TS2367) */
  assert(pulsec_check_binary_op(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, PULSEC_BOP_ARITH, 0U, 0U, 2U));
  assert(!pulsec_check_binary_op(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, PULSEC_BOP_EQ, 0U, 1U, 2U));

  /* Index access: string[][number] => string; record["key1"] => number */
  assert(pulsec_check_index(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, 4U, 0U, 2U, &out_t, &out_f));
  assert(out_t == 1U);
  assert(pulsec_check_index(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, 2U, 5U, 2U, &out_t, &out_f));
  assert(out_t == 0U);

  /* Null / OOB safety */
  assert(!pulsec_check_lookup_prop(
    0, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    MAX_TYPES, MAX_ELEMS, MAX_PROPS, 2U, 10U, 2U, &out_t, &out_f));
  assert(!pulsec_check_call(
    kinds, MAX_TYPES, flags, MAX_TYPES, masks, MAX_TYPES,
    data_a, MAX_TYPES, data_b, MAX_TYPES, elems, MAX_ELEMS,
    prop_keys, MAX_PROPS, prop_types, MAX_PROPS, prop_flags, MAX_PROPS,
    args_ok, 0U, MAX_TYPES, MAX_ELEMS, MAX_PROPS, 1U, 3U, 2U, &ret_t));

  /* Symbolic memory safety over arbitrary small arena */
  uint8_t sk[2]; uint8_t sf[2]; uint64_t sm[2]; uint32_t sa[2]; uint32_t sb[2];
  uint32_t se[2]; uint32_t spk[2]; uint32_t spt[2]; uint8_t spf[2]; uint32_t sarg[2];
  for (uint32_t i = 0U; i < 2U; i++) {
    sk[i] = nondet_u8(); sf[i] = nondet_u8(); sm[i] = nondet_u64();
    sa[i] = nondet_u32(); sb[i] = nondet_u32(); se[i] = nondet_u32();
    spk[i] = nondet_u32(); spt[i] = nondet_u32(); spf[i] = nondet_u8();
    sarg[i] = nondet_u32();
  }
  uint32_t nt = nondet_u32() % 3U;
  uint32_t ne = nondet_u32() % 3U;
  uint32_t np = nondet_u32() % 3U;
  uint32_t na = nondet_u32() % 3U;
  uint32_t t0 = nondet_u32();
  uint32_t t1 = nondet_u32();
  (void)pulsec_check_lookup_prop(sk, 2U, sf, 2U, sm, 2U, sa, 2U, sb, 2U, se, 2U,
                                 spk, 2U, spt, 2U, spf, 2U, nt, ne, np, t0, t1, 1U, &out_t, &out_f);
  (void)pulsec_check_call(sk, 2U, sf, 2U, sm, 2U, sa, 2U, sb, 2U, se, 2U,
                          spk, 2U, spt, 2U, spf, 2U, sarg, 2U, nt, ne, np, na, t0, 1U, &ret_t);
  (void)pulsec_check_binary_op(sk, 2U, sf, 2U, sm, 2U, sa, 2U, sb, 2U, se, 2U,
                               spk, 2U, spt, 2U, spf, 2U, nt, ne, np, nondet_u8(), t0, t1, 1U);
  (void)pulsec_check_index(sk, 2U, sf, 2U, sm, 2U, sa, 2U, sb, 2U, se, 2U,
                           spk, 2U, spt, 2U, spf, 2U, nt, ne, np, t0, t1, 1U, &out_t, &out_f);
}
