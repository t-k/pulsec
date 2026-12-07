'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');

const BUILTIN_SET = new Set(builtinModules);
const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.d.mts', '.d.cts', '.json'];
const RUNTIME_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

const TS_EXT_REMAP = new Map([
  ['.js', ['.ts', '.tsx', '.d.ts', '.js']],
  ['.jsx', ['.tsx', '.ts', '.d.ts', '.jsx', '.js']],
  ['.mjs', ['.mts', '.d.mts', '.mjs']],
  ['.cjs', ['.cts', '.d.cts', '.cjs']],
]);

const RUNTIME_TS_EXT_REMAP = new Map([
  ['.js', ['.ts', '.tsx', '.js']],
  ['.jsx', ['.tsx', '.ts', '.jsx', '.js']],
  ['.mjs', ['.mts', '.mjs']],
  ['.cjs', ['.cts', '.cjs']],
]);

function isDeclarationFile(p) {
  const lower = p.toLowerCase();
  return lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts');
}

function compileGlobRegex(pattern) {
  const raw = toPosix(pattern);
  // Webpack/Rollup convention: only patterns without any '/' (before stripping leading './') match basename anywhere.
  const matchBasename = !raw.includes('/');
  const norm = raw.startsWith('./') ? raw.slice(2) : raw;
  // Unsupported extglob patterns conservatively match (sideEffects = true).
  if (/[!@+?]\(/.test(norm)) {
    return { regex: /.*/, matchBasename: false };
  }
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (ch === '[') {
      const close = norm.indexOf(']', i + 1);
      if (close > i + 1) {
        let cls = norm.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += '[' + cls + ']';
        i = close + 1;
      } else {
        re += '\\[';
        i++;
      }
    } else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i + 1) {
        const alts = norm.slice(i + 1, close).split(',').map(s => s.replace(/[\\^$.|+()[\]{}*?]/g, '\\$&'));
        re += '(?:' + alts.join('|') + ')';
        i = close + 1;
      } else {
        re += '\\{';
        i++;
      }
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return { regex: new RegExp(re), matchBasename };
}

function matchSideEffectsPattern(relPath, compiled) {
  const target = compiled.matchBasename ? path.posix.basename(relPath) : relPath;
  return compiled.regex.test(target);
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function normalizeVirtualPath(p) {
  const posix = toPosix(p);
  const norm = path.posix.normalize(posix);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

function isRelativeSpec(spec) {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
}

function isBuiltinSpec(spec) {
  if (spec.startsWith('node:')) return true;
  return BUILTIN_SET.has(spec);
}

/**
 * Minimal JSONC parser (strips //, /* *\/ comments and trailing commas) for tsconfig.json.
 */
function parseJsonc(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = text[i];
        out += c;
        i++;
        if (c === '\\' && i < n) {
          out += text[i];
          i++;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '/') {
      i += 2;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Strip trailing commas before } or ]
  const cleaned = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(cleaned);
}

function loadTsconfig(tsconfigPath, visited = new Set()) {
  const abs = path.resolve(tsconfigPath);
  if (visited.has(abs)) return { baseUrl: null, paths: null, configDir: path.dirname(abs) };
  visited.add(abs);
  let raw;
  try {
    raw = parseJsonc(fs.readFileSync(abs, 'utf8'));
  } catch {
    return { baseUrl: null, paths: null, configDir: path.dirname(abs) };
  }
  const configDir = path.dirname(abs);
  let base = { baseUrl: null, paths: null, configDir };
  if (typeof raw.extends === 'string') {
    const extList = [raw.extends];
    for (const ext of extList) {
      let extPath = ext.startsWith('.') ? path.resolve(configDir, ext) : ext;
      if (!extPath.endsWith('.json') && fs.existsSync(`${extPath}.json`)) extPath = `${extPath}.json`;
      if (fs.existsSync(extPath)) {
        base = loadTsconfig(extPath, visited);
      }
    }
  }
  const co = raw.compilerOptions || {};
  const baseUrl = typeof co.baseUrl === 'string'
    ? path.resolve(configDir, co.baseUrl)
    : base.baseUrl;
  let paths = base.paths ? { ...base.paths } : null;
  if (co.paths && typeof co.paths === 'object') {
    paths = paths || {};
    const pathsBase = baseUrl || configDir;
    for (const [pattern, targets] of Object.entries(co.paths)) {
      if (Array.isArray(targets)) {
        paths[pattern] = targets.map(t => ({ pattern: t, baseDir: pathsBase }));
      }
    }
  }
  return { baseUrl, paths, configDir };
}

function compileExternalMatcher(external) {
  if (!external) return () => false;
  if (typeof external === 'function') return external;
  const list = Array.isArray(external) ? external : [external];
  const exact = new Set();
  const prefixes = [];
  const regexes = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item === 'string') {
      exact.add(item);
      prefixes.push(item.endsWith('/') ? item : `${item}/`);
    } else if (item instanceof RegExp) {
      regexes.push(item);
    }
  }
  return spec => {
    if (exact.has(spec)) return true;
    for (let i = 0; i < prefixes.length; i++) {
      if (spec.startsWith(prefixes[i])) return true;
    }
    for (let i = 0; i < regexes.length; i++) {
      if (regexes[i].test(spec)) return true;
    }
    return false;
  };
}

function resolveExportCondition(target, conditionSet) {
  if (target === null) return { matched: true, target: null };
  if (typeof target === 'string') return { matched: true, target };
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      const r = resolveExportCondition(target[i], conditionSet);
      if (r.matched && r.target !== null) return r;
    }
    return { matched: true, target: null };
  }
  if (target && typeof target === 'object') {
    /* Evaluate conditions in the manifest's declared key order (Node.js package exports spec). */
    const keys = Object.keys(target);
    for (let i = 0; i < keys.length; i++) {
      const cond = keys[i];
      if (conditionSet.has(cond)) {
        const r = resolveExportCondition(target[cond], conditionSet);
        if (r.matched) return r;
      }
    }
  }
  return { matched: false, target: null };
}

function matchPackageExports(exportsField, subpath, conditionSet) {
  if (exportsField === undefined || exportsField === null) return { matched: false, target: null };
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? resolveExportCondition(exportsField, conditionSet) : { matched: true, target: null };
  }
  if (typeof exportsField === 'object') {
    const keys = Object.keys(exportsField);
    const hasSubpaths = keys.some(k => k.startsWith('.') || k.startsWith('#'));
    if (!hasSubpaths) {
      return subpath === '.' ? resolveExportCondition(exportsField, conditionSet) : { matched: true, target: null };
    }
    if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
      return resolveExportCondition(exportsField[subpath], conditionSet);
    }
    // Wildcard pattern match (`./*`, `#*`), longest prefix first then longest suffix (Node.js PATTERN_KEY_COMPARE)
    let bestKey = null;
    let bestPrefixLen = -1;
    let bestSuffixLen = -1;
    let bestMatched = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const star = key.indexOf('*');
      if (star < 0) continue;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
        if (prefix.length > bestPrefixLen || (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen)) {
          bestKey = key;
          bestPrefixLen = prefix.length;
          bestSuffixLen = suffix.length;
          bestMatched = subpath.slice(prefix.length, subpath.length - suffix.length);
        }
      }
    }
    if (bestKey !== null) {
      const r = resolveExportCondition(exportsField[bestKey], conditionSet);
      if (r.matched && typeof r.target === 'string') {
        return { matched: true, target: r.target.replace(/\*/g, bestMatched) };
      }
      return { matched: true, target: null };
    }
    /* `exports` map exists and subpath is not exported -> strictly blocked. */
    return { matched: true, target: null };
  }
  return { matched: false, target: null };
}

/**
 * Directory-cached ultra-fast module resolver.
 * Minimizes filesystem syscalls to 1 readdir per directory + O(1) Set lookups.
 */
class FastModuleResolver {
  constructor(options = {}) {
    this.fileMap = options.fileMap || null;
    this.runtimeOnly = options.runtimeOnly === true;
    this.extensions = options.extensions || (this.runtimeOnly ? RUNTIME_EXTENSIONS : DEFAULT_EXTENSIONS);
    this.tsExtRemap = this.runtimeOnly ? RUNTIME_TS_EXT_REMAP : TS_EXT_REMAP;
    this.indexBases = this.extensions.map(ext => `index${ext}`);
    this.importConditions = new Set(options.conditions ? [...options.conditions, 'default'] : ['import', 'module', 'node', 'default']);
    this.requireConditions = new Set(options.requireConditions ? [...options.requireConditions, 'default'] : ['require', 'node', 'default']);
    this.resolveNodeModules = options.resolveNodeModules === true;
    this.isExternal = compileExternalMatcher(options.external);
    this.tsconfigPath = typeof options.tsconfig === 'string' ? options.tsconfig : null;

    if (this.tsconfigPath) {
      this.tsconfig = loadTsconfig(this.tsconfigPath);
    } else if (options.tsconfig && typeof options.tsconfig === 'object') {
      this.tsconfig = options.tsconfig;
    } else {
      this.tsconfig = null;
    }

    this.dirCache = new Map();
    this.pkgCache = new Map();
    this.sideEffectsCache = new Map();
    this.resolveCache = new Map();
    this.virtualDirs = null;
    if (this.fileMap) this._rebuildVirtualDirs();
    this.compiledPaths = this._compileTsconfigPaths();
  }

  _rebuildVirtualDirs() {
    const dirs = new Set();
    for (const k of Object.keys(this.fileMap)) {
      let cur = path.posix.dirname(k);
      while (cur && cur !== '.' && cur !== '/' && !dirs.has(cur)) {
        dirs.add(cur);
        cur = path.posix.dirname(cur);
      }
    }
    this.virtualDirs = dirs;
  }

  _compileTsconfigPaths() {
    if (!this.tsconfig || !this.tsconfig.paths) return [];
    const entries = [];
    for (const [pattern, rawTargets] of Object.entries(this.tsconfig.paths)) {
      const targets = rawTargets.map(t =>
        typeof t === 'string'
          ? { pattern: t, baseDir: this.tsconfig.baseUrl || this.tsconfig.configDir || process.cwd() }
          : t
      );
      const star = pattern.indexOf('*');
      if (star >= 0) {
        entries.push({
          prefix: pattern.slice(0, star),
          suffix: pattern.slice(star + 1),
          wildcard: true,
          targets,
        });
      } else {
        entries.push({
          exact: pattern,
          wildcard: false,
          targets,
        });
      }
    }
    // Sort by longest prefix first (TypeScript specification)
    entries.sort((a, b) => {
      if (!a.wildcard && b.wildcard) return -1;
      if (a.wildcard && !b.wildcard) return 1;
      if (!a.wildcard && !b.wildcard) return b.exact.length - a.exact.length;
      return b.prefix.length - a.prefix.length;
    });
    return entries;
  }

  invalidateDir(dirPath) {
    this.invalidateDirs([dirPath]);
  }

  /**
   * Drops the listings of `dirPaths` and the caches derived from file contents (package manifests,
   * resolutions). The in-memory directory tree is rebuilt once, and only when a listing changed.
   */
  invalidateDirs(dirPaths) {
    let any = false;
    for (const dirPath of dirPaths) {
      this.dirCache.delete(dirPath);
      if (!this.fileMap) this.dirCache.delete(path.resolve(dirPath));
      any = true;
    }
    this.pkgCache.clear();
    this.sideEffectsCache.clear();
    this.resolveCache.clear();
    if (this.fileMap && any) this._rebuildVirtualDirs();
  }

  reloadTsconfig() {
    if (this.tsconfigPath) {
      this.tsconfig = loadTsconfig(this.tsconfigPath);
      this.compiledPaths = this._compileTsconfigPaths();
    }
    this.resolveCache.clear();
  }

  clearCache() {
    this.dirCache.clear();
    this.pkgCache.clear();
    this.sideEffectsCache.clear();
    this.resolveCache.clear();
  }

  /**
   * Resolve `package.json` `sideEffects` metadata for a module file.
   * Returns `true` if the module may have side effects (default), `false` if marked side-effect-free.
   */
  resolveSideEffects(filePath) {
    const key = this.fileMap ? normalizeVirtualPath(filePath) : toPosix(filePath);
    if (this.sideEffectsCache.has(key)) return this.sideEffectsCache.get(key);

    let cur = this.fileMap ? path.posix.dirname(key) : path.dirname(filePath);
    let result = true;
    for (let depth = 0; depth < 32; depth++) {
      const pkgPath = this.fileMap
        ? (cur === '.' ? 'package.json' : path.posix.join(cur, 'package.json'))
        : path.join(cur, 'package.json');
      const pkg = this.readPackageJson(pkgPath);
      if (pkg) {
        if (pkg.sideEffects === false) {
          result = false;
        } else if (pkg.sideEffects === true || pkg.sideEffects === undefined) {
          result = true;
        } else if (Array.isArray(pkg.sideEffects)) {
          const pkgRoot = this.fileMap ? cur : toPosix(cur);
          let rel = key;
          if (pkgRoot && pkgRoot !== '.' && key.startsWith(pkgRoot + '/')) {
            rel = key.slice(pkgRoot.length + 1);
          }
          result = false;
          for (let i = 0; i < pkg.sideEffects.length; i++) {
            const pat = pkg.sideEffects[i];
            if (typeof pat !== 'string') continue;
            const compiled = compileGlobRegex(pat);
            if (matchSideEffectsPattern(rel, compiled)) {
              result = true;
              break;
            }
          }
        }
        break;
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    this.sideEffectsCache.set(key, result);
    return result;
  }

  getDirEntries(dirPath) {
    let entries = this.dirCache.get(dirPath);
    if (entries !== undefined) return entries;
    try {
      const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      const files = new Set();
      const dirs = new Set();
      for (let i = 0; i < dirents.length; i++) {
        const d = dirents[i];
        if (d.isFile()) files.add(d.name);
        else if (d.isDirectory()) dirs.add(d.name);
        else if (d.isSymbolicLink()) {
          files.add(d.name);
          dirs.add(d.name);
        }
      }
      entries = { files, dirs };
    } catch {
      entries = null;
    }
    this.dirCache.set(dirPath, entries);
    return entries;
  }

  fileExists(candidate) {
    if (this.fileMap) {
      return Object.prototype.hasOwnProperty.call(this.fileMap, normalizeVirtualPath(candidate));
    }
    const dir = path.dirname(candidate);
    const base = path.basename(candidate);
    const entries = this.getDirEntries(dir);
    if (!entries || !entries.files.has(base)) return false;
    if (entries.dirs.has(base)) {
      // Symlink: confirm it's a file
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    }
    return true;
  }

  dirExists(candidate) {
    if (this.fileMap) {
      return this.virtualDirs ? this.virtualDirs.has(normalizeVirtualPath(candidate)) : false;
    }
    const dir = path.dirname(candidate);
    const base = path.basename(candidate);
    const entries = this.getDirEntries(dir);
    return !!(entries && entries.dirs.has(base));
  }

  readPackageJson(pkgJsonPath) {
    if (this.pkgCache.has(pkgJsonPath)) return this.pkgCache.get(pkgJsonPath);
    let data = null;
    try {
      if (this.fileMap) {
        const raw = this.fileMap[normalizeVirtualPath(pkgJsonPath)];
        if (raw !== undefined) {
          data = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        }
      } else {
        // Read it directly: a missing file throws. Listing the directory first would enumerate every ancestor on
        // the way up to the nearest package.json, and one of them may hold tens of thousands of entries.
        data = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      }
    } catch {
      data = null;
    }
    this.pkgCache.set(pkgJsonPath, data);
    return data;
  }

  probePath(basePath) {
    const accept = (cand) => {
      if (this.runtimeOnly && isDeclarationFile(cand)) return null;
      if (!this.fileExists(cand)) return null;
      return this.fileMap ? normalizeVirtualPath(cand) : toPosix(cand);
    };

    // 1. Exact file or TS ESM extension remap (.js -> .ts/.tsx/.d.ts)
    const ext = path.extname(basePath).toLowerCase();
    const remaps = this.tsExtRemap.get(ext);
    if (remaps) {
      const stem = basePath.slice(0, -ext.length);
      for (let i = 0; i < remaps.length; i++) {
        const hit = accept(stem + remaps[i]);
        if (hit) return hit;
      }
    } else {
      const hit = accept(basePath);
      if (hit) return hit;
    }

    // 2. Append extensions
    for (let i = 0; i < this.extensions.length; i++) {
      const hit = accept(basePath + this.extensions[i]);
      if (hit) return hit;
    }

    // 3. Directory index
    if (this.dirExists(basePath)) {
      for (let i = 0; i < this.indexBases.length; i++) {
        const cand = this.fileMap
          ? path.posix.join(basePath, this.indexBases[i])
          : path.join(basePath, this.indexBases[i]);
        const hit = accept(cand);
        if (hit) return hit;
      }
    }
    return null;
  }

  resolveTsconfigSpec(spec) {
    for (let i = 0; i < this.compiledPaths.length; i++) {
      const entry = this.compiledPaths[i];
      let starMatch = null;
      if (!entry.wildcard) {
        if (spec !== entry.exact) continue;
        starMatch = '';
      } else {
        if (!spec.startsWith(entry.prefix) || !spec.endsWith(entry.suffix)) continue;
        if (spec.length < entry.prefix.length + entry.suffix.length) continue;
        starMatch = spec.slice(entry.prefix.length, spec.length - entry.suffix.length);
      }
      for (let t = 0; t < entry.targets.length; t++) {
        const target = entry.targets[t];
        const rel = entry.wildcard ? target.pattern.replace(/\*/g, starMatch) : target.pattern;
        const cand = this.fileMap
          ? normalizeVirtualPath(path.posix.join(target.baseDir || '.', rel))
          : path.resolve(target.baseDir, rel);
        const found = this.probePath(cand);
        if (found) return found;
      }
      /* TypeScript spec: once the most specific pattern matches, do not fall through to shorter patterns. */
      break;
    }
    if (this.tsconfig && this.tsconfig.baseUrl) {
      const cand = this.fileMap
        ? normalizeVirtualPath(path.posix.join(this.tsconfig.baseUrl, spec))
        : path.resolve(this.tsconfig.baseUrl, spec);
      const found = this.probePath(cand);
      if (found) return found;
    }
    return null;
  }

  resolvePackageImports(fromDir, spec, conditionSet) {
    let cur = fromDir;
    for (let depth = 0; depth < 32; depth++) {
      const pkgPath = this.fileMap
        ? path.posix.join(cur, 'package.json')
        : path.join(cur, 'package.json');
      const pkg = this.readPackageJson(pkgPath);
      if (pkg !== null) {
        /* Node.js spec: stop at the nearest enclosing package.json even if it has no `imports`. */
        if (!pkg.imports) return null;
        const matched = matchPackageExports(pkg.imports, spec, conditionSet);
        if (!matched.matched || !matched.target) return null;
        if (matched.target.startsWith('.')) {
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(cur, matched.target))
            : path.resolve(cur, matched.target);
          return this.probePath(cand);
        }
        /* Bare package target in `#imports` */
        return this.resolveNodeModules ? this.resolveNodeModule(cur, matched.target, conditionSet) : null;
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  resolveNodeModule(fromDir, spec, conditionSet) {
    const parts = spec.split('/');
    const pkgName = spec.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    const subpath = spec.length > pkgName.length ? `.${spec.slice(pkgName.length)}` : '.';

    let cur = fromDir;
    for (let depth = 0; depth < 32; depth++) {
      const pkgDir = this.fileMap
        ? path.posix.join(cur, 'node_modules', pkgName)
        : path.join(cur, 'node_modules', pkgName);
      if (this.dirExists(pkgDir)) {
        const pkgJson = this.readPackageJson(
          this.fileMap ? path.posix.join(pkgDir, 'package.json') : path.join(pkgDir, 'package.json')
        );
        if (pkgJson && Object.prototype.hasOwnProperty.call(pkgJson, 'exports')) {
          /* When `exports` is present, never fall back to unexported physical files. */
          const matched = matchPackageExports(pkgJson.exports, subpath, conditionSet);
          if (!matched.matched || !matched.target) return null;
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, matched.target))
            : path.resolve(pkgDir, matched.target);
          return this.probePath(cand);
        }
        if (subpath === '.' && pkgJson) {
          const entryField = conditionSet.has('require') && !conditionSet.has('import')
            ? (pkgJson.main || pkgJson.module || 'index.js')
            : (pkgJson.module || pkgJson.main || 'index.js');
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, entryField))
            : path.resolve(pkgDir, entryField);
          const found = this.probePath(cand);
          if (found) return found;
        } else {
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, subpath))
            : path.resolve(pkgDir, subpath);
          const found = this.probePath(cand);
          if (found) return found;
        }
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  resolve(fromFile, spec, mode = 'import') {
    const isReq = mode === 'require';
    const conditionSet = isReq ? this.requireConditions : this.importConditions;
    const key = `${fromFile}\0${isReq ? 'r' : 'i'}\0${spec}`;
    const cached = this.resolveCache.get(key);
    if (cached !== undefined) return cached;

    // Strip query/hash fragments (Vite/Webpack style `./foo.ts?raw`), preserving leading `#` for package #imports
    const cleanSpec = spec.startsWith('#') ? spec.replace(/\?.*$/, '') : spec.replace(/[?#].*$/, '');
    let result;

    if (!cleanSpec) {
      result = { path: null, external: false, builtin: false };
    } else if (isBuiltinSpec(cleanSpec)) {
      result = { path: null, external: true, builtin: true };
    } else if (this.isExternal(cleanSpec)) {
      result = { path: null, external: true, builtin: false };
    } else if (isRelativeSpec(cleanSpec)) {
      const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
      const base = this.fileMap
        ? normalizeVirtualPath(path.posix.join(fromDir, cleanSpec))
        : path.resolve(fromDir, cleanSpec);
      const found = this.probePath(base);
      result = { path: found, external: false, builtin: false };
    } else if (cleanSpec.startsWith('#')) {
      const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
      const found = this.resolvePackageImports(fromDir, cleanSpec, conditionSet);
      result = { path: found, external: false, builtin: false };
    } else {
      const fromTsconfig = this.resolveTsconfigSpec(cleanSpec);
      if (fromTsconfig) {
        result = { path: fromTsconfig, external: false, builtin: false };
      } else if (this.resolveNodeModules) {
        const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
        const found = this.resolveNodeModule(fromDir, cleanSpec, conditionSet);
        result = found
          ? { path: found, external: false, builtin: false }
          : { path: null, external: true, builtin: false };
      } else {
        result = { path: null, external: true, builtin: false };
      }
    }

    this.resolveCache.set(key, result);
    return result;
  }
}

function createResolver(options) {
  return new FastModuleResolver(options);
}

module.exports = {
  FastModuleResolver,
  createResolver,
  loadTsconfig,
  parseJsonc,
  toPosix,
  normalizeVirtualPath,
  isRelativeSpec,
  isBuiltinSpec,
};
