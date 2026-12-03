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
  bool prescanned_ascii;  /* true when input was already verified pure ASCII (valid UTF-8, no U+2028/U+2029). */
  bool owned_source;      /* true when `source` must be freed by tmt_dts_batch_free_items(). */
  /* Outputs filled exclusively by the single claiming worker thread. */
  char *dts;              /* Heap-allocated `.d.ts` output (or NULL). */
  size_t dts_len;
  char *stripped_js;      /* Heap-allocated fast-stripped JS for main-thread V8 check (or NULL). */
  size_t stripped_len;
  bool ascii;
  uint8_t status;
} tmt_dts_batch_item_t;

typedef bool (*tmt_dts_v8_validate_fn)(const char *js, size_t len);
typedef void (*tmt_dts_batch_done_fn)(void *user_data);

/*
 * Executes `tmt_emit_dts` across `count` items using a persistent OS thread pool
 * (falling back to inline execution for tiny batches where threading overhead exceeds work).
 * Pure C11, zero V8 calls, thread-safe. Preserves exact slot correspondence.
 */
void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency);

/*
 * Same as `tmt_dts_batch_run`, but when `v8_fn != NULL` and large files are present,
 * overlaps main-thread V8 syntax validation of completed large files with background worker
 * execution of the remaining files. Must only be called on the V8/JS main thread.
 */
void tmt_dts_batch_run_pipelined(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_v8_validate_fn v8_fn);

/*
 * Submits `items[0..count)` directly to the persistent POSIX worker pool without blocking
 * the caller thread. When all workers complete, invokes `on_done(user_data)` on the last
 * finishing worker thread. Returns `false` without calling `on_done` when direct dispatch
 * is unavailable (e.g. Windows, pool busy, shutdown in progress, or thread spawn failure).
 */
bool tmt_dts_batch_submit_async(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_batch_done_fn on_done, void *user_data);

/* Releases all heap buffers owned by `items[0..count)` (does not free `items` itself). */
void tmt_dts_batch_free_items(tmt_dts_batch_item_t *items, size_t count);

#endif
