'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');

const BUILTIN_SET = new Set(builtinModules);
const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.d.mts', '.d.cts', '.json'];
const INDEX_BASES = DEFAULT_EXTENSIONS.map(ext => `index${ext}`);

const TS_EXT_REMAP = new Map([
  ['.js', ['.ts', '.tsx', '.d.ts', '.js']],
  ['.jsx', ['.tsx', '.jsx']],
  ['.mjs', ['.mts', '.d.mts', '.mjs']],
  ['.cjs', ['.cts', '.d.cts', '.cjs']],
]);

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

function resolveExportCondition(target, conditions) {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      const r = resolveExportCondition(target[i], conditions);
      if (r) return r;
    }
    return null;
  }
  if (target && typeof target === 'object') {
    for (let i = 0; i < conditions.length; i++) {
      const cond = conditions[i];
      if (Object.prototype.hasOwnProperty.call(target, cond)) {
        const r = resolveExportCondition(target[cond], conditions);
        if (r) return r;
      }
    }
  }
  return null;
}

function matchPackageExports(exportsField, subpath, conditions) {
  if (!exportsField) return null;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? resolveExportCondition(exportsField, conditions) : null;
  }
  if (typeof exportsField === 'object') {
    const keys = Object.keys(exportsField);
    const hasSubpaths = keys.some(k => k.startsWith('.') || k.startsWith('#'));
    if (!hasSubpaths) {
      return subpath === '.' ? resolveExportCondition(exportsField, conditions) : null;
    }
    if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
      return resolveExportCondition(exportsField[subpath], conditions);
    }
    // Wildcard pattern match (`./*`)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const star = key.indexOf('*');
      if (star < 0) continue;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        const resolved = resolveExportCondition(exportsField[key], conditions);
        if (resolved) return resolved.replace(/\*/g, matched);
      }
    }
  }
  return null;
}

/**
 * Directory-cached ultra-fast module resolver.
 * Minimizes filesystem syscalls to 1 readdir per directory + O(1) Set lookups.
 */
class FastModuleResolver {
  constructor(options = {}) {
    this.fileMap = options.fileMap || null;
    this.extensions = options.extensions || DEFAULT_EXTENSIONS;
    this.indexBases = this.extensions.map(ext => `index${ext}`);
    this.conditions = options.conditions || ['import', 'module', 'node', 'default', 'require'];
    this.resolveNodeModules = options.resolveNodeModules === true;
    this.isExternal = compileExternalMatcher(options.external);

    if (typeof options.tsconfig === 'string') {
      this.tsconfig = loadTsconfig(options.tsconfig);
    } else if (options.tsconfig && typeof options.tsconfig === 'object') {
      this.tsconfig = options.tsconfig;
    } else {
      this.tsconfig = null;
    }

    this.dirCache = new Map();
    this.pkgCache = new Map();
    this.resolveCache = new Map();
    this.compiledPaths = this._compileTsconfigPaths();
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
    this.dirCache.delete(dirPath);
    this.resolveCache.clear();
  }

  clearCache() {
    this.dirCache.clear();
    this.pkgCache.clear();
    this.resolveCache.clear();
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
      const prefix = `${normalizeVirtualPath(candidate)}/`;
      for (const k of Object.keys(this.fileMap)) {
        if (k.startsWith(prefix)) return true;
      }
      return false;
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
      } else if (this.fileExists(pkgJsonPath)) {
        data = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      }
    } catch {
      data = null;
    }
    this.pkgCache.set(pkgJsonPath, data);
    return data;
  }

  probePath(basePath) {
    // 1. Exact file or TS ESM extension remap (.js -> .ts/.tsx/.d.ts)
    const ext = path.extname(basePath).toLowerCase();
    const remaps = TS_EXT_REMAP.get(ext);
    if (remaps) {
      const stem = basePath.slice(0, -ext.length);
      for (let i = 0; i < remaps.length; i++) {
        const cand = stem + remaps[i];
        if (this.fileExists(cand)) return this.fileMap ? normalizeVirtualPath(cand) : toPosix(cand);
      }
    } else if (this.fileExists(basePath)) {
      return this.fileMap ? normalizeVirtualPath(basePath) : toPosix(basePath);
    }

    // 2. Append extensions
    for (let i = 0; i < this.extensions.length; i++) {
      const cand = basePath + this.extensions[i];
      if (this.fileExists(cand)) return this.fileMap ? normalizeVirtualPath(cand) : toPosix(cand);
    }

    // 3. Directory index
    if (this.dirExists(basePath)) {
      for (let i = 0; i < this.indexBases.length; i++) {
        const cand = this.fileMap
          ? path.posix.join(basePath, this.indexBases[i])
          : path.join(basePath, this.indexBases[i]);
        if (this.fileExists(cand)) return this.fileMap ? normalizeVirtualPath(cand) : toPosix(cand);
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

  resolvePackageImports(fromDir, spec) {
    let cur = fromDir;
    for (let depth = 0; depth < 32; depth++) {
      const pkgPath = this.fileMap
        ? path.posix.join(cur, 'package.json')
        : path.join(cur, 'package.json');
      const pkg = this.readPackageJson(pkgPath);
      if (pkg && pkg.imports) {
        const target = matchPackageExports(pkg.imports, spec, this.conditions);
        if (target) {
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(cur, target))
            : path.resolve(cur, target);
          const found = this.probePath(cand);
          if (found) return found;
        }
        return null;
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  resolveNodeModule(fromDir, spec) {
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
        if (pkgJson && pkgJson.exports) {
          const target = matchPackageExports(pkgJson.exports, subpath, this.conditions);
          if (target) {
            const cand = this.fileMap
              ? normalizeVirtualPath(path.posix.join(pkgDir, target))
              : path.resolve(pkgDir, target);
            const found = this.probePath(cand);
            if (found) return found;
          }
        }
        if (subpath === '.' && pkgJson) {
          const entryField = pkgJson.module || pkgJson.main || 'index.js';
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

  resolve(fromFile, spec) {
    const key = `${fromFile}\0${spec}`;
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
      const found = this.resolvePackageImports(fromDir, cleanSpec);
      result = { path: found, external: false, builtin: false };
    } else {
      const fromTsconfig = this.resolveTsconfigSpec(cleanSpec);
      if (fromTsconfig) {
        result = { path: fromTsconfig, external: false, builtin: false };
      } else if (this.resolveNodeModules) {
        const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
        const found = this.resolveNodeModule(fromDir, cleanSpec);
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
