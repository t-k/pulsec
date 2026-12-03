'use strict';

const { createPulsecTransform, hasCustomTsconfigJsxImportSource } = require('./transform.cjs');

// Only exclude non-node_modules `.ts`/`.mts`/`.cts` from Vite's built-in esbuild by default.
// Keeping `.tsx`/`.jsx` and `node_modules` out of esbuild.exclude ensures:
// 1. `node_modules` TS files (e.g. ssr.noExternal) remain handled by Vite.
// 2. If a later plugin or tsconfig sets a custom jsxImportSource (e.g. Preact) and pulsec
//    delegates `.tsx`/`.jsx`, Vite's esbuild/oxc pipeline still transforms them.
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
 * Vite plugin for ultra-fast TypeScript, TSX, and JSX transformation powered by pulsec.
 */
function pulsec(options = {}) {
  const engine = createPulsecTransform(options);
  const disableEsbuild = options.disableEsbuild;
  const includeNodeModules = Boolean(options.includeNodeModules);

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
      if (options.exclude || options.include) return undefined;
      // Only exclude .tsx/.jsx from esbuild when user explicitly pins `options.jsx`;
      // otherwise keep .tsx/.jsx eligible for esbuild in case a later plugin configures Preact/Solid JSX.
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
