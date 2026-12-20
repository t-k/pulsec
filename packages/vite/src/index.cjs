'use strict';

const nodePath = require('node:path');
const {
  createPulsecTransform,
  getTsconfigSemanticsForDir,
  getTsconfigSemanticsForPath,
  hasIncompatibleProjectTsconfig,
  clearTsconfigCache,
} = require('./transform.cjs');

// Only exclude non-node_modules `.ts`/`.mts`/`.cts` from Vite's built-in transpiler by default.
// Keeping `.tsx`/`.jsx` and `node_modules` out of exclude ensures:
// 1. `node_modules` TS files (e.g. ssr.noExternal) remain handled by Vite.
// 2. If a later plugin or tsconfig sets a custom jsxImportSource (e.g. Preact/Solid) and pulsec
//    delegates `.tsx`/`.jsx`, Vite's esbuild/oxc pipeline still transforms them.
const TS_ONLY_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts)(?:\?|$)/i;
const TS_ONLY_ALL_EXCLUDE = /\.(?:[cm]?ts)(?:\?|$)/i;
const TS_JSX_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;
const TS_JSX_ALL_EXCLUDE = /\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;

function parseMajorVersion(ver) {
  if (typeof ver !== 'string') return NaN;
  const m = ver.match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : NaN;
}

function mergeExclude(existing, pattern) {
  if (!existing) return pattern;
  return Array.isArray(existing) ? [...existing, pattern] : [existing, pattern];
}

function isVite8Runtime(pluginCtx, userConfig) {
  if (userConfig && userConfig.oxc !== undefined) return true;
  const meta = pluginCtx && pluginCtx.meta;
  if (meta) {
    if (meta.rolldownVersion) return true;
    const major = parseMajorVersion(meta.viteVersion);
    if (!Number.isNaN(major)) return major >= 8;
  }
  return false;
}

function isVite8OrLater(pluginCtx, userConfig) {
  // If the user explicitly configured legacy `esbuild` without `oxc`, preserve Vite 8's
  // built-in `esbuild -> oxc` compatibility translation by targeting `esbuild` instead of
  // injecting an `oxc` block that would suppress that translation.
  if (userConfig && userConfig.esbuild !== undefined && userConfig.oxc === undefined) return false;
  return isVite8Runtime(pluginCtx, userConfig);
}

function resolveProjectTsconfigSemantics(config, tsconfigOption) {
  if (tsconfigOption === false) return null;
  const root = (config && config.root) || process.cwd();
  if (typeof tsconfigOption === 'string') {
    const resolved = nodePath.isAbsolute(tsconfigOption)
      ? tsconfigOption
      : nodePath.resolve(root, tsconfigOption);
    return getTsconfigSemanticsForPath(resolved);
  }
  return getTsconfigSemanticsForDir(root);
}

function detectCustomJsxSource(config, tsconfigOption) {
  const custom = (config && config.oxc && config.oxc.jsx && config.oxc.jsx.importSource)
    || (config && config.esbuild && config.esbuild.jsxImportSource);
  if (custom && custom !== 'react') return true;
  if (config && config.esbuild) {
    if (config.esbuild.jsxFactory && config.esbuild.jsxFactory !== 'React.createElement') return true;
    if (config.esbuild.jsxFragment && config.esbuild.jsxFragment !== 'React.Fragment') return true;
  }
  if (config && config.oxc && config.oxc.jsx) {
    if (config.oxc.jsx.pragma && config.oxc.jsx.pragma !== 'React.createElement') return true;
    if (config.oxc.jsx.pragmaFrag && config.oxc.jsx.pragmaFrag !== 'React.Fragment') return true;
  }
  const sem = resolveProjectTsconfigSemantics(config, tsconfigOption);
  if (sem && sem.delegateJsx) return true;
  return false;
}

function getSolidResolveConditions(userConfig, env, isVitest) {
  if (env && env.isSsrBuild) return null;
  const isDev = env?.mode !== 'production' && (isVitest || env?.command === 'serve' || env?.mode === 'test');
  if (Array.isArray(userConfig?.resolve?.conditions)) {
    const desired = isDev ? ['browser', 'development'] : ['browser'];
    const missing = desired.filter(c => !userConfig.resolve.conditions.includes(c));
    return missing.length > 0 ? missing : null;
  }
  return ['module', 'browser', isDev ? 'development' : 'production'];
}

/**
 * Vite plugin for ultra-fast TypeScript, TSX, and JSX transformation powered by pulsec.
 * Supports Vite 5-7 (`esbuild`) and Vite 8+ (`oxc` / Rolldown) natively.
 */
function pulsec(options = {}) {
  const engine = createPulsecTransform(options);
  const disableBuiltin = options.disableBuiltinTransform !== undefined
    ? options.disableBuiltinTransform
    : options.disableEsbuild;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const tsconfigOption = options.tsconfig !== undefined ? options.tsconfig : true;
  const effectiveTarget = options.target !== undefined
    ? options.target
    : (options.jsx === 'solid' ? 'esnext' : undefined);

  const plugin = {
    name: 'pulsec:vite',
    enforce: 'pre',

    config(userConfig, env) {
      clearTsconfigCache();
      if (userConfig && userConfig.root) {
        engine.setProjectRoot(nodePath.resolve(userConfig.root));
      }
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig, tsconfigOption);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }

      const solidConditions = options.jsx === 'solid'
        ? getSolidResolveConditions(userConfig, env, false)
        : null;
      const withSolidResolve = patch => {
        if (!solidConditions) return patch;
        return patch
          ? { ...patch, resolve: { conditions: solidConditions } }
          : { resolve: { conditions: solidConditions } };
      };

      if (disableBuiltin === false) return withSolidResolve(undefined);
      if (userConfig && (userConfig.oxc === false || userConfig.esbuild === false)) return withSolidResolve(undefined);

      const vite8Runtime = isVite8Runtime(this, userConfig);
      const useOxc = isVite8OrLater(this, userConfig);
      if (disableBuiltin === true) {
        if (vite8Runtime) {
          return withSolidResolve(userConfig && userConfig.esbuild !== undefined
            ? { oxc: false, esbuild: false }
            : { oxc: false });
        }
        return withSolidResolve({ esbuild: false });
      }
      if (options.exclude || options.include) return withSolidResolve(undefined);

      // If root or nested tsconfig requires delegating classes or unsupported legacy targets,
      // keep the built-in transpiler active so delegated `.ts` files are never left untransformed.
      if (hasIncompatibleProjectTsconfig(userConfig && userConfig.root, tsconfigOption, effectiveTarget)) {
        return withSolidResolve(undefined);
      }

      // Only exclude .tsx/.jsx from built-in transpiler when user explicitly pins `options.jsx`;
      // otherwise keep .tsx/.jsx eligible in case a later plugin configures Preact/Solid JSX.
      const excludeJsx = options.jsx !== undefined && options.jsx !== 'preserve';
      const pattern = excludeJsx
        ? (includeNodeModules ? TS_JSX_ALL_EXCLUDE : TS_JSX_NON_NM_EXCLUDE)
        : (includeNodeModules ? TS_ONLY_ALL_EXCLUDE : TS_ONLY_NON_NM_EXCLUDE);
      if (useOxc) {
        const existing = userConfig && userConfig.oxc && typeof userConfig.oxc === 'object' ? userConfig.oxc.exclude : undefined;
        return withSolidResolve({ oxc: { exclude: mergeExclude(existing, pattern) } });
      }
      const existing = userConfig && userConfig.esbuild && typeof userConfig.esbuild === 'object' ? userConfig.esbuild.exclude : undefined;
      return withSolidResolve({ esbuild: { exclude: mergeExclude(existing, pattern) } });
    },

    configResolved(config) {
      clearTsconfigCache();
      if (config && config.root) {
        engine.setProjectRoot(nodePath.resolve(config.root));
      }
      if (options.jsx === undefined && detectCustomJsxSource(config, tsconfigOption)) {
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
