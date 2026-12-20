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

const SOLID_DEDUPE = ['solid-js', 'solid-js/web', 'solid-js/store', 'solid-js/html', 'solid-js/h'];

function prependUnique(prefix, base) {
  const result = [];
  const seen = new Set();
  for (const item of prefix) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  for (const item of base) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function needsSolidConditionsUpdate(existing, prefix) {
  const nodeIdx = existing.indexOf('node');
  for (const cond of prefix) {
    const idx = existing.indexOf(cond);
    if (idx === -1) return true;
    if (nodeIdx !== -1 && idx > nodeIdx) return true;
  }
  return false;
}

function isSolidDevMode(command, mode, isVitest) {
  return mode !== 'production' && (
    isVitest
    || Boolean(process.env.VITEST)
    || mode === 'test'
    || mode === 'development'
    || command === 'serve'
  );
}

function canResetConditionsProperty(resolveObj) {
  if (!resolveObj || typeof resolveObj !== 'object' || Object.isFrozen(resolveObj)) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(resolveObj, 'conditions');
  if (!desc) return Object.isExtensible(resolveObj);
  return Boolean(desc.writable && !desc.set);
}

function hasNodePrecedingSolid(existing, prefix) {
  const nodeIdx = existing.indexOf('node');
  if (nodeIdx === -1) return false;
  for (const cond of prefix) {
    const idx = existing.indexOf(cond);
    if (idx === -1 || idx > nodeIdx) return true;
  }
  return false;
}

function getSolidResolveConfig(userConfig, env, isVitest) {
  const resolve = {};

  if (Array.isArray(userConfig?.resolve?.dedupe)) {
    const missingDedupe = SOLID_DEDUPE.filter(pkg => !userConfig.resolve.dedupe.includes(pkg));
    if (missingDedupe.length > 0) {
      resolve.dedupe = missingDedupe;
    }
  } else {
    resolve.dedupe = [...SOLID_DEDUPE];
  }

  if (!(env && env.isSsrBuild)) {
    const isDev = isSolidDevMode(env?.command, env?.mode, isVitest);
    const prefix = isDev ? ['solid', 'development', 'browser'] : ['solid', 'browser'];
    if (Array.isArray(userConfig?.resolve?.conditions)) {
      const existing = userConfig.resolve.conditions;
      if (needsSolidConditionsUpdate(existing, prefix)) {
        if (hasNodePrecedingSolid(existing, prefix)) {
          const conditions = prependUnique(prefix, existing);
          if (canResetConditionsProperty(userConfig.resolve)) {
            userConfig.resolve.conditions = [];
          }
          resolve.conditions = conditions;
        } else {
          const missingConditions = prefix.filter(cond => !existing.includes(cond));
          if (missingConditions.length > 0) {
            resolve.conditions = missingConditions;
          }
        }
      }
    } else {
      resolve.conditions = prependUnique(prefix, ['module', 'browser', isDev ? 'development' : 'production']);
    }
  }

  return Object.keys(resolve).length > 0 ? resolve : null;
}

function getSolidEnvironmentResolveConfig(name, config, opts, state, isVitest) {
  const isSsrBuild = Boolean(
    (opts && opts.isSsrBuild)
    || (config && config.build && config.build.ssr),
  );
  if (isSsrBuild) return undefined;

  const mode = (config && config.mode) || (opts && opts.mode) || state.mode;
  const command = (opts && opts.command) || state.command;
  const isTestMode = isVitest || Boolean(process.env.VITEST) || mode === 'test';

  if (!isVitest && !isTestMode && (name === 'ssr' || (config && config.consumer === 'server'))) return undefined;
  if (opts && opts.isSsrTargetWebworker && !isTestMode) return undefined;

  const isDev = isSolidDevMode(command, mode, isVitest);
  const prefix = isDev ? ['solid', 'development', 'browser'] : ['solid', 'browser'];
  const existing = config && config.resolve && Array.isArray(config.resolve.conditions)
    ? config.resolve.conditions
    : null;
  if (existing && !needsSolidConditionsUpdate(existing, prefix)) {
    return undefined;
  }
  const base = existing || ['module', 'browser', isDev ? 'development' : 'production'];
  const conditions = prependUnique(prefix, base);
  if (existing && canResetConditionsProperty(config.resolve)) {
    config.resolve.conditions = [];
  }
  return { resolve: { conditions } };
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
  const resolvedEnvState = { command: undefined, mode: undefined };

  const plugin = {
    name: 'pulsec:vite',
    enforce: 'pre',

    config(userConfig, env) {
      clearTsconfigCache();
      resolvedEnvState.command = env && env.command;
      resolvedEnvState.mode = env && env.mode;
      if (userConfig && userConfig.root) {
        engine.setProjectRoot(nodePath.resolve(userConfig.root));
      }
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig, tsconfigOption);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }

      const solidResolve = options.jsx === 'solid'
        ? getSolidResolveConfig(userConfig, env, false)
        : null;
      const withSolidResolve = patch => {
        if (!solidResolve) return patch;
        return patch
          ? { ...patch, resolve: solidResolve }
          : { resolve: solidResolve };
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

  if (options.jsx === 'solid') {
    plugin.configEnvironment = function configEnvironment(name, config, opts) {
      return getSolidEnvironmentResolveConfig(name, config, opts, resolvedEnvState, false);
    };
  }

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
