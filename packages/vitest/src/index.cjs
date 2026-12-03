'use strict';

function loadTransformEngine() {
  try {
    return require('@pulsec/vite/transform');
  } catch {
    return require('../../vite/src/transform.cjs');
  }
}

const { createPulsecTransform, hasCustomTsconfigJsxImportSource } = loadTransformEngine();

const TS_JSX_ESBUILD_EXCLUDE = /\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;
const TS_ONLY_ESBUILD_EXCLUDE = /\.(?:[cm]?ts)(?:\?|$)/i;

function detectCustomJsxSource(config) {
  const custom = (config && config.oxc && config.oxc.jsx && config.oxc.jsx.importSource)
    || (config && config.esbuild && config.esbuild.jsxImportSource);
  if (custom && custom !== 'react') return true;
  if (hasCustomTsconfigJsxImportSource(config && config.root)) return true;
  return false;
}

/**
 * Vitest-optimized plugin powered by pulsec.
 *
 * Optimizations specific to Vitest:
 * - Forces `target: 'esnext'` and `module: 'preserve'` to skip browser downleveling.
 * - Skips plain `.js`/`.mjs`/`.cjs` files (`skipPlainJs: true`) so Node executes them directly.
 * - Excludes transformed TS/TSX/JSX files from esbuild to prevent double transpilation.
 * - Keeps `sourceMap: true` by default for accurate test failure stack traces with a larger LRU cache (1024).
 */
function pulsecVitest(options = {}) {
  const resolvedOptions = {
    mode: options.mode || 'transform',
    target: options.target || 'esnext',
    module: options.module || 'preserve',
    jsx: options.jsx,
    sourceMap: options.sourceMap !== undefined ? options.sourceMap : true,
    skipPlainJs: options.skipPlainJs !== undefined ? options.skipPlainJs : true,
    includeNodeModules: Boolean(options.includeNodeModules),
    include: options.include,
    exclude: options.exclude,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
    maxCacheSize: options.maxCacheSize !== undefined ? options.maxCacheSize : 1024,
  };

  const engine = createPulsecTransform(resolvedOptions);
  const disableEsbuild = options.disableEsbuild;

  const plugin = {
    name: 'pulsec:vitest',
    enforce: 'pre',

    config(userConfig) {
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }
      if (disableEsbuild === false) return undefined;
      if (disableEsbuild === true) return { esbuild: false };
      if (options.exclude || options.include) return undefined;
      return {
        esbuild: {
          exclude: delegateJsx ? TS_ONLY_ESBUILD_EXCLUDE : TS_JSX_ESBUILD_EXCLUDE,
        },
      };
    },

    configResolved(config) {
      if (options.jsx === undefined && detectCustomJsxSource(config)) {
        engine.setDelegateJsx(true);
      }
    },

    transform(code, id) {
      try {
        return engine.transform(code, id);
      } catch (err) {
        if (this && typeof this.error === 'function') {
          this.error({
            message: err instanceof Error ? err.message : String(err),
            id: err && err.id ? err.id : id,
            loc: err && err.loc ? err.loc : undefined,
          });
          return null;
        }
        throw err;
      }
    },
  };

  Object.defineProperty(plugin, '__pulsecStats', {
    value: engine.stats,
    enumerable: false,
  });
  Object.defineProperty(plugin, '__pulsecClearCache', {
    value: engine.clearCache,
    enumerable: false,
  });

  return plugin;
}

module.exports = pulsecVitest;
module.exports.default = pulsecVitest;
module.exports.pulsecVitest = pulsecVitest;
