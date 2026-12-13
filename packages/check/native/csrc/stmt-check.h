#ifndef PULSEC_CHECK_STMT_CHECK_H
#define PULSEC_CHECK_STMT_CHECK_H

#include <stdbool.h>
#include <stdint.h>

#include "pal.h"

/* Instruction opcodes matching proof/fstar/PulsecStmtCheck.fst. */
#define PULSEC_OP_DECL          0U
#define PULSEC_OP_ASSIGN        1U
#define PULSEC_OP_CHECK_SUBTYPE 2U
#define PULSEC_OP_CHECK_VAR     3U
#define PULSEC_OP_NARROW        4U
#define PULSEC_OP_WIDEN_VAR     5U
#define PULSEC_OP_SCOPE_PUSH    6U
#define PULSEC_OP_SCOPE_POP     7U
#define PULSEC_OP_EXIT          8U
#define PULSEC_OP_SET_REACHABLE 9U
#define PULSEC_OP_MARK_USED     10U

#define PULSEC_VF_MUTABLE       1U
#define PULSEC_VF_USED          2U
#define PULSEC_VF_ACTIVE        4U
#define PULSEC_VF_KEEP_WIDE     8U
#define PULSEC_VF_REQUIRE_USED  16U

/*
 * Verified capacity guard for pulsec_check_stmts (checked by C-with-PAL).
 */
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
  ));

/*
 * Executes a verified statement/flow IR instruction stream against a
 * PulsecTypeIR arena using caller-provided variable state scratch buffers.
 * Returns false if any buffer capacity is below its declared count or if any
 * type/mutability/scope/unused check fails.
 */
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
);
#endif

#endif /* PULSEC_CHECK_STMT_CHECK_H */
