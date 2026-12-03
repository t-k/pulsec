'use strict';

const nodePath = require('node:path');
function loadPulsec() {
  if (!__dirname.includes(`${nodePath.sep}node_modules${nodePath.sep}`)) {
    try {
      return require('../../../src/compiler.cjs');
    } catch {
      // fall through to package resolution
    }
  }
  return require('pulsec');
}

const { compile } = loadPulsec();

const SKIP_QUERIES = ['raw', 'url', 'worker', 'sharedworker', 'inline', 'init', 'wasm'];

function hasSkipQuery(query) {
  if (!query) return false;
  const parts = query.split('&');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    const key = eq >= 0 ? parts[i].slice(0, eq) : parts[i];
    if (SKIP_QUERIES.includes(key)) return true;
  }
  return false;
}

function isTransformablePath(cleanId, skipPlainJs) {
  const len = cleanId.length;
  if (len < 3) return false;
  // Fast suffix check without allocating a lowercased string on every call.
  const c1 = cleanId.charCodeAt(len - 1) | 32;
  const c2 = cleanId.charCodeAt(len - 2) | 32;
  const c3 = cleanId.charCodeAt(len - 3) | 32;
  // .ts
  if (c1 === 115 && c2 === 116 && cleanId.charCodeAt(len - 3) === 46) {
    // Reject .d.ts
    if (len >= 5 && (cleanId.charCodeAt(len - 4) | 32) === 100 && cleanId.charCodeAt(len - 5) === 46) return false;
    return true;
  }
  if (len >= 4 && cleanId.charCodeAt(len - 4) === 46) {
    // .tsx / .jsx
    if (c1 === 120 && c2 === 115 && (c3 === 116 || c3 === 106)) return true;
    // .mts / .cts
    if (c1 === 115 && c2 === 116 && (c3 === 109 || c3 === 99)) {
      if (len >= 6 && (cleanId.charCodeAt(len - 5) | 32) === 100 && cleanId.charCodeAt(len - 6) === 46) return false;
      return true;
    }
    // .mjs / .cjs
    if (!skipPlainJs && c1 === 115 && c2 === 106 && (c3 === 109 || c3 === 99)) return true;
  }
  // .js
  if (!skipPlainJs && c1 === 115 && c2 === 106 && cleanId.charCodeAt(len - 3) === 46) return true;
  return false;
}

function offsetToLineColumn(source, offset) {
  if (typeof offset !== 'number' || offset < 0) return { line: 1, column: 0 };
  const limit = Math.min(offset, source.length);
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: limit - lastNewline - 1 };
}

function compileFilter(matcher) {
  if (!matcher) return null;
  if (typeof matcher === 'function') return matcher;
  const list = Array.isArray(matcher) ? matcher : [matcher];
  return id => {
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m instanceof RegExp) {
        if (m.global || m.sticky) m.lastIndex = 0;
        if (m.test(id)) return true;
      } else if (typeof m === 'string' && id.includes(m)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Creates a high-throughput, LRU-cached pulsec transform function shared by
 * `@pulsec/vite` and `@pulsec/vitest`.
 */
function createPulsecTransform(options = {}) {
  const skipPlainJs = options.skipPlainJs !== false;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const includeFilter = compileFilter(options.include);
  const excludeFilter = compileFilter(options.exclude);
  const maxCacheSize = options.maxCacheSize ?? 512;
  const cache = maxCacheSize > 0 ? new Map() : null;
  const stats = { hits: 0, misses: 0, skipped: 0 };

  let sourceMapEnabled = options.sourceMap ?? true;
  let delegateJsx = false;
  const compileBase = {
    mode: options.mode || 'transform',
    target: options.target || 'esnext',
    module: options.module || 'preserve',
    jsx: options.jsx,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
  };
  const isDefaultTransform =
    compileBase.mode === 'transform' &&
    compileBase.target === 'esnext' &&
    compileBase.module === 'preserve' &&
    compileBase.jsx === undefined &&
    !compileBase.experimentalDecorators &&
    !compileBase.emitDecoratorMetadata;
  const reusableMappedOpts = { file: '', sourceMap: true };
  const reusablePlainOpts = { file: '' };

  function setSourceMap(enabled) {
    if (options.sourceMap === undefined) {
      sourceMapEnabled = Boolean(enabled);
    }
  }

  function setDelegateJsx(enabled) {
    if (options.jsx === undefined) {
      delegateJsx = Boolean(enabled);
    }
  }

  function shouldTransform(id) {
    if (typeof id !== 'string' || id.length === 0 || id.charCodeAt(0) === 0) {
      return null;
    }
    const qIdx = id.indexOf('?');
    let cleanId = id;
    if (qIdx >= 0) {
      const query = id.slice(qIdx + 1);
      if (hasSkipQuery(query)) return null;
      cleanId = id.slice(0, qIdx);
    }

    if (!includeNodeModules && cleanId.includes('node_modules') && (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\'))) {
      return null;
    }
    if (!isTransformablePath(cleanId, skipPlainJs)) {
      return null;
    }
    if ((cleanId.charCodeAt(cleanId.length - 1) | 32) === 120) {
      if (delegateJsx) return null;
      if (options.jsx === undefined && hasCustomTsconfigJsxImportSourceForFile(cleanId)) {
        return null;
      }
    }
  if (excludeFilter && excludeFilter(cleanId)) return null;
  if (includeFilter && !includeFilter(cleanId)) return null;
  return cleanId;
  }

  function cloneOutput(out) {
    const map = out.map && typeof out.map === 'object'
      ? {
          ...out.map,
          ...(Array.isArray(out.map.sources) ? { sources: out.map.sources.slice() } : null),
          ...(Array.isArray(out.map.sourcesContent) ? { sourcesContent: out.map.sourcesContent.slice() } : null),
          ...(Array.isArray(out.map.names) ? { names: out.map.names.slice() } : null),
        }
      : out.map;
    return { code: out.code, map };
  }

  function transform(code, id) {
    const cleanId = shouldTransform(id);
    if (!cleanId) {
      stats.skipped++;
      return null;
    }

    const useMap = Boolean(sourceMapEnabled);
    const cacheKey = cache ? `${cleanId}\0${useMap ? 1 : 0}` : null;
    if (cache && cacheKey) {
      const entry = cache.get(cacheKey);
      if (entry && entry.code === code) {
        // Refresh LRU order and return an isolated copy.
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
        stats.hits++;
        return cloneOutput(entry.output);
      }
      stats.misses++;
    }

    // Preserve undefined for unset optional flags so pulsec hits its fastest native V8 path.
    let compileOpts;
    if (isDefaultTransform) {
      compileOpts = useMap ? reusableMappedOpts : reusablePlainOpts;
      compileOpts.file = cleanId;
    } else if (compileBase.mode === 'strip') {
      compileOpts = { file: cleanId, mode: 'strip', target: 'esnext', module: 'preserve' };
    } else {
      compileOpts = {
        file: cleanId,
        mode: compileBase.mode,
        target: compileBase.target,
        module: compileBase.module,
      };
      if (compileBase.jsx !== undefined) compileOpts.jsx = compileBase.jsx;
      if (useMap) compileOpts.sourceMap = true;
      if (compileBase.experimentalDecorators) compileOpts.experimentalDecorators = true;
      if (compileBase.emitDecoratorMetadata) compileOpts.emitDecoratorMetadata = true;
    }
    const res = compile(code, compileOpts);

    if (res.code === null) {
      const first = (res.diagnostics && res.diagnostics[0]) || { code: 'COMPILE_ERROR', message: 'Compilation failed', start: 0 };
      const loc = offsetToLineColumn(code, first.start);
      const err = new Error(`[pulsec] ${first.code}: ${first.message} (${cleanId}:${loc.line}:${loc.column})`);
      err.id = cleanId;
      err.loc = { file: cleanId, line: loc.line, column: loc.column };
      err.diagnostics = res.diagnostics;
      throw err;
    }

    const output = {
      code: res.code,
      map: useMap ? (res.sourceMap || { mappings: '' }) : { mappings: '' },
    };

    if (cache && cacheKey) {
      if (cache.has(cacheKey)) {
        cache.delete(cacheKey);
      } else if (cache.size >= maxCacheSize) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(cacheKey, { code, output });
      return cloneOutput(output);
    }

    return output;
  }

  return {
    transform,
    shouldTransform,
    setSourceMap,
    setDelegateJsx,
    stats,
    clearCache() {
      if (cache) cache.clear();
      stats.hits = 0;
      stats.misses = 0;
      stats.skipped = 0;
    },
  };
}

const fs = require('node:fs');
const path = require('node:path');

/**
 * Lightweight check for non-react `jsxImportSource` across `tsconfig.json` and its
 * `extends` chain without loading the TypeScript compiler.
 */
function resolveTsconfigExtends(fromDir, spec) {
  const isRelOrAbs = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || path.isAbsolute(spec);
  if (isRelOrAbs) {
    const candidate = path.resolve(fromDir, spec);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    if (!candidate.endsWith('.json') && fs.existsSync(`${candidate}.json`) && fs.statSync(`${candidate}.json`).isFile()) {
      return `${candidate}.json`;
    }
    const dirCfg = path.join(candidate, 'tsconfig.json');
    if (fs.existsSync(dirCfg) && fs.statSync(dirCfg).isFile()) return dirCfg;
    return null;
  }
  const pkgs = spec.endsWith('.json') ? [spec] : [spec, `${spec}.json`, `${spec}/tsconfig.json`];
  for (let i = 0; i < pkgs.length; i++) {
    try {
      return require.resolve(pkgs[i], { paths: [fromDir] });
    } catch {
      // try next
    }
  }
  return null;
}

function stripJsonc(input) {
  let out = '';
  const len = input.length;
  let i = 0;
  while (i < len) {
    const ch = input[i];
    if (ch === '"') {
      const start = i++;
      while (i < len && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else i++;
      }
      if (i < len) i++;
      out += input.slice(start, i);
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  const clen = out.length;
  i = 0;
  while (i < clen) {
    const ch = out[i];
    if (ch === '"') {
      const start = i++;
      while (i < clen && out[i] !== '"') {
        if (out[i] === '\\') i += 2;
        else i++;
      }
      if (i < clen) i++;
      cleaned += out.slice(start, i);
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < clen && (out[j] === ' ' || out[j] === '\t' || out[j] === '\n' || out[j] === '\r')) j++;
      if (out[j] === '}' || out[j] === ']') {
        i++;
        continue;
      }
    }
    cleaned += ch;
    i++;
  }
  return cleaned;
}

function readTsconfigJsxImportSource(configPath, seen) {
  try {
    const real = fs.realpathSync(configPath);
    if (seen.has(real)) return null;
    seen.add(real);
    const parsed = JSON.parse(stripJsonc(fs.readFileSync(real, 'utf8')));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.compilerOptions && typeof parsed.compilerOptions.jsxImportSource === 'string') {
      return parsed.compilerOptions.jsxImportSource;
    }
    if (parsed.extends) {
      const specs = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends];
      for (let i = specs.length - 1; i >= 0; i--) {
        if (typeof specs[i] !== 'string') continue;
        const nextPath = resolveTsconfigExtends(path.dirname(real), specs[i]);
        if (nextPath) {
          const inherited = readTsconfigJsxImportSource(nextPath, seen);
          if (inherited) return inherited;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

const dirJsxSourceCache = new Map();

function hasCustomTsconfigJsxImportSource(rootDir) {
  try {
    const tcPath = path.join(rootDir || process.cwd(), 'tsconfig.json');
    if (!fs.existsSync(tcPath)) return false;
    const src = readTsconfigJsxImportSource(tcPath, new Set());
    return Boolean(src && src !== 'react');
  } catch {
    return false;
  }
}

function hasCustomTsconfigJsxImportSourceForFile(filePath) {
  if (!path.isAbsolute(filePath)) return false;
  const startDir = path.dirname(filePath);
  const cached = dirJsxSourceCache.get(startDir);
  if (cached !== undefined) return cached;

  const visited = [];
  let cur = startDir;
  let custom = false;
  while (true) {
    const hit = dirJsxSourceCache.get(cur);
    if (hit !== undefined) {
      custom = hit;
      break;
    }
    visited.push(cur);
    const tcPath = path.join(cur, 'tsconfig.json');
    if (fs.existsSync(tcPath)) {
      const src = readTsconfigJsxImportSource(tcPath, new Set());
      custom = Boolean(src && src !== 'react');
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = 0; i < visited.length; i++) {
    dirJsxSourceCache.set(visited[i], custom);
  }
  return custom;
}

module.exports = {
  createPulsecTransform,
  isTransformablePath,
  hasSkipQuery,
  offsetToLineColumn,
  hasCustomTsconfigJsxImportSource,
};
