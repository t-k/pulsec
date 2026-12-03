'use strict';

const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { types: utilTypes } = require('node:util');

const WORKER_SCRIPT = path.join(__dirname, 'compiler-batch-worker.cjs');
const MAX_WORKERS = 32;
// Below this total byte threshold, worker IPC outweighs parallel compile speedup.
const PARALLEL_BYTE_THRESHOLD = 65536;

let pool = [];
let nextJobId = 1;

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
    const slot = { worker, pending: new Map(), closed: false };
    worker.on('message', msg => {
      const job = slot.pending.get(msg.id);
      if (!job) return;
      slot.pending.delete(msg.id);
      if (slot.pending.size === 0) worker.unref();
      if (msg.error !== undefined) job.reject(reviveWorkerError(msg.error));
      else job.resolve(msg.results);
    });
    worker.on('error', err => {
      slot.closed = true;
      for (const job of slot.pending.values()) job.reject(err);
      slot.pending.clear();
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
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
    });
    pool.push(slot);
  }
  return pool.slice(0, size);
}

function extractSharedOptions(options) {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== 'object') throw new TypeError('Expected options to be an object');
  const { concurrency: _c, ...rest } = options;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

async function compileBatch(entries, options, compileSync) {
  if (!Array.isArray(entries)) {
    throw new TypeError('Expected an array of { file, source } entries');
  }
  const n = entries.length;
  const sharedOptions = extractSharedOptions(options);
  const rawConcurrency = options && typeof options === 'object' ? options.concurrency : undefined;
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
  const order = prepared.slice().sort((a, b) => b.byteLen - a.byteLen);
  const autoCap = rawConcurrency === undefined ? Math.max(2, Math.ceil(totalBytes / 65536)) : concurrency;
  const workerCount = Math.min(concurrency, n, autoCap);
  const buckets = Array.from({ length: workerCount }, () => ({ items: [], load: 0, rawBytes: 0, hasBinary: false }));

  for (const item of order) {
    let best = buckets[0];
    for (let b = 1; b < workerCount; b++) {
      if (buckets[b].load < best.load) best = buckets[b];
    }
    best.items.push(item);
    best.load += item.byteLen + 256;
    if (!item.isStr) {
      best.rawBytes += item.byteLen;
      best.hasBinary = true;
    }
  }

  const workers = ensurePool(workerCount);
  const results = new Array(n);

  await Promise.all(buckets.map((bucket, wIdx) => {
    if (bucket.items.length === 0) return Promise.resolve();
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

    return new Promise((resolve, reject) => {
      slot.pending.set(id, {
        resolve: chunkResults => {
          for (let i = 0; i < bucket.items.length; i++) {
            results[bucket.items[i].index] = chunkResults[i];
          }
          resolve();
        },
        reject,
      });
      slot.worker.ref();
      const transfer = packed ? [packed.buffer] : undefined;
      try {
        slot.worker.postMessage({ id, items: wireItems, packedBytes: packed, sharedOptions }, transfer);
      } catch (err) {
        slot.pending.delete(id);
        if (slot.pending.size === 0) slot.worker.unref();
        reject(err);
      }
    });
  }));

  return results;
}

exports.compileBatch = compileBatch;
