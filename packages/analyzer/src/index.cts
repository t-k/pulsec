'use strict';

import type * as AnalyzerTypes from '../index.js';
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { native, buildNativeOpts, decodeRawAnalysis, extractSpecifiersFromRaw } = require('./decode.cjs') as {
  native: import('./decode.cjs').NativeAnalyzer;
  buildNativeOpts: (options?: AnalyzerTypes.AnalyzeOptions) => number;
  decodeRawAnalysis: (raw: Uint32Array, source: string | Uint8Array) => AnalyzerTypes.ModuleAnalysis;
  extractSpecifiersFromRaw: (raw: Uint32Array, source: string | Uint8Array) => AnalyzerTypes.SpecifierEntry[];
};
const { FastModuleResolver, createResolver, loadTsconfig } = require('./resolver.cjs') as {
  FastModuleResolver: typeof AnalyzerTypes.FastModuleResolver;
  createResolver: typeof AnalyzerTypes.createResolver;
  loadTsconfig: typeof AnalyzerTypes.loadTsconfig;
};
const { DependencyGraph, buildDependencyGraph, createAnalyzerCache, defaultConcurrency } = require('./graph.cjs') as {
  DependencyGraph: typeof AnalyzerTypes.DependencyGraph;
  buildDependencyGraph: typeof AnalyzerTypes.buildDependencyGraph;
  createAnalyzerCache: typeof AnalyzerTypes.createAnalyzerCache;
  defaultConcurrency: (override?: number) => number;
};
const { analyzeModuleSymbolUsage } = require('./symbols.cjs') as {
  analyzeModuleSymbolUsage: typeof AnalyzerTypes.analyzeModuleSymbolUsage;
};

function snapshotIfShared(source: string | Uint8Array): string | Uint8Array {
  if (ArrayBuffer.isView(source) && typeof SharedArrayBuffer !== 'undefined' && source.buffer instanceof SharedArrayBuffer) {
    return Buffer.from(source);
  }
  return source;
}

/**
 * Analyze a single TypeScript/TSX/JavaScript/JSX module in one native C11+SIMD pass.
 */
function analyzeModule(source: string | Uint8Array, options?: AnalyzerTypes.AnalyzeOptions): AnalyzerTypes.ModuleAnalysis {
  const stable = snapshotIfShared(source);
  const opts = buildNativeOpts(options);
  const raw = native.analyzeModuleRaw(stable, opts);
  return decodeRawAnalysis(raw, stable);
}

/**
 * Ultra-fast low-level API: returns the raw flat Uint32Array from native C11+SIMD
 * without constructing any JS objects or strings.
 */
function analyzeModuleRaw(source: string | Uint8Array, options?: AnalyzerTypes.AnalyzeOptions | number): Uint32Array {
  const stable = snapshotIfShared(source);
  const opts = typeof options === 'number' ? options : buildNativeOpts(options);
  return native.analyzeModuleRaw(stable, opts);
}

/**
 * Lightweight fast-path: extract only dependency specifiers (static, re-export, dynamic, require)
 * without building full binding objects.
 */
function extractSpecifiers(source: string | Uint8Array, options?: AnalyzerTypes.AnalyzeOptions): AnalyzerTypes.SpecifierEntry[] {
  const stable = snapshotIfShared(source);
  const opts = buildNativeOpts(options);
  const raw = native.analyzeModuleRaw(stable, opts);
  return extractSpecifiersFromRaw(raw, stable);
}

/**
 * Analyze an array of in-memory modules (`{ file?, source }` or raw strings/Buffers)
 * in parallel using C11 worker threads.
 */
function analyzeBatch(
  inputs: Array<string | Uint8Array | AnalyzerTypes.BatchInputItem>,
  options: AnalyzerTypes.BatchOptions = {}
): Array<AnalyzerTypes.ModuleAnalysis | null> {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const concurrency = defaultConcurrency(options.concurrency);
  const sources: Array<string | Uint8Array> = new Array(inputs.length);
  const optsArr: number[] = new Array(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i];
    if (typeof item === 'string' || item instanceof Uint8Array) {
      sources[i] = snapshotIfShared(item);
      optsArr[i] = buildNativeOpts(options);
    } else {
      sources[i] = snapshotIfShared(item.source);
      optsArr[i] = buildNativeOpts({ ...options, file: item.file });
    }
  }
  const raws = native.analyzeBatchRaw(sources, optsArr, concurrency);
  const results: Array<AnalyzerTypes.ModuleAnalysis | null> = new Array(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const raw = raws[i];
    results[i] = raw ? decodeRawAnalysis(raw, sources[i]) : null;
  }
  return results;
}

/**
 * Analyze an array of file paths on disk using parallel C11 disk I/O + SIMD scanning.
 * Returns an array of `{ file, analysis, error }`.
 */
function analyzeFiles(filePaths: string[], options: AnalyzerTypes.BatchOptions = {}): AnalyzerTypes.FileAnalysisResult[] {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
  const concurrency = defaultConcurrency(options.concurrency);
  const absPaths: string[] = new Array(filePaths.length);
  const optsArr: number[] = new Array(filePaths.length);
  for (let i = 0; i < filePaths.length; i++) {
    absPaths[i] = path.resolve(filePaths[i]);
    optsArr[i] = buildNativeOpts({ ...options, file: absPaths[i] });
  }
  const batch = native.analyzeFilesRaw(absPaths, optsArr, concurrency, true);
  const out: AnalyzerTypes.FileAnalysisResult[] = new Array(filePaths.length);
  for (let i = 0; i < filePaths.length; i++) {
    const errCode = batch.errors[i];
    const raw = batch.words[i];
    const src = batch.sources[i];
    if (errCode !== 0 || !raw || !src) {
      out[i] = { file: absPaths[i], analysis: null, error: `Failed to read ${absPaths[i]} (errno ${errCode})` };
    } else {
      out[i] = { file: absPaths[i], analysis: decodeRawAnalysis(raw, src), error: null };
    }
  }
  return out;
}

/**
 * Recursively discover all TS/JS files under a directory and analyze them in parallel in C11.
 */
function analyzeDirectory(
  dirPath: string,
  options: AnalyzerTypes.DirectoryAnalyzeOptions = {}
): AnalyzerTypes.FileAnalysisResult[] {
  const exts = new Set(options.extensions || ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
  const ignoreDirs = new Set(options.ignoreDirs || ['node_modules', '.git', 'dist', 'build', '.worktree']);
  const files: string[] = [];

  function walk(dir: string): void {
    let entries: import('node:fs').Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const d = entries[i];
      if (d.isDirectory()) {
        if (!ignoreDirs.has(d.name)) walk(path.join(dir, d.name));
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (exts.has(ext) && !d.name.endsWith('.d.ts')) {
          files.push(path.join(dir, d.name));
        }
      }
    }
  }

  walk(path.resolve(dirPath));
  return analyzeFiles(files, options);
}

module.exports = {
  analyzeModule,
  analyzeModuleRaw,
  extractSpecifiers,
  analyzeBatch,
  analyzeFiles,
  analyzeDirectory,
  buildDependencyGraph,
  DependencyGraph,
  FastModuleResolver,
  createResolver,
  createAnalyzerCache,
  loadTsconfig,
  decodeRawAnalysis,
  analyzeModuleSymbolUsage,
  RAW_CONSTANTS: {
    OPT_TSX: native.OPT_TSX,
    OPT_UTF16_OFFS: native.OPT_UTF16_OFFS,
    OPT_CJS: native.OPT_CJS,
    REC_WORDS: native.REC_WORDS,
    HEADER_WORDS: native.HEADER_WORDS,
    NONE: native.NONE,
    REC_KIND: native.REC_KIND,
    REC_FLAG: native.REC_FLAG,
    DECL_KIND: native.DECL_KIND,
    MOD_FLAG: native.MOD_FLAG,
  },
};
