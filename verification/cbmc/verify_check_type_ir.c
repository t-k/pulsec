#include <assert.h>
#include <stdbool.h>
#include <stdint.h>

#include "type-ir.h"

void proof_check_type_ir(
  uint64_t m0, uint64_t m1,
  uint8_t f0, uint8_t f1,
  uint32_t src, uint32_t dst,
  uint32_t cap_types, uint32_t cap_elems, uint32_t cap_props
)
{
  __CPROVER_assume(src <= 8U && dst <= 8U);
  __CPROVER_assume(cap_types <= 8U && cap_elems <= 4U && cap_props <= 2U);

  /*
   * 8-node arena:
   * 0: never
   * 1: any
   * 2: unknown
   * 3: prim(m0)
   * 4: prim(m1)
   * 5: array(elem=3, flags=f0)
   * 6: array(elem=4, flags=f1)
   * 7: record(props=[0..1]: key=10, type=3, flags=f0)
   */
  const uint8_t kinds[8] = {
    PULSEC_TK_NEVER, PULSEC_TK_ANY, PULSEC_TK_UNKNOWN,
    PULSEC_TK_PRIM, PULSEC_TK_PRIM,
    PULSEC_TK_ARRAY, PULSEC_TK_ARRAY, PULSEC_TK_RECORD
  };
  const uint8_t flags[8] = { 0, 0, 0, 0, 0, f0, f1, 0 };
  const uint64_t masks[8] = { 0, 0, 0, m0, m1, 0, 0, 0 };
  const uint32_t data_a[8] = { 0, 0, 0, 0, 0, 3, 4, 0 };
  const uint32_t data_b[8] = { 0, 0, 0, 0, 0, 0, 0, 1 };
  const uint32_t elems[4] = { 3, 4, 3, 4 };
  const uint32_t prop_keys[2] = { 10, 20 };
  const uint32_t prop_types[2] = { 3, 4 };
  const uint8_t prop_flags[2] = { f0, f1 };

  bool ok = pulsec_check_is_subtype(
    kinds, cap_types, flags, cap_types, masks, cap_types,
    data_a, cap_types, data_b, cap_types,
    elems, cap_elems, prop_keys, cap_props, prop_types, cap_props, prop_flags, cap_props,
    8U, 4U, 2U, src, dst, 2U
  );

  bool cap_ok = (cap_types >= 8U && cap_elems >= 4U && cap_props >= 2U && src < 8U && dst < 8U);
  if (!cap_ok) {
    assert(!ok);
    return;
  }

  /* Reflexivity */
  if (src == dst) {
    assert(ok);
  }
  /* Bottom / Top */
  if (src == 0U) {
    assert(ok);
  }
  if (dst == 1U || dst == 2U) {
    assert(ok);
  }
  if (src == 1U && dst == 0U) {
    assert(!ok);
  }
  /* Primitive mask subtyping */
  if (src == 3U && dst == 4U) {
    assert(ok == ((m0 & ~m1) == 0ULL));
  }
  /* Array readonly + element covariance */
  if (src == 5U && dst == 6U) {
    bool ro_ok = ((f1 & PULSEC_FLAG_READONLY) != 0U) || ((f0 & PULSEC_FLAG_READONLY) == 0U);
    bool elem_ok = ((m0 & ~m1) == 0ULL);
    assert(ok == (ro_ok && elem_ok));
  }
}
