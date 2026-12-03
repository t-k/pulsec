#include "dts-batch.h"
#include "dts.h"
#include "fast-strip.h"
#include "lowering.h"

#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#endif

static void process_one_item(tmt_dts_batch_item_t *item, void **ws_slot) {
  item->dts = NULL;
  item->dts_len = 0;
  item->stripped_js = NULL;
  item->stripped_len = 0;
  item->ascii = false;
  item->status = TMT_DTS_BATCH_FALLBACK;

  bool is_ascii = item->prescanned_ascii;
  if (item->prescanned_ascii) {
    if (item->size == 0 || item->is_tsx) {
      return;
    }
  } else if (item->check_utf8) {
    const int pre = tmt_dts_prescan_utf8(item->source, item->size, &is_ascii);
    if (pre < 0) {
      item->status = TMT_DTS_BATCH_INVALID_UTF8;
      return;
    }
    if (pre == 0 || item->size == 0 || item->is_tsx) {
      return;
    }
  } else {
    if (item->size == 0 || item->is_tsx) {
      return;
    }
  }

  tmt_dts_result_t dts = (item->prescanned_ascii || item->check_utf8)
    ? tmt_emit_dts_prescanned(item->source, item->size, item->is_tsx, is_ascii)
    : tmt_emit_dts(item->source, item->size, item->is_tsx);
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

  /* Hybrid dispatch:
   * - Small/medium files (<32KB): run verified native Pulse emitter in parallel across worker threads
   *   so main-thread V8 CompileModule is completely avoided (scales linearly with cores).
   * - Large files (>=32KB): single-pass C11+SIMD fast-strip is ~4.5x faster than full Pulse lowering,
   *   and main-thread V8 validation of those few large files overlaps with background workers.
   * Under TMT_AUDIT_V8, never call tmt_emit_annotated_module_ws off the V8 main thread. */
#ifdef TMT_AUDIT_V8
  const bool prefer_fast_strip = true;
#else
  const bool prefer_fast_strip = (dts.ascii && item->size >= 32768U);
#endif

#ifndef TMT_AUDIT_V8
  if (!prefer_fast_strip && ws_slot) {
    if (!*ws_slot) *ws_slot = tmt_workspace_alloc();
    if (*ws_slot) {
      bool checked = false, complete = false, script = false, owned = false;
      tmt_parameter_route prop = TMT_PARAMETER_NONE;
      size_t out_len = 0;
      char *out = tmt_emit_annotated_module_ws(*ws_slot, (uint8_t *)item->source, item->size,
        TMT_ENUMS_UNKNOWN, false, true, &out_len, &checked, &complete, &script, &prop, NULL, &owned, UINT32_MAX);
      if (out && complete && !script) {
        if (owned) free(out);
        item->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
        return;
      }
      if (owned) free(out);
      if (!checked && prop == TMT_PARAMETER_NONE) {
        char *blank = tmt_workspace_out_buf(*ws_slot, (size_t)item->size + 1U);
        if (blank) {
          memcpy(blank, item->source, item->size);
          blank[item->size] = '\0';
          if (tmt_blank_type_only_chunk_ws(*ws_slot, (uint8_t *)item->source, item->size, blank, false)) {
            item->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
            return;
          }
        }
      }
    }
  }
#endif

  if (dts.ascii) {
    char *out_buf = (char *)malloc((size_t)item->size + 64U);
    if (out_buf) {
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
        free(out_buf);
        free(lb.data);
        free(lb.runs);
        if (item->status == TMT_DTS_BATCH_NATIVE_V8) return;
      } else {
        free(out_buf);
        free(lb.data);
        free(lb.runs);
      }
    }
  }

#ifndef TMT_AUDIT_V8
  if (prefer_fast_strip && ws_slot) {
    if (!*ws_slot) *ws_slot = tmt_workspace_alloc();
    if (*ws_slot) {
      bool checked = false, complete = false, script = false, owned = false;
      tmt_parameter_route prop = TMT_PARAMETER_NONE;
      size_t out_len = 0;
      char *out = tmt_emit_annotated_module_ws(*ws_slot, (uint8_t *)item->source, item->size,
        TMT_ENUMS_UNKNOWN, false, true, &out_len, &checked, &complete, &script, &prop, NULL, &owned, UINT32_MAX);
      if (out && complete && !script) {
        if (owned) free(out);
        item->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
        return;
      }
      if (owned) free(out);
    }
  }
#else
  (void)prefer_fast_strip;
  (void)ws_slot;
#endif
}

#ifdef _WIN32

typedef struct {
  tmt_dts_batch_item_t *items;
  size_t count;
  volatile LONG next_idx;
} batch_ctx_t;

static unsigned __stdcall batch_worker(void *arg) {
  batch_ctx_t *ctx = (batch_ctx_t *)arg;
  void *ws = NULL;
  for (;;) {
    const LONG idx = InterlockedIncrement(&ctx->next_idx) - 1;
    if (idx < 0 || (size_t)idx >= ctx->count) break;
    process_one_item(&ctx->items[(size_t)idx], &ws);
  }
  if (ws) tmt_workspace_free(ws);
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
    void *ws = NULL;
    for (size_t i = 0; i < count; i++) process_one_item(&items[i], &ws);
    if (ws) tmt_workspace_free(ws);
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

void tmt_dts_batch_run_pipelined(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_v8_validate_fn v8_fn) {
  (void)v8_fn;
  tmt_dts_batch_run(items, count, concurrency);
}

bool tmt_dts_batch_submit_async(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_batch_done_fn on_done, void *user_data) {
  (void)items;
  (void)count;
  (void)concurrency;
  (void)on_done;
  (void)user_data;
  return false;
}

#else

/* ============================================================================
 * Persistent POSIX thread pool (zero pthread_create overhead after first batch)
 * ============================================================================ */

enum { DTS_POOL_MAX_WORKERS = 16 };

typedef struct {
  pthread_mutex_t mu;
  pthread_cond_t work_cv;
  pthread_cond_t done_cv;
  pthread_cond_t idle_cv;
  pthread_t threads[DTS_POOL_MAX_WORKERS];
  uint32_t spawned;
  bool busy;                    /* True while a sync or async batch owns the pool */
  bool shutdown;
  /* Active job state */
  uint64_t generation;
  tmt_dts_batch_item_t *items;
  const size_t *order;
  atomic_uchar *ready_flags;
  size_t count;
  size_t large_count;
  uint32_t active_limit;
  atomic_size_t next_idx;
  atomic_uchar has_v8_work;
  uint32_t workers_finished;
  /* Direct async completion state (non-NULL iff current job is async) */
  tmt_dts_batch_done_fn async_on_done;
  void *async_user_data;
  size_t *async_heap_order;
  size_t async_stack_order[256];
  void *caller_ws;
} dts_pool_t;

static dts_pool_t g_pool = {
  .mu = PTHREAD_MUTEX_INITIALIZER,
  .work_cv = PTHREAD_COND_INITIALIZER,
  .done_cv = PTHREAD_COND_INITIALIZER,
  .idle_cv = PTHREAD_COND_INITIALIZER,
  .spawned = 0,
  .busy = false,
  .shutdown = false,
  .generation = 0,
  .order = NULL,
  .ready_flags = NULL,
  .async_on_done = NULL,
  .async_user_data = NULL,
  .async_heap_order = NULL,
  .caller_ws = NULL,
};

static void build_lpt_order(const tmt_dts_batch_item_t *items, size_t count, size_t *order, size_t *large_count_out) {
  size_t out_i = 0;
  for (size_t i = 0; i < count; i++) {
    if (items[i].size >= 32768U) order[out_i++] = i;
  }
  const size_t large_count = out_i;
  /* Order the large bucket descending so the largest file starts immediately on slot 0.
   * Use insertion sort only for small buckets (<=64); for larger buckets place the max at slot 0 in O(L). */
  if (large_count <= 64U) {
    for (size_t a = 1; a < large_count; a++) {
      const size_t key = order[a];
      const uint32_t ksz = items[key].size;
      size_t b = a;
      while (b > 0 && items[order[b - 1U]].size < ksz) {
        order[b] = order[b - 1U];
        b--;
      }
      order[b] = key;
    }
  } else {
    size_t max_pos = 0;
    uint32_t max_sz = items[order[0]].size;
    for (size_t a = 1; a < large_count; a++) {
      if (items[order[a]].size > max_sz) {
        max_sz = items[order[a]].size;
        max_pos = a;
      }
    }
    if (max_pos != 0) {
      const size_t tmp = order[0];
      order[0] = order[max_pos];
      order[max_pos] = tmp;
    }
  }
  for (size_t i = 0; i < count; i++) {
    if (items[i].size >= 12288U && items[i].size < 32768U) order[out_i++] = i;
  }
  for (size_t i = 0; i < count; i++) {
    if (items[i].size < 12288U) order[out_i++] = i;
  }
  if (large_count_out) *large_count_out = large_count;
}

static void *pool_worker_main(void *arg) {
  const uint32_t tid = (uint32_t)(uintptr_t)arg;
  uint64_t seen_gen = 0;
  void *ws = NULL;
  for (;;) {
    pthread_mutex_lock(&g_pool.mu);
    while (!g_pool.shutdown && (g_pool.generation == seen_gen || tid >= g_pool.active_limit)) {
      if (g_pool.generation != seen_gen) seen_gen = g_pool.generation;
      pthread_cond_wait(&g_pool.work_cv, &g_pool.mu);
    }
    if (g_pool.shutdown) {
      pthread_mutex_unlock(&g_pool.mu);
      if (ws) tmt_workspace_free(ws);
      return NULL;
    }
    seen_gen = g_pool.generation;
    tmt_dts_batch_item_t *items = g_pool.items;
    const size_t *order = g_pool.order;
    atomic_uchar *ready_flags = g_pool.ready_flags;
    const size_t count = g_pool.count;
    const size_t large_count = g_pool.large_count;
    pthread_mutex_unlock(&g_pool.mu);

    for (;;) {
      const size_t slot = atomic_fetch_add_explicit(&g_pool.next_idx, 1U, memory_order_relaxed);
      if (slot >= count) break;
      const size_t idx = order ? order[slot] : slot;
      process_one_item(&items[idx], &ws);
      if (ready_flags) {
        if (slot < large_count && items[idx].status == TMT_DTS_BATCH_NATIVE_V8) {
          atomic_store_explicit(&g_pool.has_v8_work, 1U, memory_order_release);
        }
        atomic_store_explicit(&ready_flags[slot], 1U, memory_order_release);
      }
    }

    tmt_dts_batch_done_fn done_cb = NULL;
    void *done_ud = NULL;
    size_t *heap_order = NULL;

    pthread_mutex_lock(&g_pool.mu);
    g_pool.workers_finished++;
    if (g_pool.workers_finished == g_pool.active_limit) {
      if (g_pool.async_on_done != NULL) {
        done_cb = g_pool.async_on_done;
        done_ud = g_pool.async_user_data;
        heap_order = g_pool.async_heap_order;
        g_pool.async_on_done = NULL;
        g_pool.async_user_data = NULL;
        g_pool.async_heap_order = NULL;
        g_pool.items = NULL;
        g_pool.order = NULL;
        g_pool.ready_flags = NULL;
        g_pool.count = 0;
        g_pool.busy = false;
        pthread_cond_broadcast(&g_pool.idle_cv);
      } else {
        pthread_cond_signal(&g_pool.done_cv);
      }
    }
    pthread_mutex_unlock(&g_pool.mu);

    if (heap_order) free(heap_order);
    if (done_cb) done_cb(done_ud);
  }
}

static void pool_shutdown_atexit(void) {
  /* Wait for any active sync or async batch to complete cleanly before shutting down. */
  pthread_mutex_lock(&g_pool.mu);
  while (g_pool.busy) {
    pthread_cond_wait(&g_pool.idle_cv, &g_pool.mu);
  }
  g_pool.shutdown = true;
  const uint32_t n = g_pool.spawned;
  pthread_cond_broadcast(&g_pool.work_cv);
  pthread_cond_broadcast(&g_pool.idle_cv);
  pthread_mutex_unlock(&g_pool.mu);
  for (uint32_t i = 0; i < n; i++) {
    pthread_join(g_pool.threads[i], NULL);
  }
  pthread_mutex_lock(&g_pool.mu);
  g_pool.spawned = 0;
  if (g_pool.caller_ws) {
    tmt_workspace_free(g_pool.caller_ws);
    g_pool.caller_ws = NULL;
  }
  pthread_mutex_unlock(&g_pool.mu);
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

bool tmt_dts_batch_submit_async(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_batch_done_fn on_done, void *user_data) {
  if (!items || count == 0 || !on_done) return false;

  size_t total_bytes = 0;
  for (size_t i = 0; i < count; i++) total_bytes += items[i].size;

  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > DTS_POOL_MAX_WORKERS) workers = DTS_POOL_MAX_WORKERS;
  if ((size_t)workers > count) workers = (uint32_t)count;
  if (total_bytes < 16384U) workers = 1U;

  pthread_mutex_lock(&g_pool.mu);
  if (g_pool.shutdown || g_pool.busy) {
    pthread_mutex_unlock(&g_pool.mu);
    return false;
  }
  /* Unlike sync (where caller thread is worker #0), async dispatches all `workers` to pool threads. */
  pool_ensure_workers(workers);
  const uint32_t spawned = g_pool.spawned;
  if (spawned == 0) {
    pthread_mutex_unlock(&g_pool.mu);
    return false;
  }
  const uint32_t active_limit = (workers <= spawned) ? workers : spawned;

  size_t *order = NULL;
  size_t *heap_order = NULL;
  if (active_limit > 1U && count > 1U) {
    if (count <= 256U) {
      order = g_pool.async_stack_order;
    } else {
      heap_order = (size_t *)malloc(count * sizeof(size_t));
      order = heap_order;
    }
    if (order) {
      build_lpt_order(items, count, order, NULL);
    }
  }

  g_pool.busy = true;
  g_pool.items = items;
  g_pool.order = order;
  g_pool.ready_flags = NULL;
  g_pool.count = count;
  g_pool.active_limit = active_limit;
  g_pool.async_on_done = on_done;
  g_pool.async_user_data = user_data;
  g_pool.async_heap_order = heap_order;
  atomic_store_explicit(&g_pool.next_idx, 0U, memory_order_relaxed);
  g_pool.workers_finished = 0;
  g_pool.generation++;
  pthread_cond_broadcast(&g_pool.work_cv);
  pthread_mutex_unlock(&g_pool.mu);
  return true;
}

void tmt_dts_batch_run_pipelined(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_v8_validate_fn v8_fn) {
  if (!items || count == 0) return;

  size_t total_bytes = 0;
  for (size_t i = 0; i < count; i++) total_bytes += items[i].size;

  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > DTS_POOL_MAX_WORKERS) workers = DTS_POOL_MAX_WORKERS;
  if ((size_t)workers > count) workers = (uint32_t)count;

  /* Small batches run fastest inline without wakeup synchronization overhead. */
  if (workers <= 1U || total_bytes < 16384U) {
    void *ws = NULL;
    for (size_t i = 0; i < count; i++) process_one_item(&items[i], &ws);
    if (ws) tmt_workspace_free(ws);
    return;
  }

  /* Spawn (workers - 1) background pool threads; caller thread participates as worker #0! */
  const uint32_t bg_want = workers - 1U;
  pthread_mutex_lock(&g_pool.mu);
  while (g_pool.busy && !g_pool.shutdown) {
    pthread_cond_wait(&g_pool.idle_cv, &g_pool.mu);
  }
  if (g_pool.shutdown) {
    pthread_mutex_unlock(&g_pool.mu);
    void *ws = NULL;
    for (size_t i = 0; i < count; i++) process_one_item(&items[i], &ws);
    if (ws) tmt_workspace_free(ws);
    return;
  }
  pool_ensure_workers(bg_want);
  const uint32_t spawned = g_pool.spawned;
  if (spawned == 0) {
    pthread_mutex_unlock(&g_pool.mu);
    void *ws = NULL;
    for (size_t i = 0; i < count; i++) process_one_item(&items[i], &ws);
    if (ws) tmt_workspace_free(ws);
    return;
  }

  /* Schedule large files first (O(N) 3-bucket LPT) to avoid long-tail worker stalls. */
  size_t stack_order[256];
  size_t *order = (count <= 256U) ? stack_order : (size_t *)malloc(count * sizeof(size_t));
  size_t large_count = 0;
  if (order) {
    build_lpt_order(items, count, order, &large_count);
  }

  atomic_uchar stack_ready[256];
  atomic_uchar *ready_flags = NULL;
  if (v8_fn && order && large_count > 0) {
    ready_flags = (count <= 256U) ? stack_ready : (atomic_uchar *)malloc(count * sizeof(atomic_uchar));
    if (ready_flags) {
      for (size_t i = 0; i < count; i++) atomic_init(&ready_flags[i], 0U);
    }
  }

  g_pool.busy = true;
  g_pool.async_on_done = NULL;
  g_pool.async_user_data = NULL;
  g_pool.async_heap_order = NULL;
  g_pool.items = items;
  g_pool.order = order;
  g_pool.ready_flags = ready_flags;
  g_pool.count = count;
  g_pool.large_count = large_count;
  const uint32_t active_limit = (bg_want <= spawned) ? bg_want : spawned;
  g_pool.active_limit = active_limit;
  /* When pipelining V8 validation, reserve slot 0 (largest file) for the main thread to start with 0us wakeup delay. */
  atomic_store_explicit(&g_pool.next_idx, (ready_flags && large_count > 0) ? 1U : 0U, memory_order_relaxed);
  atomic_store_explicit(&g_pool.has_v8_work, 0U, memory_order_relaxed);
  g_pool.workers_finished = 0;
  g_pool.generation++;
  pthread_cond_broadcast(&g_pool.work_cv);
  pthread_mutex_unlock(&g_pool.mu);

  if (ready_flags) {
    /* Immediately process + V8-validate the largest file (order[0]) on the main thread while workers wake up
     * and process order[1..count-1] in parallel. Zero wakeup latency on the critical path! */
    {
      tmt_dts_batch_item_t *it0 = &items[order[0]];
      process_one_item(it0, &g_pool.caller_ws);
      atomic_store_explicit(&ready_flags[0], 2U, memory_order_relaxed);
      if (it0->status == TMT_DTS_BATCH_NATIVE_V8 && it0->stripped_js != NULL) {
        if (v8_fn(it0->stripped_js, it0->stripped_len)) {
          it0->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
        } else {
          it0->status = TMT_DTS_BATCH_NATIVE_DEFER;
        }
      }
    }
    size_t validated_large = 1U;
    for (;;) {
      bool did_v8 = false;
      if (validated_large < large_count &&
          atomic_load_explicit(&g_pool.has_v8_work, memory_order_acquire) != 0U) {
        for (size_t s = 1U; s < large_count; s++) {
          if (atomic_load_explicit(&ready_flags[s], memory_order_acquire) == 1U) {
            atomic_store_explicit(&ready_flags[s], 2U, memory_order_relaxed);
            validated_large++;
            tmt_dts_batch_item_t *it = &items[order[s]];
            if (it->status == TMT_DTS_BATCH_NATIVE_V8 && it->stripped_js != NULL) {
              if (v8_fn(it->stripped_js, it->stripped_len)) {
                it->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
              } else {
                it->status = TMT_DTS_BATCH_NATIVE_DEFER;
              }
            }
            did_v8 = true;
            break;
          }
        }
      }
      if (did_v8) continue;

      /* No ready large file waiting for V8: immediately claim the next item on the main thread
       * (never idle-spin when large_count > workers, e.g. 50 large files on 3-4 core CI runners). */
      const size_t slot = atomic_fetch_add_explicit(&g_pool.next_idx, 1U, memory_order_relaxed);
      if (slot >= count) {
        if (validated_large >= large_count ||
            atomic_load_explicit(&g_pool.has_v8_work, memory_order_acquire) == 0U) break;
        sched_yield();
        continue;
      }
      const size_t idx = order[slot];
      tmt_dts_batch_item_t *it = &items[idx];
      process_one_item(it, &g_pool.caller_ws);
      if (slot < large_count) {
        atomic_store_explicit(&ready_flags[slot], 2U, memory_order_relaxed);
        validated_large++;
        if (it->status == TMT_DTS_BATCH_NATIVE_V8 && it->stripped_js != NULL) {
          if (v8_fn(it->stripped_js, it->stripped_len)) {
            it->status = TMT_DTS_BATCH_NATIVE_VERIFIED;
          } else {
            it->status = TMT_DTS_BATCH_NATIVE_DEFER;
          }
        }
      } else {
        atomic_store_explicit(&ready_flags[slot], 1U, memory_order_release);
      }
    }
  } else {
    /* Caller thread also claims and processes items immediately (zero idle wait!). */
    for (;;) {
      const size_t slot = atomic_fetch_add_explicit(&g_pool.next_idx, 1U, memory_order_relaxed);
      if (slot >= count) break;
      const size_t idx = order ? order[slot] : slot;
      process_one_item(&items[idx], &g_pool.caller_ws);
    }
  }

  pthread_mutex_lock(&g_pool.mu);
  while (g_pool.workers_finished < active_limit) {
    pthread_cond_wait(&g_pool.done_cv, &g_pool.mu);
  }
  g_pool.items = NULL;
  g_pool.order = NULL;
  g_pool.ready_flags = NULL;
  g_pool.count = 0;
  g_pool.busy = false;
  pthread_cond_broadcast(&g_pool.idle_cv);
  pthread_mutex_unlock(&g_pool.mu);

  if (ready_flags && ready_flags != stack_ready) free(ready_flags);
  if (order && order != stack_order) free(order);
}

void tmt_dts_batch_run(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency) {
  tmt_dts_batch_run_pipelined(items, count, concurrency, NULL);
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
