'use strict';

const nodePath = require('node:path') as typeof import('node:path');
import type {
  FilterPattern,
  PulsecTransformEngine,
  PulsecTransformOptions,
  PulsecTransformResult,
  TsconfigSemantics,
} from '../../vite/src/transform.cjs';

type TransformEngineModule = {
  createPulsecTransform(options?: PulsecTransformOptions): PulsecTransformEngine;
  getTsconfigSemanticsForDir(startDir: string | null | undefined): TsconfigSemantics | null;
  getTsconfigSemanticsForPath(tcPath: string | null | undefined): TsconfigSemantics | null;
  hasIncompatibleProjectTsconfig(
    rootDir: string | undefined,
    tsconfigOption: boolean | string,
    explicitTarget: string | undefined,
  ): boolean;
  clearTsconfigCache(): void;
};

function loadTransformEngine(): TransformEngineModule {
  try {
    return require('@pulsec/vite/transform') as TransformEngineModule;
  } catch {
    return require('../../vite/dist/transform.cjs') as TransformEngineModule;
  }
}

const {
  createPulsecTransform,
  getTsconfigSemanticsForDir,
  getTsconfigSemanticsForPath,
  hasIncompatibleProjectTsconfig,
  clearTsconfigCache,
} = loadTransformEngine();

type ExcludePattern = string | RegExp | Array<string | RegExp>;

interface VitePluginContext {
  meta?: {
    rolldownVersion?: string;
    viteVersion?: string;
  };
  error?: (err: { message: string; id?: string; loc?: { file: string; line: number; column: number } }) => void;
}

interface ViteEsbuildConfig {
  exclude?: ExcludePattern;
  jsxImportSource?: string;
  jsxFactory?: string;
  jsxFragment?: string;
}

interface ViteOxcConfig {
  exclude?: ExcludePattern;
  jsx?: {
    importSource?: string;
    pragma?: string;
    pragmaFrag?: string;
  };
}

interface ViteUserConfig {
  root?: string;
  esbuild?: ViteEsbuildConfig | false;
  oxc?: ViteOxcConfig | false;
  resolve?: { conditions?: string[] };
}

interface ViteConfigEnv {
  mode?: string;
  command?: string;
  isSsrBuild?: boolean;
}

type ConfigPatch = {
  esbuild?: false | { exclude: ExcludePattern };
  oxc?: false | { exclude: ExcludePattern };
  resolve?: { conditions: string[] };
};

export interface PulsecVitestOptions extends PulsecTransformOptions {
  disableEsbuild?: boolean;
  disableBuiltinTransform?: boolean;
  include?: FilterPattern;
  exclude?: FilterPattern;
}

export interface PulsecVitestPlugin {
  name: string;
  enforce: 'pre';
  config(this: VitePluginContext | void, userConfig?: ViteUserConfig, env?: ViteConfigEnv): ConfigPatch | undefined;
  configResolved(config: ViteUserConfig): void;
  transform(this: VitePluginContext | void, code: string, id: string): PulsecTransformResult | null;
}

type TransformError = Error & {
  id?: string;
  loc?: { file: string; line: number; column: number };
};

const TS_ONLY_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts)(?:\?|$)/i;
const TS_ONLY_ALL_EXCLUDE = /\.(?:[cm]?ts)(?:\?|$)/i;
const TS_JSX_NON_NM_EXCLUDE = /^(?!.*(?:\/|\\)node_modules(?:\/|\\)).*\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;
const TS_JSX_ALL_EXCLUDE = /\.(?:[cm]?ts|tsx|jsx)(?:\?|$)/i;

function parseMajorVersion(ver: string | undefined): number {
  if (typeof ver !== 'string') return NaN;
  const m = ver.match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : NaN;
}

function mergeExclude(existing: ExcludePattern | undefined, pattern: RegExp): ExcludePattern {
  if (!existing) return pattern;
  return Array.isArray(existing) ? [...existing, pattern] : [existing, pattern];
}

function isVite8Runtime(pluginCtx: VitePluginContext | void, userConfig: ViteUserConfig | undefined): boolean {
  if (userConfig && userConfig.oxc !== undefined) return true;
  const meta = pluginCtx && pluginCtx.meta;
  if (meta) {
    if (meta.rolldownVersion) return true;
    const major = parseMajorVersion(meta.viteVersion);
    if (!Number.isNaN(major)) return major >= 8;
  }
  return false;
}

function isVite8OrLater(pluginCtx: VitePluginContext | void, userConfig: ViteUserConfig | undefined): boolean {
  if (userConfig && userConfig.esbuild !== undefined && userConfig.oxc === undefined) return false;
  return isVite8Runtime(pluginCtx, userConfig);
}

function resolveProjectTsconfigSemantics(
  config: ViteUserConfig | undefined,
  tsconfigOption: boolean | string,
): TsconfigSemantics | null {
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

function detectCustomJsxSource(config: ViteUserConfig | undefined, tsconfigOption: boolean | string): boolean {
  const oxcObj = config && config.oxc && typeof config.oxc === 'object' ? config.oxc : undefined;
  const esbuildObj = config && config.esbuild && typeof config.esbuild === 'object' ? config.esbuild : undefined;
  const custom = (oxcObj && oxcObj.jsx && oxcObj.jsx.importSource)
    || (esbuildObj && esbuildObj.jsxImportSource);
  if (custom && custom !== 'react') return true;
  if (esbuildObj) {
    if (esbuildObj.jsxFactory && esbuildObj.jsxFactory !== 'React.createElement') return true;
    if (esbuildObj.jsxFragment && esbuildObj.jsxFragment !== 'React.Fragment') return true;
  }
  if (oxcObj && oxcObj.jsx) {
    if (oxcObj.jsx.pragma && oxcObj.jsx.pragma !== 'React.createElement') return true;
    if (oxcObj.jsx.pragmaFrag && oxcObj.jsx.pragmaFrag !== 'React.Fragment') return true;
  }
  const sem = resolveProjectTsconfigSemantics(config, tsconfigOption);
  if (sem && sem.delegateJsx) return true;
  return false;
}

function getSolidResolveConditions(
  userConfig: ViteUserConfig | undefined,
  env: ViteConfigEnv | undefined,
  isVitest: boolean,
): string[] | null {
  if (env && env.isSsrBuild) return null;
  const isDev = env?.mode !== 'production' && (isVitest || env?.command === 'serve' || env?.mode === 'test');
  const existing = userConfig?.resolve?.conditions;
  if (Array.isArray(existing)) {
    const desired = isDev ? ['browser', 'development'] : ['browser'];
    const missing = desired.filter(c => !existing.includes(c));
    return missing.length > 0 ? missing : null;
  }
  return ['module', 'browser', isDev ? 'development' : 'production'];
}

/**
 * Vitest-optimized plugin powered by pulsec.
 * Supports Vite 5-7 (`esbuild`) and Vite 8+ (`oxc` / Rolldown) natively.
 */
function pulsecVitest(options: PulsecVitestOptions = {}): PulsecVitestPlugin {
  const tsconfigOption = options.tsconfig !== undefined ? options.tsconfig : true;
  const effectiveTarget = options.target !== undefined
    ? options.target
    : (options.jsx === 'solid' ? 'esnext' : undefined);
  const resolvedOptions: PulsecTransformOptions = {
    cacheDir: options.cacheDir,
    mode: options.mode || 'transform',
    target: options.target,
    module: options.module || 'preserve',
    jsx: options.jsx,
    sourceMap: options.sourceMap !== undefined ? options.sourceMap : true,
    skipPlainJs: options.skipPlainJs !== undefined ? options.skipPlainJs : true,
    includeNodeModules: Boolean(options.includeNodeModules),
    include: options.include,
    exclude: options.exclude,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
    tsconfig: tsconfigOption,
    maxCacheSize: options.maxCacheSize !== undefined ? options.maxCacheSize : 1024,
  };

  const engine = createPulsecTransform(resolvedOptions);
  const disableBuiltin = options.disableBuiltinTransform !== undefined
    ? options.disableBuiltinTransform
    : options.disableEsbuild;
  const includeNodeModules = Boolean(options.includeNodeModules);

  const plugin: PulsecVitestPlugin = {
    name: 'pulsec:vitest',
    enforce: 'pre',

    config(this: VitePluginContext | void, userConfig?: ViteUserConfig, env?: ViteConfigEnv): ConfigPatch | undefined {
      clearTsconfigCache();
      if (userConfig && userConfig.root) {
        engine.setProjectRoot(nodePath.resolve(userConfig.root));
      }
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig, tsconfigOption);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }

      const solidConditions = options.jsx === 'solid'
        ? getSolidResolveConditions(userConfig, env, true)
        : null;
      const withSolidResolve = (patch: ConfigPatch | undefined): ConfigPatch | undefined => {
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

      if (hasIncompatibleProjectTsconfig(userConfig && userConfig.root, tsconfigOption, effectiveTarget)) {
        return withSolidResolve(undefined);
      }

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

    configResolved(config: ViteUserConfig): void {
      clearTsconfigCache();
      if (config && config.root) {
        engine.setProjectRoot(nodePath.resolve(config.root));
      }
      if (options.jsx === undefined && detectCustomJsxSource(config, tsconfigOption)) {
        engine.setDelegateJsx(true);
      }
    },

    transform(this: VitePluginContext | void, code: string, id: string): PulsecTransformResult | null {
      try {
        return engine.transform(code, id);
      } catch (err) {
        if (this && typeof this.error === 'function') {
          const e = err as TransformError | null | undefined;
          this.error({
            message: err instanceof Error ? err.message : String(err),
            id: e && e.id ? e.id : id,
            loc: e && e.loc ? e.loc : undefined,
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

const pulsecVitestExport = Object.assign(pulsecVitest, {
  default: pulsecVitest,
  pulsecVitest,
});

module.exports = pulsecVitestExport;
