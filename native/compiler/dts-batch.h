#ifndef TMT_COMPILER_DTS_BATCH_H
#define TMT_COMPILER_DTS_BATCH_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
  TMT_DTS_BATCH_FALLBACK = 0,
  TMT_DTS_BATCH_NATIVE_V8 = 1,       /* dts emitted + fast-strip succeeded; caller validates stripped_js via V8 */
  TMT_DTS_BATCH_NATIVE_DEFER = 2,    /* dts emitted; caller validates source via Pulse/compile */
  TMT_DTS_BATCH_INVALID_UTF8 = 3,    /* input bytes are not valid UTF-8 */
  TMT_DTS_BATCH_NATIVE_VERIFIED = 4, /* dts emitted + self-verified in pure C11; no main-thread V8 check needed */
};

typedef struct {
  uint8_t *source;        /* UTF-8 input bytes (owned when owned_source=true, borrowed when false). */
  uint32_t size;
  bool is_tsx;
  bool check_utf8;        /* true for raw Uint8Array/Buffer, false for JS strings already decoded by N-API. */
  bool owned_source;      /* true when `source` must be freed by tmt_dts_batch_free_items(). */
  /* Outputs filled exclusively by the single claiming worker thread. */
  char *dts;              /* Heap-allocated `.d.ts` output (or NULL). */
  size_t dts_len;
  char *stripped_js;      /* Heap-allocated fast-stripped JS for main-thread V8 check (or NULL). */
  size_t stripped_len;
  bool ascii;
  uint8_t status;
} tmt_dts_batch_item_t;

/*
 * Executes `tmt_emit_dts` across `count` items using a persistent OS thread pool
 * (falling back to inline execution for tiny batches where threading overhead exceeds work).
 * Pure C11, zero V8 calls, thread-safe. Preserves exact slot correspondence.
 */
void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency);

/* Releases all heap buffers owned by `items[0..count)` (does not free `items` itself). */
void tmt_dts_batch_free_items(tmt_dts_batch_item_t *items, size_t count);

#endif
