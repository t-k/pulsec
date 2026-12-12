'use strict';

const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { types: utilTypes } = require('node:util');

const WORKER_SCRIPT = path.join(__dirname, 'compiler-batch-worker.cjs');
const MAX_WORKERS = 32;
const MAX_IDLE_TIMEOUT_MS = 2147483647;
// Below this total byte threshold, worker IPC outweighs parallel compile speedup.
const PARALLEL_BYTE_THRESHOLD = 65536;

// Wall times are scheduling hints only. Retain neither source nor outputs.
const HISTORY_LIMIT = 4096;
let history = new Map();

function estimateFromHistory(prepared, shared, previous) {
  let measured = 0;
  let units = 0;
  for (const item of prepared) {
    // Snapshot option getters once before sending the same values to workers.
    if (item.options !== undefined) item.options = { ...item.options };
    const o = item.options ? { ...shared, ...item.options } : shared ?? {};
    const key = JSON.stringify([item.file, item.byteLen, item.isStr,
      o.mode, o.target, o.module, o.jsx, o.sourceMap, o.experimentalDecorators,
      o.emitDecoratorMetadata, o.useDefineForClassFields, o.certification, o.certify, o.fallback]);
    if (key.length > 4096) continue;
    item.historyKey = key;
    item.cost = previous.get(key);
    if (item.cost !== undefined) {
      measured += item.cost;
      units += item.byteLen + 256;
    }
  }
  // Estimate unknown files in the same units as the available observations.
  if (!units) return false;
  for (const item of prepared) item.cost ??= (item.byteLen + 256) * measured / units;
  return true;
}

let pool = [];
let nextJobId = 1;
let idleTimer = null;
let configuredIdleTimeoutMs = 0;
const terminating = new Set();
const draining = new Set();

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function isSlotBusy(slot) {
  return slot.pending.size > 0 || slot.reserved > 0;
}

function retireSlot(slot) {
  if (slot.closed) return slot.retirePromise || null;
  slot.closed = true;
  const idx = pool.indexOf(slot);
  if (idx >= 0) pool.splice(idx, 1);
  const p = Promise.resolve(slot.worker.terminate()).catch(() => {}).finally(() => {
    terminating.delete(p);
    if (slot.resolveRetire) {
      slot.resolveRetire();
      slot.resolveRetire = null;
    }
  });
  slot.retirePromise = p;
  terminating.add(p);
  return p;
}

function scheduleIdleCleanup() {
  clearIdleTimer();
  if (configuredIdleTimeoutMs <= 0 || pool.length === 0) return;
  if (pool.some(isSlotBusy)) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pool.some(isSlotBusy)) return;
    void disposeCompilePool();
  }, configuredIdleTimeoutMs);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

async function disposeCompilePool() {
  // Detach before draining so a late reply cannot repopulate the new pool.
  history = new Map();
  clearIdleTimer();
  const idleSlots = [];
  for (let i = pool.length - 1; i >= 0; i--) {
    const slot = pool[i];
    if (!isSlotBusy(slot)) {
      idleSlots.push(slot);
    } else {
      // Do not abort in-flight batches; detach from pool, terminate once idle,
      // and await completion so callers get a deterministic shutdown barrier.
      slot.retireWhenIdle = true;
      if (!slot.retirePromise) {
        const dp = new Promise(resolve => {
          slot.resolveRetire = resolve;
        }).finally(() => {
          draining.delete(dp);
        });
        slot.retirePromise = dp;
        draining.add(dp);
      }
      pool.splice(i, 1);
    }
  }
  for (const slot of idleSlots) retireSlot(slot);
  const waits = [...terminating, ...draining];
  if (waits.length > 0) {
    await Promise.all(waits);
  }
}

function normalizeConcurrency(raw, count) {
  let c;
  if (raw === undefined) {
    c = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus().length || 1);
  } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    c = raw;
  } else {
    throw new TypeError('concurrency must be a positive integer');
  }
  return Math.max(1, Math.min(MAX_WORKERS, c, Math.max(1, count)));
}

function reviveWorkerError(err) {
  if (typeof err === 'string') return new Error(err);
  const name = err && typeof err.name === 'string' ? err.name : 'Error';
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  const ctors = { TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, Error };
  const Ctor = ctors[name] ?? Error;
  const out = new Ctor(message);
  if (!(name in ctors)) out.name = name;
  return out;
}

function ensurePool(size) {
  while (pool.length < size) {
    const worker = new Worker(WORKER_SCRIPT);
    worker.unref();
    const slot = { worker, pending: new Map(), reserved: 0, closed: false, retireWhenIdle: false, retirePromise: null, resolveRetire: null };
    worker.on('message', msg => {
      const job = slot.pending.get(msg.id);
      if (!job) return;
      slot.pending.delete(msg.id);
      if (!isSlotBusy(slot)) {
        worker.unref();
        if (slot.retireWhenIdle) retireSlot(slot);
        else scheduleIdleCleanup();
      }
      if (msg.error !== undefined) job.reject(reviveWorkerError(msg.error));
      else job.resolve(msg.results, msg.durations);
    });
    worker.on('error', err => {
      slot.closed = true;
      for (const job of slot.pending.values()) job.reject(err);
      slot.pending.clear();
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
      if (slot.resolveRetire) {
        slot.resolveRetire();
        slot.resolveRetire = null;
      }
      scheduleIdleCleanup();
    });
    worker.on('exit', code => {
      slot.closed = true;
      if (slot.pending.size > 0) {
        const err = new Error(`pulsec compile worker exited unexpectedly with code ${code}`);
        for (const job of slot.pending.values()) job.reject(err);
        slot.pending.clear();
      }
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
      if (slot.resolveRetire) {
        slot.resolveRetire();
        slot.resolveRetire = null;
      }
      scheduleIdleCleanup();
    });
    pool.push(slot);
  }
  return pool.slice(0, size);
}

function extractSharedOptions(options) {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== 'object') throw new TypeError('Expected options to be an object');
  const { concurrency: _c, idleTimeout: _t, ...rest } = options;
  return rest;
}

async function compileBatch(entries, options, compileSync, estimateCost) {
  if (!Array.isArray(entries)) {
    throw new TypeError('Expected an array of { file, source } entries');
  }
  const n = entries.length;
  const rawOptions = extractSharedOptions(options);
  const scheduling = rawOptions?.scheduling;
  if (scheduling !== undefined && scheduling !== 'bytes' && scheduling !== 'history') {
    throw new TypeError("scheduling must be 'bytes' or 'history'");
  }
  if (rawOptions) delete rawOptions.scheduling;
  const sharedOptions = rawOptions && Object.keys(rawOptions).length ? rawOptions : undefined;
  const rawConcurrency = options && typeof options === 'object' ? options.concurrency : undefined;
  const rawIdleTimeout = options && typeof options === 'object' ? options.idleTimeout : undefined;
  if (rawIdleTimeout !== undefined) {
    if (typeof rawIdleTimeout !== 'number' || !Number.isFinite(rawIdleTimeout) || rawIdleTimeout < 0) {
      throw new TypeError('idleTimeout must be a non-negative finite number');
    }
    if (rawIdleTimeout > MAX_IDLE_TIMEOUT_MS) {
      throw new RangeError(`idleTimeout must be at most ${MAX_IDLE_TIMEOUT_MS} ms`);
    }
    configuredIdleTimeoutMs = rawIdleTimeout;
    scheduleIdleCleanup();
  }
  const concurrency = normalizeConcurrency(rawConcurrency, n);
  if (n === 0) return [];

  // Validate and snapshot inputs upfront (eliminates async TOCTOU on mutable Buffers / SharedArrayBuffers).
  const prepared = new Array(n);
  let totalBytes = 0;
  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`Entry at index ${i} must be an object with { source }`);
    }
    const src = entry.source;
    const isStr = typeof src === 'string';
    const isBytes = !isStr && src instanceof Uint8Array;
    if (!isStr && !isBytes) {
      throw new TypeError(`Entry at index ${i} source must be a string or Uint8Array`);
    }
    const file = entry.file ?? entry.options?.file ?? sharedOptions?.file ?? 'input.ts';
    if (typeof file !== 'string') {
      throw new TypeError(`Entry at index ${i} file must be a string`);
    }
    const byteLen = isStr ? src.length : src.byteLength;
    totalBytes += byteLen;
    prepared[i] = {
      index: i,
      file,
      isStr,
      source: isBytes && utilTypes.isSharedArrayBuffer(src.buffer) ? new Uint8Array(src) : src,
      byteLen,
      options: entry.options,
    };
  }

  // Run inline when single-threaded, single-file, or below IPC amortization threshold.
  if (concurrency === 1 || n === 1 || totalBytes < PARALLEL_BYTE_THRESHOLD) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = prepared[i];
      const opts = p.options !== undefined
        ? (sharedOptions !== undefined ? { ...sharedOptions, ...p.options, file: p.file } : { ...p.options, file: p.file })
        : (sharedOptions !== undefined ? { ...sharedOptions, file: p.file } : { file: p.file });
      out[i] = compileSync(p.source, opts);
    }
    return out;
  }

  // LPT (Longest Processing Time first) bin-packing across workers to balance large files.
  // When concurrency is not explicitly pinned, cap workers to ceil(totalLoad / 65536) (min 2,
  // where totalLoad counts UTF-16 code units for strings and bytes for Uint8Arrays) so many-core
  // hosts do not over-spawn workers and pay extra IPC wakeups on small/medium batches.
  // The internal benchmark may supply a static estimator for comparison.
  // Costs never change packed buffer offsets or the automatic worker cap.
  const profile = scheduling === 'history';
  const previous = history;
  const weighted = estimateCost || (profile && estimateFromHistory(prepared, sharedOptions, previous));
  if (weighted) {
    if (estimateCost) for (const item of prepared) item.cost = estimateCost(item);
    prepared.sort((a, b) => b.cost - a.cost);
  } else {
    prepared.sort((a, b) => b.byteLen - a.byteLen);
  }
  const autoCap = rawConcurrency === undefined ? Math.max(2, Math.ceil(totalBytes / 65536)) : concurrency;
  const workerCount = Math.min(concurrency, n, autoCap);
  const buckets = Array.from({ length: workerCount }, () => ({ items: [], load: 0, rawBytes: 0, hasBinary: false }));

  for (const item of prepared) {
    let best = buckets[0];
    for (let b = 1; b < workerCount; b++) {
      if (buckets[b].load < best.load) best = buckets[b];
    }
    best.items.push(item);
    best.load += weighted ? item.cost : item.byteLen + 256;
    if (!item.isStr) {
      best.rawBytes += item.byteLen;
      best.hasBinary = true;
    }
  }

  clearIdleTimer();
  const workers = ensurePool(workerCount);
  const results = new Array(n);

  // Reserve every participating worker slot up front so re-entrant disposeCompilePool()
  // (e.g. from an enumerable options getter during postMessage structured cloning)
  // marks remaining slots retireWhenIdle instead of terminating them mid-dispatch.
  const reservedSlots = [];
  for (let wIdx = 0; wIdx < buckets.length; wIdx++) {
    if (buckets[wIdx].items.length > 0) {
      workers[wIdx].reserved++;
      reservedSlots.push(workers[wIdx]);
    }
  }

  function releaseSlot(slot) {
    slot.reserved--;
    if (!isSlotBusy(slot)) {
      slot.worker.unref();
      if (slot.retireWhenIdle) retireSlot(slot);
      else scheduleIdleCleanup();
    }
  }

  const released = new Set();
  const promises = [];
  try {
    for (let wIdx = 0; wIdx < buckets.length; wIdx++) {
      const bucket = buckets[wIdx];
      if (bucket.items.length === 0) continue;
      const slot = workers[wIdx];
      const id = nextJobId++;

      // Pack all binary inputs for this worker into a single transferable ArrayBuffer (1 zero-copy transfer).
      const packed = bucket.hasBinary ? new Uint8Array(bucket.rawBytes) : null;
      let offset = 0;
      const wireItems = new Array(bucket.items.length);
      for (let i = 0; i < bucket.items.length; i++) {
        const item = bucket.items[i];
        if (item.isStr) {
          wireItems[i] = { file: item.file, str: item.source, options: item.options };
        } else {
          if (item.byteLen > 0) packed.set(item.source, offset);
          wireItems[i] = { file: item.file, offset, length: item.byteLen, options: item.options };
          offset += item.byteLen;
        }
      }

      promises.push(new Promise((resolve, reject) => {
        slot.pending.set(id, {
          resolve: (chunkResults, durations) => {
            for (let i = 0; i < bucket.items.length; i++) {
              const item = bucket.items[i];
              results[item.index] = chunkResults[i];
              if (durations && item.historyKey !== undefined) item.duration = durations[i];
            }
            resolve();
          },
          reject,
        });
        slot.worker.ref();
        const transfer = packed ? [packed.buffer] : undefined;
        try {
          slot.worker.postMessage({ id, items: wireItems, packedBytes: packed, sharedOptions, profile }, transfer);
        } catch (err) {
          slot.pending.delete(id);
          reject(err);
        } finally {
          released.add(slot);
          releaseSlot(slot);
        }
      }));
    }
  } finally {
    // Guarantee no reservation ever leaks even if Uint8Array allocation or packed.set() throws.
    for (let i = 0; i < reservedSlots.length; i++) {
      const slot = reservedSlots[i];
      if (!released.has(slot)) {
        released.add(slot);
        releaseSlot(slot);
      }
    }
  }

  await Promise.all(promises);
  if (profile && previous === history) {
    for (const item of prepared) {
      if (!(item.duration > 0)) continue;
      const key = item.historyKey;
      history.delete(key);
      if (history.size >= HISTORY_LIMIT) history.delete(history.keys().next().value);
      history.set(key, item.duration);
    }
  }
  return results;
}

exports.compileBatch = compileBatch;
exports.disposeCompilePool = disposeCompilePool;
