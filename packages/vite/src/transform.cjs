'use strict';

function loadPulsec() {
  try {
    return require('pulsec');
  } catch {
    return require('../../../src/compiler.cjs');
  }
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
  const lower = cleanId.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return false;
  if (
    lower.endsWith('.ts')
    || lower.endsWith('.tsx')
    || lower.endsWith('.mts')
    || lower.endsWith('.cts')
    || lower.endsWith('.jsx')
  ) {
    return true;
  }
  if (!skipPlainJs) {
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
      return true;
    }
  }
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
  const compileBase = {
    mode: options.mode || 'transform',
    target: options.target || 'esnext',
    module: options.module || 'preserve',
    jsx: options.jsx,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
  };

  function setSourceMap(enabled) {
    if (options.sourceMap === undefined) {
      sourceMapEnabled = Boolean(enabled);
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

    if (!includeNodeModules && (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\'))) {
      return null;
    }
    if (excludeFilter && excludeFilter(cleanId)) return null;
    if (includeFilter) {
      return includeFilter(cleanId) ? cleanId : null;
    }
    return isTransformablePath(cleanId, skipPlainJs) ? cleanId : null;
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
        // Refresh LRU order and return a shallow copy to isolate caller mutations.
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
        stats.hits++;
        return { code: entry.output.code, map: entry.output.map };
      }
      stats.misses++;
    }

    // Preserve undefined for unset optional flags so pulsec hits its fastest native V8 path.
    const compileOpts = compileBase.mode === 'strip'
      ? {
          file: cleanId,
          mode: 'strip',
          target: 'esnext',
          module: 'preserve',
        }
      : {
          file: cleanId,
          mode: compileBase.mode,
          target: compileBase.target,
          module: compileBase.module,
          ...(compileBase.jsx !== undefined ? { jsx: compileBase.jsx } : null),
          ...(useMap ? { sourceMap: true } : null),
          ...(compileBase.experimentalDecorators ? { experimentalDecorators: true } : null),
          ...(compileBase.emitDecoratorMetadata ? { emitDecoratorMetadata: true } : null),
        };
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
      if (cache.size >= maxCacheSize) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(cacheKey, { code, output });
    }

    return { code: output.code, map: output.map };
  }

  return {
    transform,
    shouldTransform,
    setSourceMap,
    stats,
    clearCache() {
      if (cache) cache.clear();
      stats.hits = 0;
      stats.misses = 0;
      stats.skipped = 0;
    },
  };
}

module.exports = {
  createPulsecTransform,
  isTransformablePath,
  hasSkipQuery,
  offsetToLineColumn,
};
