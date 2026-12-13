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
