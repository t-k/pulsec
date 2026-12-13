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

/*
 * Joins two independently narrowed branch environments (`then_env`, `else_env`)
 * into `out` based on branch reachability (`then_continues`, `else_continues`).
 * Returns false without modifying `out` when any buffer capacity is below `count`.
 */
bool pulsec_check_join_env_batch(
  _array const uint64_t *then_env,
  uint32_t then_size,
  _array const uint64_t *else_env,
  uint32_t else_size,
  _array uint64_t *out,
  uint32_t output_size,
  uint32_t count,
  bool then_continues,
  bool else_continues
)
  _requires(then_env._length >= then_size)
  _requires(else_env._length >= else_size)
  _requires(out._length >= output_size)
  _ensures(return == (count <= then_size && count <= else_size && count <= output_size))
  _ensures(!return ==> _forall(uint32_t k, k < output_size ==> out[k] == _old(out[k])))
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])));

/*
 * Widens closure-captured mutable variables back to their declared upper bound
 * while preserving current narrowed masks for uncaptured variables.
 * Returns false without modifying `out` when any buffer capacity is below `count`.
 */
bool pulsec_check_widen_captured_batch(
  _array const uint64_t *declared,
  uint32_t declared_size,
  _array const uint64_t *current,
  uint32_t current_size,
  _array const uint8_t *captured,
  uint32_t captured_size,
  _array uint64_t *out,
  uint32_t output_size,
  uint32_t count
)
  _requires(declared._length >= declared_size)
  _requires(current._length >= current_size)
  _requires(captured._length >= captured_size)
  _requires(out._length >= output_size)
  _ensures(return == (count <= declared_size && count <= current_size && count <= captured_size && count <= output_size))
  _ensures(!return ==> _forall(uint32_t k, k < output_size ==> out[k] == _old(out[k])))
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])));

#endif /* PULSEC_CHECK_TYPE_FLOW_H */
