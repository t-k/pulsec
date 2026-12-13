#include "type-ops.h"

#ifndef C2PULSE
#include "PulsecTypeOps.h"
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
    return <==> (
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

#ifndef C2PULSE
static bool arena_ptrs_valid(
  const uint8_t *kinds, const uint8_t *flags, const uint64_t *masks,
  const uint32_t *data_a, const uint32_t *data_b, const uint32_t *elems,
  const uint32_t *prop_keys, const uint32_t *prop_types, const uint8_t *prop_flags,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props
) {
  if (n_types > 0U && (!kinds || !flags || !masks || !data_a || !data_b)) {
    return false;
  }
  if (n_elems > 0U && !elems) {
    return false;
  }
  if (n_props > 0U && (!prop_keys || !prop_types || !prop_flags)) {
    return false;
  }
  return true;
}

bool pulsec_check_lookup_prop(
  const uint8_t *kinds, uint32_t kinds_cap,
  const uint8_t *flags, uint32_t flags_cap,
  const uint64_t *masks, uint32_t masks_cap,
  const uint32_t *data_a, uint32_t data_a_cap,
  const uint32_t *data_b, uint32_t data_b_cap,
  const uint32_t *elems, uint32_t elems_cap,
  const uint32_t *prop_keys, uint32_t prop_keys_cap,
  const uint32_t *prop_types, uint32_t prop_types_cap,
  const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t tid, uint32_t key_id, uint32_t fuel,
  uint32_t *out_type, uint8_t *out_flags
) {
  if (!out_type || !out_flags || tid >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
  if (!arena_ptrs_valid(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                        n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_lookup_prop(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, tid, key_id, fuel, out_type, out_flags
  );
}

bool pulsec_check_call(
  const uint8_t *kinds, uint32_t kinds_cap,
  const uint8_t *flags, uint32_t flags_cap,
  const uint64_t *masks, uint32_t masks_cap,
  const uint32_t *data_a, uint32_t data_a_cap,
  const uint32_t *data_b, uint32_t data_b_cap,
  const uint32_t *elems, uint32_t elems_cap,
  const uint32_t *prop_keys, uint32_t prop_keys_cap,
  const uint32_t *prop_types, uint32_t prop_types_cap,
  const uint8_t *prop_flags, uint32_t prop_flags_cap,
  const uint32_t *arg_tids, uint32_t arg_tids_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props, uint32_t n_args,
  uint32_t fn_tid, uint32_t fuel,
  uint32_t *out_ret
) {
  if (!out_ret || fn_tid >= n_types || n_args > arg_tids_cap) {
    return false;
  }
  if (n_args > 0U && !arg_tids) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
  if (!arena_ptrs_valid(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                        n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_call(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    (uint32_t *)arg_tids, n_types, n_elems, n_props, n_args, fn_tid, fuel, out_ret
  );
}

bool pulsec_check_binary_op(
  const uint8_t *kinds, uint32_t kinds_cap,
  const uint8_t *flags, uint32_t flags_cap,
  const uint64_t *masks, uint32_t masks_cap,
  const uint32_t *data_a, uint32_t data_a_cap,
  const uint32_t *data_b, uint32_t data_b_cap,
  const uint32_t *elems, uint32_t elems_cap,
  const uint32_t *prop_keys, uint32_t prop_keys_cap,
  const uint32_t *prop_types, uint32_t prop_types_cap,
  const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint8_t op, uint32_t lhs, uint32_t rhs, uint32_t fuel
) {
  if (lhs >= n_types || rhs >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
  if (!arena_ptrs_valid(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                        n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_binary_op(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, op, lhs, rhs, fuel
  );
}

bool pulsec_check_index(
  const uint8_t *kinds, uint32_t kinds_cap,
  const uint8_t *flags, uint32_t flags_cap,
  const uint64_t *masks, uint32_t masks_cap,
  const uint32_t *data_a, uint32_t data_a_cap,
  const uint32_t *data_b, uint32_t data_b_cap,
  const uint32_t *elems, uint32_t elems_cap,
  const uint32_t *prop_keys, uint32_t prop_keys_cap,
  const uint32_t *prop_types, uint32_t prop_types_cap,
  const uint8_t *prop_flags, uint32_t prop_flags_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t obj_tid, uint32_t idx_tid, uint32_t fuel,
  uint32_t *out_elem, uint8_t *out_flags
) {
  if (!out_elem || !out_flags || obj_tid >= n_types || idx_tid >= n_types) {
    return false;
  }
  if (!pulsec_check_type_ops_caps(kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap,
                                  elems_cap, prop_keys_cap, prop_types_cap, prop_flags_cap,
                                  n_types, n_elems, n_props)) {
    return false;
  }
  if (!arena_ptrs_valid(kinds, flags, masks, data_a, data_b, elems, prop_keys, prop_types, prop_flags,
                        n_types, n_elems, n_props)) {
    return false;
  }
  return PulsecTypeOps_check_index(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    n_types, n_elems, n_props, obj_tid, idx_tid, fuel, out_elem, out_flags
  );
}
#endif
