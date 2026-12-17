#include "stmt-check.h"

#ifdef C2PULSE
extern bool PulsecStmtCheck_check_stmts(
  _array const uint8_t *kinds,
  _array const uint8_t *flags,
  _array const uint64_t *masks,
  _array const uint32_t *data_a,
  _array const uint32_t *data_b,
  _array const uint32_t *elems,
  _array const uint32_t *prop_keys,
  _array const uint32_t *prop_types,
  _array const uint8_t *prop_flags,
  _array const uint8_t *op_kinds,
  _array const uint32_t *op_a,
  _array const uint32_t *op_b,
  _array const uint32_t *op_c,
  _array uint32_t *decl_types,
  _array uint32_t *flow_types,
  _array uint8_t *v_flags,
  _array uint8_t *v_depth,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props,
  uint32_t n_ops,
  uint32_t n_vars,
  uint32_t fuel
)
  _requires(
    n_types <= kinds._length && n_types <= flags._length && n_types <= masks._length &&
    n_types <= data_a._length && n_types <= data_b._length && n_elems <= elems._length &&
    n_props <= prop_keys._length && n_props <= prop_types._length && n_props <= prop_flags._length &&
    n_ops <= op_kinds._length && n_ops <= op_a._length && n_ops <= op_b._length && n_ops <= op_c._length &&
    n_vars <= decl_types._length && n_vars <= flow_types._length &&
    n_vars <= v_flags._length && n_vars <= v_depth._length
  )
  _ensures(decl_types._length == _old(decl_types._length))
  _ensures(flow_types._length == _old(flow_types._length))
  _ensures(v_flags._length == _old(v_flags._length))
  _ensures(v_depth._length == _old(v_depth._length));
#else
#include "PulsecStmtCheck.h"
#endif

bool pulsec_check_stmt_caps(
  uint32_t kinds_cap, uint32_t flags_cap, uint32_t masks_cap,
  uint32_t data_a_cap, uint32_t data_b_cap, uint32_t elems_cap,
  uint32_t prop_keys_cap, uint32_t prop_types_cap, uint32_t prop_flags_cap,
  uint32_t op_kinds_cap, uint32_t op_a_cap, uint32_t op_b_cap, uint32_t op_c_cap,
  uint32_t decl_types_cap, uint32_t flow_types_cap,
  uint32_t var_flags_cap, uint32_t var_depth_cap,
  uint32_t n_types, uint32_t n_elems, uint32_t n_props,
  uint32_t n_ops, uint32_t n_vars
)
  _ensures(return == (
    n_types <= kinds_cap && n_types <= flags_cap && n_types <= masks_cap &&
    n_types <= data_a_cap && n_types <= data_b_cap && n_elems <= elems_cap &&
    n_props <= prop_keys_cap && n_props <= prop_types_cap && n_props <= prop_flags_cap &&
    n_ops <= op_kinds_cap && n_ops <= op_a_cap && n_ops <= op_b_cap && n_ops <= op_c_cap &&
    n_vars <= decl_types_cap && n_vars <= flow_types_cap &&
    n_vars <= var_flags_cap && n_vars <= var_depth_cap
  ))
{
  if (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
      n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
      n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap ||
      n_ops > op_kinds_cap || n_ops > op_a_cap || n_ops > op_b_cap || n_ops > op_c_cap ||
      n_vars > decl_types_cap || n_vars > flow_types_cap ||
      n_vars > var_flags_cap || n_vars > var_depth_cap) {
    return false;
  }
  return true;
}

bool pulsec_check_stmts(
  _array const uint8_t *kinds, uint32_t kinds_cap,
  _array const uint8_t *flags, uint32_t flags_cap,
  _array const uint64_t *masks, uint32_t masks_cap,
  _array const uint32_t *data_a, uint32_t data_a_cap,
  _array const uint32_t *data_b, uint32_t data_b_cap,
  _array const uint32_t *elems, uint32_t elems_cap,
  _array const uint32_t *prop_keys, uint32_t prop_keys_cap,
  _array const uint32_t *prop_types, uint32_t prop_types_cap,
  _array const uint8_t *prop_flags, uint32_t prop_flags_cap,
  _array const uint8_t *op_kinds, uint32_t op_kinds_cap,
  _array const uint32_t *op_a, uint32_t op_a_cap,
  _array const uint32_t *op_b, uint32_t op_b_cap,
  _array const uint32_t *op_c, uint32_t op_c_cap,
  _array uint32_t *decl_types, uint32_t decl_types_cap,
  _array uint32_t *flow_types, uint32_t flow_types_cap,
  _array uint8_t *v_flags, uint32_t v_flags_cap,
  _array uint8_t *v_depth, uint32_t v_depth_cap,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props,
  uint32_t n_ops,
  uint32_t n_vars,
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
  _requires(op_kinds._length >= op_kinds_cap)
  _requires(op_a._length >= op_a_cap)
  _requires(op_b._length >= op_b_cap)
  _requires(op_c._length >= op_c_cap)
  _requires(decl_types._length >= decl_types_cap)
  _requires(flow_types._length >= flow_types_cap)
  _requires(v_flags._length >= v_flags_cap)
  _requires(v_depth._length >= v_depth_cap)
  _ensures(decl_types._length == _old(decl_types._length))
  _ensures(flow_types._length == _old(flow_types._length))
  _ensures(v_flags._length == _old(v_flags._length))
  _ensures(v_depth._length == _old(v_depth._length))
  _ensures(
    (n_types > kinds_cap || n_types > flags_cap || n_types > masks_cap ||
     n_types > data_a_cap || n_types > data_b_cap || n_elems > elems_cap ||
     n_props > prop_keys_cap || n_props > prop_types_cap || n_props > prop_flags_cap ||
     n_ops > op_kinds_cap || n_ops > op_a_cap || n_ops > op_b_cap || n_ops > op_c_cap ||
     n_vars > decl_types_cap || n_vars > flow_types_cap ||
     n_vars > v_flags_cap || n_vars > v_depth_cap) ==> !return
  )
{
  if (!pulsec_check_stmt_caps(
        kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap, elems_cap,
        prop_keys_cap, prop_types_cap, prop_flags_cap,
        op_kinds_cap, op_a_cap, op_b_cap, op_c_cap,
        decl_types_cap, flow_types_cap, v_flags_cap, v_depth_cap,
        n_types, n_elems, n_props, n_ops, n_vars)) {
    return false;
  }
#ifdef C2PULSE
  return PulsecStmtCheck_check_stmts(
    kinds, flags, masks, data_a, data_b, elems,
    prop_keys, prop_types, prop_flags,
    op_kinds, op_a, op_b, op_c,
    decl_types, flow_types, v_flags, v_depth,
    n_types, n_elems, n_props, n_ops, n_vars, fuel
  );
#else
  if (n_types > 0U && (!kinds || !flags || !masks || !data_a || !data_b)) {
    return false;
  }
  if (n_elems > 0U && !elems) {
    return false;
  }
  if (n_props > 0U && (!prop_keys || !prop_types || !prop_flags)) {
    return false;
  }
  if (n_ops > 0U && (!op_kinds || !op_a || !op_b || !op_c)) {
    return false;
  }
  if (n_vars > 0U && (!decl_types || !flow_types || !v_flags || !v_depth)) {
    return false;
  }
  return PulsecStmtCheck_check_stmts(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    (uint8_t *)op_kinds, (uint32_t *)op_a, (uint32_t *)op_b, (uint32_t *)op_c,
    decl_types, flow_types, v_flags, v_depth,
    n_types, n_elems, n_props, n_ops, n_vars, fuel
  );
#endif
}
