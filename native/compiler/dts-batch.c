#include "dts-batch.h"
#include "dts.h"
#include "fast-strip.h"
#include "lowering.h"
#include "pal.h"

#include <stdlib.h>
#include <string.h>

#ifndef C2PULSE
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#endif
#endif

static inline uint32_t dts_batch_worker_count(uint32_t concurrency, size_t count, uint32_t max_workers)
  _requires(count >= 1 && max_workers >= 1U)
  _ensures(return >= 1U && return <= max_workers && (size_t)return <= count)
{
  uint32_t workers = concurrency;
  if (workers < 1U) workers = 1U;
  if (workers > max_workers) workers = max_workers;
  if ((size_t)workers > count) workers = (uint32_t)count;
  return workers;
}

#if !defined(_WIN32) || defined(C2PULSE)
static inline uint32_t dts_batch_lpt_bucket(uint32_t size)
  _ensures(return <= 2U)
  _ensures((return == 0U) == (size >= 32768U))
  _ensures((return == 1U) == (size >= 12288U && size < 32768U))
  _ensures((return == 2U) == (size < 12288U))
{
  if (size >= 32768U) return 0U;
  if (size >= 12288U) return 1U;
  return 2U;
}

static inline void dts_batch_sort_large_bucket(
  _array const tmt_dts_batch_item_t *items,
  uint32_t count,
  _array uint32_t *order,
  uint32_t large_count)
  _requires(items._length == count && order._length == count && large_count <= count)
  _requires(_forall(uint32_t k, k < large_count ==> order[k] < count))
  _ensures(items._length == count && order._length == count)
  _ensures(_forall(uint32_t k, k < large_count ==> order[k] < count))
{
  /* Order the large bucket descending so the largest file starts immediately on slot 0.
   * Use insertion sort only for small buckets (<=64); for larger buckets place the max at slot 0 in O(L). */
  if (large_count > 1U && large_count <= 64U)
    _ensures(items._length == count && order._length == count && _forall(uint32_t k, k < large_count ==> order[k] < count))
  {
    for (uint32_t a = 1U; a < large_count; a++)
      _invariant(_live(a))
      _invariant(a <= large_count && large_count <= count && items._length == count && order._length == count)
      _invariant(_forall(uint32_t k, k < large_count ==> order[k] < count))
      _decreases(large_count - a)
    {
      const uint32_t key = order[a];
      const uint32_t ksz = items[key].size;
      uint32_t b = a;
      while (b > 0U && items[order[b - 1U]].size < ksz)
        _invariant(_live(b))
        _invariant(b <= a && a < large_count && large_count <= count && items._length == count && order._length == count)
        _invariant(_forall(uint32_t k, k < large_count ==> order[k] < count))
        _decreases(b)
      {
        order[b] = order[b - 1U];
        b--;
      }
      order[b] = key;
    }
  } else if (large_count > 64U) {
    uint32_t max_pos = 0U;
    const uint32_t first_idx = order[max_pos];
    uint32_t max_sz = items[first_idx].size;
    for (uint32_t a = 1U; a < large_count; a++)
      _invariant(_live(a) && _live(max_pos) && _live(max_sz))
      _invariant(a <= large_count && max_pos < large_count && large_count <= count && items._length == count && order._length == count)
      _invariant(_forall(uint32_t k, k < large_count ==> order[k] < count))
      _decreases(large_count - a)
    {
      if (items[order[a]].size > max_sz) {
        max_sz = items[order[a]].size;
        max_pos = a;
      }
    }
    if (max_pos != 0U && max_pos < count) {
      const uint32_t tmp = order[0U];
      order[0U] = order[max_pos];
      order[max_pos] = tmp;
    }
  }
}

static inline void build_lpt_order(
  _array const tmt_dts_batch_item_t *items,
  uint32_t count,
  _array uint32_t *order,
  _out uint32_t *large_count_out)
  _requires(items._length == count && order._length == count)
  _ensures(*large_count_out <= count)
{
  uint32_t out_i = 0U;
  for (uint32_t i0 = 0U; i0 < count; i0++)
    _invariant(_live(i0) && _live(out_i))
    _invariant(i0 <= count && out_i <= i0 && items._length == count && order._length == count)
    _invariant(_forall(uint32_t k, k < out_i ==> order[k] < count))
    _decreases(count - i0)
  {
    if (dts_batch_lpt_bucket(items[i0].size) == 0U) {
      order[out_i] = i0;
      out_i++;
    }
  }
  const uint32_t large_count = out_i;
  dts_batch_sort_large_bucket(items, count, order, large_count);
  for (uint32_t i1 = 0U; i1 < count; i1++)
    _invariant(_live(i1) && _live(out_i) && _live(large_count))
    _invariant(i1 <= count && out_i <= count && large_count <= count && items._length == count && order._length == count)
    _decreases(count - i1)
  {
    if (dts_batch_lpt_bucket(items[i1].size) == 1U && out_i < count) {
      order[out_i] = i1;
      out_i++;
    }
  }
  for (uint32_t i2 = 0U; i2 < count; i2++)
    _invariant(_live(i2) && _live(out_i) && _live(large_count))
    _invariant(i2 <= count && out_i <= count && large_count <= count && items._length == count && order._length == count)
    _decreases(count - i2)
  {
    if (dts_batch_lpt_bucket(items[i2].size) == 2U && out_i < count) {
      order[out_i] = i2;
      out_i++;
    }
  }
  *large_count_out = large_count;
}
#endif

#ifndef C2PULSE
static void process_one_item(tmt_dts_batch_item_t *item, void **ws_slot) {
  item->dts = NULL;
  item->dts_len = 0;
  item->stripped_js = NULL;
  item->stripped_len = 0;
  item->ascii = false;
  item->status = TMT_DTS_BATCH_FALLBACK;

  bool is_ascii = item->prescanned_ascii;
  if (item->prescanned_ascii) {
    if (item->size == 0) {
      return;
    }
  } else if (item->check_utf8) {
    const int pre = tmt_dts_prescan_utf8(item->source, item->size, &is_ascii);
    if (pre < 0) {
      item->status = TMT_DTS_BATCH_INVALID_UTF8;
      return;
    }
    if (pre == 0 || item->size == 0) {
      return;
    }
  } else {
    if (item->size == 0) {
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

  if (item->is_tsx) {
    /* The routes below read plain TypeScript, so only V8 checks a `.tsx` file. */
    if (dts.js && dts.ascii) {
      item->stripped_js = dts.js;
      item->stripped_len = dts.js_len;
      item->status = TMT_DTS_BATCH_NATIVE_V8;
    } else {
      free(dts.js);
    }
    return;
  }

  /* Hybrid dispatch:
   * - Small/medium files (<32KB): run verified native Pulse emitter in parallel across worker threads
   *   so main-thread V8 CompileModule is completely avoided (scales linearly with cores).
   * - Large files (>=32KB): single-pass C11+SIMD fast-strip is ~4.5x faster than full Pulse lowering,
   *   and main-thread V8 validation of those few large files overlaps with background workers.
   * Under TMT_AUDIT_V8, never call tmt_emit_annotated_module_ws off the V8 main thread. */
#ifdef TMT_AUDIT_V8
  const bool prefer_fast_strip = true;
#else
  const bool prefer_fast_strip = (dts.ascii && item->size >= 16384U);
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

/* The emitter recurses with the nesting of the source. The default stack of a thread is far smaller than that of
 * the main thread on some platforms (macOS 512 KiB, musl 128 KiB), so its size is set here. */
#define DTS_WORKER_STACK_BYTES (8U * 1024U * 1024U)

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

  uint32_t workers = dts_batch_worker_count(concurrency, count, 32U);

  if (workers <= 1U || total_bytes < 65536U) {
    void *ws = NULL;
    for (size_t i = 0; i < count; i++) process_one_item(&items[i], &ws);
    if (ws) tmt_workspace_free(ws);
    return;
  }

  batch_ctx_t ctx = { items, count, 0 };
  HANDLE handles[32];
  uint32_t spawned = 0;
  for (uint32_t i = 0; i < workers; i++) {
    uintptr_t h = _beginthreadex(NULL, DTS_WORKER_STACK_BYTES, batch_worker, &ctx, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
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

/* The emitter recurses with the nesting of the source. The default stack of a thread is far smaller than that of
 * the main thread on some platforms (macOS 512 KiB, musl 128 KiB), so its size is set here. */
#define DTS_WORKER_STACK_BYTES ((size_t)8U * 1024U * 1024U)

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
  const uint32_t *order;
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
  uint32_t *async_heap_order;
  uint32_t async_stack_order[256];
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
    const uint32_t *order = g_pool.order;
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
    uint32_t *heap_order = NULL;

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
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) return;
  /* Without the larger stack no worker starts: the calling thread then does the work on its own stack. */
  if (pthread_attr_setstacksize(&attr, DTS_WORKER_STACK_BYTES) == 0) {
    while (g_pool.spawned < want) {
      const uint32_t id = g_pool.spawned;
      if (pthread_create(&g_pool.threads[id], &attr, pool_worker_main, (void *)(uintptr_t)id) != 0) break;
      g_pool.spawned++;
    }
  }
  pthread_attr_destroy(&attr);
}

bool tmt_dts_batch_submit_async(tmt_dts_batch_item_t *items, size_t count, uint32_t concurrency,
  tmt_dts_batch_done_fn on_done, void *user_data) {
  if (!items || count == 0 || !on_done) return false;

  size_t total_bytes = 0;
  for (size_t i = 0; i < count; i++) total_bytes += items[i].size;

  uint32_t workers = dts_batch_worker_count(concurrency, count, DTS_POOL_MAX_WORKERS);
  if (total_bytes < 65536U) workers = 1U;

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

  uint32_t *order = NULL;
  uint32_t *heap_order = NULL;
  if (active_limit > 1U && count > 1U && count <= UINT32_MAX) {
    if (count <= 256U) {
      order = g_pool.async_stack_order;
    } else {
      heap_order = (uint32_t *)malloc(count * sizeof(uint32_t));
      order = heap_order;
    }
    if (order) {
      uint32_t large_unused = 0U;
      build_lpt_order(items, (uint32_t)count, order, &large_unused);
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

  uint32_t workers = dts_batch_worker_count(concurrency, count, DTS_POOL_MAX_WORKERS);

  /* Small batches run fastest inline without wakeup synchronization overhead. */
  if (workers <= 1U || total_bytes < 65536U) {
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
  uint32_t stack_order[256];
  uint32_t *order = (count <= UINT32_MAX)
    ? ((count <= 256U) ? stack_order : (uint32_t *)malloc(count * sizeof(uint32_t)))
    : NULL;
  uint32_t large_count_u32 = 0U;
  if (order) {
    build_lpt_order(items, (uint32_t)count, order, &large_count_u32);
  }
  const size_t large_count = (size_t)large_count_u32;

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
#endif
