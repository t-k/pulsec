'use strict';

const os = require('node:os');
const { types: utilTypes } = require('node:util');
const { emitDeclaration, decodeSource, fallbackTypeScript, classifyDtsFilename } = require('./compiler-dts.cjs');

let batchAddon;
function loadBatchAddon() {
  if (batchAddon !== undefined) return batchAddon;
  try {
    const addon = require('./compiler-addon.cjs').openModuleAddon();
    batchAddon = (typeof addon?.emitDeclarationsBatchSync === 'function' &&
                  typeof addon?.emitDeclarationsBatchAsync === 'function')
      ? addon
      : null;
  } catch {
    batchAddon = null;
  }
  return batchAddon;
}

function normalizeConcurrency(options, count) {
  const raw = options && typeof options === 'object' ? options.concurrency : undefined;
  let c;
  if (raw === undefined) {
    c = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus().length || 1);
  } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    c = raw;
  } else {
    throw new TypeError('concurrency must be a positive integer');
  }
  return Math.max(1, Math.min(32, c, Math.max(1, count)));
}

function validateAndPrepare(entries, snapshotAllBytes) {
  if (!Array.isArray(entries)) {
    throw new TypeError('Expected an array of { file, source } entries');
  }
  const n = entries.length;
  const files = new Array(n);
  const stableSources = new Array(n);
  const tsxFlags = new Array(n);
  const preErrors = new Array(n);

  for (let i = 0; i < n; i++) {
    const item = entries[i];
    if (!item || typeof item !== 'object') {
      throw new TypeError(`Entry at index ${i} must be an object with { file, source }`);
    }
    const file = item.file ?? 'input.ts';
    const kind = classifyDtsFilename(file);
    if (kind < 0) {
      throw new TypeError(`Entry at index ${i} requires a non-declaration TypeScript filename`);
    }
    const input = item.source;
    const isString = typeof input === 'string';
    const isBytes = !isString && input instanceof Uint8Array;
    if (!isString && !isBytes) {
      throw new TypeError(`Entry at index ${i} source must be a string or Uint8Array`);
    }
    files[i] = file;
    tsxFlags[i] = kind === 1;
    if (isString && !input.isWellFormed()) {
      preErrors[i] = {
        backend: 'input',
        code: null,
        diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input contains lone surrogates', start: 0, end: 0 }],
      };
      stableSources[i] = '';
    } else if (isBytes && (snapshotAllBytes || input.byteLength > 1048576 || utilTypes.isSharedArrayBuffer(input.buffer))) {
      // Copy via `new Uint8Array(input)` (ignores Symbol.species) to eliminate TOCTOU on fallback paths
      // (including oversized >1 MiB inputs that skip native C arena extraction).
      stableSources[i] = new Uint8Array(input);
    } else {
      stableSources[i] = input;
    }
  }
  return { files, stableSources, tsxFlags, preErrors };
}

function finalizeResults(rawResults, prepared) {
  const { files, stableSources, preErrors } = prepared;
  const n = files.length;
  const out = new Array(n);
  let compileFn;

  for (let i = 0; i < n; i++) {
    if (preErrors[i]) {
      out[i] = preErrors[i];
      continue;
    }
    const file = files[i];
    let src = stableSources[i];
    let raw = rawResults[i];

    // Async native path returns `[dtsOrNull, arenaSnapshotBuf]` for non-verified/fallback items
    // so JS avoids a redundant full-corpus copy on the fast path while staying TOCTOU-safe.
    if (Array.isArray(raw) && raw.length === 2) {
      src = raw[1];
      raw = raw[0] === null ? null : [raw[0]];
    }

    if (raw === false) {
      out[i] = {
        backend: 'input',
        code: null,
        diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input is not valid UTF-8', start: 0, end: 0 }],
      };
      continue;
    }
    if (typeof raw === 'string') {
      out[i] = { backend: 'native', code: raw, diagnostics: [] };
      continue;
    }
    if (Array.isArray(raw) && typeof raw[0] === 'string') {
      compileFn ??= require('./compiler.cjs').compile;
      const check = compileFn(src, { file });
      if (check.backend === 'pulse' &&
          check.code !== null && check.diagnostics.length === 0) {
        out[i] = { backend: 'native', code: raw[0], diagnostics: [] };
        continue;
      }
    }
    const decoded = decodeSource(src, file);
    out[i] = decoded.error ? decoded.error : fallbackTypeScript(decoded.source, file);
  }
  return out;
}

function emitDeclarationsSync(entries, options) {
  const prepared = validateAndPrepare(entries, false);
  const n = prepared.files.length;
  const concurrency = normalizeConcurrency(options, n);
  if (n === 0) return [];
  const addon = loadBatchAddon();
  if (!addon) {
    return prepared.files.map((file, i) =>
      prepared.preErrors[i] ?? emitDeclaration(prepared.stableSources[i], { file }),
    );
  }
  const rawResults = addon.emitDeclarationsBatchSync(prepared.stableSources, prepared.tsxFlags, concurrency);
  return finalizeResults(rawResults, prepared);
}

async function emitDeclarations(entries, options) {
  const addon = loadBatchAddon();
  // When the native addon is available, `emitDeclarationsBatchAsync` synchronously snapshots all
  // inputs into its C arena before queuing async work, and returns arena snapshots for fallback items.
  const prepared = validateAndPrepare(entries, !addon);
  const n = prepared.files.length;
  const concurrency = normalizeConcurrency(options, n);
  if (n === 0) return [];
  if (!addon) {
    return prepared.files.map((file, i) =>
      prepared.preErrors[i] ?? emitDeclaration(prepared.stableSources[i], { file }),
    );
  }
  const rawResults = await new Promise((resolve, reject) => {
    addon.emitDeclarationsBatchAsync(prepared.stableSources, prepared.tsxFlags, concurrency, (err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
  return finalizeResults(rawResults, prepared);
}

module.exports = { emitDeclarations, emitDeclarationsSync };
