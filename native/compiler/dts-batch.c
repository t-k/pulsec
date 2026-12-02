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
  item->ascii = false;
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
  item->ascii = dts.ascii;

  if (dts.verified) {
    item->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
    return;
  }

  item->status = TMT_DTS_BATCH_NATIVE_DEFER;
  if (!dts.ascii) return;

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

#ifdef _WIN32

typedef struct {
  tmt_dts_batch_item_t *items;
  size_t count;
  volatile LONG next_idx;
} batch_ctx_t;

static unsigned __stdcall batch_worker(void *arg) {
  batch_ctx_t *ctx = (batch_ctx_t *)arg;
  for (;;) {
    const LONG idx = InterlockedIncrement(&ctx->next_idx) - 1;
    if (idx < 0 || (size_t)idx >= ctx->count) break;
    process_one_item(&ctx->items[(size_t)idx]);
  }
  return 0;
}

void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency) {
  if (!items || count == 0) return;
  size_t total_bytes = 0;
  for (size_t i = 0; i < count; i++) total_bytes += items[i].size;

  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > 32U) workers = 32U;
  if ((size_t)workers > count) workers = (uint32_t)count;

  if (workers <= 1U || total_bytes < 16384U) {
    for (size_t i = 0; i < count; i++) process_one_item(&items[i]);
    return;
  }

  batch_ctx_t ctx = { items, count, 0 };
  HANDLE handles[32];
  uint32_t spawned = 0;
  for (uint32_t i = 0; i < workers; i++) {
    uintptr_t h = _beginthreadex(NULL, 0, batch_worker, &ctx, 0, NULL);
    if (h == 0) break;
    handles[spawned++] = (HANDLE)h;
  }
  if (spawned == 0) {
    batch_worker(&ctx);
  } else {
    WaitForMultipleObjects(spawned, handles, TRUE, INFINITE);
    for (uint32_t i = 0; i < spawned; i++) CloseHandle(handles[i]);
  }
}

#else

/* ============================================================================
 * Persistent POSIX thread pool (zero pthread_create overhead after first batch)
 * ============================================================================ */

enum { DTS_POOL_MAX_WORKERS = 16 };

typedef struct {
  pthread_mutex_t call_mu;      /* Serializes concurrent callers to the pool */
  pthread_mutex_t mu;
  pthread_cond_t work_cv;
  pthread_cond_t done_cv;
  pthread_t threads[DTS_POOL_MAX_WORKERS];
  uint32_t spawned;
  bool shutdown;
  /* Active job state */
  uint64_t generation;
  tmt_dts_batch_item_t *items;
  size_t count;
  uint32_t active_limit;
  atomic_size_t next_idx;
  uint32_t workers_finished;
} dts_pool_t;

static dts_pool_t g_pool = {
  .call_mu = PTHREAD_MUTEX_INITIALIZER,
  .mu = PTHREAD_MUTEX_INITIALIZER,
  .work_cv = PTHREAD_COND_INITIALIZER,
  .done_cv = PTHREAD_COND_INITIALIZER,
  .spawned = 0,
  .shutdown = false,
  .generation = 0,
};

static void *pool_worker_main(void *arg) {
  const uint32_t tid = (uint32_t)(uintptr_t)arg;
  uint64_t seen_gen = 0;
  for (;;) {
    pthread_mutex_lock(&g_pool.mu);
    while (!g_pool.shutdown && g_pool.generation == seen_gen) {
      pthread_cond_wait(&g_pool.work_cv, &g_pool.mu);
    }
    if (g_pool.shutdown) {
      pthread_mutex_unlock(&g_pool.mu);
      return NULL;
    }
    seen_gen = g_pool.generation;
    tmt_dts_batch_item_t *items = g_pool.items;
    const size_t count = g_pool.count;
    const bool participate = (tid < g_pool.active_limit);
    pthread_mutex_unlock(&g_pool.mu);

    if (participate) {
      for (;;) {
        const size_t idx = atomic_fetch_add_explicit(&g_pool.next_idx, 1U, memory_order_relaxed);
        if (idx >= count) break;
        process_one_item(&items[idx]);
      }
    }

    pthread_mutex_lock(&g_pool.mu);
    g_pool.workers_finished++;
    if (g_pool.workers_finished == g_pool.spawned) {
      pthread_cond_signal(&g_pool.done_cv);
    }
    pthread_mutex_unlock(&g_pool.mu);
  }
}

static void pool_shutdown_atexit(void) {
  /* Serialize with active batch callers so in-flight generations finish cleanly before shutdown. */
  pthread_mutex_lock(&g_pool.call_mu);
  pthread_mutex_lock(&g_pool.mu);
  g_pool.shutdown = true;
  const uint32_t n = g_pool.spawned;
  pthread_cond_broadcast(&g_pool.work_cv);
  pthread_mutex_unlock(&g_pool.mu);
  for (uint32_t i = 0; i < n; i++) {
    pthread_join(g_pool.threads[i], NULL);
  }
  pthread_mutex_lock(&g_pool.mu);
  g_pool.spawned = 0;
  pthread_mutex_unlock(&g_pool.mu);
  pthread_mutex_unlock(&g_pool.call_mu);
}

static void pool_ensure_workers(uint32_t want) {
  if (want > DTS_POOL_MAX_WORKERS) want = DTS_POOL_MAX_WORKERS;
  if (g_pool.shutdown || g_pool.spawned >= want) return;
  if (g_pool.spawned == 0) {
    /* Register shutdown handler before spawning any persistent thread. */
    if (atexit(pool_shutdown_atexit) != 0) return;
  }
  while (g_pool.spawned < want) {
    const uint32_t id = g_pool.spawned;
    if (pthread_create(&g_pool.threads[id], NULL, pool_worker_main, (void *)(uintptr_t)id) != 0) break;
    g_pool.spawned++;
  }
}

void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency) {
  if (!items || count == 0) return;

  size_t total_bytes = 0;
  for (size_t i = 0; i < count; i++) total_bytes += items[i].size;

  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > DTS_POOL_MAX_WORKERS) workers = DTS_POOL_MAX_WORKERS;
  if ((size_t)workers > count) workers = (uint32_t)count;

  /* Small batches run fastest inline without wakeup synchronization overhead. */
  if (workers <= 1U || total_bytes < 16384U) {
    for (size_t i = 0; i < count; i++) process_one_item(&items[i]);
    return;
  }

  pthread_mutex_lock(&g_pool.call_mu);

  /* Spawn (workers - 1) background pool threads; caller thread participates as worker #0! */
  const uint32_t bg_want = workers - 1U;
  pthread_mutex_lock(&g_pool.mu);
  if (g_pool.shutdown) {
    pthread_mutex_unlock(&g_pool.mu);
    pthread_mutex_unlock(&g_pool.call_mu);
    for (size_t i = 0; i < count; i++) process_one_item(&items[i]);
    return;
  }
  pool_ensure_workers(bg_want);
  const uint32_t spawned = g_pool.spawned;
  if (spawned == 0) {
    pthread_mutex_unlock(&g_pool.mu);
    pthread_mutex_unlock(&g_pool.call_mu);
    for (size_t i = 0; i < count; i++) process_one_item(&items[i]);
    return;
  }

  g_pool.items = items;
  g_pool.count = count;
  g_pool.active_limit = bg_want;
  atomic_store_explicit(&g_pool.next_idx, 0U, memory_order_relaxed);
  g_pool.workers_finished = 0;
  g_pool.generation++;
  pthread_cond_broadcast(&g_pool.work_cv);
  pthread_mutex_unlock(&g_pool.mu);

  /* Caller thread also claims and processes items immediately (zero idle wait!). */
  for (;;) {
    const size_t idx = atomic_fetch_add_explicit(&g_pool.next_idx, 1U, memory_order_relaxed);
    if (idx >= count) break;
    process_one_item(&items[idx]);
  }

  pthread_mutex_lock(&g_pool.mu);
  while (g_pool.workers_finished < spawned) {
    pthread_cond_wait(&g_pool.done_cv, &g_pool.mu);
  }
  pthread_mutex_unlock(&g_pool.mu);

  pthread_mutex_unlock(&g_pool.call_mu);
}

#endif

void tmt_dts_batch_free_items(tmt_dts_batch_item_t *items, size_t count) {
  if (!items) return;
  for (size_t i = 0; i < count; i++) {
    if (items[i].owned_source) free(items[i].source);
    free(items[i].dts);
    free(items[i].stripped_js);
    items[i].source = NULL;
    items[i].owned_source = false;
    items[i].dts = NULL;
    items[i].stripped_js = NULL;
  }
}
