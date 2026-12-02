'use strict';

const os = require('node:os');
const { types: utilTypes } = require('node:util');
const { emitDeclaration, decodeSource, fallbackTypeScript } = require('./compiler-dts.cjs');

let batchAddon;
function loadBatchAddon() {
  if (batchAddon !== undefined) return batchAddon;
  try {
    const addon = require('./compiler-addon.cjs').openAddon('compiler-module.node');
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
    if (typeof file !== 'string' || !/\.(?:[cm]?ts|tsx)$/i.test(file) || /\.d\.(?:[cm]?ts|tsx)$/i.test(file)) {
      throw new TypeError(`Entry at index ${i} requires a non-declaration TypeScript filename`);
    }
    const input = item.source;
    const isString = typeof input === 'string';
    const isBytes = !isString && input instanceof Uint8Array;
    if (!isString && !isBytes) {
      throw new TypeError(`Entry at index ${i} source must be a string or Uint8Array`);
    }
    files[i] = file;
    tsxFlags[i] = /\.tsx$/i.test(file);
    if (isString && !input.isWellFormed()) {
      preErrors[i] = {
        backend: 'input',
        code: null,
        diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input contains lone surrogates', start: 0, end: 0 }],
      };
      stableSources[i] = '';
    } else if (isBytes && (snapshotAllBytes || utilTypes.isSharedArrayBuffer(input.buffer))) {
      // Snapshot byte views once at the boundary to eliminate TOCTOU across async workers / fallback.
      stableSources[i] = Uint8Array.from(input);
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
    const src = stableSources[i];
    const raw = rawResults[i];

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
      if ((check.backend === 'pulse' || check.backend === 'node-transform' || check.backend === 'node-strip') &&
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
  const prepared = validateAndPrepare(entries, true);
  const n = prepared.files.length;
  const concurrency = normalizeConcurrency(options, n);
  if (n === 0) return [];
  const addon = loadBatchAddon();
  if (!addon) {
    return prepared.files.map((file, i) =>
      prepared.preErrors[i] ?? emitDeclaration(prepared.stableSources[i], { file }),
    );
  }
  const rawResults = await addon.emitDeclarationsBatchAsync(prepared.stableSources, prepared.tsxFlags, concurrency);
  return finalizeResults(rawResults, prepared);
}

module.exports = { emitDeclarations, emitDeclarationsSync };
