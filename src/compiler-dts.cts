'use strict';

import type { CompileDiagnostic, EmitDeclarationOptions, EmitDeclarationResult } from '../dts.js';

// Native C11+SIMD isolatedDeclarations `.d.ts` emitter with automatic fallback to TypeScript's
// `transpileDeclaration`. Delegates directly to `compiler-module.node` (`emitDeclarationNative`)
// for single-pass native emission without JS regex scanning or UTF-8/UTF-16 round-trips.

const { types: utilTypes } = require('node:util') as typeof import('node:util');
const { tryLoadTypeScript } = require('./ts-loader.cjs') as {
  tryLoadTypeScript: () => {
    ts: TsDeclarationModule | null;
    error: (Error & { code?: string }) | null;
  };
};
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface TsDiagItem {
  code: number;
  messageText: string | Record<string, unknown>;
  start?: number;
  length?: number;
}

interface TsDeclarationModule {
  transpileDeclaration: (
    source: string,
    options: {
      fileName: string;
      reportDiagnostics: boolean;
      compilerOptions: { isolatedDeclarations: boolean; declaration: boolean };
    },
  ) => { outputText: string; diagnostics?: TsDiagItem[] };
  flattenDiagnosticMessageText: (msg: string | Record<string, unknown>, newLine: string) => string;
}

type EmitDeclarationNativeFn = (input: string | Uint8Array, isTsx: boolean) => false | string | [string] | null;

let nativeEmitFn: EmitDeclarationNativeFn | null | undefined;
function loadNativeEmit(): EmitDeclarationNativeFn | null {
  if (nativeEmitFn !== undefined) return nativeEmitFn;
  try {
    const addon = (require('./compiler-addon.cjs') as {
      openModuleAddon: () => { emitDeclarationNative?: EmitDeclarationNativeFn } | null;
    }).openModuleAddon();
    nativeEmitFn = typeof addon?.emitDeclarationNative === 'function' ? addon.emitDeclarationNative : null;
  } catch {
    nativeEmitFn = null;
  }
  return nativeEmitFn;
}

function decodeSource(
  input: string | Uint8Array,
  file: string,
): { source: string; error?: undefined } | { source?: undefined; error: EmitDeclarationResult } {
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

function fallbackTypeScript(source: string, file: string): EmitDeclarationResult {
  const loaded = tryLoadTypeScript();
  if (!loaded.ts) {
    return {
      backend: 'typescript',
      code: null,
      diagnostics: [{
        file,
        code: loaded.error?.code || 'TYPESCRIPT_REQUIRED',
        severity: 'error',
        message: loaded.error?.message || 'This declaration requires the optional peer dependency "typescript". Install it with: npm install typescript',
        start: 0,
        end: 0,
      }],
    };
  }
  const ts = loaded.ts;
  let out: { outputText: string; diagnostics?: TsDiagItem[] };
  try {
    out = ts.transpileDeclaration(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
  } catch (err) {
    return {
      backend: 'typescript',
      code: null,
      diagnostics: [{
        file,
        code: 'TYPESCRIPT_FAILURE',
        severity: 'error',
        message: err && typeof err === 'object' && 'message' in err && err.message ? String(err.message) : String(err),
        start: 0,
        end: 0,
      }],
    };
  }
  const diagnostics: CompileDiagnostic[] = (out.diagnostics || []).map(d => ({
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

// Fast zero-RegExp filename classification: returns 0 for .ts/.mts/.cts, 1 for .tsx, -1 for invalid/.d.ts.
function classifyDtsFilename(file: unknown): number {
  if (typeof file !== 'string') return -1;
  const n = file.length;
  if (n < 3) return -1;
  const c1 = file.charCodeAt(n - 1) | 32;
  const c2 = file.charCodeAt(n - 2) | 32;
  const c3 = file.charCodeAt(n - 3);
  if (c3 === 46 /* . */ && c2 === 116 /* t */ && c1 === 115 /* s */) {
    if (n >= 5 && file.charCodeAt(n - 5) === 46 && (file.charCodeAt(n - 4) | 32) === 100 /* d */) return -1;
    return 0;
  }
  if (n < 4 || file.charCodeAt(n - 4) !== 46) return -1;
  const c3l = c3 | 32;
  if (c3l === 116 /* t */ && c2 === 115 /* s */ && c1 === 120 /* x */) {
    if (n >= 6 && file.charCodeAt(n - 6) === 46 && (file.charCodeAt(n - 5) | 32) === 100 /* d */) return -1;
    return 1;
  }
  if ((c3l === 99 /* c */ || c3l === 109 /* m */) && c2 === 116 /* t */ && c1 === 115 /* s */) {
    if (n >= 6 && file.charCodeAt(n - 6) === 46 && (file.charCodeAt(n - 5) | 32) === 100 /* d */) return -1;
    return 0;
  }
  return -1;
}

function emitDeclaration(input: string | Uint8Array, options?: EmitDeclarationOptions): EmitDeclarationResult {
  const file = options === undefined ? 'input.ts' : (options && typeof options === 'object' ? (options.file ?? 'input.ts') : 'input.ts');
  const kind = classifyDtsFilename(file);
  if (kind < 0) {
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

  const isTsx = kind === 1;
  const emitNative = nativeEmitFn !== undefined ? nativeEmitFn : loadNativeEmit();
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
      const check = (require('./compiler.cjs') as {
        compile: (src: string | Uint8Array, opts: { file: string }) => { backend?: string; code: string | null; diagnostics: unknown[] };
      }).compile(stableInput, { file });
      if (check.backend === 'pulse' &&
          check.code !== null && check.diagnostics.length === 0) {
        return { backend: 'native', code: raw[0], diagnostics: [] };
      }
    }
  }

  const decoded = decodeSource(stableInput, file);
  if (decoded.error) return decoded.error;
  return fallbackTypeScript(decoded.source, file);
}

module.exports = { emitDeclaration, loadNativeEmit, decodeSource, fallbackTypeScript, classifyDtsFilename };
