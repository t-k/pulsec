#ifndef PULSEC_CHECK_TYPE_OPS_H
#define PULSEC_CHECK_TYPE_OPS_H

#include <stdbool.h>
#include <stdint.h>

#include "pal.h"

/* Constants matching proof/fstar/PulsecTypeOps.fst. */
#define PULSEC_FLAG_REST        4U
#define PULSEC_KEY_INDEX_STRING 0xfffffff0U
#define PULSEC_KEY_INDEX_NUMBER 0xfffffff1U

#define PULSEC_BOP_ARITH        0U
#define PULSEC_BOP_ADD          1U
#define PULSEC_BOP_REL          2U
#define PULSEC_BOP_EQ           3U
#define PULSEC_BOP_IN           4U
#define PULSEC_BOP_INSTANCEOF   5U

/* PAL-verified capacity guard for type-ops arena calls. */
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
  );

#ifndef C2PULSE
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
);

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
);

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
);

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
);
#endif

#endif /* PULSEC_CHECK_TYPE_OPS_H */
