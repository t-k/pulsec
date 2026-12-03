'use strict';

function loadTransformEngine() {
  try {
    return require('@pulsec/vite/transform');
  } catch {
    return require('../../vite/src/transform.cjs');
  }
}

const { createPulsecTransform, hasCustomTsconfigJsxImportSource } = loadTransformEngine();

const TS_ONLY_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts)(?:\?|$)/i;
const TS_ONLY_ALL_EXCLUDE = /\.(?:[cm]?ts)(?:\?|$)/i;
const TS_JSX_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;
const TS_JSX_ALL_EXCLUDE = /\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;

function detectCustomJsxSource(config) {
  const custom = (config && config.oxc && config.oxc.jsx && config.oxc.jsx.importSource)
    || (config && config.esbuild && config.esbuild.jsxImportSource);
  if (custom && custom !== 'react') return true;
  if (hasCustomTsconfigJsxImportSource(config && config.root)) return true;
  return false;
}

/**
 * Vitest-optimized plugin powered by pulsec.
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
  const includeNodeModules = Boolean(options.includeNodeModules);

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
      const excludeJsx = options.jsx !== undefined && options.jsx !== 'preserve';
      const pattern = excludeJsx
        ? (includeNodeModules ? TS_JSX_ALL_EXCLUDE : TS_JSX_NON_NM_EXCLUDE)
        : (includeNodeModules ? TS_ONLY_ALL_EXCLUDE : TS_ONLY_NON_NM_EXCLUDE);
      return {
        esbuild: {
          exclude: pattern,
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
