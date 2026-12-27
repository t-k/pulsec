'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const fsp = require('node:fs/promises') as typeof import('node:fs/promises');
const path = require('node:path') as typeof import('node:path');
import type { ResolvedTsconfig } from './tsconfig.cjs';
import type {
  ExternalOption,
  FastModuleResolverInstance,
  FastModuleResolverOptions,
  ResolveSpecResult,
} from './resolver.cjs';
import type { SharedAssembleModule } from './assemble.cjs';

const { loadTsconfig } = require('./tsconfig.cjs') as {
  loadTsconfig(configPath: string): ResolvedTsconfig;
};
const {
  FastModuleResolver,
  extractModuleSpecifiers,
  normalizeVirtualPath,
  toPosix,
} = require('./resolver.cjs') as {
  FastModuleResolver: new (options?: FastModuleResolverOptions) => FastModuleResolverInstance;
  extractModuleSpecifiers(sourceText: string): string[];
  normalizeVirtualPath(p: string): string;
  toPosix(p: string): string;
};
const { assembleBundle } = require('./assemble.cjs') as SharedAssembleModule;

type NodeError = Error & { code?: string };

export interface CompileDiagnostic {
  file: string;
  code: string;
  severity: string;
  message: string;
  start: number;
  end: number;
}

export interface EmitDeclarationResult {
  backend: string;
  code: string | null;
  diagnostics: CompileDiagnostic[];
}

export interface BatchDeclarationEntry {
  file: string;
  source: string | Uint8Array;
}

type PulsecDtsModule = {
  emitDeclaration(input: string | Uint8Array, options?: Record<string, unknown>): EmitDeclarationResult;
  emitDeclarations(entries: BatchDeclarationEntry[], options?: { concurrency?: number }): Promise<EmitDeclarationResult[]>;
  emitDeclarationsSync(entries: BatchDeclarationEntry[], options?: { concurrency?: number }): EmitDeclarationResult[];
};

export interface DtsCacheInternal {
  readonly stats: { hits: number; misses: number };
  getDisk(filePath: string, mtimeMs: number, size: number, source: string | Uint8Array): { mtimeMs: number; size: number; result: EmitDeclarationResult } | null;
  setDisk(filePath: string, mtimeMs: number, size: number, result: EmitDeclarationResult, source: string | Uint8Array): void;
  getMem(filePath: string, source: string | Uint8Array): { source: string | Uint8Array; result: EmitDeclarationResult } | null;
  setMem(filePath: string, source: string | Uint8Array, result: EmitDeclarationResult): void;
  invalidate(filePath: string): void;
  clear(): void;
}

export interface BundleDeclarationsOptions {
  entry: string;
  files?: Record<string, string | Uint8Array>;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCacheInternal;
  banner?: string;
  footer?: string;
}

export interface BundleDeclarationsResult {
  code: string | null;
  files: string[];
  diagnostics: CompileDiagnostic[];
}

export interface BundleEntriesOptions {
  entries: string[] | Record<string, string>;
  files?: Record<string, string | Uint8Array>;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCacheInternal;
  banner?: string;
  footer?: string;
}

export interface BundleEntriesResult {
  entries: Record<string, BundleDeclarationsResult>;
  files: string[];
  diagnostics: CompileDiagnostic[];
  cacheHits: number;
  cacheMisses: number;
}

export interface EmitProjectOptions {
  files?: Record<string, string | Uint8Array>;
  inputs?: string | string[];
  outDir?: string;
  /** Host project root for file lists without an explicit or configured rootDir. */
  fileListRoot?: string;
  rootDir?: string;
  tsconfig?: string | ResolvedTsconfig;
  concurrency?: number;
  cache?: DtsCacheInternal;
  banner?: string;
  footer?: string;
  skipUnchanged?: boolean;
}

export interface EmitProjectResult {
  written: string[];
  skipped: string[];
  diagnostics: CompileDiagnostic[];
  cacheHits?: number;
  cacheMisses?: number;
}

export interface BuildDeclarationsOptions {
  bundle?: boolean;
  entry?: string;
  entries?: string[] | Record<string, string>;
  inputs?: string | string[];
  files?: Record<string, string | Uint8Array>;
  out?: string;
  outDir?: string;
  /** Host project root for file lists without an explicit or configured rootDir. */
  fileListRoot?: string;
  rootDir?: string;
  tsconfig?: string | ResolvedTsconfig;
  external?: ExternalOption;
  concurrency?: number;
  cache?: DtsCacheInternal;
  banner?: string;
  footer?: string;
  skipUnchanged?: boolean;
}

function loadPulsecDts(): PulsecDtsModule {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/dts.cjs') as PulsecDtsModule;
    } catch (err) {
      if (!err || (err as NodeError).code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/dts') as PulsecDtsModule;
}

const pulsecDts = loadPulsecDts();
const DTS_FILE_RE = /\.d\.(?:[cm]?ts)$/i;

function normalizeFileMap(
  rawFiles: Record<string, string | Uint8Array> | null | undefined,
): Record<string, string | Uint8Array> | null {
  if (!rawFiles) return null;
  const out: Record<string, string | Uint8Array> = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    out[normalizeVirtualPath(k)] = v;
  }
  return out;
}

function sourcesEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (a === b) return true;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    return Buffer.compare(a, b) === 0;
  }
  return false;
}

/**
 * Creates an incremental in-memory cache for `.d.ts` emission results.
 */
function createDtsCache(): DtsCacheInternal {
  const diskCache = new Map<string, { mtimeMs: number; size: number; source: string | Uint8Array; result: EmitDeclarationResult }>();
  const memCache = new Map<string, { source: string | Uint8Array; result: EmitDeclarationResult }>();
  const stats = { hits: 0, misses: 0 };

  return {
    stats,
    getDisk(filePath: string, mtimeMs: number, size: number, source: string | Uint8Array) {
      const entry = diskCache.get(filePath);
      if (entry && entry.mtimeMs === mtimeMs && entry.size === size && sourcesEqual(entry.source, source)) {
        stats.hits++;
        return entry;
      }
      stats.misses++;
      return null;
    },
    setDisk(filePath: string, mtimeMs: number, size: number, result: EmitDeclarationResult, source: string | Uint8Array) {
      diskCache.set(filePath, { mtimeMs, size, source, result });
    },
    getMem(filePath: string, source: string | Uint8Array) {
      const entry = memCache.get(filePath);
      if (entry && sourcesEqual(entry.source, source)) {
        stats.hits++;
        return entry;
      }
      stats.misses++;
      return null;
    },
    setMem(filePath: string, source: string | Uint8Array, result: EmitDeclarationResult) {
      // Snapshot mutable Uint8Array inputs so subsequent in-place edits cannot cause stale cache hits.
      const snapshot = source instanceof Uint8Array ? Buffer.from(source) : source;
      memCache.set(filePath, { source: snapshot, result });
    },
    invalidate(filePath: string) {
      diskCache.delete(filePath);
      memCache.delete(filePath);
    },
    clear() {
      diskCache.clear();
      memCache.clear();
      stats.hits = 0;
      stats.misses = 0;
    },
  };
}

function resolveTsconfigOption(tsconfig: string | ResolvedTsconfig | undefined): ResolvedTsconfig | null {
  if (!tsconfig) return null;
  if (typeof tsconfig === 'string') return loadTsconfig(tsconfig);
  if (typeof tsconfig === 'object') return tsconfig;
  return null;
}

function applyBannerFooter(code: string | null, banner: string | undefined, footer: string | undefined): string | null {
  if (code === null) return null;
  let out = code;
  if (banner) out = `${banner.endsWith('\n') ? banner : `${banner}\n`}${out}`;
  if (footer) out = `${out.endsWith('\n') ? out : `${out}\n`}${footer.endsWith('\n') ? footer : `${footer}\n`}`;
  return out;
}

function discoverEntryGraph(
  entryPath: string,
  resolver: FastModuleResolverInstance,
  fileMap: Record<string, string | Uint8Array> | null,
  sharedSources: Map<string, string | Uint8Array>,
  sharedStats: Map<string, { mtimeMs: number; size: number }>,
  sharedSpecs: Map<string, string[]>,
  diagnostics: CompileDiagnostic[],
): { entry: string; order: string[] } {
  const normalizedEntry = fileMap
    ? normalizeVirtualPath(entryPath)
    : toPosix(path.resolve(entryPath));

  const visited = new Set<string>();
  const order: string[] = [];

  function visit(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);

    let source = sharedSources.get(file);
    if (source === undefined) {
      try {
        if (fileMap) {
          source = fileMap[file];
          if (source === undefined) throw new Error(`Virtual file not found: ${file}`);
        } else {
          const st = fs.statSync(file);
          source = fs.readFileSync(file);
          sharedStats.set(file, { mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch (err) {
        diagnostics.push({
          file,
          code: 'ENOENT',
          severity: 'error',
          message: err instanceof Error ? err.message : String(err),
          start: 0,
          end: 0,
        });
        return;
      }
      sharedSources.set(file, source);
    }

    let specs = sharedSpecs.get(file);
    if (specs === undefined) {
      const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
      specs = extractModuleSpecifiers(text);
      sharedSpecs.set(file, specs);
    }
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const res = resolver.resolve(file, spec);
      if (res.external) continue;
      if (!res.path) {
        diagnostics.push({
          file,
          code: 'UNRESOLVED_MODULE',
          severity: 'error',
          message: `Cannot resolve module "${spec}"`,
          start: 0,
          end: 0,
        });
      } else {
        visit(res.path);
      }
    }
    order.push(file);
  }

  visit(normalizedEntry);
  return { entry: normalizedEntry, order };
}

function emitMissingSync(
  uniqueFiles: string[],
  sharedSources: Map<string, string | Uint8Array>,
  sharedStats: Map<string, { mtimeMs: number; size: number }>,
  fileMap: Record<string, string | Uint8Array> | null,
  cache: DtsCacheInternal | null,
  concurrency: number | undefined,
): { resultsByFile: Map<string, EmitDeclarationResult>; cacheHits: number; cacheMisses: number } {
  const resultsByFile = new Map<string, EmitDeclarationResult>();
  const toEmit: BatchDeclarationEntry[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  for (let i = 0; i < uniqueFiles.length; i++) {
    const file = uniqueFiles[i];
    const rawSource = sharedSources.get(file)!;
    // Snapshot mutable Uint8Array before async dispatch so emit and cache observe identical bytes.
    const source = rawSource instanceof Uint8Array ? Buffer.from(rawSource) : rawSource;
    if (DTS_FILE_RE.test(file)) {
      const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
      resultsByFile.set(file, { backend: 'passthrough', code: text, diagnostics: [] });
      continue;
    }
    if (cache) {
      let cached = null;
      if (fileMap) {
        cached = cache.getMem(file, source);
      } else {
        const st = sharedStats.get(file);
        if (st) cached = cache.getDisk(file, st.mtimeMs, st.size, source);
      }
      if (cached) {
        resultsByFile.set(file, cached.result);
        cacheHits++;
        continue;
      }
    }
    cacheMisses++;
    toEmit.push({ file, source });
  }

  if (toEmit.length > 0) {
    const emitted = pulsecDts.emitDeclarationsSync(toEmit, { concurrency });
    for (let i = 0; i < toEmit.length; i++) {
      const file = toEmit[i].file;
      const res = emitted[i];
      resultsByFile.set(file, res);
      if (cache) {
        if (fileMap) {
          cache.setMem(file, toEmit[i].source, res);
        } else {
          const st = sharedStats.get(file);
          if (st) cache.setDisk(file, st.mtimeMs, st.size, res, toEmit[i].source);
        }
      }
    }
  }

  return { resultsByFile, cacheHits, cacheMisses };
}

async function emitMissingAsync(
  uniqueFiles: string[],
  sharedSources: Map<string, string | Uint8Array>,
  sharedStats: Map<string, { mtimeMs: number; size: number }>,
  fileMap: Record<string, string | Uint8Array> | null,
  cache: DtsCacheInternal | null,
  concurrency: number | undefined,
): Promise<{ resultsByFile: Map<string, EmitDeclarationResult>; cacheHits: number; cacheMisses: number }> {
  const resultsByFile = new Map<string, EmitDeclarationResult>();
  const toEmit: BatchDeclarationEntry[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  for (let i = 0; i < uniqueFiles.length; i++) {
    const file = uniqueFiles[i];
    const rawSource = sharedSources.get(file)!;
    // Snapshot mutable Uint8Array before async dispatch so emit and cache observe identical bytes.
    const source = rawSource instanceof Uint8Array ? Buffer.from(rawSource) : rawSource;
    if (DTS_FILE_RE.test(file)) {
      const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
      resultsByFile.set(file, { backend: 'passthrough', code: text, diagnostics: [] });
      continue;
    }
    if (cache) {
      let cached = null;
      if (fileMap) {
        cached = cache.getMem(file, source);
      } else {
        const st = sharedStats.get(file);
        if (st) cached = cache.getDisk(file, st.mtimeMs, st.size, source);
      }
      if (cached) {
        resultsByFile.set(file, cached.result);
        cacheHits++;
        continue;
      }
    }
    cacheMisses++;
    toEmit.push({ file, source });
  }

  if (toEmit.length > 0) {
    const emitted = await pulsecDts.emitDeclarations(toEmit, { concurrency });
    for (let i = 0; i < toEmit.length; i++) {
      const file = toEmit[i].file;
      const res = emitted[i];
      resultsByFile.set(file, res);
      if (cache) {
        if (fileMap) {
          cache.setMem(file, toEmit[i].source, res);
        } else {
          const st = sharedStats.get(file);
          if (st) cache.setDisk(file, st.mtimeMs, st.size, res, toEmit[i].source);
        }
      }
    }
  }

  return { resultsByFile, cacheHits, cacheMisses };
}

function finalizeEntryBundle(
  entry: string,
  order: string[],
  resultsByFile: Map<string, EmitDeclarationResult>,
  fileMap: Record<string, string | Uint8Array> | null,
  resolveSpec: (from: string, spec: string) => ResolveSpecResult,
  banner: string | undefined,
  footer: string | undefined,
): BundleDeclarationsResult {
  const diagnostics: CompileDiagnostic[] = [];
  const dtsByFile = new Map<string, string>();
  for (let i = 0; i < order.length; i++) {
    const file = order[i];
    const r = resultsByFile.get(file);
    if (!r || r.code === null || (r.diagnostics && r.diagnostics.length > 0)) {
      if (r && r.diagnostics) diagnostics.push(...r.diagnostics);
    } else {
      dtsByFile.set(file, r.code);
    }
  }
  if (diagnostics.length > 0) {
    return { code: null, files: order, diagnostics };
  }
  const assembled = assembleBundle(entry, order, dtsByFile, fileMap, resolveSpec);
  return {
    code: applyBannerFooter(assembled.code, banner, footer),
    files: order,
    diagnostics: assembled.diagnostics,
  };
}

/**
 * Bundles a single entry TypeScript module into a single `.d.ts` file (sync).
 */
function bundleDeclarationsSync(options: BundleDeclarationsOptions): BundleDeclarationsResult {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarationsSync requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const tsconfig = resolveTsconfigOption(options.tsconfig);
  const resolver = new FastModuleResolver({
    fileMap,
    tsconfig,
    external: options.external,
  });
  const sharedSources = new Map<string, string | Uint8Array>();
  const sharedStats = new Map<string, { mtimeMs: number; size: number }>();
  const sharedSpecs = new Map<string, string[]>();
  const graphDiags: CompileDiagnostic[] = [];
  const { entry, order } = discoverEntryGraph(
    options.entry,
    resolver,
    fileMap,
    sharedSources,
    sharedStats,
    sharedSpecs,
    graphDiags,
  );
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const { resultsByFile } = emitMissingSync(
    order,
    sharedSources,
    sharedStats,
    fileMap,
    options.cache || null,
    options.concurrency,
  );
  return finalizeEntryBundle(
    entry,
    order,
    resultsByFile,
    fileMap,
    (from, spec) => resolver.resolve(from, spec),
    options.banner,
    options.footer,
  );
}

/**
 * Bundles a single entry TypeScript module into a single `.d.ts` file (async, multi-threaded).
 */
async function bundleDeclarations(options: BundleDeclarationsOptions): Promise<BundleDeclarationsResult> {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarations requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const tsconfig = resolveTsconfigOption(options.tsconfig);
  const resolver = new FastModuleResolver({
    fileMap,
    tsconfig,
    external: options.external,
  });
  const sharedSources = new Map<string, string | Uint8Array>();
  const sharedStats = new Map<string, { mtimeMs: number; size: number }>();
  const sharedSpecs = new Map<string, string[]>();
  const graphDiags: CompileDiagnostic[] = [];
  const { entry, order } = discoverEntryGraph(
    options.entry,
    resolver,
    fileMap,
    sharedSources,
    sharedStats,
    sharedSpecs,
    graphDiags,
  );
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const { resultsByFile } = await emitMissingAsync(
    order,
    sharedSources,
    sharedStats,
    fileMap,
    options.cache || null,
    options.concurrency,
  );
  return finalizeEntryBundle(
    entry,
    order,
    resultsByFile,
    fileMap,
    (from, spec) => resolver.resolve(from, spec),
    options.banner,
    options.footer,
  );
}

function normalizeEntriesInput(entries: string[] | Record<string, string>): Array<{ name: string; entry: string }> {
  if (Array.isArray(entries)) {
    const out: Array<{ name: string; entry: string }> = [];
    const seen = new Map<string, string>();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const base = path.basename(e).replace(/\.(?:[cm]?ts|tsx)$/i, '');
      if (seen.has(base)) {
        throw new Error(`Duplicate entry output name "${base}" for "${seen.get(base)}" and "${e}"; pass an object map { name: entryPath } to disambiguate`);
      }
      seen.set(base, e);
      out.push({ name: base, entry: e });
    }
    return out;
  }
  if (entries && typeof entries === 'object') {
    return Object.entries(entries).map(([name, entry]) => ({ name, entry }));
  }
  throw new TypeError('bundleEntries requires `entries` as string[] or Record<string, string>');
}

/**
 * Bundles multiple entry points in a single shared native parallel batch.
 * Shared dependencies are emitted only once across all entries.
 */
async function bundleEntries(options: BundleEntriesOptions): Promise<BundleEntriesResult> {
  if (!options || typeof options !== 'object') {
    throw new TypeError('bundleEntries requires an options object');
  }
  const normalizedEntries = normalizeEntriesInput(options.entries);
  const fileMap = normalizeFileMap(options.files);
  const tsconfig = resolveTsconfigOption(options.tsconfig);
  const resolver = new FastModuleResolver({
    fileMap,
    tsconfig,
    external: options.external,
  });

  const sharedSources = new Map<string, string | Uint8Array>();
  const sharedStats = new Map<string, { mtimeMs: number; size: number }>();
  const sharedSpecs = new Map<string, string[]>();
  const uniqueSet = new Set<string>();
  const uniqueFiles: string[] = [];
  const entryGraphs: Array<{ name: string; entry: string; order: string[]; graphDiags: CompileDiagnostic[] }> = [];
  const allDiagnostics: CompileDiagnostic[] = [];

  for (let i = 0; i < normalizedEntries.length; i++) {
    const { name, entry: rawEntry } = normalizedEntries[i];
    const graphDiags: CompileDiagnostic[] = [];
    const { entry, order } = discoverEntryGraph(
      rawEntry,
      resolver,
      fileMap,
      sharedSources,
      sharedStats,
      sharedSpecs,
      graphDiags,
    );
    for (let j = 0; j < order.length; j++) {
      if (!uniqueSet.has(order[j])) {
        uniqueSet.add(order[j]);
        uniqueFiles.push(order[j]);
      }
    }
    entryGraphs.push({ name, entry, order, graphDiags });
    if (graphDiags.length > 0) allDiagnostics.push(...graphDiags);
  }

  const { resultsByFile, cacheHits, cacheMisses } = await emitMissingAsync(
    uniqueFiles,
    sharedSources,
    sharedStats,
    fileMap,
    options.cache || null,
    options.concurrency,
  );

  const resolveSpec = (from: string, spec: string): ResolveSpecResult => resolver.resolve(from, spec);
  const outputs: Record<string, BundleDeclarationsResult> = Object.create(null);
  for (let i = 0; i < entryGraphs.length; i++) {
    const { name, entry, order, graphDiags } = entryGraphs[i];
    if (graphDiags.length > 0) {
      outputs[name] = { code: null, files: order, diagnostics: graphDiags };
      continue;
    }
    const res = finalizeEntryBundle(
      entry,
      order,
      resultsByFile,
      fileMap,
      resolveSpec,
      options.banner,
      options.footer,
    );
    outputs[name] = res;
    if (res.diagnostics.length > 0) allDiagnostics.push(...res.diagnostics);
  }

  return {
    entries: outputs,
    files: uniqueFiles,
    diagnostics: allDiagnostics,
    cacheHits,
    cacheMisses,
  };
}

function outputPathKey(outDir: string): (dest: string) => string {
  const probe = fs.mkdtempSync(path.join(outDir, '.pulsec-case-'));
  try {
    const alternate = path.join(outDir, path.basename(probe).replace('.pulsec-', '.PULSEC-'));
    return fs.existsSync(alternate) ? dest => dest.toLowerCase() : dest => dest;
  } finally {
    fs.rmdirSync(probe);
  }
}

function isWithinDir(baseReal: string, targetPath: string): boolean {
  const rel = path.relative(baseReal, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function toDtsPath(filePath: string): string {
  return filePath
    .replace(/\.mts$/i, '.d.mts')
    .replace(/\.cts$/i, '.d.cts')
    .replace(/\.tsx?$/i, '.d.ts');
}

function checkOutputParents(outputs: Map<string, string>): void {
  for (const dest of outputs.keys()) {
    for (let parent = path.dirname(dest); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (outputs.has(parent)) {
        throw new Error(`Output path collision: ${parent} is also a directory required by ${dest}`);
      }
    }
  }
}

function checkOutputIdentity(seen: Map<string, string>, dest: string): void {
  const stat = fs.statSync(dest, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) throw new Error(`Output path collision: ${dest} is a directory`);
  const key = `${stat.dev}:${stat.ino}`;
  if (seen.has(key)) {
    throw new Error(`Output path collision via hard link: ${seen.get(key)} and ${dest} refer to the same file`);
  }
  seen.set(key, dest);
}

function resolveCanonicalDest(outDirReal: string, destPath: string): string {
  const parts: string[] = [];
  let cur = destPath;
  while (cur !== outDirReal && cur !== path.dirname(cur)) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      parts.push(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  return parts.length > 0 ? path.join(outDirReal, ...parts.reverse()) : outDirReal;
}

function assertSafeOutputTarget(outDirReal: string, destPath: string): void {
  if (!isWithinDir(outDirReal, destPath)) {
    throw new Error(`Refusing to write outside outDir: ${destPath}`);
  }
  let cur = destPath;
  while (cur !== outDirReal && cur !== path.dirname(cur)) {
    let lst: import('node:fs').Stats | null = null;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeError)?.code === 'ENOTDIR') throw new Error(`Output path collision: non-directory parent of ${destPath}`);
      if (!err || (err as NodeError).code !== 'ENOENT') throw err;
    }
    if (lst && !lst.isSymbolicLink() && cur !== destPath && !lst.isDirectory()) {
      throw new Error(`Output path collision: ${cur} is not a directory`);
    }
    if (lst && lst.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync(cur);
      } catch {
        // Dangling symlink: reject because its target cannot be proven to stay inside outDirReal.
        throw new Error(`Refusing to follow dangling symlink escaping outDir: ${cur}`);
      }
      if (real !== outDirReal && !isWithinDir(outDirReal, real)) {
        throw new Error(`Refusing to follow symlink escaping outDir: ${cur}`);
      }
    }
    cur = path.dirname(cur);
  }
}

function collectTsFiles(targets: string[]): string[] {
  const out: string[] = [];
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();

  const walk = (p: string): void => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      const realDir = fs.realpathSync(p);
      if (seenDirs.has(realDir)) return;
      seenDirs.add(realDir);
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        walk(path.join(p, entry.name));
      }
    } else if (st.isFile() && /\.(?:[cm]?ts|tsx)$/i.test(p) && !/\.d\.(?:[cm]?ts|tsx)$/i.test(p)) {
      const realFile = fs.realpathSync(p);
      if (!seenFiles.has(realFile)) {
        seenFiles.add(realFile);
        out.push(realFile);
      }
    }
  };
  for (let i = 0; i < targets.length; i++) walk(path.resolve(targets[i]));
  out.sort();
  return out;
}

/**
 * Emits `.d.ts` files for an entire directory/file list using parallel I/O and
 * pulsec's native OS thread pool.
 */
async function emitProject(options: EmitProjectOptions): Promise<EmitProjectResult> {
  if (!options || typeof options !== 'object') {
    throw new TypeError('emitProject requires an options object');
  }
  const tsconfig = resolveTsconfigOption(options.tsconfig);
  const inputs = Array.isArray(options.inputs)
    ? options.inputs
    : typeof options.inputs === 'string'
      ? [options.inputs]
      : tsconfig && tsconfig.rootDir
        ? [tsconfig.rootDir]
        : [];
  if (inputs.length === 0) {
    throw new Error('emitProject requires `inputs` (or a tsconfig with rootDir)');
  }
  const outDirRaw = options.outDir || (tsconfig && tsconfig.outDir);
  if (!outDirRaw) {
    throw new Error('emitProject requires `outDir` (or a tsconfig with outDir)');
  }

  const virtual = options.files && new Map(Object.entries(options.files).map(([name, source]) => [path.resolve(name), source]));
  const targets = inputs.map(input => path.resolve(input));
  const files = virtual ? [...virtual.keys()].filter(file =>
    /\.(?:[cm]?ts|tsx)$/i.test(file) && !/\.d\.(?:[cm]?ts|tsx)$/i.test(file) &&
    targets.some(target => file === target || (isWithinDir(target, file) &&
      !path.relative(target, file).split(path.sep).some(part => part === 'node_modules' || part === '.git' || part === 'dist'))),
  ).sort() : collectTsFiles(inputs);
  if (files.length === 0) {
    return { written: [], skipped: [], diagnostics: [] };
  }

  const inferredRoot = options.rootDir
    || (tsconfig && tsconfig.rootDir)
    || (inputs.length === 1 && (virtual ? !virtual.has(targets[0]) : fs.statSync(targets[0]).isDirectory())
      ? path.resolve(inputs[0])
      : options.fileListRoot ?? process.cwd());
  const rootDirReal = virtual ? path.resolve(inferredRoot) : fs.realpathSync(path.resolve(inferredRoot));
  const outDirAbs = path.resolve(outDirRaw);
  fs.mkdirSync(outDirAbs, { recursive: true });
  const outDirReal = fs.realpathSync(outDirAbs);

  const planned: Array<{ file: string; dest: string }> = [];
  const keyForOutput = outputPathKey(outDirReal);
  const seenDest = new Map<string, string>();
  const seenRealDest = new Map<string, string>();
  const seenInodes = new Map<string, string>();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!isWithinDir(rootDirReal, f)) {
      throw new Error(`Input file is outside rootDir (${rootDirReal}): ${f}`);
    }
    const rel = path.relative(rootDirReal, f);
    const dest = path.resolve(outDirReal, toDtsPath(rel));
    assertSafeOutputTarget(outDirReal, dest);
    const destKey = keyForOutput(dest);
    if (seenDest.has(destKey)) {
      throw new Error(`Output path collision: ${seenDest.get(destKey)} and ${f} both map to ${dest}`);
    }
    const canonicalDest = keyForOutput(resolveCanonicalDest(outDirReal, dest));
    if (seenRealDest.has(canonicalDest)) {
      throw new Error(`Output path collision via symlink: ${seenRealDest.get(canonicalDest)} and ${f} both map to ${canonicalDest}`);
    }
    seenDest.set(destKey, f);
    checkOutputIdentity(seenInodes, dest);
    seenRealDest.set(canonicalDest, f);
    planned.push({ file: f, dest });
  }

  checkOutputParents(seenDest);
  checkOutputParents(seenRealDest);
  // Parallel file I/O; skip extra stat syscall when no cache is active.
  const cache = options.cache || null;
  const skipUnchanged = options.skipUnchanged !== false;
  let cacheHits = 0;
  let cacheMisses = 0;
  const loaded = await Promise.all(
    planned.map(async p => {
      const key = toPosix(p.file);
      if (virtual) {
        const raw = virtual.get(p.file)!;
        const source = typeof raw === 'string' ? raw : Buffer.from(raw);
        const hit = cache?.getMem(key, source);
        if (hit) cacheHits++;
        else cacheMisses++;
        return { ...p, key, mtimeMs: 0, size: source.length, source, cachedResult: hit?.result ?? null };
      }
      if (cache) {
        const [st, buf] = await Promise.all([fsp.stat(p.file), fsp.readFile(p.file)]);
        const hit = cache.getDisk(key, st.mtimeMs, st.size, buf);
        if (hit) {
          cacheHits++;
          return { ...p, key, mtimeMs: st.mtimeMs, size: st.size, source: null as Buffer | null, cachedResult: hit.result };
        }
        cacheMisses++;
        return { ...p, key, mtimeMs: st.mtimeMs, size: st.size, source: buf, cachedResult: null as EmitDeclarationResult | null };
      }
      cacheMisses++;
      const buf = await fsp.readFile(p.file);
      return { ...p, key, mtimeMs: 0, size: buf.length, source: buf, cachedResult: null as EmitDeclarationResult | null };
    }),
  );

  const resultsByFile = new Map<string, EmitDeclarationResult>();
  const toEmit: BatchDeclarationEntry[] = [];
  const toEmitMeta: typeof loaded = [];
  for (let i = 0; i < loaded.length; i++) {
    const item = loaded[i];
    if (item.cachedResult) {
      resultsByFile.set(item.key, item.cachedResult);
    } else {
      toEmit.push({ file: item.key, source: item.source! });
      toEmitMeta.push(item);
    }
  }

  if (toEmit.length > 0) {
    const emitted = await pulsecDts.emitDeclarations(toEmit, { concurrency: options.concurrency });
    for (let i = 0; i < toEmit.length; i++) {
      const item = toEmitMeta[i];
      const res = emitted[i];
      resultsByFile.set(item.key, res);
      if (virtual) cache?.setMem(item.key, toEmit[i].source, res);
      else if (cache) cache.setDisk(item.key, item.mtimeMs, item.size, res, toEmit[i].source);
    }
  }

  const diagnostics: CompileDiagnostic[] = [];
  for (let i = 0; i < loaded.length; i++) {
    const r = resultsByFile.get(loaded[i].key);
    if (!r || r.code === null || (r.diagnostics && r.diagnostics.length > 0)) {
      if (r && r.diagnostics) diagnostics.push(...r.diagnostics);
    }
  }
  if (diagnostics.length > 0) {
    return { written: [], skipped: [], diagnostics, cacheHits, cacheMisses };
  }

  // Ensure unique parent directories once, then write in parallel.
  const dirs = new Set<string>();
  for (let i = 0; i < loaded.length; i++) dirs.add(path.dirname(loaded[i].dest));
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });

  const written: string[] = [];
  const skipped: string[] = [];
  await Promise.all(
    loaded.map(async item => {
      assertSafeOutputTarget(outDirReal, item.dest);
      const code = applyBannerFooter(resultsByFile.get(item.key)!.code, options.banner, options.footer)!;
      if (skipUnchanged) {
        try {
          const prev = await fsp.readFile(item.dest, 'utf8');
          if (prev === code) {
            skipped.push(item.dest);
            return;
          }
        } catch {
          // proceed to write
        }
      }
      await fsp.writeFile(item.dest, code, 'utf8');
      written.push(item.dest);
    }),
  );

  written.sort();
  skipped.sort();
  return { written, skipped, diagnostics: [], cacheHits, cacheMisses };
}

/**
 * High-level declaration build helper supporting both bundled and per-file modes.
 */
async function buildDeclarations(
  options: BuildDeclarationsOptions,
): Promise<(BundleEntriesResult & { written: string[] }) | EmitProjectResult> {
  if (!options || typeof options !== 'object') {
    throw new TypeError('buildDeclarations requires an options object');
  }
  if (options.bundle) {
    const entries = options.entries || (options.entry ? [options.entry] : null);
    if (!entries) throw new Error('buildDeclarations({ bundle: true }) requires `entry` or `entries`');
    if (options.out && Object.keys(entries).length !== 1) {
      throw new Error('buildDeclarations with `out` requires exactly one entry');
    }
    const res = await bundleEntries({
      entries,
      files: options.files,
      tsconfig: options.tsconfig,
      external: options.external,
      concurrency: options.concurrency,
      cache: options.cache,
      banner: options.banner,
      footer: options.footer,
    });
    const written: string[] = [];
    if (res.diagnostics.length === 0 && (options.out || options.outDir)) {
      const entryNames = Object.keys(res.entries);
      if (options.out && entryNames.length === 1) {
        const outPath = path.resolve(options.out);
        checkOutputIdentity(new Map(), outPath);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, res.entries[entryNames[0]].code!, 'utf8');
        written.push(outPath);
      } else if (options.outDir) {
        const outDirAbs = path.resolve(options.outDir);
        fs.mkdirSync(outDirAbs, { recursive: true });
        const outDirReal = fs.realpathSync(outDirAbs);
        // Pre-validate all output targets and detect string/symlink collisions before writing any file.
        const plannedWrites: Array<{ name: string; dest: string }> = [];
        const keyForOutput = outputPathKey(outDirReal);
        const seenDest = new Map<string, string>();
        const seenRealDest = new Map<string, string>();
        const seenInodes = new Map<string, string>();
        for (let i = 0; i < entryNames.length; i++) {
          const name = entryNames[i];
          const fileName = name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')
            ? name
            : `${name}.d.ts`;
          const dest = path.resolve(outDirReal, fileName);
          assertSafeOutputTarget(outDirReal, dest);
          const destKey = keyForOutput(dest);
          if (seenDest.has(destKey)) {
            throw new Error(`Output path collision: "${seenDest.get(destKey)}" and "${name}" both map to ${dest}`);
          }
          const canonicalDest = keyForOutput(resolveCanonicalDest(outDirReal, dest));
          if (seenRealDest.has(canonicalDest)) {
            throw new Error(`Output path collision via symlink: "${seenRealDest.get(canonicalDest)}" and "${name}" both map to ${canonicalDest}`);
          }
          seenDest.set(destKey, name);
          checkOutputIdentity(seenInodes, dest);
          seenRealDest.set(canonicalDest, name);
          plannedWrites.push({ name, dest });
        }
        checkOutputParents(seenDest);
        checkOutputParents(seenRealDest);
        await Promise.all(
          plannedWrites.map(async ({ name, dest }) => {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            assertSafeOutputTarget(outDirReal, dest);
            await fsp.writeFile(dest, res.entries[name].code!, 'utf8');
            written.push(dest);
          }),
        );
        written.sort();
      }
    }
    return { ...res, written };
  }
  return emitProject(options);
}

module.exports = {
  emitDeclaration: pulsecDts.emitDeclaration,
  emitDeclarations: pulsecDts.emitDeclarations,
  emitDeclarationsSync: pulsecDts.emitDeclarationsSync,
  bundleDeclarations,
  bundleDeclarationsSync,
  bundleEntries,
  emitProject,
  buildDeclarations,
  createDtsCache,
};
