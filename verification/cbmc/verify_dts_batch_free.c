#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#define TMT_SCALAR_SCANS 1
#include "dts-batch.c"

static bool nondet_bool(void);
static size_t nondet_size_t(void);

void proof_dts_batch_free_items(void) {
  /* NULL items pointer must be a safe no-op regardless of count. */
  tmt_dts_batch_free_items(NULL, 0U);
  tmt_dts_batch_free_items(NULL, 3U);

  size_t count = nondet_size_t();
  __CPROVER_assume(count <= 3U);

  tmt_dts_batch_item_t items[3];
  uint8_t borrowed[3];

  for (size_t i = 0U; i < count; i++) {
    borrowed[i] = (uint8_t)(0x41U + (uint8_t)i);
    items[i].size = 1U;
    items[i].is_tsx = false;
    items[i].check_utf8 = false;
    items[i].prescanned_ascii = false;
    items[i].dts_len = 0U;
    items[i].stripped_len = 0U;
    items[i].ascii = false;
    items[i].status = TMT_DTS_BATCH_FALLBACK;

    bool own = nondet_bool();
    items[i].owned_source = own;
    if (own) {
      /* Heap-owned source (or NULL on OOM / empty). */
      items[i].source = nondet_bool() ? (uint8_t *)malloc(1U) : NULL;
    } else {
      /* Caller-borrowed stack buffer (or NULL): MUST NOT be freed. */
      items[i].source = nondet_bool() ? &borrowed[i] : NULL;
    }

    items[i].dts = nondet_bool() ? (char *)malloc(1U) : NULL;
    items[i].stripped_js = nondet_bool() ? (char *)malloc(1U) : NULL;
  }

  /* First release: frees owned_source, dts, stripped_js; preserves borrowed buffers; zeroes fields. */
  tmt_dts_batch_free_items(items, count);

  for (size_t i = 0U; i < count; i++) {
    assert(items[i].source == NULL);
    assert(items[i].owned_source == false);
    assert(items[i].dts == NULL);
    assert(items[i].stripped_js == NULL);
    assert(borrowed[i] == (uint8_t)(0x41U + (uint8_t)i));
  }

  /* Second release on the same array must be idempotent (no double-free). */
  tmt_dts_batch_free_items(items, count);

  for (size_t i = 0U; i < count; i++) {
    assert(items[i].source == NULL);
    assert(items[i].owned_source == false);
    assert(items[i].dts == NULL);
    assert(items[i].stripped_js == NULL);
  }
}
