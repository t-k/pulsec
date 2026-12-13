#include "type-ir.h"

#ifdef C2PULSE
extern bool PulsecTypeIR_is_subtype(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props,
  uint32_t src,
  uint32_t dst,
  uint32_t fuel
)
  _requires(n_types <= kinds._length && n_types <= flags._length &&
            n_types <= masks._length && n_types <= data_a._length &&
            n_types <= data_b._length && n_elems <= elems._length &&
            n_props <= prop_keys._length && n_props <= prop_types._length &&
            n_props <= prop_flags._length);
#else
#include "PulsecTypeIR.h"
#endif

bool pulsec_check_is_subtype(
  _array const uint8_t *kinds,
  uint32_t kinds_cap,
  _array const uint8_t *flags,
  uint32_t flags_cap,
  _array const uint64_t *masks,
  uint32_t masks_cap,
  _array const uint32_t *data_a,
  uint32_t data_a_cap,
  _array const uint32_t *data_b,
  uint32_t data_b_cap,
  _array const uint32_t *elems,
  uint32_t elems_cap,
  _array const uint32_t *prop_keys,
  uint32_t prop_keys_cap,
  _array const uint32_t *prop_types,
  uint32_t prop_types_cap,
  _array const uint8_t *prop_flags,
  uint32_t prop_flags_cap,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props,
  uint32_t src,
  uint32_t dst,
  uint32_t fuel
)
  _requires(kinds._length >= kinds_cap)
  _requires(flags._length >= flags_cap)
  _requires(masks._length >= masks_cap)
  _requires(data_a._length >= data_a_cap)
  _requires(data_b._length >= data_b_cap)
  _requires(elems._length >= elems_cap)
  _requires(prop_keys._length >= prop_keys_cap)
  _requires(prop_types._length >= prop_types_cap)
  _requires(prop_flags._length >= prop_flags_cap)
  _ensures(
    (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
     n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
     n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap ||
     src >= n_types || dst >= n_types) ==> !return
  )
{
  if (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
      n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
      n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap ||
      src >= n_types || dst >= n_types) {
    return false;
  }
#ifdef C2PULSE
  return PulsecTypeIR_is_subtype(
    kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
    n_types, n_elems, n_props, src, dst, fuel
  );
#else
  if (!kinds || !flags || !masks || !data_a || !data_b) {
    return false;
  }
  if (n_elems > 0U && !elems) {
    return false;
  }
  if (n_props > 0U && (!prop_keys || !prop_types || !prop_flags)) {
    return false;
  }
  return PulsecTypeIR_is_subtype(
    (uint8_t *)kinds,
    (uint8_t *)flags,
    (uint64_t *)masks,
    (uint32_t *)data_a,
    (uint32_t *)data_b,
    (uint32_t *)elems,
    (uint32_t *)prop_keys,
    (uint32_t *)prop_types,
    (uint8_t *)prop_flags,
    n_types,
    n_elems,
    n_props,
    src,
    dst,
    fuel
  );
#endif
}
