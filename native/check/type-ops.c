#include "type-ops.h"

#ifdef C2PULSE
extern bool PulsecTypeOps_lookup_prop(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t tid, uint32_t key_id, uint32_t fuel,
  uint32_t *out_type, uint8_t *out_flags
)
  _requires(n_types <= kinds._length && n_types <= flags._length &&
            n_types <= masks._length && n_types <= data_a._length &&
            n_types <= data_b._length && n_elems <= elems._length &&
            n_props <= prop_keys._length && n_props <= prop_types._length &&
            n_props <= prop_flags._length && tid < n_types);

extern bool PulsecTypeOps_check_call(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  _array const uint32_t *arg_tids,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props, uint32_t n_args,
  uint32_t fn_tid, uint32_t fuel,
  uint32_t *out_ret
)
  _requires(n_types <= kinds._length && n_types <= flags._length &&
            n_types <= masks._length && n_types <= data_a._length &&
            n_types <= data_b._length && n_elems <= elems._length &&
            n_props <= prop_keys._length && n_props <= prop_types._length &&
            n_props <= prop_flags._length && n_args <= arg_tids._length &&
            fn_tid < n_types);

extern bool PulsecTypeOps_check_binary_op(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint8_t op, uint32_t lhs, uint32_t rhs, uint32_t fuel
)
  _requires(n_types <= kinds._length && n_types <= flags._length &&
            n_types <= masks._length && n_types <= data_a._length &&
            n_types <= data_b._length && n_elems <= elems._length &&
            n_props <= prop_keys._length && n_props <= prop_types._length &&
            n_props <= prop_flags._length && lhs < n_types && rhs < n_types);

extern bool PulsecTypeOps_check_index(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t obj_tid, uint32_t idx_tid, uint32_t fuel,
  uint32_t *out_elem, uint8_t *out_flags
)
  _requires(n_types <= kinds._length && n_types <= flags._length &&
            n_types <= masks._length && n_types <= data_a._length &&
            n_types <= data_b._length && n_elems <= elems._length &&
            n_props <= prop_keys._length && n_props <= prop_types._length &&
            n_props <= prop_flags._length && obj_tid < n_types && idx_tid < n_types);
#else
#include "PulsecTypeOps.h"
#define PULSEC_ARENA_PTRS_VALID(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags, n_types, n_elems, n_props) \
  (!((n_types) > 0U && (!(kinds) || !(flags) || !(masks) || !(data_a) || !(data_b))) && \
   !((n_elems) > 0U && !(elems)) && \
   !((n_props) > 0U && (!(prop_keys) || !(prop_types) || !(prop_flags))))
#endif

bool pulsec_check_type_ops_caps(
  uint32_t kinds_cap,
  uint32_t flags_cap,
  uint32_t masks_cap,
  uint32_t data_a_cap,
  uint32_t data_b_cap,
  uint32_t elems_cap,
  uint32_t prop_keys_cap,
  uint32_t prop_types_cap,
  uint32_t prop_flags_cap,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props
)
  _ensures(
    return == (
      n_types <= kinds_cap && n_types <= flags_cap && n_types <= masks_cap &&
      n_types <= data_a_cap && n_types <= data_b_cap && n_elems <= elems_cap &&
      n_props <= prop_keys_cap && n_props <= prop_types_cap && n_props <= prop_flags_cap
    )
  )
{
  if (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
      n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
      n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap) {
    return false;
  }
  return true;
}

bool pulsec_check_lookup_prop(
  _array const uint8_t *kinds, uint32_t kinds_cap,
  _array const uint8_t *flags, uint32_t flags_cap,
  _array const uint64_t *masks, uint32_t masks_cap,
  _array const uint32_t *data_a, uint32_t data_a_cap,
  _array const uint32_t *data_b, uint32_t data_b_cap,
  _array const uint32_t *elems, uint32_t elems_cap,
  _array const uint32_t *prop_keys, uint32_t prop_keys_cap,
  _array const uint32_t *prop_types, uint32_t prop_types_cap,
  _array const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t tid, uint32_t key_id, uint32_t fuel,
  uint32_t *out_type, uint8_t *out_flags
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
     tid >= n_types) ==> !return
  )
{
#ifndef C2PULSE
  if (!out_type || !out_flags) {
    return false;
  }
#endif
  if (tid >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
#ifdef C2PULSE
  return PulsecTypeOps_lookup_prop(
    kinds, flags, masks, data_a, data_b, elems,
    prop_keys, prop_types, prop_flags,
    n_types, n_elems, n_props, tid, key_id, fuel, out_type, out_flags
  );
#else
  if (!PULSEC_ARENA_PTRS_VALID(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                               n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_lookup_prop(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, tid, key_id, fuel, out_type, out_flags
  );
#endif
}

bool pulsec_check_call(
  _array const uint8_t *kinds, uint32_t kinds_cap,
  _array const uint8_t *flags, uint32_t flags_cap,
  _array const uint64_t *masks, uint32_t masks_cap,
  _array const uint32_t *data_a, uint32_t data_a_cap,
  _array const uint32_t *data_b, uint32_t data_b_cap,
  _array const uint32_t *elems, uint32_t elems_cap,
  _array const uint32_t *prop_keys, uint32_t prop_keys_cap,
  _array const uint32_t *prop_types, uint32_t prop_types_cap,
  _array const uint8_t *prop_flags, uint32_t prop_flags_cap,
  _array const uint32_t *arg_tids, uint32_t arg_tids_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props, uint32_t n_args,
  uint32_t fn_tid, uint32_t fuel,
  uint32_t *out_ret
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
  _requires(arg_tids._length >= arg_tids_cap)
  _ensures(
    (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
     n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
     n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap ||
     n_args > arg_tids_cap || fn_tid >= n_types) ==> !return
  )
{
#ifndef C2PULSE
  if (!out_ret) {
    return false;
  }
#endif
  if (fn_tid >= n_types || n_args > arg_tids_cap) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
#ifdef C2PULSE
  return PulsecTypeOps_check_call(
    kinds, flags, masks, data_a, data_b, elems,
    prop_keys, prop_types, prop_flags, arg_tids,
    n_types, n_elems, n_props, n_args, fn_tid, fuel, out_ret
  );
#else
  if (n_args > 0U && !arg_tids) {
    return false;
  }
  if (!PULSEC_ARENA_PTRS_VALID(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                               n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_call(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    (uint32_t *)arg_tids, n_types, n_elems, n_props, n_args, fn_tid, fuel, out_ret
  );
#endif
}

bool pulsec_check_binary_op(
  _array const uint8_t *kinds, uint32_t kinds_cap,
  _array const uint8_t *flags, uint32_t flags_cap,
  _array const uint64_t *masks, uint32_t masks_cap,
  _array const uint32_t *data_a, uint32_t data_a_cap,
  _array const uint32_t *data_b, uint32_t data_b_cap,
  _array const uint32_t *elems, uint32_t elems_cap,
  _array const uint32_t *prop_keys, uint32_t prop_keys_cap,
  _array const uint32_t *prop_types, uint32_t prop_types_cap,
  _array const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint8_t op, uint32_t lhs, uint32_t rhs, uint32_t fuel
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
     lhs >= n_types || rhs >= n_types) ==> !return
  )
{
  if (lhs >= n_types || rhs >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
#ifdef C2PULSE
  return PulsecTypeOps_check_binary_op(
    kinds, flags, masks, data_a, data_b, elems,
    prop_keys, prop_types, prop_flags,
    n_types, n_elems, n_props, op, lhs, rhs, fuel
  );
#else
  if (!PULSEC_ARENA_PTRS_VALID(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                               n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_binary_op(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, op, lhs, rhs, fuel
  );
#endif
}

bool pulsec_check_index(
  _array const uint8_t *kinds, uint32_t kinds_cap,
  _array const uint8_t *flags, uint32_t flags_cap,
  _array const uint64_t *masks, uint32_t masks_cap,
  _array const uint32_t *data_a, uint32_t data_a_cap,
  _array const uint32_t *data_b, uint32_t data_b_cap,
  _array const uint32_t *elems, uint32_t elems_cap,
  _array const uint32_t *prop_keys, uint32_t prop_keys_cap,
  _array const uint32_t *prop_types, uint32_t prop_types_cap,
  _array const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t obj_tid, uint32_t idx_tid, uint32_t fuel,
  uint32_t *out_elem, uint8_t *out_flags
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
     obj_tid >= n_types || idx_tid >= n_types) ==> !return
  )
{
#ifndef C2PULSE
  if (!out_elem || !out_flags) {
    return false;
  }
#endif
  if (obj_tid >= n_types || idx_tid >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
#ifdef C2PULSE
  return PulsecTypeOps_check_index(
    kinds, flags, masks, data_a, data_b, elems,
    prop_keys, prop_types, prop_flags,
    n_types, n_elems, n_props, obj_tid, idx_tid, fuel, out_elem, out_flags
  );
#else
  if (!PULSEC_ARENA_PTRS_VALID(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                               n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_index(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, obj_tid, idx_tid, fuel, out_elem, out_flags
  );
#endif
}
