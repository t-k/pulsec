'use strict';

import type * as AnalyzerApi from '../analyzer.js';

// Native C11 + SIMD single-pass module import/export and dependency analyzer bridge.
// Loads `compiler-module.node` (or ABI-independent `compiler-napi.node`) lazily.

type NativeAnalyzerAddon = {
  analyzeModuleRaw: typeof AnalyzerApi.analyzeModuleRaw;
  analyzeBatchRaw: typeof AnalyzerApi.analyzeBatchRaw;
  analyzeFilesRaw: typeof AnalyzerApi.analyzeFilesRaw;
};

let cachedAddon: NativeAnalyzerAddon | null | undefined;
function loadAddon(): NativeAnalyzerAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = (require('./compiler-addon.cjs') as { openModuleAddon: () => NativeAnalyzerAddon | null }).openModuleAddon();
    cachedAddon = addon && typeof addon.analyzeModuleRaw === 'function' ? addon : null;
  } catch {
    cachedAddon = null;
  }
  return cachedAddon;
}

const OPT_TSX = 1;
const OPT_UTF16_OFFS = 2;
const OPT_CJS = 4;

const REC_WORDS = 8;
const HEADER_WORDS = 2;
const NONE = 0xFFFFFFFF;

const REC_KIND = {
  IMPORT: 1,
  IMPORT_BINDING: 2,
  EXPORT: 3,
  REEXPORT: 4,
  REEXPORT_BINDING: 5,
  DYNAMIC_IMPORT: 6,
  REQUIRE: 7,
  CJS_EXPORT: 8,
  IMPORT_META: 9,
};

const REC_FLAG = {
  TYPE_ONLY: 1 << 0,
  SIDE_EFFECT: 1 << 1,
  DEFAULT: 1 << 2,
  NAMED: 1 << 3,
  NAMESPACE: 1 << 4,
  STAR: 1 << 5,
  DYNAMIC: 1 << 6,
  REQUIRE_RESOLVE: 1 << 7,
  TS_IMPORT_EQ: 1 << 8,
  MODULE_EXPORTS: 1 << 9,
  EXPORTS_PROP: 1 << 10,
  DEFER: 1 << 11,
  SOURCE: 1 << 12,
  META_URL: 1 << 13,
  META_RESOLVE: 1 << 14,
  META_DIRNAME: 1 << 15,
  META_FILENAME: 1 << 16,
  HAS_ATTRS: 1 << 17,
  STRING_NAME: 1 << 18,
  META_HOT: 1 << 19,
};

const DECL_KIND = [
  'none',
  'var',
  'let',
  'const',
  'function',
  'class',
  'enum',
  'namespace',
  'interface',
  'type',
  'named',
  'default',
  'export-assign',
  'as-namespace',
];

const MOD_FLAG = {
  HAS_ESM: 1 << 0,
  HAS_CJS: 1 << 1,
  FACADE: 1 << 2,
  SIDE_EFFECT_FREE: 1 << 3,
  NON_ASCII: 1 << 4,
  HAS_IMPORT_META: 1 << 5,
  META_URL: 1 << 6,
  META_RESOLVE: 1 << 7,
  META_DIRNAME: 1 << 8,
  META_FILENAME: 1 << 9,
  HAS_TOP_LEVEL_IMPORT: 1 << 10,
  SIDE_EFFECT_UNKNOWN: 1 << 11,
  META_HOT: 1 << 12,
};

function analyzeModuleRaw(source: string | Uint8Array, opts: number = OPT_CJS): Uint32Array {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native analyzer addon is unavailable; rebuild pulsec with `npm run build`');
  }
  return addon.analyzeModuleRaw(source, opts);
}

function analyzeBatchRaw(
  sources: Array<string | Uint8Array>,
  optsArray: Uint32Array | number[],
  concurrency: number = 4,
): Uint32Array[] {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native analyzer addon is unavailable; rebuild pulsec with `npm run build`');
  }
  return addon.analyzeBatchRaw(sources, optsArray, concurrency);
}

function analyzeFilesRaw(
  paths: readonly string[],
  optsArray: Uint32Array | readonly number[],
  concurrency: number = 4,
  keepSource: boolean = true,
): ReturnType<typeof AnalyzerApi.analyzeFilesRaw> {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native analyzer addon is unavailable; rebuild pulsec with `npm run build`');
  }
  return addon.analyzeFilesRaw(paths, optsArray, concurrency, keepSource);
}

module.exports = {
  analyzeModuleRaw,
  analyzeBatchRaw,
  analyzeFilesRaw,
  OPT_TSX,
  OPT_UTF16_OFFS,
  OPT_CJS,
  REC_WORDS,
  HEADER_WORDS,
  NONE,
  REC_KIND,
  REC_FLAG,
  DECL_KIND,
  MOD_FLAG,
};
