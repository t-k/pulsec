#ifndef TMT_COMPILER_DTS_BATCH_H
#define TMT_COMPILER_DTS_BATCH_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
  TMT_DTS_BATCH_FALLBACK = 0,
  TMT_DTS_BATCH_NATIVE_V8 = 1,      /* dts emitted + fast-strip succeeded; caller validates stripped_js via V8 */
  TMT_DTS_BATCH_NATIVE_DEFER = 2,   /* dts emitted; caller validates source via Pulse/compile */
  TMT_DTS_BATCH_INVALID_UTF8 = 3,   /* input bytes are not valid UTF-8 */
};

typedef struct {
  uint8_t *source;        /* Owned UTF-8 input bytes (copied on main thread before dispatch). */
  uint32_t size;
  bool is_tsx;
  bool check_utf8;        /* true for raw Uint8Array/Buffer, false for JS strings already decoded by N-API. */
  /* Outputs filled exclusively by the single claiming worker thread. */
  char *dts;              /* Heap-allocated `.d.ts` output (or NULL). */
  size_t dts_len;
  char *stripped_js;      /* Heap-allocated fast-stripped JS for main-thread V8 check (or NULL). */
  size_t stripped_len;
  uint8_t status;
} tmt_dts_batch_item_t;

/*
 * Executes `tmt_emit_dts` (and pure-C11 fast-strip pre-verification) across `count` items
 * using up to `concurrency` OS worker threads. Pure C11, zero V8 calls, thread-safe.
 * Preserves exact slot correspondence: item `i` output is always written to `items[i]`.
 */
void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency);

/* Releases all heap buffers owned by `items[0..count)` (does not free `items` itself). */
void tmt_dts_batch_free_items(tmt_dts_batch_item_t *items, size_t count);

#endif
