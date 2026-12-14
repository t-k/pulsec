#include <assert.h>
#include <stdbool.h>
#include <stdint.h>

#include "type-ir.h"
#include "stmt-check.h"

void proof_check_stmt_exec(
  uint8_t op0, uint8_t op1,
  uint32_t a0, uint32_t b0, uint32_t c0,
  uint32_t a1, uint32_t b1, uint32_t c1,
  uint32_t cap_ops, uint32_t cap_vars
)
{
  __CPROVER_assume(cap_ops <= 2U && cap_vars <= 2U);
  __CPROVER_assume(op0 <= 11U && op1 <= 11U);
  __CPROVER_assume(a0 <= 4U && b0 <= 4U && c0 <= 0x4ffU);
  __CPROVER_assume(a1 <= 4U && b1 <= 4U && c1 <= 0x4ffU);

  const uint8_t kinds[4] = { PULSEC_TK_NEVER, PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_PRIM };
  const uint8_t flags[4] = { 0, 0, 0, 0 };
  const uint64_t masks[4] = { 0, 1, 2, 3 };
  const uint32_t data_a[4] = { 0, 0, 0, 0 };
  const uint32_t data_b[4] = { 0, 0, 0, 0 };
  const uint32_t elems[1] = { 0 };
  const uint32_t prop_keys[1] = { 0 };
  const uint32_t prop_types[1] = { 0 };
  const uint8_t prop_flags[1] = { 0 };

  const uint8_t op_kinds[2] = { op0, op1 };
  const uint32_t op_a[2] = { a0, a1 };
  const uint32_t op_b[2] = { b0, b1 };
  const uint32_t op_c[2] = { c0, c1 };
  uint32_t decl_types[2] = { 0, 0 };
  uint32_t flow_types[2] = { 0, 0 };
  uint8_t var_flags[2] = { 0, 0 };
  uint8_t var_depth[2] = { 0, 0 };

  // kinds[] contains only NEVER and PRIM (non-recursive in is_subtype_coind),
  // so fuel=1U is semantically identical to fuel=2U while avoiding exponential
  // symbolic unwinding of recursive subtype branches (verified separately in verify_check_type_ir.c).
  bool ok = pulsec_check_stmts(
    kinds, 4, flags, 4, masks, 4, data_a, 4, data_b, 4,
    elems, 1, prop_keys, 1, prop_types, 1, prop_flags, 1,
    op_kinds, cap_ops, op_a, cap_ops, op_b, cap_ops, op_c, cap_ops,
    decl_types, cap_vars, flow_types, cap_vars, var_flags, cap_vars, var_depth, cap_vars,
    4U, 1U, 1U, 2U, 2U, 1U
  );

  if (cap_ops < 2U || cap_vars < 2U) {
    assert(!ok);
  }
}
