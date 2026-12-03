'use strict';

const { createPulsecTransform, hasCustomTsconfigJsxImportSource } = require('./transform.cjs');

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
 * Vite plugin for ultra-fast TypeScript, TSX, and JSX transformation powered by pulsec.
 * Excludes transformed TS/TSX/JSX files from Vite's built-in esbuild transform to prevent
 * double transpilation while preserving Vite's build.target downleveling, minification,
 * and custom JSX runtimes (e.g. Preact).
 */
function pulsec(options = {}) {
  const engine = createPulsecTransform(options);
  const disableEsbuild = options.disableEsbuild;

  const plugin = {
    name: 'pulsec:vite',
    enforce: 'pre',

    config(userConfig) {
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }
      if (disableEsbuild === false) return undefined;
      if (disableEsbuild === true) return { esbuild: false };
      // When user specifies `exclude` or `include`, let Vite's default pipeline handle files pulsec skips.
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
      if (options.sourceMap !== undefined) return;
      if (config && config.command === 'build') {
        engine.setSourceMap(Boolean(config.build && config.build.sourcemap));
      } else {
        engine.setSourceMap(true);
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

module.exports = pulsec;
module.exports.default = pulsec;
module.exports.pulsec = pulsec;
module.exports.createPulsecTransform = createPulsecTransform;
