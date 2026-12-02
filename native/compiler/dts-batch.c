#include "dts-batch.h"
#include "dts.h"
#include "fast-strip.h"

#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#include <stdatomic.h>
#endif

static void process_one_item(tmt_dts_batch_item_t *item) {
  item->dts = NULL;
  item->dts_len = 0;
  item->stripped_js = NULL;
  item->stripped_len = 0;
  item->status = TMT_DTS_BATCH_FALLBACK;

  if (item->check_utf8 && !tmt_dts_valid_utf8(item->source, item->size)) {
    item->status = TMT_DTS_BATCH_INVALID_UTF8;
    return;
  }
  if (item->size == 0 || item->is_tsx) {
    return;
  }

  tmt_dts_result_t dts = tmt_emit_dts(item->source, item->size, item->is_tsx);
  if (!dts.ok) {
    return;
  }

  item->dts = dts.data;
  item->dts_len = dts.len;
  item->status = TMT_DTS_BATCH_NATIVE_DEFER;

  /* Check if pure ASCII so we can pre-run thread-safe fast-strip for instant main-thread V8 check. */
  bool is_ascii = true;
  for (uint32_t i = 0; i < item->size; i++) {
    if (item->source[i] >= 0x80U) {
      is_ascii = false;
      break;
    }
  }
  if (!is_ascii) return;

  char *out_buf = (char *)malloc((size_t)item->size + 64U);
  if (!out_buf) return;

  fs_lower_buf_t lb;
  memset(&lb, 0, sizeof(lb));
  bool edited = false;
  size_t out_len = 0;
  char *fs_out = tmt_fast_strip_module_ex(item->source, item->size, 0, false, out_buf, &out_len, &edited, &lb);
  if (fs_out) {
    if (fs_out == out_buf) {
      item->stripped_js = out_buf;
      item->stripped_len = out_len;
      item->status = TMT_DTS_BATCH_NATIVE_V8;
      free(lb.data);
      free(lb.runs);
      return;
    }
    if (fs_out == lb.data) {
      item->stripped_js = lb.data;
      item->stripped_len = out_len;
      item->status = TMT_DTS_BATCH_NATIVE_V8;
      free(out_buf);
      free(lb.runs);
      return;
    }
    /* fs_out == (char *)item->source (unmodified) */
    char *copy = (char *)malloc(out_len + 1U);
    if (copy) {
      memcpy(copy, fs_out, out_len);
      copy[out_len] = '\0';
      item->stripped_js = copy;
      item->stripped_len = out_len;
      item->status = TMT_DTS_BATCH_NATIVE_V8;
    }
  }
  free(out_buf);
  free(lb.data);
  free(lb.runs);
}

typedef struct {
  tmt_dts_batch_item_t *items;
  size_t count;
#ifdef _WIN32
  volatile LONG next_idx;
#else
  atomic_size_t next_idx;
#endif
} batch_ctx_t;

#ifdef _WIN32
static unsigned __stdcall batch_worker(void *arg) {
  batch_ctx_t *ctx = (batch_ctx_t *)arg;
  for (;;) {
    const LONG idx = InterlockedIncrement(&ctx->next_idx) - 1;
    if (idx < 0 || (size_t)idx >= ctx->count) break;
    process_one_item(&ctx->items[(size_t)idx]);
  }
  return 0;
}
#else
static void *batch_worker(void *arg) {
  batch_ctx_t *ctx = (batch_ctx_t *)arg;
  for (;;) {
    const size_t idx = atomic_fetch_add_explicit(&ctx->next_idx, 1U, memory_order_relaxed);
    if (idx >= ctx->count) break;
    process_one_item(&ctx->items[idx]);
  }
  return NULL;
}
#endif

void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency) {
  if (!items || count == 0) return;

  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > 32U) workers = 32U;
  if ((size_t)workers > count) workers = (uint32_t)count;

  /* Single-worker fast path avoids thread creation overhead. */
  if (workers <= 1U) {
    for (size_t i = 0; i < count; i++) {
      process_one_item(&items[i]);
    }
    return;
  }

  batch_ctx_t ctx;
  ctx.items = items;
  ctx.count = count;

#ifdef _WIN32
  ctx.next_idx = 0;
  HANDLE handles[32];
  uint32_t spawned = 0;
  for (uint32_t i = 0; i < workers; i++) {
    uintptr_t h = _beginthreadex(NULL, 0, batch_worker, &ctx, 0, NULL);
    if (h == 0) break;
    handles[spawned++] = (HANDLE)h;
  }
  if (spawned == 0) {
    /* Fallback to inline execution if OS refused thread creation. */
    batch_worker(&ctx);
  } else {
    WaitForMultipleObjects(spawned, handles, TRUE, INFINITE);
    for (uint32_t i = 0; i < spawned; i++) CloseHandle(handles[i]);
  }
#else
  atomic_init(&ctx.next_idx, 0U);
  pthread_t threads[32];
  uint32_t spawned = 0;
  for (uint32_t i = 0; i < workers; i++) {
    if (pthread_create(&threads[spawned], NULL, batch_worker, &ctx) != 0) break;
    spawned++;
  }
  if (spawned == 0) {
    batch_worker(&ctx);
  } else {
    for (uint32_t i = 0; i < spawned; i++) {
      pthread_join(threads[i], NULL);
    }
  }
#endif
}

void tmt_dts_batch_free_items(tmt_dts_batch_item_t *items, size_t count) {
  if (!items) return;
  for (size_t i = 0; i < count; i++) {
    free(items[i].source);
    free(items[i].dts);
    free(items[i].stripped_js);
    items[i].source = NULL;
    items[i].dts = NULL;
    items[i].stripped_js = NULL;
  }
}
