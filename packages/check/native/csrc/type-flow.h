#ifndef PULSEC_CHECK_TYPE_FLOW_H
#define PULSEC_CHECK_TYPE_FLOW_H

#include <stdbool.h>
#include <stdint.h>

#include "pal.h"

/*
 * Applies verified branch-join type-mask filtering over `count` slots.
 * Precondition: `out` does not alias `input` or `guard` (matches Pulse's
 * disjoint ownership in PulsecTypeFlow_join_batch).
 * Returns false without modifying `out` when any buffer capacity is smaller
 * than `count`.
 */
bool pulsec_check_join_batch(
  _array const uint64_t *input,
  uint32_t input_size,
  _array const uint64_t *guard,
  uint32_t guard_size,
  _array uint64_t *out,
  uint32_t output_size,
  uint32_t count,
  bool yes_continues,
  bool no_continues
)
  _requires(input._length >= input_size)
  _requires(guard._length >= guard_size)
  _requires(out._length >= output_size)
  _ensures(return == (count <= input_size && count <= guard_size && count <= output_size))
  _ensures(!return ==> _forall(uint32_t k, k < output_size ==> out[k] == _old(out[k])))
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])));

#endif /* PULSEC_CHECK_TYPE_FLOW_H */
