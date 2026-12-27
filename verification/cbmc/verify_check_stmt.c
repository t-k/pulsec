#include <assert.h>
#include <stdbool.h>
#include <stdint.h>

#include "type-ir.h"
#include "stmt-check.h"

void proof_check_stmt_exec(
  uint8_t op0, uint8_t op1,
  uint32_t a0, uint32_t b0, uint32_t c0,
  uint32_t a1, uint32_t b1, uint32_t c1,
  uint32_t cap_ops, uint32_t cap_vars,
  uint32_t n_elems, uint32_t n_props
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

  // number <: number | string, then {x: number, y: string} <: {x: number}.
  // Keep capacities fixed while truncating either logical range independently.
  __CPROVER_assume(n_elems <= 2U && n_props <= 3U);
  const uint8_t graph[5] = {
    PULSEC_TK_PRIM, PULSEC_TK_PRIM, PULSEC_TK_UNION, PULSEC_TK_RECORD, PULSEC_TK_RECORD
  };
  const uint8_t graph_flags[5] = { 0 };
  const uint64_t graph_masks[5] = { 1, 2, 0, 0, 0 };
  const uint32_t starts[5] = { 0, 0, 0, 0, 2 };
  const uint32_t lengths[5] = { 0, 0, 2, 2, 1 };
  const uint32_t members[2] = { 0, 1 };
  const uint32_t keys[3] = { 10, 20, 10 };
  const uint32_t types[3] = { 0, 1, 0 };
  const uint8_t attrs[3] = { 0 };
  const uint8_t checks[2] = { PULSEC_OP_CHECK_SUBTYPE, PULSEC_OP_CHECK_SUBTYPE };
  const uint32_t src[2] = { 0, 3 };
  const uint32_t dst[2] = { 2, 4 };
  const uint32_t options[2] = { 0, 0 };
  bool accepted = pulsec_check_stmts(
    graph, 5, graph_flags, 5, graph_masks, 5, starts, 5, lengths, 5,
    members, 2, keys, 3, types, 3, attrs, 3,
    checks, 2, src, 2, dst, 2, options, 2,
    decl_types, 2, flow_types, 2, var_flags, 2, var_depth, 2,
    5U, n_elems, n_props, 2U, 0U, 1U
  );
  assert(accepted == (n_elems == 2U && n_props == 3U));

  // Initialize with the union itself so only the assignment needs its members.
  const uint8_t writes[2] = { PULSEC_OP_DECL, PULSEC_OP_ASSIGN };
  const uint32_t slots[2] = { 0, 0 };
  const uint32_t operands[2] = { 2, 1 };
  const uint32_t init[2] = { (2U << 8) | PULSEC_VF_MUTABLE, 0 };
  bool assigned = pulsec_check_stmts(
    graph, 5, graph_flags, 5, graph_masks, 5, starts, 5, lengths, 5,
    members, 2, keys, 3, types, 3, attrs, 3,
    writes, 2, slots, 2, operands, 2, init, 2,
    decl_types, 2, flow_types, 2, var_flags, 2, var_depth, 2,
    5U, n_elems, n_props, 2U, 1U, 1U
  );
  assert(assigned == (n_elems == 2U));
  assert(flow_types[0] == (assigned ? 1U : 2U));
}
