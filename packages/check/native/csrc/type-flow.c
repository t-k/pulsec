#include "type-flow.h"

#ifdef C2PULSE
/*
 * Contract mirroring the Pulse proof in proof/fstar/PulsecTypeFlow.fst.
 * Disjointness of `out` from read-only `input`/`guard` is enforced by PAL's
 * full permission on `out` versus fractional permissions on `const` arrays.
 */
extern void PulsecTypeFlow_join_batch(
  _array const uint64_t *input,
  _array const uint64_t *guard,
  _array uint64_t *out,
  uint32_t count,
  bool yes,
  bool no
)
  _requires(count <= input._length && count <= guard._length && count <= out._length)
  _ensures(out._length == _old(out._length))
  _ensures(_forall(uint32_t k, (k >= count && k < out._length) ==> out[k] == _old(out[k])));

extern void PulsecTypeFlow_join_env_batch(
  _array const uint64_t *then_env,
  _array const uint64_t *else_env,
  _array uint64_t *out,
  uint32_t count,
  bool then_ok,
  bool else_ok
)
  _requires(count <= then_env._length && count <= else_env._length && count <= out._length)
  _ensures(out._length == _old(out._length))
  _ensures(_forall(uint32_t k, (k >= count && k < out._length) ==> out[k] == _old(out[k])));

extern void PulsecTypeFlow_widen_captured_batch(
  _array const uint64_t *declared,
  _array const uint64_t *current,
  _array const uint8_t *captured,
  _array uint64_t *out,
  uint32_t count
)
  _requires(count <= declared._length && count <= current._length && count <= captured._length && count <= out._length)
  _ensures(out._length == _old(out._length))
  _ensures(_forall(uint32_t k, (k >= count && k < out._length) ==> out[k] == _old(out[k])));
#else
#include "Custard.h"
#endif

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
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])))
{
  if (count > input_size || count > guard_size || count > output_size) {
    return false;
  }
  if (count == 0U) {
    return true;
  }
#ifdef C2PULSE
  PulsecTypeFlow_join_batch(input, guard, out, count, yes_continues, no_continues);
#else
  if (!input || !guard || !out) {
    return false;
  }
  PulsecTypeFlow_join_batch(
    (uint64_t *)input,
    (uint64_t *)guard,
    out,
    count,
    yes_continues,
    no_continues
  );
#endif
  return true;
}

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
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])))
{
  if (count > then_size || count > else_size || count > output_size) {
    return false;
  }
  if (count == 0U) {
    return true;
  }
#ifdef C2PULSE
  PulsecTypeFlow_join_env_batch(then_env, else_env, out, count, then_continues, else_continues);
#else
  if (!then_env || !else_env || !out) {
    return false;
  }
  PulsecTypeFlow_join_env_batch(
    (uint64_t *)then_env,
    (uint64_t *)else_env,
    out,
    count,
    then_continues,
    else_continues
  );
#endif
  return true;
}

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
  _ensures(return ==> _forall(uint32_t k, (k >= count && k < output_size) ==> out[k] == _old(out[k])))
{
  if (count > declared_size || count > current_size || count > captured_size || count > output_size) {
    return false;
  }
  if (count == 0U) {
    return true;
  }
#ifdef C2PULSE
  PulsecTypeFlow_widen_captured_batch(declared, current, captured, out, count);
#else
  if (!declared || !current || !captured || !out) {
    return false;
  }
  PulsecTypeFlow_widen_captured_batch(
    (uint64_t *)declared,
    (uint64_t *)current,
    (uint8_t *)captured,
    out,
    count
  );
#endif
  return true;
}
