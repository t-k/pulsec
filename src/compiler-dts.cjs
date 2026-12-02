'use strict';

// Native C11+SIMD isolatedDeclarations `.d.ts` emitter with automatic fallback to TypeScript's
// `transpileDeclaration`. Delegates directly to `compiler-module.node` (`emitDeclarationNative`)
// for single-pass native emission without JS regex scanning or UTF-8/UTF-16 round-trips.

const { types: utilTypes } = require('node:util');
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

let tsModule;
function loadTypeScript() {
  if (tsModule !== undefined) return tsModule;
  try {
    tsModule = require('typescript');
    return tsModule;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
}

let nativeEmitFn;
function loadNativeEmit() {
  if (nativeEmitFn !== undefined) return nativeEmitFn;
  try {
    const addon = require('./compiler-addon.cjs').openAddon('compiler-module.node');
    nativeEmitFn = typeof addon?.emitDeclarationNative === 'function' ? addon.emitDeclarationNative : null;
  } catch {
    nativeEmitFn = null;
  }
  return nativeEmitFn;
}

function decodeSource(input, file) {
  if (typeof input === 'string') {
    if (!input.isWellFormed()) {
      return {
        error: {
          backend: 'input',
          code: null,
          diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input contains lone surrogates', start: 0, end: 0 }],
        },
      };
    }
    return { source: input };
  }
  if (input instanceof Uint8Array) {
    const view = utilTypes.isSharedArrayBuffer(input.buffer) ? Uint8Array.from(input) : input;
    try {
      return { source: utf8Decoder.decode(view) };
    } catch {
      return {
        error: {
          backend: 'input',
          code: null,
          diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input is not valid UTF-8', start: 0, end: 0 }],
        },
      };
    }
  }
  throw new TypeError('Expected a string or Uint8Array');
}

function fallbackTypeScript(source, file) {
  const ts = loadTypeScript();
  if (ts === null) {
    return {
      backend: 'typescript',
      code: null,
      diagnostics: [{
        file,
        code: 'TYPESCRIPT_REQUIRED',
        severity: 'error',
        message: 'This declaration requires the optional peer dependency "typescript". Install it with: npm install typescript',
        start: 0,
        end: 0,
      }],
    };
  }
  const out = ts.transpileDeclaration(source, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: { isolatedDeclarations: true, declaration: true },
  });
  const diagnostics = (out.diagnostics || []).map(d => ({
    file,
    code: `TS${d.code}`,
    severity: 'error',
    message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    start: d.start ?? 0,
    end: (d.start ?? 0) + (d.length ?? 0),
  }));
  return {
    backend: 'typescript',
    code: diagnostics.length === 0 ? out.outputText : null,
    diagnostics,
  };
}

function emitDeclaration(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const file = opts.file ?? 'input.ts';
  if (typeof file !== 'string' || !/\.(?:[cm]?ts|tsx)$/i.test(file) || /\.d\.(?:[cm]?ts|tsx)$/i.test(file)) {
    throw new TypeError('emitDeclaration requires a non-declaration TypeScript filename');
  }
  const isString = typeof input === 'string';
  const isBytes = !isString && input instanceof Uint8Array;
  if (!isString && !isBytes) {
    throw new TypeError('Expected a string or Uint8Array');
  }
  if (isString && !input.isWellFormed()) {
    return {
      backend: 'input',
      code: null,
      diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input contains lone surrogates', start: 0, end: 0 }],
    };
  }

  // Snapshot SharedArrayBuffer views once at the boundary to eliminate TOCTOU between
  // native emission, deferred syntax verification, and TypeScript fallback.
  const stableInput = isBytes && utilTypes.isSharedArrayBuffer(input.buffer) ? Uint8Array.from(input) : input;

  const isTsx = /\.tsx$/i.test(file);
  const emitNative = loadNativeEmit();
  if (emitNative !== null) {
    const raw = emitNative(stableInput, isTsx);
    if (raw === false) {
      return {
        backend: 'input',
        code: null,
        diagnostics: [{ file, code: 'INVALID_ENCODING', severity: 'error', message: 'Input is not valid UTF-8', start: 0, end: 0 }],
      };
    }
    if (typeof raw === 'string') {
      return { backend: 'native', code: raw, diagnostics: [] };
    }
    if (Array.isArray(raw) && typeof raw[0] === 'string') {
      // Native emitter succeeded but syntax verification was deferred (e.g. parameter properties or non-ASCII).
      const check = require('./compiler.cjs').compile(stableInput, { file });
      if ((check.backend === 'pulse' || check.backend === 'node-transform' || check.backend === 'node-strip') &&
          check.code !== null && check.diagnostics.length === 0) {
        return { backend: 'native', code: raw[0], diagnostics: [] };
      }
    }
  }

  const decoded = decodeSource(stableInput, file);
  if (decoded.error) return decoded.error;
  return fallbackTypeScript(decoded.source, file);
}

module.exports = { emitDeclaration, loadNativeEmit, decodeSource, fallbackTypeScript };
