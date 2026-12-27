'use strict';

import type { Worker as WorkerType } from 'node:worker_threads';

const { snapshotCompileOptions } = require('./compiler.cjs') as {
  snapshotCompileOptions(options: Record<string, unknown>): Record<string, unknown>;
};
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
const { types: utilTypes } = require('node:util') as typeof import('node:util');

const WORKER_SCRIPT = path.join(__dirname, 'compiler-batch-worker.cjs');
const MAX_WORKERS = 32;
const MAX_IDLE_TIMEOUT_MS = 2147483647;
// Below this total byte threshold, worker IPC outweighs parallel compile speedup.
const PARALLEL_BYTE_THRESHOLD = 65536;

interface BatchEntry {
  source: string | Uint8Array;
  file?: string;
  options?: Record<string, unknown>;
}

interface PreparedItem {
  index: number;
  file: string;
  isStr: boolean;
  source: string | Uint8Array;
  byteLen: number;
  options?: Record<string, unknown>;
  historyKey?: string;
  cost?: number;
  duration?: number;
}

interface PendingJob {
  resolve: (results: unknown[], durations?: Float64Array) => void;
  reject: (err: unknown) => void;
}

interface WorkerSlot {
  worker: WorkerType;
  pending: Map<number, PendingJob>;
  reserved: number;
  closed: boolean;
  retireWhenIdle: boolean;
  retirePromise: Promise<void> | null;
  resolveRetire: (() => void) | null;
}

interface WorkerMessage {
  id: number;
  error?: unknown;
  results: unknown[];
  durations?: Float64Array;
}

interface Bucket {
  items: PreparedItem[];
  load: number;
  rawBytes: number;
  hasBinary: boolean;
}

type CompileSyncFn = (source: string | Uint8Array, options?: Record<string, unknown>) => unknown;
type EstimateCostFn = (item: PreparedItem) => number;

// Wall times are scheduling hints only. Retain neither source nor outputs.
const HISTORY_LIMIT = 4096;
let history = new Map<string, number>();

function estimateFromHistory(
  prepared: PreparedItem[],
  shared: Record<string, unknown> | undefined,
  previous: Map<string, number>,
): boolean {
  let measured = 0;
  let units = 0;
  for (const item of prepared) {
    const o = item.options ? { ...shared, ...item.options } : shared ?? {};
    const key = JSON.stringify([item.file, item.byteLen, item.isStr,
      o.mode, o.target, o.module, o.jsx, o.sourceMap, o.experimentalDecorators,
      o.emitDecoratorMetadata, o.useDefineForClassFields, o.verbatimModuleSyntax, o.certification, o.certify, o.fallback]);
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

let pool: WorkerSlot[] = [];
let nextJobId = 1;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let configuredIdleTimeoutMs = 0;
const terminating = new Set<Promise<void>>();
const draining = new Set<Promise<void>>();

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function isSlotBusy(slot: WorkerSlot): boolean {
  return slot.pending.size > 0 || slot.reserved > 0;
}

function retireSlot(slot: WorkerSlot): Promise<void> | null {
  if (slot.closed) return slot.retirePromise || null;
  slot.closed = true;
  const idx = pool.indexOf(slot);
  if (idx >= 0) pool.splice(idx, 1);
  const p: Promise<void> = Promise.resolve(slot.worker.terminate()).then(() => {}, () => {}).finally(() => {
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

function scheduleIdleCleanup(): void {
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

async function disposeCompilePool(): Promise<void> {
  // Detach before draining so a late reply cannot repopulate the new pool.
  history = new Map();
  clearIdleTimer();
  const idleSlots: WorkerSlot[] = [];
  for (let i = pool.length - 1; i >= 0; i--) {
    const slot = pool[i];
    if (!isSlotBusy(slot)) {
      idleSlots.push(slot);
    } else {
      // Do not abort in-flight batches; detach from pool, terminate once idle,
      // and await completion so callers get a deterministic shutdown barrier.
      slot.retireWhenIdle = true;
      if (!slot.retirePromise) {
        const dp = new Promise<void>(resolve => {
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
  for (const slot of idleSlots) void retireSlot(slot);
  const waits = [...terminating, ...draining];
  if (waits.length > 0) {
    await Promise.all(waits);
  }
}

function normalizeConcurrency(raw: unknown, count: number): number {
  let c: number;
  if (raw === undefined) {
    c = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus().length || 1);
  } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    c = raw;
  } else {
    throw new TypeError('concurrency must be a positive integer');
  }
  return Math.max(1, Math.min(MAX_WORKERS, c, Math.max(1, count)));
}

function reviveWorkerError(err: unknown): Error {
  if (typeof err === 'string') return new Error(err);
  const obj = err as { name?: unknown; message?: unknown } | null;
  const name = obj && typeof obj.name === 'string' ? obj.name : 'Error';
  const message = obj && typeof obj.message === 'string' ? obj.message : String(err);
  const ctors: Record<string, ErrorConstructor> = { TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, Error };
  const Ctor = ctors[name] ?? Error;
  const out = new Ctor(message);
  if (!(name in ctors)) out.name = name;
  return out;
}

function ensurePool(size: number): WorkerSlot[] {
  while (pool.length < size) {
    const worker = new Worker(WORKER_SCRIPT);
    worker.unref();
    const slot: WorkerSlot = {
      worker,
      pending: new Map(),
      reserved: 0,
      closed: false,
      retireWhenIdle: false,
      retirePromise: null,
      resolveRetire: null,
    };
    worker.on('message', (msg: WorkerMessage) => {
      const job = slot.pending.get(msg.id);
      if (!job) return;
      slot.pending.delete(msg.id);
      if (!isSlotBusy(slot)) {
        worker.unref();
        if (slot.retireWhenIdle) void retireSlot(slot);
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

function snapshotBatchOptions(options: unknown): Record<string, unknown> | undefined {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== 'object') throw new TypeError('Expected options to be an object');
  const snapshot = snapshotCompileOptions(options as Record<string, unknown>);
  for (const key of ['concurrency', 'idleTimeout', 'scheduling']) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key) && key in options) snapshot[key] = (options as Record<string, unknown>)[key];
  }
  return snapshot;
}

async function compileBatch(
  entries: BatchEntry[],
  options: Record<string, unknown> | undefined,
  compileSync: CompileSyncFn,
  estimateCost?: EstimateCostFn,
): Promise<unknown[]> {
  if (!Array.isArray(entries)) {
    throw new TypeError('Expected an array of { file, source } entries');
  }
  const n = entries.length;
  const rawOptions = snapshotBatchOptions(options);
  const scheduling = rawOptions?.scheduling;
  if (scheduling !== undefined && scheduling !== 'bytes' && scheduling !== 'history') {
    throw new TypeError("scheduling must be 'bytes' or 'history'");
  }
  const rawConcurrency = rawOptions?.concurrency;
  const rawIdleTimeout = rawOptions?.idleTimeout;
  if (rawOptions) {
    delete rawOptions.scheduling;
    delete rawOptions.concurrency;
    delete rawOptions.idleTimeout;
  }
  const sharedOptions = rawOptions && Object.keys(rawOptions).length ? rawOptions : undefined;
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
  const prepared = new Array<PreparedItem>(n);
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
    const rawItem = entry.options;
    const itemOptions = rawItem == null ? undefined : snapshotCompileOptions(rawItem);
    const file = entry.file ?? itemOptions?.file ?? sharedOptions?.file ?? 'input.ts';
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
      options: itemOptions,
    };
  }

  // Run inline when single-threaded, single-file, or below IPC amortization threshold.
  // On low-core macOS hosts (e.g. 3-4 vCPU VMs), worker wakeup + IPC outweighs parallel speedup below 192 KiB.
  const byteThreshold = (process.platform === 'darwin' && rawConcurrency === undefined && concurrency <= 4)
    ? 196608
    : PARALLEL_BYTE_THRESHOLD;
  if (concurrency === 1 || n === 1 || totalBytes < byteThreshold) {
    const out = new Array<unknown>(n);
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
  const weighted = Boolean(estimateCost || (profile && estimateFromHistory(prepared, sharedOptions, previous)));
  if (weighted) {
    if (estimateCost) for (const item of prepared) item.cost = estimateCost(item);
    prepared.sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0));
  } else {
    prepared.sort((a, b) => b.byteLen - a.byteLen);
  }
  const autoCap = rawConcurrency === undefined ? Math.max(2, Math.ceil(totalBytes / 65536)) : concurrency;
  const workerCount = Math.min(concurrency, n, autoCap);
  const buckets: Bucket[] = Array.from({ length: workerCount }, () => ({ items: [], load: 0, rawBytes: 0, hasBinary: false }));

  for (const item of prepared) {
    let best = buckets[0];
    for (let b = 1; b < workerCount; b++) {
      if (buckets[b].load < best.load) best = buckets[b];
    }
    best.items.push(item);
    best.load += weighted ? (item.cost ?? 0) : item.byteLen + 256;
    if (!item.isStr) {
      best.rawBytes += item.byteLen;
      best.hasBinary = true;
    }
  }

  clearIdleTimer();
  const workers = ensurePool(workerCount);
  const results = new Array<unknown>(n);

  // Reserve every participating worker slot up front so re-entrant disposeCompilePool()
  // (e.g. from an enumerable options getter during postMessage structured cloning)
  // marks remaining slots retireWhenIdle instead of terminating them mid-dispatch.
  const reservedSlots: WorkerSlot[] = [];
  for (let wIdx = 0; wIdx < buckets.length; wIdx++) {
    if (buckets[wIdx].items.length > 0) {
      workers[wIdx].reserved++;
      reservedSlots.push(workers[wIdx]);
    }
  }

  function releaseSlot(slot: WorkerSlot): void {
    slot.reserved--;
    if (!isSlotBusy(slot)) {
      slot.worker.unref();
      if (slot.retireWhenIdle) void retireSlot(slot);
      else scheduleIdleCleanup();
    }
  }

  const released = new Set<WorkerSlot>();
  const promises: Array<Promise<void>> = [];
  try {
    for (let wIdx = 0; wIdx < buckets.length; wIdx++) {
      const bucket = buckets[wIdx];
      if (bucket.items.length === 0) continue;
      const slot = workers[wIdx];
      const id = nextJobId++;

      // Pack all binary inputs for this worker into a single transferable ArrayBuffer (1 zero-copy transfer).
      const packed = bucket.hasBinary ? new Uint8Array(bucket.rawBytes) : null;
      let offset = 0;
      const wireItems = new Array<Record<string, unknown>>(bucket.items.length);
      for (let i = 0; i < bucket.items.length; i++) {
        const item = bucket.items[i];
        if (item.isStr) {
          wireItems[i] = { file: item.file, str: item.source, options: item.options };
        } else {
          if (item.byteLen > 0) packed!.set(item.source as Uint8Array, offset);
          wireItems[i] = { file: item.file, offset, length: item.byteLen, options: item.options };
          offset += item.byteLen;
        }
      }

      promises.push(new Promise<void>((resolve, reject) => {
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
      if (!(item.duration !== undefined && item.duration > 0)) continue;
      const key = item.historyKey!;
      history.delete(key);
      if (history.size >= HISTORY_LIMIT) history.delete(history.keys().next().value!);
      history.set(key, item.duration);
    }
  }
  return results;
}

exports.compileBatch = compileBatch;
exports.disposeCompilePool = disposeCompilePool;
