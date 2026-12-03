'use strict';

const fs = require('node:fs');
const moduleApi = require('node:module');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

let pulsecDir = null;
function loadPulsec() {
  try {
    const resolved = require.resolve('pulsec');
    pulsecDir = path.dirname(resolved);
    return require(resolved);
  } catch {
    const resolved = require.resolve('../../../src/compiler.cjs');
    pulsecDir = path.dirname(resolved);
    return require(resolved);
  }
}

const { compile } = loadPulsec();
const selfDir = __dirname;

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.jsx'];
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.jsx'];

function isInternalLoaderOrCompilerPath(filePath) {
  if (filePath.startsWith(selfDir + path.sep)) return true;
  if (pulsecDir && filePath.startsWith(pulsecDir + path.sep)) return true;
  return false;
}

function isRelativeOrAbsPath(spec) {
  return spec.startsWith('./')
    || spec.startsWith('../')
    || spec === '.'
    || spec === '..'
    || spec.startsWith('/')
    || spec.startsWith('file:');
}

function splitUrlSuffix(spec) {
  const qIdx = spec.indexOf('?');
  const hIdx = spec.indexOf('#');
  let cut = -1;
  if (qIdx >= 0 && hIdx >= 0) cut = Math.min(qIdx, hIdx);
  else if (qIdx >= 0) cut = qIdx;
  else if (hIdx >= 0) cut = hIdx;
  if (cut < 0) return { base: spec, suffix: '' };
  return { base: spec.slice(0, cut), suffix: spec.slice(cut) };
}

function isInNodeModules(filePath) {
  return filePath.includes('/node_modules/') || filePath.includes('\\node_modules\\');
}

function getTransformableExt(filePath, includeJs) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return null;
  if (lower.endsWith('.ts')) return '.ts';
  if (lower.endsWith('.tsx')) return '.tsx';
  if (lower.endsWith('.mts')) return '.mts';
  if (lower.endsWith('.cts')) return '.cts';
  if (lower.endsWith('.jsx')) return '.jsx';
  if (includeJs) {
    if (lower.endsWith('.js')) return '.js';
    if (lower.endsWith('.mjs')) return '.mjs';
    if (lower.endsWith('.cjs')) return '.cjs';
  }
  return null;
}

function hasFileDirect(candidatePath) {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function resolveCandidateUncached(basePath) {
  if (/\.mjs$/i.test(basePath)) {
    const mts = basePath.replace(/\.mjs$/i, '.mts');
    if (hasFileDirect(mts)) return mts;
  } else if (/\.cjs$/i.test(basePath)) {
    const cts = basePath.replace(/\.cjs$/i, '.cts');
    if (hasFileDirect(cts)) return cts;
  } else if (/\.jsx$/i.test(basePath)) {
    const tsx = basePath.replace(/\.jsx$/i, '.tsx');
    if (hasFileDirect(tsx)) return tsx;
  } else if (/\.js$/i.test(basePath)) {
    const ts = basePath.replace(/\.js$/i, '.ts');
    if (hasFileDirect(ts)) return ts;
    const tsx = basePath.replace(/\.js$/i, '.tsx');
    if (hasFileDirect(tsx)) return tsx;
  }

  if (hasFileDirect(basePath)) return basePath;
  for (let i = 0; i < TS_EXTENSIONS.length; i++) {
    const c = basePath + TS_EXTENSIONS[i];
    if (hasFileDirect(c)) return c;
  }

  try {
    if (fs.statSync(basePath).isDirectory()) {
      for (let i = 0; i < INDEX_FILES.length; i++) {
        const full = path.join(basePath, INDEX_FILES[i]);
        if (hasFileDirect(full)) return full;
      }
    }
  } catch {
    // not a directory
  }
  return null;
}

function getPackageTypeUncached(filePath) {
  let cur = path.dirname(filePath);
  while (true) {
    const pkgPath = path.join(cur, 'package.json');
    if (hasFileDirect(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg && typeof pkg === 'object') {
          if (pkg.type === 'module') return 'module';
          if (pkg.type === 'commonjs') return 'commonjs';
        }
      } catch {
        // ignore malformed package.json
      }
      // Nearest package.json establishes the package boundary; do not walk past it.
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Scope-aware ESM syntax detector run on emitted JavaScript (types already stripped).
 * Detects static `import`/`export`, `import.meta`, and top-level `await` (outside functions).
 */
function detectEsmSyntaxInJs(code) {
  const len = code.length;
  let i = 0;
  let braceDepth = 0;
  let prevNonWs = '';
  let pendingFnBody = false;
  const fnBraceDepths = [];

  const isIdStart = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isIdPart = c => isIdStart(c) || (c >= 48 && c <= 57);
  const skipWs = pos => {
    while (pos < len) {
      const ch = code[pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { pos++; continue; }
      if (ch === '/' && code[pos + 1] === '/') {
        pos += 2;
        while (pos < len && code[pos] !== '\n' && code[pos] !== '\r') pos++;
        continue;
      }
      if (ch === '/' && code[pos + 1] === '*') {
        const end = code.indexOf('*/', pos + 2);
        pos = end < 0 ? len : end + 2;
        continue;
      }
      break;
    }
    return pos;
  };
  const canStartRegex = ch => (
    ch === '' || ch === '(' || ch === '[' || ch === '{' || ch === ',' || ch === ';'
    || ch === ':' || ch === '=' || ch === '!' || ch === '&' || ch === '|' || ch === '?'
    || ch === '+' || ch === '-' || ch === '*' || ch === '%' || ch === '^' || ch === '~'
    || ch === '<' || ch === '>' || ch === '\n'
  );

  while (i < len) {
    const c = code[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\n') { prevNonWs = '\n'; i++; continue; }
    if (c === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (c === '/' && canStartRegex(prevNonWs)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && code[j] !== '\n' && code[j] !== '\r') {
        const rc = code[j];
        if (rc === '\\') { j += 2; continue; }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < len && isIdStart(code.charCodeAt(j))) j++;
        i = j;
        prevNonWs = 'r';
        continue;
      }
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < len && code[i] !== q) {
        if (code[i] === '\\') i += 2;
        else i++;
      }
      if (i < len) i++;
      prevNonWs = '"';
      continue;
    }
    if (c === '`') {
      i++;
      while (i < len && code[i] !== '`') {
        if (code[i] === '\\') i += 2;
        else i++;
      }
      if (i < len) i++;
      prevNonWs = '`';
      continue;
    }
    if (c === '=' && code[i + 1] === '>') {
      pendingFnBody = true;
      prevNonWs = '>';
      i += 2;
      continue;
    }
    if (c === '{') {
      braceDepth++;
      if (pendingFnBody) {
        fnBraceDepths.push(braceDepth);
        pendingFnBody = false;
      }
      prevNonWs = '{';
      i++;
      continue;
    }
    if (c === '}') {
      if (fnBraceDepths.length > 0 && fnBraceDepths[fnBraceDepths.length - 1] === braceDepth) {
        fnBraceDepths.pop();
      }
      if (braceDepth > 0) braceDepth--;
      prevNonWs = '}';
      i++;
      continue;
    }

    const cc = code.charCodeAt(i);
    if (isIdStart(cc)) {
      const isMember = prevNonWs === '.';
      const start = i;
      i++;
      while (i < len && isIdPart(code.charCodeAt(i))) i++;
      const word = code.slice(start, i);
      prevNonWs = word === 'return' || word === 'case' || word === 'throw' || word === 'typeof' || word === 'in' || word === 'of'
        ? '='
        : 'a';
      if (isMember) continue;

      if (word === 'function') {
        pendingFnBody = true;
        continue;
      }
      if (word === 'import') {
        const next = skipWs(i);
        // `import.meta` is always ESM; `import(...)` dynamic import is valid in CJS too.
        if (code[next] === '.') {
          const afterDot = skipWs(next + 1);
          if (code.startsWith('meta', afterDot) && !isIdPart(code.charCodeAt(afterDot + 4))) {
            return true;
          }
        } else if (code[next] !== '(' && braceDepth === 0) {
          return true;
        }
        continue;
      }
      if (word === 'export' && braceDepth === 0) {
        return true;
      }
      if (word === 'await' && fnBraceDepths.length === 0) {
        return true;
      }
      continue;
    }

    if (c === ';') pendingFnBody = false;
    prevNonWs = c;
    i++;
  }
  return false;
}

/**
 * Per-directory cached resolver + package.json `"type"` lookup with bounded LRU transform cache.
 */
class LoaderFsCache {
  constructor(options = {}) {
    this.maxTransformEntries = options.maxCacheSize ?? 1024;
    this.dirCache = new Map();
    this.pkgTypeCache = new Map();
    this.transformCache = new Map();
    this.stats = { hits: 0, misses: 0 };
  }

  getDir(dirPath, forceRefresh = false) {
    let entry = this.dirCache.get(dirPath);
    if (entry !== undefined && !forceRefresh) return entry;
    try {
      const st = fs.statSync(dirPath);
      if (entry && entry.mtimeMs === st.mtimeMs) return entry;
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
      entry = { files, dirs, mtimeMs: st.mtimeMs };
    } catch {
      entry = null;
    }
    this.dirCache.set(dirPath, entry);
    return entry;
  }

  hasFile(candidatePath, allowRefresh = true) {
    const dir = path.dirname(candidatePath);
    const base = path.basename(candidatePath);
    let entry = this.getDir(dir, false);
    if (entry && entry.files.has(base)) {
      // Verify file still exists on disk if directory mtime changed since caching.
      if (allowRefresh) {
        try {
          const st = fs.statSync(dir);
          if (st.mtimeMs !== entry.mtimeMs) {
            entry = this.getDir(dir, true);
            if (!entry || !entry.files.has(base)) return false;
          }
        } catch {
          this.dirCache.set(dir, null);
          return false;
        }
      }
      if (entry.dirs.has(base)) return hasFileDirect(candidatePath);
      return true;
    }
    if (!allowRefresh) return false;
    entry = this.getDir(dir, true);
    if (!entry || !entry.files.has(base)) return false;
    if (entry.dirs.has(base)) return hasFileDirect(candidatePath);
    return true;
  }

  resolveCandidate(basePath) {
    if (/\.mjs$/i.test(basePath)) {
      const mts = basePath.replace(/\.mjs$/i, '.mts');
      if (this.hasFile(mts)) return mts;
    } else if (/\.cjs$/i.test(basePath)) {
      const cts = basePath.replace(/\.cjs$/i, '.cts');
      if (this.hasFile(cts)) return cts;
    } else if (/\.jsx$/i.test(basePath)) {
      const tsx = basePath.replace(/\.jsx$/i, '.tsx');
      if (this.hasFile(tsx)) return tsx;
    } else if (/\.js$/i.test(basePath)) {
      const ts = basePath.replace(/\.js$/i, '.ts');
      if (this.hasFile(ts)) return ts;
      const tsx = basePath.replace(/\.js$/i, '.tsx');
      if (this.hasFile(tsx)) return tsx;
    }

    if (this.hasFile(basePath)) return basePath;
    for (let i = 0; i < TS_EXTENSIONS.length; i++) {
      const c = basePath + TS_EXTENSIONS[i];
      if (this.hasFile(c)) return c;
    }

    const parent = path.dirname(basePath);
    const base = path.basename(basePath);
    let parentEntry = this.getDir(parent, false);
    if (!parentEntry || !parentEntry.dirs.has(base)) {
      parentEntry = this.getDir(parent, true);
    }
    if (parentEntry && parentEntry.dirs.has(base)) {
      let subEntry = this.getDir(basePath, false);
      const findInSub = se => {
        if (!se) return null;
        for (let i = 0; i < INDEX_FILES.length; i++) {
          if (se.files.has(INDEX_FILES[i])) {
            const full = path.join(basePath, INDEX_FILES[i]);
            if (this.hasFile(full)) return full;
          }
        }
        return null;
      };
      const firstHit = findInSub(subEntry);
      if (firstHit) return firstHit;
      // Refresh subdirectory itself in case files were added to an existing empty directory.
      subEntry = this.getDir(basePath, true);
      const refreshedHit = findInSub(subEntry);
      if (refreshedHit) return refreshedHit;
    }
    return null;
  }

  getPackageType(filePath) {
    const startDir = path.dirname(filePath);
    const cached = this.pkgTypeCache.get(startDir);
    if (cached !== undefined) return cached;

    const visited = [];
    let cur = startDir;
    let found = null;
    while (true) {
      const existing = this.pkgTypeCache.get(cur);
      if (existing !== undefined) {
        found = existing;
        break;
      }
      visited.push(cur);
      const entry = this.getDir(cur);
      if (entry && entry.files.has('package.json')) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(cur, 'package.json'), 'utf8'));
          if (pkg && typeof pkg === 'object') {
            if (pkg.type === 'module') found = 'module';
            else if (pkg.type === 'commonjs') found = 'commonjs';
          }
        } catch {
          // ignore malformed package.json
        }
        // Nearest package.json establishes the package boundary.
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    for (let i = 0; i < visited.length; i++) {
      this.pkgTypeCache.set(visited[i], found);
    }
    return found;
  }

  setTransform(key, entry) {
    if (this.maxTransformEntries <= 0) return;
    if (this.transformCache.has(key)) {
      this.transformCache.delete(key);
    } else if (this.transformCache.size >= this.maxTransformEntries) {
      const oldest = this.transformCache.keys().next().value;
      if (oldest !== undefined) this.transformCache.delete(oldest);
    }
    this.transformCache.set(key, entry);
  }

  clear() {
    this.dirCache.clear();
    this.pkgTypeCache.clear();
    this.transformCache.clear();
    this.stats.hits = 0;
    this.stats.misses = 0;
  }
}

function formatDiagnosticsError(filePath, diagnostics) {
  const details = diagnostics
    .map(d => `${d.code || 'COMPILE_ERROR'}: ${d.message}${d.start !== undefined ? ` [${d.start}..${d.end}]` : ''}`)
    .join('\n');
  const err = new SyntaxError(`@pulsec/node failed to compile "${filePath}":\n${details}`);
  err.diagnostics = diagnostics;
  return err;
}

function appendInlineSourceMap(code, sourceMap) {
  if (!sourceMap) return code;
  const b64 = Buffer.from(JSON.stringify(sourceMap), 'utf8').toString('base64');
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${b64}\n`;
}

function cloneResult(res) {
  const sm = res.sourceMap && typeof res.sourceMap === 'object'
    ? {
        ...res.sourceMap,
        ...(Array.isArray(res.sourceMap.sources) ? { sources: res.sourceMap.sources.slice() } : null),
        ...(Array.isArray(res.sourceMap.sourcesContent) ? { sourcesContent: res.sourceMap.sourcesContent.slice() } : null),
        ...(Array.isArray(res.sourceMap.names) ? { names: res.sourceMap.names.slice() } : null),
      }
    : res.sourceMap;
  return {
    code: res.code,
    format: res.format,
    backend: res.backend,
    sourceMap: sm,
  };
}

/**
 * Synchronously compiles a file on disk using pulsec's native V8 addon.
 */
function transformFile(filePath, options = {}, cache = null) {
  const absPath = path.resolve(filePath);
  const ext = getTransformableExt(absPath, Boolean(options.includeJs));
  if (!ext) return null;

  const st = fs.statSync(absPath);
  const mode = options.mode || 'transform';
  const jsx = options.jsx;
  const target = options.target || 'esnext';
  const emitMap = Boolean(options.sourceMap);
  const experimentalDecorators = options.experimentalDecorators;
  const emitDecoratorMetadata = options.emitDecoratorMetadata;

  let format = options.format || null;
  if (!format) {
    if (ext === '.mts' || ext === '.mjs') format = 'module';
    else if (ext === '.cts' || ext === '.cjs') format = 'commonjs';
    else format = cache ? cache.getPackageType(absPath) : getPackageTypeUncached(absPath);
  }

  const cacheKey = cache
    ? `${absPath}\0${format || 'auto'}\0${mode}\0${jsx || ''}\0${target}\0${emitMap ? 1 : 0}\0${experimentalDecorators ? 1 : 0}\0${emitDecoratorMetadata ? 1 : 0}`
    : null;

  if (cache && cacheKey) {
    const hit = cache.transformCache.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      cache.transformCache.delete(cacheKey);
      cache.transformCache.set(cacheKey, hit);
      cache.stats.hits++;
      return cloneResult(hit.result);
    }
    cache.stats.misses++;
  }

  const raw = fs.readFileSync(absPath);
  const buildOpts = modFormat => (mode === 'strip'
    ? {
        file: absPath,
        mode: 'strip',
        target: 'esnext',
        module: 'preserve',
      }
    : {
        file: absPath,
        mode,
        target,
        module: modFormat,
        ...(jsx !== undefined ? { jsx } : null),
        ...(emitMap ? { sourceMap: true } : null),
        ...(experimentalDecorators ? { experimentalDecorators: true } : null),
        ...(emitDecoratorMetadata ? { emitDecoratorMetadata: true } : null),
      });

  let compileResult;
  if (!format) {
    // Package boundary has no explicit "type": compile once with module:'preserve' and
    // inspect the emitted JS with scope-aware ESM syntax detection.
    const preserved = compile(raw, buildOpts('preserve'));
    if (preserved.code === null) {
      throw formatDiagnosticsError(absPath, preserved.diagnostics || []);
    }
    if (detectEsmSyntaxInJs(preserved.code)) {
      format = 'module';
      compileResult = preserved;
    } else {
      format = 'commonjs';
      compileResult = mode === 'strip' ? preserved : compile(raw, buildOpts('cjs'));
    }
  } else {
    compileResult = compile(raw, buildOpts(format === 'commonjs' ? 'cjs' : 'esm'));
  }

  if (compileResult.code === null) {
    throw formatDiagnosticsError(absPath, compileResult.diagnostics || []);
  }

  const finalCode = emitMap
    ? appendInlineSourceMap(compileResult.code, compileResult.sourceMap)
    : compileResult.code;

  const result = {
    code: finalCode,
    format,
    backend: compileResult.backend,
    sourceMap: compileResult.sourceMap,
  };

  if (cache && cacheKey) {
    cache.setTransform(cacheKey, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      result,
    });
  }
  return cloneResult(result);
}

function hasPreserveSymlinksFlag() {
  if (process.execArgv.includes('--preserve-symlinks')) return true;
  const nodeOpts = process.env.NODE_OPTIONS || '';
  return /(?:^|\s)--preserve-symlinks(?=\s|$)/.test(nodeOpts);
}

/**
 * Creates synchronous Node.js `module.registerHooks` callbacks backed by pulsec.
 */
function createHooks(options = {}) {
  const cache = options.cache === false ? null : (options.cache || new LoaderFsCache(options));
  const includeNodeModules = Boolean(options.includeNodeModules);
  const includeJs = Boolean(options.includeJs);

  function resolve(specifier, context, nextResolve) {
    if (isRelativeOrAbsPath(specifier)) {
      const { base: cleanSpec, suffix } = splitUrlSuffix(specifier);
      let candidateBase = null;
      if (cleanSpec.startsWith('file:')) {
        try {
          candidateBase = fileURLToPath(cleanSpec);
        } catch {
          candidateBase = null;
        }
      } else if (path.isAbsolute(cleanSpec)) {
        candidateBase = cleanSpec;
      } else if (context && context.parentURL && context.parentURL.startsWith('file:')) {
        const { base: cleanParent } = splitUrlSuffix(context.parentURL);
        const parentPath = fileURLToPath(cleanParent);
        if (!includeNodeModules && isInNodeModules(parentPath)) {
          return nextResolve(specifier, context);
        }
        candidateBase = path.resolve(path.dirname(parentPath), cleanSpec);
      }

      if (
        candidateBase
        && !isInternalLoaderOrCompilerPath(candidateBase)
        && (includeNodeModules || !isInNodeModules(candidateBase))
      ) {
        const resolved = cache
          ? cache.resolveCandidate(candidateBase)
          : resolveCandidateUncached(candidateBase);
        if (resolved && !isInternalLoaderOrCompilerPath(resolved)) {
          const ext = getTransformableExt(resolved, includeJs);
          if (ext) {
            let finalPath = resolved;
            if (!hasPreserveSymlinksFlag()) {
              try {
                finalPath = fs.realpathSync(resolved);
              } catch {
                // fall back to resolved path
              }
            }
            return {
              url: `${pathToFileURL(finalPath).href}${suffix}`,
              shortCircuit: true,
            };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  }

  function load(url, context, nextLoad) {
    if (!url.startsWith('file:')) {
      return nextLoad(url, context);
    }
    if (context && context.importAttributes && Object.keys(context.importAttributes).length > 0) {
      return nextLoad(url, context);
    }
    const { base: cleanUrl } = splitUrlSuffix(url);
    const filePath = fileURLToPath(cleanUrl);
    if (isInternalLoaderOrCompilerPath(filePath)) {
      return nextLoad(url, context);
    }
    if (!includeNodeModules && isInNodeModules(filePath)) {
      return nextLoad(url, context);
    }
    const ext = getTransformableExt(filePath, includeJs);
    if (!ext) {
      return nextLoad(url, context);
    }

    const transformed = transformFile(filePath, options, cache);
    return {
      format: transformed.format,
      source: transformed.code,
      shortCircuit: true,
    };
  }

  return { resolve, load, cache };
}

const activeRegistrations = [];

/**
 * Registers pulsec's synchronous module hooks with Node.js (`module.registerHooks`).
 */
function register(options = {}) {
  if (typeof moduleApi.registerHooks !== 'function') {
    throw new Error('@pulsec/node requires Node.js with module.registerHooks support (^22.18.0 || >=24.11.0)');
  }
  const { resolve, load, cache } = createHooks(options);
  const handle = moduleApi.registerHooks({ resolve, load });
  let deregistered = false;
  const registration = {
    unregister() {
      if (deregistered) return;
      deregistered = true;
      if (handle && typeof handle.deregister === 'function') {
        handle.deregister();
      }
      const idx = activeRegistrations.lastIndexOf(registration);
      if (idx >= 0) activeRegistrations.splice(idx, 1);
    },
    clearCache() {
      if (cache) cache.clear();
    },
    cache,
    hooks: { resolve, load },
  };
  activeRegistrations.push(registration);
  return registration;
}

function unregister() {
  const latest = activeRegistrations[activeRegistrations.length - 1];
  if (latest) {
    latest.unregister();
  }
}

module.exports = {
  register,
  unregister,
  createHooks,
  transformFile,
  LoaderFsCache,
};
