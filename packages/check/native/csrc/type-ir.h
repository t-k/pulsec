#ifndef PULSEC_CHECK_TYPE_IR_H
#define PULSEC_CHECK_TYPE_IR_H

#include <stdbool.h>
#include <stdint.h>

#include "pal.h"

/* Type kind constants matching proof/fstar/PulsecTypeIR.fst. */
#define PULSEC_TK_NEVER        0U
#define PULSEC_TK_ANY          1U
#define PULSEC_TK_UNKNOWN      2U
#define PULSEC_TK_PRIM         3U
#define PULSEC_TK_LITERAL      4U
#define PULSEC_TK_ARRAY        5U
#define PULSEC_TK_TUPLE        6U
#define PULSEC_TK_UNION        7U
#define PULSEC_TK_INTERSECTION 8U
#define PULSEC_TK_RECORD       9U
#define PULSEC_TK_FUNCTION     10U
#define PULSEC_TK_NOMINAL      11U
#define PULSEC_TK_TYPE_PARAM   12U

#define PULSEC_FLAG_READONLY   1U
#define PULSEC_FLAG_OPTIONAL   2U
#define PULSEC_INVALID_ID      0xffffffffU

/*
 * Fuel-bounded structural subtype check over flat arena arrays.
 * Returns false if any buffer capacity is below its declared count or if
 * `src`/`dst` are out of range.
 */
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
  );

#endif /* PULSEC_CHECK_TYPE_IR_H */
