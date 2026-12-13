#include "stmt-check.h"

#ifndef C2PULSE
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

#ifndef C2PULSE
bool pulsec_check_stmts(
  const uint8_t *kinds, uint32_t kinds_cap,
  const uint8_t *flags, uint32_t flags_cap,
  const uint64_t *masks, uint32_t masks_cap,
  const uint32_t *data_a, uint32_t data_a_cap,
  const uint32_t *data_b, uint32_t data_b_cap,
  const uint32_t *elems, uint32_t elems_cap,
  const uint32_t *prop_keys, uint32_t prop_keys_cap,
  const uint32_t *prop_types, uint32_t prop_types_cap,
  const uint8_t *prop_flags, uint32_t prop_flags_cap,
  const uint8_t *op_kinds, uint32_t op_kinds_cap,
  const uint32_t *op_a, uint32_t op_a_cap,
  const uint32_t *op_b, uint32_t op_b_cap,
  const uint32_t *op_c, uint32_t op_c_cap,
  uint32_t *decl_types, uint32_t decl_types_cap,
  uint32_t *flow_types, uint32_t flow_types_cap,
  uint8_t *var_flags, uint32_t var_flags_cap,
  uint8_t *var_depth, uint32_t var_depth_cap,
  uint32_t n_types,
  uint32_t n_elems,
  uint32_t n_props,
  uint32_t n_ops,
  uint32_t n_vars,
  uint32_t fuel
)
{
  if (!pulsec_check_stmt_caps(
        kinds_cap, flags_cap, masks_cap, data_a_cap, data_b_cap, elems_cap,
        prop_keys_cap, prop_types_cap, prop_flags_cap,
        op_kinds_cap, op_a_cap, op_b_cap, op_c_cap,
        decl_types_cap, flow_types_cap, var_flags_cap, var_depth_cap,
        n_types, n_elems, n_props, n_ops, n_vars)) {
    return false;
  }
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
  if (n_vars > 0U && (!decl_types || !flow_types || !var_flags || !var_depth)) {
    return false;
  }
  return PulsecStmtCheck_check_stmts(
    (uint8_t *)kinds, (uint8_t *)flags, (uint64_t *)masks,
    (uint32_t *)data_a, (uint32_t *)data_b, (uint32_t *)elems,
    (uint32_t *)prop_keys, (uint32_t *)prop_types, (uint8_t *)prop_flags,
    (uint8_t *)op_kinds, (uint32_t *)op_a, (uint32_t *)op_b, (uint32_t *)op_c,
    decl_types, flow_types, var_flags, var_depth,
    n_types, n_elems, n_props, n_ops, n_vars, fuel
  );
}
#endif
