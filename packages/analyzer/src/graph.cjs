'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { native, buildNativeOpts, decodeRawAnalysis } = require('./decode.cjs');
const { FastModuleResolver, normalizeVirtualPath, toPosix } = require('./resolver.cjs');

function defaultConcurrency(override) {
  if (typeof override === 'number' && override >= 1) return Math.floor(override);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(16, cpus));
}

function normalizeFileMap(rawFiles) {
  if (!rawFiles) return null;
  const out = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    out[normalizeVirtualPath(k)] = v;
  }
  return out;
}

function sourcesEqual(a, b) {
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
function createAnalyzerCache() {
  const diskCache = new Map();
  const memCache = new Map();
  const stats = { hits: 0, misses: 0 };

  return {
    stats,
    getDisk(filePath, mtimeMs, size, optsKey = 0) {
      const entry = diskCache.get(`${filePath}\0${optsKey}`);
      if (entry && entry.mtimeMs === mtimeMs && entry.size === size) {
        stats.hits++;
        return entry.analysis;
      }
      stats.misses++;
      return null;
    },
    setDisk(filePath, mtimeMs, size, analysis, optsKey = 0) {
      diskCache.set(`${filePath}\0${optsKey}`, { mtimeMs, size, analysis });
    },
    getMem(filePath, source, optsKey = 0) {
      const entry = memCache.get(`${filePath}\0${optsKey}`);
      if (entry && sourcesEqual(entry.source, source)) {
        stats.hits++;
        return entry.analysis;
      }
      stats.misses++;
      return null;
    },
    setMem(filePath, source, analysis, optsKey = 0) {
      const snapshot = source instanceof Uint8Array ? Buffer.from(source) : source;
      memCache.set(`${filePath}\0${optsKey}`, { source: snapshot, analysis });
    },
    invalidate(filePath) {
      const prefix = `${filePath}\0`;
      for (const k of diskCache.keys()) {
        if (k.startsWith(prefix)) diskCache.delete(k);
      }
      for (const k of memCache.keys()) {
        if (k.startsWith(prefix)) memCache.delete(k);
      }
    },
    clear() {
      diskCache.clear();
      memCache.clear();
      stats.hits = 0;
      stats.misses = 0;
    },
  };
}

function extractEdgesFromAnalysis(fromFile, analysis, resolver, options) {
  const includeTypeOnly = options.includeTypeOnly !== false;
  const includeDynamic = options.includeDynamicImports !== false;
  const includeRequires = options.includeRequires !== false;
  const edges = [];

  for (let i = 0; i < analysis.imports.length; i++) {
    const imp = analysis.imports[i];
    const isType = imp.kind === 'type';
    if (isType && !includeTypeOnly) continue;
    const res = resolver.resolve(fromFile, imp.specifier);
    edges.push({
      from: fromFile,
      to: res.path,
      specifier: imp.specifier,
      kind: isType ? 'type-import' : 'import',
      isTypeOnly: isType,
      external: res.external,
      builtin: res.builtin,
      resolved: res.path !== null,
      bindings: imp.bindings,
    });
  }

  for (let i = 0; i < analysis.reexports.length; i++) {
    const re = analysis.reexports[i];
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
    });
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
        external: res.external,
        builtin: res.builtin,
        resolved: res.path !== null,
      });
    }
  }

  return edges;
}

class DependencyGraph {
  constructor(options = {}) {
    this.entries = [];
    this.nodes = new Map();       // file -> { file, analysis, edges, error }
    this.reverseEdges = new Map(); // file -> Set<fromFile>
    this.resolver = options.resolver;
    this.fileMap = options.fileMap || null;
    this.cache = options.cache || null;
    this.options = options;
  }

  get edges() {
    const out = [];
    for (const node of this.nodes.values()) {
      for (let i = 0; i < node.edges.length; i++) {
        out.push(node.edges[i]);
      }
    }
    return out;
  }

  _addReverseEdges(fromFile, edges) {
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

  _removeReverseEdges(fromFile, oldEdges) {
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
  getDependencies(file, opts = {}) {
    const key = this.fileMap ? normalizeVirtualPath(file) : toPosix(path.resolve(file));
    const node = this.nodes.get(key);
    if (!node) return [];
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const out = [];
    const seen = new Set();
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
  getDependents(file, opts = {}) {
    const key = this.fileMap ? normalizeVirtualPath(file) : toPosix(path.resolve(file));
    const rev = this.reverseEdges.get(key);
    if (!rev) return [];
    const includeTypeOnly = opts.includeTypeOnly !== false;
    if (includeTypeOnly) return Array.from(rev);

    const out = [];
    for (const from of rev) {
      const node = this.nodes.get(from);
      if (!node) continue;
      if (node.edges.some(e => e.to === key && !e.isTypeOnly)) {
        out.push(from);
      }
    }
    return out;
  }

  /**
   * Iterative post-order topological sort (dependencies appear before dependents).
   * Uses an explicit stack to handle arbitrarily deep dependency chains without stack overflow.
   */
  topologicalOrder(opts = {}) {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const state = new Map(); // 1 = visiting, 2 = visited
    const order = [];

    const runFrom = start => {
      if (state.has(start)) return;
      const stack = [{ file: start, edgeIdx: 0 }];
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
  findCycles(opts = {}) {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    let index = 0;
    const indices = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const tarjanStack = [];
    const cycles = [];

    for (const root of this.nodes.keys()) {
      if (indices.has(root)) continue;
      const callStack = [{ v: root, edgeIdx: 0 }];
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
            lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
          }
          continue;
        }

        // Finished all outgoing edges of v
        if (lowlink.get(v) === indices.get(v)) {
          const scc = [];
          let w;
          do {
            w = tarjanStack.pop();
            onStack.delete(w);
            scc.push(w);
          } while (w !== v);

          if (scc.length > 1) {
            scc.reverse();
            cycles.push(scc);
          } else if (scc.length === 1) {
            const single = scc[0];
            const n = this.nodes.get(single);
            if (n && n.edges.some(e => e.to === single && (includeTypeOnly || !e.isTypeOnly))) {
              cycles.push([single]);
            }
          }
        }

        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
        }
      }
    }
    return cycles;
  }

  /**
   * Reverse-dependency BFS for incremental compilation, HMR, and Mutation Testing.
   */
  getAffectedModules(changedFiles, opts = {}) {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const includeSelf = opts.includeSelf !== false;
    const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : Infinity;
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];

    const visited = new Set();
    const queue = [];
    for (let i = 0; i < list.length; i++) {
      const key = this.fileMap ? normalizeVirtualPath(list[i]) : toPosix(path.resolve(list[i]));
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ file: key, depth: 0 });
      }
    }

    const result = [];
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
  getReachableModules(entries, opts = {}) {
    const includeTypeOnly = opts.includeTypeOnly !== false;
    const roots = entries
      ? (Array.isArray(entries) ? entries : [entries]).map(e =>
          this.fileMap ? normalizeVirtualPath(e) : toPosix(path.resolve(e))
        )
      : this.entries;

    const visited = new Set();
    const queue = [];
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
   * Export usage map for a single file: Map<exportName, Set<consumerFile>>.
   */
  getExportUsage(file) {
    const key = this.fileMap ? normalizeVirtualPath(file) : toPosix(path.resolve(file));
    const usage = new Map();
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
        if (Array.isArray(e.bindings)) {
          for (let b = 0; b < e.bindings.length; b++) {
            const binding = e.bindings[b];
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
   */
  findUnusedExports(opts = {}) {
    const ignoreEntries = opts.ignoreEntries !== false;
    const includeTypeExports = opts.includeTypeExports !== false;
    const entrySet = new Set(this.entries);
    const unused = [];

    for (const [file, node] of this.nodes.entries()) {
      if (ignoreEntries && entrySet.has(file)) continue;
      if (!node.analysis || node.analysis.exports.length === 0) continue;
      const usage = this.getExportUsage(file);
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
  update(changedFiles, opts = {}) {
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];
    const updatedFiles = opts.files ? normalizeFileMap(opts.files) : null;
    if (updatedFiles && this.fileMap) {
      for (const [k, v] of Object.entries(updatedFiles)) {
        if (v === null || v === undefined) delete this.fileMap[k];
        else this.fileMap[k] = v;
      }
    }

    const touchedDirs = new Set();
    const changedSet = new Set();
    let manifestChanged = false;
    for (let i = 0; i < list.length; i++) {
      const key = this.fileMap ? normalizeVirtualPath(list[i]) : toPosix(path.resolve(list[i]));
      changedSet.add(key);
      if (this.cache) this.cache.invalidate(key);
      const base = path.posix.basename(key);
      if (base === 'package.json' || base === 'tsconfig.json') manifestChanged = true;
      touchedDirs.add(this.fileMap ? path.posix.dirname(key) : path.dirname(key));
    }
    for (const d of touchedDirs) {
      this.resolver.invalidateDir(d);
    }
    if (manifestChanged && typeof this.resolver.reloadTsconfig === 'function') {
      this.resolver.reloadTsconfig();
    }

    const frontier = [];

    // 1. Re-analyze or delete directly changed files
    for (const file of changedSet) {
      const existing = this.nodes.get(file);
      if (existing) {
        this._removeReverseEdges(file, existing.edges);
      }

      const exists = this.fileMap
        ? Object.prototype.hasOwnProperty.call(this.fileMap, file)
        : fs.existsSync(file);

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
      let needsReresolve = manifestChanged;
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
        this._addReverseEdges(file, node.edges);
        for (let i = 0; i < node.edges.length; i++) {
          const to = node.edges[i].to;
          if (to && !this.nodes.has(to)) frontier.push(to);
        }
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

  _analyzeAndInsertNode(file) {
    let source = null;
    let analysis = null;
    let error = null;
    const nativeOpts = buildNativeOpts({ file, cjs: this.options.cjs });

    if (this.fileMap) {
      source = this.fileMap[file];
      if (source === undefined) {
        error = `Virtual file not found: ${file}`;
      } else {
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
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }

    const edges = analysis
      ? extractEdgesFromAnalysis(file, analysis, this.resolver, this.options)
      : [];

    this.nodes.set(file, { file, analysis, edges, error });
    this._addReverseEdges(file, edges);
  }

  toJSON() {
    const nodesObj = {};
    for (const [k, v] of this.nodes.entries()) {
      nodesObj[k] = {
        file: v.file,
        moduleFormat: v.analysis ? v.analysis.moduleFormat : 'script',
        facade: v.analysis ? v.analysis.facade : false,
        sideEffectFreeHint: v.analysis ? v.analysis.sideEffectFreeHint : false,
        imports: v.analysis ? v.analysis.imports : [],
        exports: v.analysis ? v.analysis.exports : [],
        reexports: v.analysis ? v.analysis.reexports : [],
        dynamicImports: v.analysis ? v.analysis.dynamicImports : [],
        requires: v.analysis ? v.analysis.requires : [],
        edges: v.edges,
        error: v.error,
      };
    }
    return {
      entries: this.entries,
      nodes: nodesObj,
    };
  }
}

/**
 * BFS frontier discovery using parallel C11 disk I/O + SIMD batch analysis for disk-backed projects.
 */
function _discoverFrontier(graph, initialFrontier) {
  const concurrency = defaultConcurrency(graph.options.concurrency);
  const visited = new Set(graph.nodes.keys());
  let frontier = [];
  for (let i = 0; i < initialFrontier.length; i++) {
    const f = initialFrontier[i];
    if (!visited.has(f)) {
      visited.add(f);
      frontier.push(f);
    }
  }

  while (frontier.length > 0) {
    const nextFrontier = [];

    if (!graph.fileMap && frontier.length >= 4 && !graph.cache) {
      // Parallel C11 disk I/O + SIMD batch analysis!
      const optsArr = new Array(frontier.length);
      for (let i = 0; i < frontier.length; i++) {
        optsArr[i] = buildNativeOpts({ file: frontier[i], cjs: graph.options.cjs });
      }
      const batch = native.analyzeFilesRaw(frontier, optsArr, concurrency, true);
      for (let i = 0; i < frontier.length; i++) {
        const file = frontier[i];
        const raw = batch.words[i];
        const src = batch.sources[i];
        const errCode = batch.errors[i];
        let analysis = null;
        let error = null;
        if (errCode !== 0 || !raw || !src) {
          error = `Failed to read file: ${file} (errno ${errCode})`;
        } else {
          analysis = decodeRawAnalysis(raw, src);
        }
        const edges = analysis
          ? extractEdgesFromAnalysis(file, analysis, graph.resolver, graph.options)
          : [];
        graph.nodes.set(file, { file, analysis, edges, error });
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
function buildDependencyGraph(options = {}) {
  const fileMap = normalizeFileMap(options.files);
  const resolver = options.resolver || new FastModuleResolver({
    fileMap,
    tsconfig: options.tsconfig,
    external: options.external,
    extensions: options.extensions,
    conditions: options.conditions,
    resolveNodeModules: options.resolveNodeModules,
  });

  const graph = new DependencyGraph({
    ...options,
    fileMap,
    resolver,
    cache: options.cache || null,
  });

  const rawEntries = Array.isArray(options.entries)
    ? options.entries
    : (options.entry ? [options.entry] : []);

  const entries = rawEntries.map(e =>
    fileMap ? normalizeVirtualPath(e) : toPosix(path.resolve(e))
  );
  graph.entries = entries;

  if (entries.length > 0) {
    _discoverFrontier(graph, entries);
  }
  return graph;
}

module.exports = {
  DependencyGraph,
  buildDependencyGraph,
  createAnalyzerCache,
  defaultConcurrency,
};
