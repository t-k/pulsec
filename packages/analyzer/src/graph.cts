'use strict';

import type * as AnalyzerTypes from '../index.js';
const fs = require('node:fs') as typeof import('node:fs');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { native, buildNativeOpts, decodeRawAnalysis } = require('./decode.cjs') as {
  native: import('./decode.cjs').NativeAnalyzer;
  buildNativeOpts: (options?: AnalyzerTypes.AnalyzeOptions) => number;
  decodeRawAnalysis: (raw: Uint32Array, source: string | Uint8Array) => AnalyzerTypes.ModuleAnalysis;
};
const { FastModuleResolver, normalizeVirtualPath, virtualKey, toPosix } = require('./resolver.cjs') as {
  FastModuleResolver: typeof AnalyzerTypes.FastModuleResolver;
  virtualKey: (file: string, keys: object, entries?: readonly string[]) => string;
  normalizeVirtualPath: (p: string) => string;
  toPosix: (p: string) => string;
};
const { analyzeModuleSymbolUsage } = require('./symbols.cjs') as {
  analyzeModuleSymbolUsage: typeof AnalyzerTypes.analyzeModuleSymbolUsage;
};

interface InternalModuleNode extends AnalyzerTypes.ModuleNode {
  _symbolUsage: AnalyzerTypes.ModuleSymbolUsage | null;
}

interface InternalResolver extends AnalyzerTypes.FastModuleResolver {
  fileMap?: Record<string, string | Uint8Array> | null;
  tsconfigPath?: string | null;
  configFiles?: ReadonlySet<string>;
  dirCache?: Map<string, { files?: Set<string>; dirs?: Set<string> } | null>;
  invalidateDirs?: (dirs: Iterable<string>) => void;
  reloadTsconfig?: (updates?: Record<string, string | Uint8Array | null> | null) => void;
  canonicalPath?: (file: string) => string;
  resolvesToMissing?: (fromFile: string, spec: string, mode: 'import' | 'require', missing: string) => boolean;
}

interface InternalGraphOptions extends AnalyzerTypes.DependencyGraphOptions {
  resolver?: InternalResolver;
  fileMap?: Record<string, string | Uint8Array> | null;
  allowMissingEntries?: boolean;
}

interface MissingEntryError extends Error {
  code: string;
  entry: string;
  resolvedEntry: string;
}

function defaultConcurrency(override?: number): number {
  if (typeof override === 'number' && override >= 1) return Math.floor(override);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(16, cpus));
}

function normalizeFileMap(
  rawFiles?: Record<string, string | Uint8Array | null>
): Record<string, string | Uint8Array | null> | null {
  if (!rawFiles) return null;
  const out: Record<string, string | Uint8Array | null> = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    out[normalizeVirtualPath(k)] = v instanceof Uint8Array ? Uint8Array.prototype.slice.call(v) : v;
  }
  return out;
}

function sourcesEqual(a: string | Uint8Array | null | undefined, b: string | Uint8Array | null | undefined): boolean {
  if (a === b) return true;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    return Buffer.compare(a, b) === 0;
  }
  return false;
}

/**
 * Incremental in-memory cache for module analyses (disk mtime+size or in-memory content).
 */
function createAnalyzerCache(): AnalyzerTypes.AnalyzerCache {
  const diskCache = new Map<string, { mtimeMs: number; size: number; analysis: AnalyzerTypes.ModuleAnalysis }>();
  const memCache = new Map<string, { source: string | Uint8Array; analysis: AnalyzerTypes.ModuleAnalysis }>();
  const stats = { hits: 0, misses: 0 };

  return {
    stats,
    getDisk(filePath: string, mtimeMs: number, size: number, optsKey = 0): AnalyzerTypes.ModuleAnalysis | null {
      const entry = diskCache.get(`${filePath}\0${optsKey}`);
      if (entry && entry.mtimeMs === mtimeMs && entry.size === size) {
        stats.hits++;
        return entry.analysis;
      }
      stats.misses++;
      return null;
    },
    setDisk(filePath: string, mtimeMs: number, size: number, analysis: AnalyzerTypes.ModuleAnalysis, optsKey = 0): void {
      diskCache.set(`${filePath}\0${optsKey}`, { mtimeMs, size, analysis });
    },
    getMem(filePath: string, source: string | Uint8Array, optsKey = 0): AnalyzerTypes.ModuleAnalysis | null {
      const entry = memCache.get(`${filePath}\0${optsKey}`);
      if (entry && sourcesEqual(entry.source, source)) {
        stats.hits++;
        return entry.analysis;
      }
      stats.misses++;
      return null;
    },
    setMem(filePath: string, source: string | Uint8Array, analysis: AnalyzerTypes.ModuleAnalysis, optsKey = 0): void {
      const snapshot = source instanceof Uint8Array ? Buffer.from(source) : source;
      memCache.set(`${filePath}\0${optsKey}`, { source: snapshot, analysis });
    },
    invalidate(filePath: string): void {
      const prefix = `${filePath}\0`;
      for (const k of diskCache.keys()) {
        if (k.startsWith(prefix)) diskCache.delete(k);
      }
      for (const k of memCache.keys()) {
        if (k.startsWith(prefix)) memCache.delete(k);
      }
    },
    clear(): void {
      diskCache.clear();
      memCache.clear();
      stats.hits = 0;
      stats.misses = 0;
    },
  };
}

function extractOpaqueDynamicDependencies(
  fromFile: string,
  analysis: AnalyzerTypes.ModuleAnalysis | null,
  options: InternalGraphOptions
): AnalyzerTypes.OpaqueDynamicDependency[] {
  const includeDynamic = options.includeDynamicImports !== false;
  const includeRequires = options.includeRequires !== false;
  const opaque: AnalyzerTypes.OpaqueDynamicDependency[] = [];

  if (includeDynamic && analysis && Array.isArray(analysis.dynamicImports)) {
    for (let i = 0; i < analysis.dynamicImports.length; i++) {
      const dyn = analysis.dynamicImports[i];
      if (dyn.isDynamic || dyn.specifier === null || dyn.specifier === undefined) {
        opaque.push({
          file: fromFile,
          kind: 'dynamic-import',
          specifier: null,
          start: dyn.start,
          end: dyn.end,
        });
      }
    }
  }

  if (includeRequires && analysis && Array.isArray(analysis.requires)) {
    for (let i = 0; i < analysis.requires.length; i++) {
      const req = analysis.requires[i];
      if (req.isDynamic || req.specifier === null || req.specifier === undefined) {
        opaque.push({
          file: fromFile,
          kind: 'require',
          specifier: null,
          start: req.start,
          end: req.end,
        });
      }
    }
  }

  return opaque;
}

function extractEdgesFromAnalysis(
  fromFile: string,
  analysis: AnalyzerTypes.ModuleAnalysis,
  resolver: InternalResolver,
  options: InternalGraphOptions
): AnalyzerTypes.DependencyEdge[] {
  const includeTypeOnly = options.includeTypeOnly !== false;
  const includeDynamic = options.includeDynamicImports !== false;
  const includeRequires = options.includeRequires !== false;
  const edges: AnalyzerTypes.DependencyEdge[] = [];

  // Preserve original source order across static imports and re-exports (ECMAScript evaluation order).
  type StaticReq =
    | { isReexport: false; item: AnalyzerTypes.ImportRecord }
    | { isReexport: true; item: AnalyzerTypes.ReexportRecord };
  const staticReqs: StaticReq[] = [];
  for (let i = 0; i < analysis.imports.length; i++) {
    staticReqs.push({ isReexport: false, item: analysis.imports[i] });
  }
  for (let i = 0; i < analysis.reexports.length; i++) {
    staticReqs.push({ isReexport: true, item: analysis.reexports[i] });
  }
  if (staticReqs.length > 1) {
    staticReqs.sort((a, b) => a.item.start - b.item.start);
  }

  for (let i = 0; i < staticReqs.length; i++) {
    const req = staticReqs[i];
    if (!req.isReexport) {
      const imp = req.item;
      const isType = imp.kind === 'type';
      if (isType && !includeTypeOnly) continue;
      const importEquals = 'isTsImportEquals' in imp && imp.isTsImportEquals === true;
      const res = resolver.resolve(fromFile, imp.specifier, importEquals ? 'require' : 'import');
      edges.push({
        ...(importEquals ? { isTsImportEquals: true } : {}),
        from: fromFile,
        to: res.path,
        specifier: imp.specifier,
        kind: isType ? 'type-import' : 'import',
        isTypeOnly: isType,
        external: res.external,
        builtin: res.builtin,
        resolved: res.path !== null,
        bindings: imp.bindings,
        start: imp.start,
      });
    } else {
      const re = req.item;
      const isType = re.kind === 'type';
      if (isType && !includeTypeOnly) continue;
      const res = resolver.resolve(fromFile, re.specifier);
      edges.push({
        from: fromFile,
        to: res.path,
        specifier: re.specifier,
        kind: isType ? 'type-reexport' : 'reexport',
        isTypeOnly: isType,
        external: res.external,
        builtin: res.builtin,
        resolved: res.path !== null,
        isStar: re.isStar,
        namespaceAlias: re.namespaceAlias,
        bindings: re.bindings,
        start: re.start,
      });
    }
  }

  if (includeDynamic) {
    for (let i = 0; i < analysis.dynamicImports.length; i++) {
      const dyn = analysis.dynamicImports[i];
      if (dyn.isDynamic || !dyn.specifier) continue;
      const res = resolver.resolve(fromFile, dyn.specifier);
      edges.push({
        from: fromFile,
        to: res.path,
        specifier: dyn.specifier,
        kind: 'dynamic-import',
        isTypeOnly: false,
        external: res.external,
        builtin: res.builtin,
        resolved: res.path !== null,
        start: dyn.start,
      });
    }
  }

  if (includeRequires) {
    for (let i = 0; i < analysis.requires.length; i++) {
      const req = analysis.requires[i];
      if (req.isDynamic || !req.specifier) continue;
      const res = resolver.resolve(fromFile, req.specifier, 'require');
      edges.push({
        from: fromFile,
        to: res.path,
        specifier: req.specifier,
        kind: 'require',
        isTypeOnly: false,
        isResolve: Boolean(req.isResolve),
        external: res.external,
        builtin: res.builtin,
        resolved: res.path !== null,
        start: req.start,
      });
    }
  }

  return edges;
}

/**
 * Resolve native-parsed `import.meta.hot.accept(...)` specifiers against the module resolver.
 */
function resolveHmrAcceptInfo(
  analysis: AnalyzerTypes.ModuleAnalysis | null,
  fromFile: string,
  resolver: InternalResolver
): AnalyzerTypes.HmrAcceptInfo {
  const accept = analysis && analysis.importMeta && analysis.importMeta.hmrAccept;
  if (!accept) return { selfAccept: false, acceptedDeps: [] };
  const acceptedDeps: string[] = [];
  if (Array.isArray(accept.acceptedSpecifiers)) {
    for (let i = 0; i < accept.acceptedSpecifiers.length; i++) {
      const res = resolver.resolve(fromFile, accept.acceptedSpecifiers[i]);
      if (res.path) acceptedDeps.push(res.path);
    }
  }
  return {
    selfAccept: Boolean(accept.selfAccept),
    acceptedDeps,
  };
}

/** An importer of a file that does not exist: whether one of its imports is no type import, or runs the file. */
interface MissingDependent {
  value: boolean;
  runtime: boolean;
}

class DependencyGraph {
  entries: string[];
  nodes: Map<string, InternalModuleNode>;
  reverseEdges: Map<string, Set<string>>;
  resolver: InternalResolver;
  fileMap: Record<string, string | Uint8Array | null> | null;
  cache: AnalyzerTypes.AnalyzerCache | null;
  options: InternalGraphOptions;
  _missingDependents: Map<string, Map<string, MissingDependent>>;

  constructor(options: InternalGraphOptions = {}) {
    this.entries = [];
    this.nodes = new Map();       // file -> { file, analysis, edges, error }
    this.reverseEdges = new Map(); // file -> Set<fromFile>
    this.resolver = options.resolver!;
    this.fileMap = options.fileMap || null;
    this.cache = options.cache || null;
    this.options = options;
    this._missingDependents = new Map();
  }

  /** The name under which the graph knows `file`. */
  _key(file: string): string {
    if (this.fileMap) return virtualKey(file, this.fileMap, this.entries);
    const abs = toPosix(path.resolve(file));
    if (this.nodes.has(abs)) return abs;
    return typeof this.resolver?.canonicalPath === 'function' ? this.resolver.canonicalPath(abs) : abs;
  }

  /**
   * The importers of a deleted or renamed file. Their edges lead nowhere now, or to another file that took its place,
   * so they are found by what their specifiers would resolve to if the file were still there.
   */
  _dependentsOfMissing(key: string): Map<string, MissingDependent> {
    const cached = this._missingDependents.get(key);
    if (cached) return cached;
    const found = new Map<string, MissingDependent>();
    const resolver = this.resolver;
    const exists = this.fileMap ? this.fileMap[key] != null : fs.existsSync(key);
    if (!exists && typeof resolver?.resolvesToMissing === 'function') {
      for (const [from, node] of this.nodes) {
        for (const e of node.edges) {
          const requireMode = e.kind === 'require' || ('isTsImportEquals' in e && e.isTsImportEquals === true);
          if (!resolver.resolvesToMissing(from, e.specifier, requireMode ? 'require' : 'import', key)) continue;
          const seen = found.get(from) ?? { value: false, runtime: false };
          seen.value ||= !e.isTypeOnly;
          seen.runtime ||= !e.isTypeOnly && !e.isResolve;
          found.set(from, seen);
        }
      }
    }
    this._missingDependents.set(key, found);
    return found;
  }

  get edges(): AnalyzerTypes.DependencyEdge[] {
    const out: AnalyzerTypes.DependencyEdge[] = [];
    for (const node of this.nodes.values()) {
      for (let i = 0; i < node.edges.length; i++) {
        out.push(node.edges[i]);
      }
    }
    return out;
  }

  _addReverseEdges(fromFile: string, edges: AnalyzerTypes.DependencyEdge[]): void {
    for (let i = 0; i < edges.length; i++) {
      const to = edges[i].to;
      if (!to) continue;
      let rev = this.reverseEdges.get(to);
      if (!rev) {
        rev = new Set();
        this.reverseEdges.set(to, rev);
      }
      rev.add(fromFile);
    }
  }

  _removeReverseEdges(fromFile: string, oldEdges: AnalyzerTypes.DependencyEdge[]): void {
    for (let i = 0; i < oldEdges.length; i++) {
      const to = oldEdges[i].to;
      if (!to) continue;
      const rev = this.reverseEdges.get(to);
      if (rev) {
        rev.delete(fromFile);
        if (rev.size === 0) this.reverseEdges.delete(to);
      }
    }
  }

  /**
   * Direct dependencies of `file`.
   */
  getDependencies(file: string, opts: { includeTypeOnly?: boolean } = {}): string[] {
    const key = this._key(file);
    const node = this.nodes.get(key);
    if (!node) return [];
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < node.edges.length; i++) {
      const e = node.edges[i];
      if (!e.to) continue;
      if (!includeTypeOnly && e.isTypeOnly) continue;
      if (!seen.has(e.to)) {
        seen.add(e.to);
        out.push(e.to);
      }
    }
    return out;
  }

  /**
   * Direct dependents (importers) of `file`.
   */
  getDependents(file: string, opts: { includeTypeOnly?: boolean } = {}): string[] {
    const key = this._key(file);
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const rev = this.reverseEdges.get(key);
    if (!rev) {
      if (this.nodes.has(key)) return [];
      const missing = this._dependentsOfMissing(key);
      return Array.from(missing.keys()).filter((from) => includeTypeOnly || missing.get(from)!.value);
    }
    if (includeTypeOnly) return Array.from(rev);

    const out: string[] = [];
    for (const from of rev) {
      const node = this.nodes.get(from);
      if (!node) continue;
      if (node.edges.some((e) => e.to === key && !e.isTypeOnly)) {
        out.push(from);
      }
    }
    return out;
  }

  /**
   * Iterative post-order topological sort (dependencies appear before dependents).
   * Uses an explicit stack to handle arbitrarily deep dependency chains without stack overflow.
   */
  topologicalOrder(opts: { includeTypeOnly?: boolean } = {}): string[] {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const state = new Map<string, number>(); // 1 = visiting, 2 = visited
    const order: string[] = [];

    const runFrom = (start: string): void => {
      if (state.has(start)) return;
      const stack: Array<{ file: string; edgeIdx: number }> = [{ file: start, edgeIdx: 0 }];
      state.set(start, 1);
      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        const node = this.nodes.get(frame.file);
        if (!node || frame.edgeIdx >= node.edges.length) {
          state.set(frame.file, 2);
          order.push(frame.file);
          stack.pop();
          continue;
        }
        const e = node.edges[frame.edgeIdx++];
        if (!e.to || !this.nodes.has(e.to)) continue;
        if (!includeTypeOnly && e.isTypeOnly) continue;
        if (!state.has(e.to)) {
          state.set(e.to, 1);
          stack.push({ file: e.to, edgeIdx: 0 });
        }
      }
    };

    for (let i = 0; i < this.entries.length; i++) {
      if (this.nodes.has(this.entries[i])) runFrom(this.entries[i]);
    }
    for (const file of this.nodes.keys()) {
      runFrom(file);
    }
    return order;
  }

  /**
   * Iterative Tarjan's Strongly Connected Components algorithm.
   * Safe for arbitrarily deep graphs (explicit call stack).
   */
  findCycles(opts: { includeTypeOnly?: boolean } = {}): string[][] {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    let index = 0;
    const indices = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const tarjanStack: string[] = [];
    const cycles: string[][] = [];

    for (const root of this.nodes.keys()) {
      if (indices.has(root)) continue;
      const callStack: Array<{ v: string; edgeIdx: number }> = [{ v: root, edgeIdx: 0 }];
      indices.set(root, index);
      lowlink.set(root, index);
      index++;
      tarjanStack.push(root);
      onStack.add(root);

      while (callStack.length > 0) {
        const frame = callStack[callStack.length - 1];
        const v = frame.v;
        const node = this.nodes.get(v);
        if (node && frame.edgeIdx < node.edges.length) {
          const e = node.edges[frame.edgeIdx++];
          if (!e.to || !this.nodes.has(e.to)) continue;
          if (!includeTypeOnly && e.isTypeOnly) continue;
          const w = e.to;
          if (!indices.has(w)) {
            indices.set(w, index);
            lowlink.set(w, index);
            index++;
            tarjanStack.push(w);
            onStack.add(w);
            callStack.push({ v: w, edgeIdx: 0 });
          } else if (onStack.has(w)) {
            lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
          }
          continue;
        }

        // Finished all outgoing edges of v
        if (lowlink.get(v) === indices.get(v)) {
          const scc: string[] = [];
          let w: string;
          do {
            w = tarjanStack.pop()!;
            onStack.delete(w);
            scc.push(w);
          } while (w !== v);

          if (scc.length > 1) {
            scc.reverse();
            cycles.push(scc);
          } else if (scc.length === 1) {
            const single = scc[0];
            const n = this.nodes.get(single);
            if (n && n.edges.some((e) => e.to === single && (includeTypeOnly || !e.isTypeOnly))) {
              cycles.push([single]);
            }
          }
        }

        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(v)!));
        }
      }
    }
    return cycles;
  }

  /**
   * Reverse-dependency BFS for incremental compilation, HMR, and Mutation Testing.
   */
  getAffectedModules(
    changedFiles: string | string[],
    opts: { includeTypeOnly?: boolean; includeSelf?: boolean; maxDepth?: number } = {}
  ): string[] {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const includeSelf = opts.includeSelf !== false;
    const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : Infinity;
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];

    const visited = new Set<string>();
    const queue: Array<{ file: string; depth: number }> = [];
    for (let i = 0; i < list.length; i++) {
      const key = this._key(list[i]);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ file: key, depth: 0 });
      }
    }

    const result: string[] = [];
    let head = 0;
    while (head < queue.length) {
      const { file, depth } = queue[head++];
      if (depth > 0 || includeSelf) {
        if (this.nodes.has(file)) result.push(file);
      }
      if (depth >= maxDepth) continue;
      const deps = this.getDependents(file, { includeTypeOnly });
      for (let i = 0; i < deps.length; i++) {
        const d = deps[i];
        if (!visited.has(d)) {
          visited.add(d);
          queue.push({ file: d, depth: depth + 1 });
        }
      }
    }
    return result;
  }

  /**
   * Forward-dependency BFS from entry points (Tree Shaking / dead-file detection).
   */
  getReachableModules(entries?: string | string[], opts: { includeTypeOnly?: boolean } = {}): Set<string> {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const roots = entries
      ? (Array.isArray(entries) ? entries : [entries]).map((e) =>
          this._key(e)
        )
      : this.entries;

    const visited = new Set<string>();
    const queue: string[] = [];
    for (let i = 0; i < roots.length; i++) {
      if (this.nodes.has(roots[i]) && !visited.has(roots[i])) {
        visited.add(roots[i]);
        queue.push(roots[i]);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const file = queue[head++];
      const deps = this.getDependencies(file, { includeTypeOnly });
      for (let i = 0; i < deps.length; i++) {
        if (this.nodes.has(deps[i]) && !visited.has(deps[i])) {
          visited.add(deps[i]);
          queue.push(deps[i]);
        }
      }
    }
    return visited;
  }

  /**
   * List opaque (non-statically-resolvable) dynamic import / require sites
   * for a single file or across the entire graph.
   */
  getOpaqueDynamicDependencies(file?: string): AnalyzerTypes.OpaqueDynamicDependency[] {
    if (file !== undefined) {
      const key = this._key(file);
      const node = this.nodes.get(key);
      return node && Array.isArray(node.opaqueDynamicDependencies)
        ? node.opaqueDynamicDependencies.slice()
        : [];
    }
    const all: AnalyzerTypes.OpaqueDynamicDependency[] = [];
    for (const node of this.nodes.values()) {
      if (Array.isArray(node.opaqueDynamicDependencies)) {
        for (let i = 0; i < node.opaqueDynamicDependencies.length; i++) {
          all.push(node.opaqueDynamicDependencies[i]);
        }
      }
    }
    return all;
  }

  /**
   * Return all module file paths that contain at least one opaque dynamic dependency.
   */
  getOpaqueDynamicModules(): string[] {
    const out: string[] = [];
    for (const [file, node] of this.nodes.entries()) {
      if (node.hasOpaqueDynamicDependencies) out.push(file);
    }
    return out;
  }

  /**
   * Whether the specified file (or any module in the graph) has opaque dynamic dependencies.
   */
  hasOpaqueDynamicDependencies(file?: string): boolean {
    if (file !== undefined) {
      const key = this._key(file);
      const node = this.nodes.get(key);
      return Boolean(node && node.hasOpaqueDynamicDependencies);
    }
    for (const node of this.nodes.values()) {
      if (node.hasOpaqueDynamicDependencies) return true;
    }
    return false;
  }

  /**
   * Analyze symbol-level import binding references for a single module in the graph.
   */
  getModuleSymbolUsage(file: string): AnalyzerTypes.ModuleSymbolUsage {
    const key = this._key(file);
    const node = this.nodes.get(key);
    if (!node || !node.analysis) return { file: key, bindings: [], unusedImports: [] };
    if (node._symbolUsage) return node._symbolUsage;

    let source: string | Uint8Array | null = null;
    if (this.fileMap) {
      source = this.fileMap[key] ?? null;
    } else {
      try {
        source = fs.readFileSync(key);
      } catch {
        source = null;
      }
    }
    if (source === null || source === undefined) {
      return { file: key, bindings: [], unusedImports: [] };
    }
    const usage = analyzeModuleSymbolUsage(key, source, node.analysis);
    node._symbolUsage = usage;
    return usage;
  }

  /**
   * Find imported bindings that are never referenced anywhere inside their importing module.
   */
  findUnusedImports(opts: { includeTypeImports?: boolean } = {}): AnalyzerTypes.SymbolBindingUsage[] {
    const includeTypeImports = opts.includeTypeImports !== false;
    const unused: AnalyzerTypes.SymbolBindingUsage[] = [];
    for (const file of this.nodes.keys()) {
      const usage = this.getModuleSymbolUsage(file);
      for (let i = 0; i < usage.unusedImports.length; i++) {
        const b = usage.unusedImports[i];
        if (!includeTypeImports && b.isType) continue;
        unused.push(b);
      }
    }
    return unused;
  }

  /**
   * Build a symbol-level dependency graph connecting imported bindings and re-exports
   * (including named, namespace, and star re-exports) to target exports,
   * including binding IDs, reference locations, and reference kinds.
   */
  getSymbolGraph(): AnalyzerTypes.SymbolGraph {
    const nodeMap = new Map<string, AnalyzerTypes.SymbolGraphNode>();
    const edges: AnalyzerTypes.SymbolGraphEdge[] = [];

    const addNode = (entry: AnalyzerTypes.SymbolGraphNode): void => {
      if (!nodeMap.has(entry.id)) {
        nodeMap.set(entry.id, entry);
      }
    };

    interface ExportMeta { isType: boolean; origin: string | null }
    const exportNamesCache = new Map<string, Map<string, ExportMeta>>();
    const inProgress = new Set<string>();
    let cycleCuts = 0;

    const collectExportNames = (targetFile: string | null, wanted?: string): Map<string, ExportMeta> => {
      // Returns Map<name, { isType, origin: string | null }> where origin === null means ambiguous.
      if (!targetFile) return new Map();
      // Enumeration and individual lookups can revisit the same file under different names.
      const key = JSON.stringify([targetFile, wanted]);
      const cached = exportNamesCache.get(key);
      if (cached) return cached;
      if (inProgress.has(key)) {
        cycleCuts++;
        return new Map();
      }
      const cutsAtEntry = cycleCuts;

      inProgress.add(key);
      const names = new Map<string, ExportMeta>();
      const tnode = this.nodes.get(targetFile);
      if (tnode && tnode.analysis) {
        const explicit = new Set<string>();
        const imported = new Map<string, () => ExportMeta>();
        for (const edge of tnode.edges) {
          if (edge.kind !== 'import' && edge.kind !== 'type-import') continue;
          for (const binding of (edge.bindings ?? []) as AnalyzerTypes.ImportBinding[]) {
            imported.set(binding.local, () => {
              const name = binding.kind === 'default' ? 'default' : binding.imported;
              const namespace = binding.kind === 'namespace';
              const resolved = !namespace && edge.to ? collectExportNames(edge.to, name).get(name) : undefined;
              return {
                isType: Boolean(binding.isType || edge.isTypeOnly || resolved?.isType),
                origin: resolved ? resolved.origin : namespace
                  ? JSON.stringify(['ns', edge.to, edge.to ? null : edge.specifier])
                  : JSON.stringify([edge.to ? 'local' : 'external', edge.to ?? edge.specifier, name]),
              };
            });
          }
        }
        for (let i = 0; i < tnode.analysis.exports.length; i++) {
          const exp = tnode.analysis.exports[i];
          if (wanted !== undefined && wanted !== exp.name) continue;
          explicit.add(exp.name);
          const source = exp.local != null ? imported.get(exp.local)?.() : undefined;
          names.set(exp.name, {
            isType: Boolean(exp.isType || source?.isType),
            origin: source ? source.origin : JSON.stringify(['local', targetFile, exp.local ?? exp.name]),
          });
        }
        for (let i = 0; i < tnode.edges.length; i++) {
          const e = tnode.edges[i];
          if (e.kind !== 'reexport' && e.kind !== 'type-reexport') continue;
          if (e.isStar && e.namespaceAlias) {
            if (wanted !== undefined && wanted !== e.namespaceAlias) continue;
            explicit.add(e.namespaceAlias);
            names.set(e.namespaceAlias, { isType: Boolean(e.isTypeOnly), origin: JSON.stringify(['ns', e.to, e.to ? null : e.specifier]) });
          } else if (!e.isStar && Array.isArray(e.bindings)) {
            for (let b = 0; b < e.bindings.length; b++) {
              const bind = e.bindings[b] as AnalyzerTypes.ReexportBinding;
              if (bind.exported && (wanted === undefined || wanted === bind.exported)) {
                explicit.add(bind.exported);
                const resolved = e.to ? collectExportNames(e.to, bind.imported).get(bind.imported) : null;
                const origin = resolved
                  ? resolved.origin
                  : JSON.stringify([e.to ? 'local' : 'external', e.to ?? e.specifier, bind.imported]);
                names.set(bind.exported, {
                  isType: Boolean(e.isTypeOnly || bind.isType || (resolved && resolved.isType)),
                  origin,
                });
              }
            }
          }
        }
        for (let i = 0; i < tnode.edges.length; i++) {
          const e = tnode.edges[i];
          if ((e.kind !== 'reexport' && e.kind !== 'type-reexport') || !e.isStar || e.namespaceAlias || !e.to) continue;
          if (wanted !== undefined && explicit.has(wanted)) continue;
          const nested = collectExportNames(e.to, wanted);
          for (const [n, meta] of nested.entries()) {
            if ((wanted !== undefined && wanted !== n) || n === 'default' || explicit.has(n)) continue;
            const prev = names.get(n);
            if (!prev) {
              names.set(n, { isType: Boolean(e.isTypeOnly || meta.isType), origin: meta.origin });
            } else if (prev.origin !== meta.origin || meta.origin === null) {
              names.set(n, { isType: Boolean(prev.isType && (e.isTypeOnly || meta.isType)), origin: null });
            }
          }
        }
      }
      inProgress.delete(key);
      // A cut anywhere below this frame can hide names from its ancestors.
      if (cutsAtEntry === cycleCuts) exportNamesCache.set(key, names);
      return names;
    };

    for (const [file, node] of this.nodes.entries()) {
      if (!node.analysis) continue;
      const explicitExports = new Set<string>();
      for (let i = 0; i < node.analysis.exports.length; i++) {
        const exp = node.analysis.exports[i];
        explicitExports.add(exp.name);
        addNode({
          id: `${file}#${exp.name}`,
          file,
          name: exp.name,
          kind: exp.kind,
          isType: exp.isType,
          declaration: exp.declaration,
        });
      }

      // Collect all explicit re-export names first (including unresolved/external targets)
      // so they always take precedence over `export *`.
      for (let i = 0; i < node.edges.length; i++) {
        const e = node.edges[i];
        if (e.kind !== 'reexport' && e.kind !== 'type-reexport') continue;
        if (e.isStar && e.namespaceAlias) {
          explicitExports.add(e.namespaceAlias);
          addNode({
            id: `${file}#${e.namespaceAlias}`,
            file,
            name: e.namespaceAlias,
            kind: e.isTypeOnly ? 'type' : 'value',
            isType: Boolean(e.isTypeOnly),
            declaration: 'reexport',
          });
        } else if (!e.isStar && Array.isArray(e.bindings)) {
          for (let b = 0; b < e.bindings.length; b++) {
            const bind = e.bindings[b] as AnalyzerTypes.ReexportBinding;
            if (!bind.exported) continue;
            const isType = Boolean(e.isTypeOnly || bind.isType);
            explicitExports.add(bind.exported);
            addNode({
              id: `${file}#${bind.exported}`,
              file,
              name: bind.exported,
              kind: isType ? 'type' : 'value',
              isType,
              declaration: 'reexport',
            });
          }
        }
      }

      const symUsage = this.getModuleSymbolUsage(file);
      const bySpecLocal = new Map<string, AnalyzerTypes.SymbolBindingUsage>();
      for (let i = 0; i < symUsage.bindings.length; i++) {
        const b = symUsage.bindings[i];
        bySpecLocal.set(`${b.specifier}\0${b.local}`, b);
      }

      const starReexports: Array<{ idx: number; edge: AnalyzerTypes.DependencyEdge }> = [];
      for (let i = 0; i < node.edges.length; i++) {
        const e = node.edges[i];
        if (!e.to) continue;
        if (e.kind === 'import' || e.kind === 'type-import') {
          if (!Array.isArray(e.bindings)) continue;
          for (let b = 0; b < e.bindings.length; b++) {
            const bind = e.bindings[b] as AnalyzerTypes.ImportBinding;
            const sym = bySpecLocal.get(`${e.specifier}\0${bind.local}`);
            const targetExport = bind.kind === 'default' ? 'default' : (bind.kind === 'namespace' ? '*' : bind.imported);
            edges.push({
              fromFile: file,
              fromBindingId: sym ? sym.id : `${file}#import:${i}:${b}:${bind.local}`,
              fromLocal: bind.local,
              toFile: e.to,
              toExport: targetExport,
              kind: bind.kind,
              isType: Boolean(e.isTypeOnly || bind.isType),
              used: sym ? sym.used : false,
              references: sym ? sym.references : [],
            });
          }
        } else if (e.kind === 'reexport' || e.kind === 'type-reexport') {
          if (e.isStar && e.namespaceAlias) {
            edges.push({
              fromFile: file,
              fromBindingId: `${file}#reexport:${i}:ns:${e.namespaceAlias}`,
              fromLocal: e.namespaceAlias,
              toFile: e.to,
              toExport: '*',
              kind: 'reexport',
              isType: Boolean(e.isTypeOnly),
              used: true,
              references: [],
            });
          } else if (e.isStar) {
            starReexports.push({ idx: i, edge: e });
          } else if (Array.isArray(e.bindings)) {
            for (let b = 0; b < e.bindings.length; b++) {
              const bind = e.bindings[b] as AnalyzerTypes.ReexportBinding;
              const isType = Boolean(e.isTypeOnly || bind.isType);
              edges.push({
                fromFile: file,
                fromBindingId: `${file}#reexport:${i}:${b}:${bind.exported}`,
                fromLocal: bind.exported,
                toFile: e.to,
                toExport: bind.imported,
                kind: 'reexport',
                isType,
                used: true,
                references: [],
              });
            }
          }
        }
      }

      if (starReexports.length > 0) {
        const starCandidates = new Map<string, { idx: number; to: string; isType: boolean; origin: string | null; ambiguous: boolean }>();
        for (let s = 0; s < starReexports.length; s++) {
          const { idx, edge: e } = starReexports[s];
          const targetNames = collectExportNames(e.to);
          let hasAny = false;
          for (const [expName, meta] of targetNames.entries()) {
            if (expName === 'default' || explicitExports.has(expName)) continue;
            hasAny = true;
            const isType = Boolean(e.isTypeOnly || meta.isType);
            const prev = starCandidates.get(expName);
            if (!prev) {
              starCandidates.set(expName, {
                idx,
                to: e.to!,
                isType,
                origin: meta.origin,
                ambiguous: meta.origin === null,
              });
            } else if (prev.origin !== meta.origin || meta.origin === null) {
              prev.ambiguous = true;
            }
          }
          if (!hasAny && targetNames.size === 0) {
            edges.push({
              fromFile: file,
              fromBindingId: `${file}#reexport:${idx}:*`,
              fromLocal: '*',
              toFile: e.to!,
              toExport: '*',
              kind: 'reexport',
              isType: Boolean(e.isTypeOnly),
              used: true,
              references: [],
            });
          }
        }
        for (const [expName, info] of starCandidates.entries()) {
          if (info.ambiguous) continue;
          addNode({
            id: `${file}#${expName}`,
            file,
            name: expName,
            kind: info.isType ? 'type' : 'value',
            isType: info.isType,
            declaration: 'star-reexport',
          });
          edges.push({
            fromFile: file,
            fromBindingId: `${file}#reexport:${info.idx}:*:${expName}`,
            fromLocal: expName,
            toFile: info.to,
            toExport: expName,
            kind: 'reexport',
            isType: info.isType,
            used: true,
            references: [],
          });
        }
      }
    }
    return { nodes: Array.from(nodeMap.values()), edges };
  }

  /**
   * Export usage map for a single file: Map<exportName, Set<consumerFile>>.
   * When `opts.checkSymbolUsage` is true, imported bindings that are never referenced
   * inside the importing module do not mark the target export as used.
   */
  getExportUsage(file: string, opts: { checkSymbolUsage?: boolean } = {}): Map<string, Set<string>> {
    const checkSymbolUsage = Boolean(opts.checkSymbolUsage);
    const key = this._key(file);
    const usage = new Map<string, Set<string>>();
    const node = this.nodes.get(key);
    if (!node || !node.analysis) return usage;

    for (let i = 0; i < node.analysis.exports.length; i++) {
      usage.set(node.analysis.exports[i].name, new Set());
    }

    const rev = this.reverseEdges.get(key);
    if (!rev) return usage;

    for (const consumer of rev) {
      const cnode = this.nodes.get(consumer);
      if (!cnode) continue;
      let usedLocals: Set<string> | null = null;
      if (checkSymbolUsage) {
        const sym = this.getModuleSymbolUsage(consumer);
        usedLocals = new Set();
        for (let s = 0; s < sym.bindings.length; s++) {
          if (sym.bindings[s].used) usedLocals.add(sym.bindings[s].local);
        }
      }
      for (let i = 0; i < cnode.edges.length; i++) {
        const e = cnode.edges[i];
        if (e.to !== key) continue;
        if (e.kind === 'dynamic-import' || e.kind === 'require' || (e.isStar && e.namespaceAlias)) {
          for (const set of usage.values()) set.add(consumer);
          continue;
        }
        if (e.isStar) {
          /* Per ES spec, `export * from './x'` re-exports all named exports EXCEPT `default`. */
          for (const [expName, set] of usage.entries()) {
            if (expName !== 'default') set.add(consumer);
          }
          continue;
        }
        if (e.kind === 'type-import' && !e.bindings?.length) {
          /* `import('./x').T` and `typeof import('./x')`: the record does not say which names are read. */
          for (const set of usage.values()) set.add(consumer);
          continue;
        }
        if (Array.isArray(e.bindings)) {
          for (let b = 0; b < e.bindings.length; b++) {
            const binding = e.bindings[b] as { kind?: string; local?: string; imported: string };
            if (checkSymbolUsage && (e.kind === 'import' || e.kind === 'type-import') && binding.local && !usedLocals!.has(binding.local)) {
              continue;
            }
            if (binding.kind === 'namespace' || binding.imported === '*') {
              for (const set of usage.values()) set.add(consumer);
            } else {
              const targetName = binding.kind === 'default' ? 'default' : binding.imported;
              let set = usage.get(targetName);
              if (!set) {
                set = new Set();
                usage.set(targetName, set);
              }
              set.add(consumer);
            }
          }
        }
      }
    }
    return usage;
  }

  /**
   * Find exports in non-entry modules that are never imported or re-exported anywhere in the graph.
   * Pass `{ checkSymbolUsage: true }` to also treat unreferenced imported bindings as unused.
   */
  findUnusedExports(
    opts: { ignoreEntries?: boolean; includeTypeExports?: boolean; checkSymbolUsage?: boolean } = {}
  ): AnalyzerTypes.UnusedExportInfo[] {
    const ignoreEntries = opts.ignoreEntries !== false;
    const includeTypeExports = opts.includeTypeExports !== false;
    const checkSymbolUsage = Boolean(opts.checkSymbolUsage);
    const entrySet = new Set(this.entries);
    const unused: AnalyzerTypes.UnusedExportInfo[] = [];

    for (const [file, node] of this.nodes.entries()) {
      if (ignoreEntries && entrySet.has(file)) continue;
      if (!node.analysis || node.analysis.exports.length === 0) continue;
      const usage = this.getExportUsage(file, { checkSymbolUsage });
      for (let i = 0; i < node.analysis.exports.length; i++) {
        const exp = node.analysis.exports[i];
        if (!includeTypeExports && exp.isType) continue;
        const consumers = usage.get(exp.name);
        if (!consumers || consumers.size === 0) {
          unused.push({
            file,
            name: exp.name,
            kind: exp.kind,
            declaration: exp.declaration,
            start: exp.start,
            end: exp.end,
          });
        }
      }
    }
    return unused;
  }

  /**
   * Incrementally update the graph when a subset of files changed, were added, or deleted.
   * Re-analyzes changed files, re-resolves affected edges (unresolved specs, deleted/added
   * targets, sibling extension remaps, or manifest changes), discovers newly reachable
   * transitive dependencies, and prunes orphaned nodes.
   */
  update(
    changedFiles: string | string[],
    opts: { files?: Record<string, string | Uint8Array | null>; pruneOrphans?: boolean } = {}
  ): this {
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];
    let updatedFiles = normalizeFileMap(opts.files);
    if (updatedFiles && this.fileMap) {
      updatedFiles = Object.fromEntries(Object.entries(updatedFiles).map(([file, value]) => [this._key(file), value]));
    }
    const hasOwn = (obj: object, k: string): boolean => Object.prototype.hasOwnProperty.call(obj, k);
    const kindOnDisk = (p: string): 'file' | 'dir' | 'none' => {
      try {
        const st = fs.statSync(p);
        if (st.isFile()) return 'file';
        if (st.isDirectory()) return 'dir';
        return 'none';
      } catch {
        return 'none';
      }
    };
    const changedKeySet = new Set(list.map((f) => this._key(f)));
    if (!this.fileMap) {
      // A symlink that was created, removed or pointed elsewhere is known to the listings by its own name.
      for (const f of list) changedKeySet.add(toPosix(path.resolve(f)));
    }
    if (updatedFiles && this.fileMap) {
      for (const [k, v] of Object.entries(updatedFiles)) {
        const hadKey = hasOwn(this.fileMap, k);
        const hasKeyNow = v != null;
        if (hadKey !== hasKeyNow || (hasKeyNow && !sourcesEqual(this.fileMap[k], v))) {
          changedKeySet.add(k);
        }
      }
    }
    const changedKeys = Array.from(changedKeySet);
    const isManifest = (key: string): boolean => {
      const base = path.posix.basename(key);
      return base === 'package.json' || /^tsconfig.*\.json$/.test(base) ||
        this.resolver.configFiles?.has(toPosix(path.resolve(key))) ||
        Boolean(this.resolver.tsconfigPath && toPosix(path.resolve(this.resolver.tsconfigPath)) === toPosix(path.resolve(key)));
    };
    const manifestChanged = changedKeys.some(isManifest);
    // First, because it throws when the tsconfig cannot be read: the graph is still as it was then.
    if (manifestChanged && typeof this.resolver.reloadTsconfig === 'function') {
      this.resolver.reloadTsconfig(updatedFiles);
    }
    this._missingDependents.clear();
    // Which changed entries existed (and as file vs dir) before this update: a file or directory
    // that appears, disappears, or changes kind can change how any specifier resolves (tsconfig `paths`
    // with several targets, `exports` / `imports` maps, `index.*`, a nearer `node_modules`), so it
    // invalidates the relevant directory listings and re-resolves every edge.
    const kindBefore = new Map<string, 'file' | 'dir' | 'none'>();
    for (const key of changedKeys) {
      if (this.fileMap && updatedFiles) kindBefore.set(key, hasOwn(this.fileMap, key) ? 'file' : 'none');
      else kindBefore.set(key, this._knownKind(key));
    }
    if (updatedFiles && this.fileMap) {
      for (const [k, v] of Object.entries(updatedFiles)) {
        if (v == null) {
          delete this.fileMap[k];
          if (this.resolver.fileMap) delete this.resolver.fileMap[k];
        } else {
          this.fileMap[k] = v;
          if (this.resolver.fileMap) this.resolver.fileMap[k] = v;
        }
      }
    }

    const touchedDirs = new Set<string>();
    const appearedOrGoneDirs = new Set<string>();
    const changedSet = new Set<string>();
    let existenceChanged = false;
    for (let i = 0; i < changedKeys.length; i++) {
      const key = changedKeys[i];
      changedSet.add(key);
      if (this.cache) this.cache.invalidate(key);
      const diskPath = this.fileMap ? key : path.resolve(key);
      const kindNow = this.fileMap ? (hasOwn(this.fileMap, key) ? 'file' : 'none') : kindOnDisk(diskPath);
      const dir = this.fileMap ? path.posix.dirname(key) : path.dirname(diskPath);
      touchedDirs.add(dir);
      const prevKind = kindBefore.get(key);
      if (prevKind !== kindNow) {
        existenceChanged = true;
        appearedOrGoneDirs.add(dir);
      }
      if (prevKind === 'dir' || kindNow === 'dir') {
        existenceChanged = true;
        appearedOrGoneDirs.add(diskPath);
      }
    }
    // A content-only change leaves every directory listing as it was. A new or removed file changes
    // its directory's listing and can also create or remove the directory itself, which the listing
    // of every ancestor records.
    const invalidated = new Set<string>();
    for (const d of appearedOrGoneDirs) {
      let cur = d;
      for (let depth = 0; depth < 256 && !invalidated.has(cur); depth++) {
        invalidated.add(cur);
        const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    const customInvalidateDir = this.resolver.invalidateDir !== FastModuleResolver.prototype.invalidateDir;
    if (!customInvalidateDir && typeof this.resolver.invalidateDirs === 'function') {
      this.resolver.invalidateDirs(invalidated); // also drops the caches derived from file contents
    } else {
      for (const d of new Set([...touchedDirs, ...invalidated])) this.resolver.invalidateDir(d);
    }

    const frontier: string[] = [];

    // 1. Re-analyze or delete directly changed files
    for (const file of changedSet) {
      const existing = this.nodes.get(file);
      if (existing) {
        this._removeReverseEdges(file, existing.edges);
      }

      const exists = this.fileMap
        ? Object.prototype.hasOwnProperty.call(this.fileMap, file)
        : kindOnDisk(file) === 'file';

      if (!exists) {
        this.nodes.delete(file);
        continue;
      }

      // Only insert if it is an entry or already known; otherwise re-resolution below will discover it.
      if (existing || this.entries.includes(file)) {
        this._analyzeAndInsertNode(file);
        const node = this.nodes.get(file);
        if (node) {
          for (let e = 0; e < node.edges.length; e++) {
            const to = node.edges[e].to;
            if (to && !this.nodes.has(to)) frontier.push(to);
          }
        }
      }
    }

    // 2. Re-resolve edges on existing unchanged nodes that could be affected by additions,
    //    deletions, extension priority changes (.js -> .ts), or manifest updates.
    for (const [file, node] of this.nodes.entries()) {
      if (changedSet.has(file) || !node.analysis) continue;
      let needsReresolve = manifestChanged || existenceChanged;
      if (!needsReresolve) {
        for (let i = 0; i < node.edges.length; i++) {
          const e = node.edges[i];
          if (!e.resolved) {
            needsReresolve = true;
            break;
          }
          if (e.to) {
            if (changedSet.has(e.to)) {
              needsReresolve = true;
              break;
            }
            const targetDir = this.fileMap ? path.posix.dirname(e.to) : path.dirname(e.to);
            if (touchedDirs.has(targetDir)) {
              needsReresolve = true;
              break;
            }
            /* Also re-resolve if a file was added/removed in an ancestor dir (e.g. pkg.ts overriding pkg/index.ts). */
            for (const td of touchedDirs) {
              if (td === '.' || td === '/' || e.to.startsWith(td.endsWith('/') ? td : `${td}/`)) {
                needsReresolve = true;
                break;
              }
            }
            if (needsReresolve) break;
          }
        }
      }
      if (needsReresolve) {
        this._removeReverseEdges(file, node.edges);
        node.edges = extractEdgesFromAnalysis(file, node.analysis, this.resolver, this.options);
        node.sideEffects = this.resolver && typeof this.resolver.resolveSideEffects === 'function'
          ? this.resolver.resolveSideEffects(file)
          : true;
        node.hmr = resolveHmrAcceptInfo(node.analysis, file, this.resolver);
        this._addReverseEdges(file, node.edges);
        for (let i = 0; i < node.edges.length; i++) {
          const to = node.edges[i].to;
          if (to && !this.nodes.has(to)) frontier.push(to);
        }
      } else if (manifestChanged) {
        node.sideEffects = this.resolver && typeof this.resolver.resolveSideEffects === 'function'
          ? this.resolver.resolveSideEffects(file)
          : true;
      }
    }

    // 3. Discover any newly introduced transitive dependencies
    if (frontier.length > 0) {
      _discoverFrontier(this, frontier);
    }

    // 4. Prune nodes no longer reachable from entries
    if (opts.pruneOrphans !== false && this.entries.length > 0) {
      const reachable = this.getReachableModules(this.entries, { includeTypeOnly: true });
      for (const [file, node] of Array.from(this.nodes.entries())) {
        if (!reachable.has(file)) {
          this._removeReverseEdges(file, node.edges);
          this.nodes.delete(file);
        }
      }
    }

    return this;
  }

  /**
   * True when `file` is known to have existed before the current update: it is a node of the graph
   * that was read, or the resolver's cached listing of its directory has it. Unknown counts as not
   * existing, which makes the caller re-resolve every edge.
   */
  _knownKind(file: string): 'file' | 'dir' | 'none' {
    const node = this.nodes.get(file);
    if (node && node.analysis) return 'file';
    if (this.fileMap) return 'none';
    const cache = this.resolver && this.resolver.dirCache;
    const diskPath = path.resolve(file);
    const entries = cache instanceof Map
      ? (cache.get(path.dirname(diskPath)) ?? cache.get(path.dirname(file)))
      : undefined;
    if (!entries) return 'none';
    const base = path.basename(diskPath);
    if (entries.files && entries.files.has(base)) return 'file';
    if (entries.dirs && entries.dirs.has(base)) return 'dir';
    return 'none';
  }

  _analyzeAndInsertNode(file: string): void {
    let source: string | Uint8Array | null = null;
    let analysis: AnalyzerTypes.ModuleAnalysis | null = null;
    let error: string | null = null;
    const nativeOpts = buildNativeOpts({ file, cjs: this.options.cjs });

    if (this.fileMap) {
      const mapped = this.fileMap[file];
      if (mapped === undefined || mapped === null) {
        error = `Virtual file not found: ${file}`;
      } else {
        source = mapped;
        if (this.cache) analysis = this.cache.getMem(file, source, nativeOpts);
        if (!analysis) {
          const raw = native.analyzeModuleRaw(source, nativeOpts);
          analysis = decodeRawAnalysis(raw, source);
          if (this.cache) this.cache.setMem(file, source, analysis, nativeOpts);
        }
      }
    } else {
      try {
        const st = fs.statSync(file);
        if (this.cache) analysis = this.cache.getDisk(file, st.mtimeMs, st.size, nativeOpts);
        if (!analysis) {
          source = fs.readFileSync(file);
          const raw = native.analyzeModuleRaw(source, nativeOpts);
          analysis = decodeRawAnalysis(raw, source);
          if (this.cache) this.cache.setDisk(file, st.mtimeMs, st.size, analysis, nativeOpts);
        }
      } catch (err: unknown) {
        error = err instanceof Error ? err.message : String(err);
      }
    }

    const edges = analysis
      ? extractEdgesFromAnalysis(file, analysis, this.resolver, this.options)
      : [];
    const sideEffects = this.resolver && typeof this.resolver.resolveSideEffects === 'function'
      ? this.resolver.resolveSideEffects(file)
      : true;
    const hmr = resolveHmrAcceptInfo(analysis, file, this.resolver);
    const opaqueDynamicDependencies = analysis
      ? extractOpaqueDynamicDependencies(file, analysis, this.options)
      : [];

    this.nodes.set(file, {
      file,
      analysis,
      edges,
      opaqueDynamicDependencies,
      hasOpaqueDynamicDependencies: opaqueDynamicDependencies.length > 0,
      error,
      sideEffects,
      hmr,
      _symbolUsage: null,
    });
    this._addReverseEdges(file, edges);
  }

  /**
   * Compute chunk roots (static entries + reachable dynamic import targets) and BigInt reachability masks.
   */
  computeChunkGroups(entries?: string | string[]): AnalyzerTypes.ChunkGroupsResult {
    const rawEntries = entries
      ? (Array.isArray(entries) ? entries : [entries])
      : this.entries;
    const normEntries = rawEntries.map((e) =>
      this._key(e)
    );

    const roots: AnalyzerTypes.ChunkRootInfo[] = [];
    const rootSet = new Set<string>();
    for (let i = 0; i < normEntries.length; i++) {
      const e = normEntries[i];
      if (this.nodes.has(e) && !rootSet.has(e)) {
        rootSet.add(e);
        roots.push({ file: e, isEntry: true });
      }
    }

    // Discover all reachable dynamic import targets in deterministic order.
    const seen = new Set<string>();
    const queue = normEntries.slice();
    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi];
      if (seen.has(cur)) continue;
      seen.add(cur);
      const node = this.nodes.get(cur);
      if (!node) continue;
      for (let i = 0; i < node.edges.length; i++) {
        const edge = node.edges[i];
        if (!edge.to || edge.isTypeOnly || edge.isResolve) continue;
        if (edge.kind === 'dynamic-import') {
          if (this.nodes.has(edge.to) && !rootSet.has(edge.to)) {
            rootSet.add(edge.to);
            roots.push({ file: edge.to, isEntry: false });
          }
        }
        if (!seen.has(edge.to)) queue.push(edge.to);
      }
    }

    // Propagate BigInt reachability masks along static edges only.
    const moduleMasks = new Map<string, bigint>();
    for (let r = 0; r < roots.length; r++) {
      const bit = 1n << BigInt(r);
      const stack = [roots[r].file];
      const visited = new Set<string>();
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        moduleMasks.set(cur, (moduleMasks.get(cur) || 0n) | bit);
        const node = this.nodes.get(cur);
        if (!node) continue;
        for (let i = node.edges.length - 1; i >= 0; i--) {
          const edge = node.edges[i];
          if (!edge.to || edge.isTypeOnly || edge.isResolve || edge.kind === 'dynamic-import') continue;
          if (!visited.has(edge.to)) stack.push(edge.to);
        }
      }
    }

    // Group modules by identical reachability mask.
    const groupMap = new Map<bigint, AnalyzerTypes.ChunkGroupInfo>();
    for (const [file, mask] of moduleMasks.entries()) {
      let g = groupMap.get(mask);
      if (!g) {
        g = { mask, modules: [], roots: [] };
        groupMap.set(mask, g);
      }
      g.modules.push(file);
    }
    for (let r = 0; r < roots.length; r++) {
      const rf = roots[r].file;
      const mask = moduleMasks.get(rf);
      if (mask !== undefined) {
        const g = groupMap.get(mask);
        if (g) g.roots.push(rf);
      }
    }

    return {
      roots,
      groups: Array.from(groupMap.values()),
      moduleMasks,
    };
  }

  /**
   * All-paths HMR boundary propagation from changed modules back to entries (iterative, O(V+E)).
   * Computes whether any runtime dependency path from a changed module reaches an entry without
   * passing through an accepting boundary.
   */
  computeHmrUpdate(
    changedFiles: string | string[],
    opts: { acceptMap?: Record<string, AnalyzerTypes.HmrAcceptInfo>; maxUnacceptedPaths?: number } = {}
  ): AnalyzerTypes.HmrUpdatePlan {
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];
    const normalized = list.map((f) =>
      this._key(f)
    );
    const entrySet = new Set(this.entries);
    const acceptMap = opts.acceptMap || null;
    const maxUnacceptedPaths = typeof opts.maxUnacceptedPaths === 'number' ? opts.maxUnacceptedPaths : 32;

    const getHmr = (file: string): AnalyzerTypes.HmrAcceptInfo => {
      if (acceptMap && Object.prototype.hasOwnProperty.call(acceptMap, file)) {
        return acceptMap[file];
      }
      const node = this.nodes.get(file);
      return (node && node.hmr) ? node.hmr : { selfAccept: false, acceptedDeps: [] };
    };

    const boundaries = new Map<string, Set<string>>(); // boundaryFile -> Set<acceptedTarget>
    const affectedModules = new Set<string>();
    const unacceptedPaths: string[][] = [];
    let hasUnaccepted = false;
    const parentInWalk = new Map<string, string>(); // node -> predecessor toward changed root (for path reconstruction)
    const visited = new Set<string>();

    const addBoundary = (boundaryFile: string, targetFile: string): void => {
      let s = boundaries.get(boundaryFile);
      if (!s) {
        s = new Set();
        boundaries.set(boundaryFile, s);
      }
      s.add(targetFile);
    };

    const reconstructPath = (endNode: string): string[] => {
      const p = [endNode];
      let cur = endNode;
      let guard = 0;
      while (parentInWalk.has(cur) && guard++ < this.nodes.size + 2) {
        cur = parentInWalk.get(cur)!;
        p.push(cur);
      }
      p.reverse();
      return p;
    };

    // Iterative BFS along reverse runtime edges from changed modules.
    // Every node is visited at most once -> O(V+E), stack-safe on 10k+ chains, no exponential blowup on diamonds.
    const queue: string[] = [];
    for (let i = 0; i < normalized.length; i++) {
      const f = normalized[i];
      if (!this.nodes.has(f)) {
        // A deleted file accepts nothing and cannot be accepted: its importers have to run again without it.
        for (const [importer, edge] of this._dependentsOfMissing(f)) {
          if (!edge.runtime || visited.has(importer)) continue;
          visited.add(importer);
          parentInWalk.set(importer, f);
          queue.push(importer);
        }
        continue;
      }
      if (visited.has(f)) continue;
      visited.add(f);
      queue.push(f);
    }

    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi];
      affectedModules.add(cur);

      const hmr = getHmr(cur);
      if (hmr.selfAccept) {
        addBoundary(cur, cur);
        continue;
      }

      if (entrySet.has(cur)) {
        hasUnaccepted = true;
        if (unacceptedPaths.length < maxUnacceptedPaths) {
          unacceptedPaths.push(reconstructPath(cur));
        }
        continue;
      }

      const rev = this.reverseEdges.get(cur);
      if (!rev || rev.size === 0) {
        // No importers at all and not an entry -> unreachable at runtime (no reload needed).
        continue;
      }

      for (const importer of rev) {
        const impNode = this.nodes.get(importer);
        if (!impNode) continue;
        const isRuntimeEdge = impNode.edges.some(
          e => e.to === cur && !e.isTypeOnly && !e.isResolve
        );
        if (!isRuntimeEdge) continue;

        const impHmr = getHmr(importer);
        if (impHmr.acceptedDeps && impHmr.acceptedDeps.includes(cur)) {
          addBoundary(importer, cur);
          affectedModules.add(importer);
          continue;
        }

        if (!visited.has(importer)) {
          visited.add(importer);
          parentInWalk.set(importer, cur);
          queue.push(importer);
        }
      }
    }

    if (hasUnaccepted) {
      return {
        type: 'full-reload',
        boundaries: [],
        affectedModules: Array.from(affectedModules),
        unacceptedPaths,
      };
    }

    return {
      type: 'update',
      // Only modules reached by propagation need eviction. An importer that
      // accepts a dependency is affected but may keep its own instance.
      invalidatedModules: queue,
      boundaries: Array.from(boundaries.entries()).map(([file, targets]) => ({
        file,
        acceptedTargets: Array.from(targets),
      })),
      affectedModules: Array.from(affectedModules),
      unacceptedPaths: [],
    };
  }

  toJSON(): { entries: string[]; opaqueDynamicModules: string[]; nodes: Record<string, unknown> } {
    const nodesObj: Record<string, unknown> = {};
    for (const [k, v] of this.nodes.entries()) {
      nodesObj[k] = {
        file: v.file,
        moduleFormat: v.analysis ? v.analysis.moduleFormat : 'script',
        facade: v.analysis ? v.analysis.facade : false,
        sideEffectStatus: v.analysis ? v.analysis.sideEffectStatus : 'unknown',
        sideEffectFreeHint: v.analysis ? v.analysis.sideEffectFreeHint : false,
        imports: v.analysis ? v.analysis.imports : [],
        exports: v.analysis ? v.analysis.exports : [],
        reexports: v.analysis ? v.analysis.reexports : [],
        dynamicImports: v.analysis ? v.analysis.dynamicImports : [],
        requires: v.analysis ? v.analysis.requires : [],
        edges: v.edges,
        opaqueDynamicDependencies: v.opaqueDynamicDependencies || [],
        hasOpaqueDynamicDependencies: Boolean(v.hasOpaqueDynamicDependencies),
        error: v.error,
      };
    }
    return {
      entries: this.entries,
      opaqueDynamicModules: this.getOpaqueDynamicModules(),
      nodes: nodesObj,
    };
  }
}

/**
 * BFS frontier discovery using parallel C11 disk I/O + SIMD batch analysis for disk-backed projects.
 */
function _discoverFrontier(graph: DependencyGraph, initialFrontier: string[]): void {
  const concurrency = defaultConcurrency(graph.options.concurrency);
  const visited = new Set(graph.nodes.keys());
  let frontier: string[] = [];
  for (let i = 0; i < initialFrontier.length; i++) {
    const f = initialFrontier[i];
    if (!visited.has(f)) {
      visited.add(f);
      frontier.push(f);
    }
  }

  while (frontier.length > 0) {
    const nextFrontier: string[] = [];

    if (!graph.fileMap && frontier.length >= 4 && !graph.cache) {
      // Parallel C11 disk I/O + SIMD batch analysis!
      const optsArr: number[] = new Array(frontier.length);
      for (let i = 0; i < frontier.length; i++) {
        optsArr[i] = buildNativeOpts({ file: frontier[i], cjs: graph.options.cjs });
      }
      const batch = native.analyzeFilesRaw(frontier, optsArr, concurrency, true);
      for (let i = 0; i < frontier.length; i++) {
        const file = frontier[i];
        const raw = batch.words[i];
        const src = batch.sources[i];
        const errCode = batch.errors[i];
        let analysis: AnalyzerTypes.ModuleAnalysis | null = null;
        let error: string | null = null;
        if (errCode !== 0 || !raw || !src) {
          error = `Failed to read file: ${file} (errno ${errCode})`;
        } else {
          analysis = decodeRawAnalysis(raw, src);
        }
        const edges = analysis
          ? extractEdgesFromAnalysis(file, analysis, graph.resolver, graph.options)
          : [];
        const sideEffects = graph.resolver && typeof graph.resolver.resolveSideEffects === 'function'
          ? graph.resolver.resolveSideEffects(file)
          : true;
        const hmr = resolveHmrAcceptInfo(analysis, file, graph.resolver);
        const opaqueDynamicDependencies = analysis
          ? extractOpaqueDynamicDependencies(file, analysis, graph.options)
          : [];
        graph.nodes.set(file, {
          file,
          analysis,
          edges,
          opaqueDynamicDependencies,
          hasOpaqueDynamicDependencies: opaqueDynamicDependencies.length > 0,
          error,
          sideEffects,
          hmr,
          _symbolUsage: null,
        });
        graph._addReverseEdges(file, edges);
        for (let e = 0; e < edges.length; e++) {
          const to = edges[e].to;
          if (to && !visited.has(to)) {
            visited.add(to);
            nextFrontier.push(to);
          }
        }
      }
    } else {
      for (let i = 0; i < frontier.length; i++) {
        const file = frontier[i];
        graph._analyzeAndInsertNode(file);
        const node = graph.nodes.get(file);
        if (node) {
          for (let e = 0; e < node.edges.length; e++) {
            const to = node.edges[e].to;
            if (to && !visited.has(to)) {
              visited.add(to);
              nextFrontier.push(to);
            }
          }
        }
      }
    }

    frontier = nextFrontier;
  }
}

/**
 * Build a full dependency graph from one or more entry files (disk or virtual fileMap).
 */
function buildDependencyGraph(options: InternalGraphOptions = {}): DependencyGraph {
  const fileMap = normalizeFileMap(options.files);
  const resolver: InternalResolver = options.resolver || new FastModuleResolver({
    fileMap: fileMap as Record<string, string | Uint8Array> | null,
    tsconfig: options.tsconfig,
    external: options.external,
    extensions: options.extensions,
    conditions: options.conditions,
    resolveNodeModules: options.resolveNodeModules,
    runtimeOnly: options.runtimeOnly,
  });

  const graph = new DependencyGraph({
    ...options,
    fileMap: fileMap as Record<string, string | Uint8Array> | null,
    resolver,
    cache: options.cache || undefined,
  });

  const rawEntries = Array.isArray(options.entries)
    ? options.entries
    : (options.entry ? [options.entry] : []);

  const entries = rawEntries.map((e) => graph._key(e));
  graph.entries = entries;

  if (entries.length > 0) {
    _discoverFrontier(graph, entries);
    if (options.allowMissingEntries !== true) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const node = graph.nodes.get(entry);
        if (!node || node.error) {
          const reason = node && node.error ? node.error : 'File not found';
          const err = new Error(`Entry file not found or unreadable: ${rawEntries[i]} (${reason})`) as MissingEntryError;
          err.code = 'ANALYZER_MISSING_ENTRY';
          err.entry = rawEntries[i];
          err.resolvedEntry = entry;
          throw err;
        }
      }
    }
  }
  return graph;
}

module.exports = {
  DependencyGraph,
  buildDependencyGraph,
  createAnalyzerCache,
  defaultConcurrency,
};
