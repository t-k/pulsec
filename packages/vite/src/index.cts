'use strict';

const { refreshId, refreshRuntime, refreshSolid } = require('./solid-refresh.cjs') as {
  refreshId: string;
  refreshRuntime: string;
  refreshSolid(
    code: string,
    parse?: (source: string) => unknown,
    map?: PulsecTransformResult['map'] | null,
  ): { code: string; map: PulsecTransformResult['map'] | null };
};
const nodePath = require('node:path') as typeof import('node:path');
import type { BuiltinDelegate, HookContext } from './delegate.cjs';
import type {
  FilterPattern,
  PulsecTransformEngine,
  PulsecTransformOptions,
  PulsecTransformResult,
  TsconfigSemantics,
} from './transform.cjs';

type TransformEngineModule = {
  createPulsecTransform(options?: PulsecTransformOptions): PulsecTransformEngine;
  createBuiltinDelegate(options: PulsecTransformOptions, isVitest: boolean): BuiltinDelegate;
  buildBuiltinExcludeRegex(includesJsx: boolean, includeNodeModules: boolean): RegExp;
  getTsconfigSemanticsForDir(startDir: string | null | undefined): TsconfigSemantics | null;
  getTsconfigSemanticsForPath(tcPath: string | null | undefined): TsconfigSemantics | null;
  hasIncompatibleProjectTsconfig(
    rootDir: string | undefined,
    tsconfigOption: boolean | string,
    explicitTarget: string | undefined,
  ): boolean;
  detectSolidJsxPackages(rootDir: string | undefined): string[];
  buildSolidJsxPackageExcludeRegex(pkgNames: readonly string[]): RegExp | null;
  clearTsconfigCache(): void;
};

const {
  createPulsecTransform,
  createBuiltinDelegate,
  buildBuiltinExcludeRegex,
  getTsconfigSemanticsForDir,
  getTsconfigSemanticsForPath,
  hasIncompatibleProjectTsconfig,
  detectSolidJsxPackages,
  buildSolidJsxPackageExcludeRegex,
  clearTsconfigCache,
} = require('./transform.cjs') as TransformEngineModule;

type ExcludePattern = string | RegExp | Array<string | RegExp>;

interface VitePluginContext extends HookContext {
  parse?(code: string): unknown;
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

interface ViteResolveConfig {
  conditions?: string[];
  dedupe?: string[];
}

type NoExternalOption = boolean | string | RegExp | Array<string | RegExp>;
type TestInlineOption = boolean | Array<string | RegExp>;

interface ViteOptimizeDepsConfig {
  exclude?: string[];
}

interface ViteSsrConfig {
  noExternal?: NoExternalOption;
}

interface VitestServerDepsConfig {
  inline?: TestInlineOption;
}

interface ViteTestConfig {
  server?: {
    deps?: VitestServerDepsConfig;
  };
}

interface ViteUserConfig {
  mode?: string;
  root?: string;
  command?: string;
  build?: { sourcemap?: boolean | string };
  esbuild?: ViteEsbuildConfig | false;
  oxc?: ViteOxcConfig | false;
  resolve?: ViteResolveConfig;
  optimizeDeps?: ViteOptimizeDepsConfig;
  ssr?: ViteSsrConfig;
  test?: ViteTestConfig;
}

interface ViteConfigEnv {
  mode?: string;
  command?: string;
  isSsrBuild?: boolean;
}

interface ViteEnvironmentConfig {
  mode?: string;
  consumer?: string;
  build?: { ssr?: boolean | string };
  resolve?: ViteResolveConfig;
}

interface ViteEnvironmentOpts {
  mode?: string;
  command?: string;
  isSsrBuild?: boolean;
  isSsrTargetWebworker?: boolean;
}

interface ResolvedEnvState {
  command: string | undefined;
  mode: string | undefined;
}

type ConfigPatch = {
  esbuild?: false | { exclude: ExcludePattern };
  oxc?: false | { exclude: ExcludePattern };
  resolve?: ViteResolveConfig;
  optimizeDeps?: ViteOptimizeDepsConfig;
  ssr?: ViteSsrConfig;
  test?: ViteTestConfig;
};

export interface PulsecViteOptions extends PulsecTransformOptions {
  /** Enable Solid Fast Refresh in client dev mode (default: true). */
  hot?: boolean;
  disableEsbuild?: boolean;
  disableBuiltinTransform?: boolean;
  /** Minify emitted `.css` assets with `@pulsec/css` (default: false). */
  cssMinify?: boolean;
  include?: FilterPattern;
  exclude?: FilterPattern;
}

export interface PulsecVitePlugin {
  name: string;
  enforce: 'pre';
  config(this: VitePluginContext | void, userConfig?: ViteUserConfig, env?: ViteConfigEnv): ConfigPatch | undefined;
  configEnvironment?(
    name: string,
    config?: ViteEnvironmentConfig,
    opts?: ViteEnvironmentOpts,
  ): { resolve: { conditions: string[] } } | undefined;
  configResolved(config: ViteUserConfig): void;
  resolveId?(id: string): string | null;
  load?(id: string): string | null;
  transform(this: VitePluginContext | void, code: string, id: string, options?: { ssr?: boolean }): TransformHookResult;
  generateBundle?: {
    order: 'post';
    handler(outputOptions: unknown, bundle: Record<string, OutputBundleItem>): void;
  };
}

interface OutputBundleItem {
  type: 'asset' | 'chunk';
  fileName: string;
  source?: string | Uint8Array;
}

type MinifyCss = (source: string, options?: { legalComments?: 'inline' }) => string;

type TransformHookResult = PulsecTransformResult | null | Promise<PulsecTransformResult | null>;

type TransformError = Error & {
  id?: string;
  loc?: { file: string; line: number; column: number };
};

function parseMajorVersion(ver: string | undefined): number {
  if (typeof ver !== 'string') return NaN;
  const m = ver.match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : NaN;
}

function mergeExclude(existing: ExcludePattern | undefined, pattern: RegExp): ExcludePattern {
  if (!existing) return pattern;
  return Array.isArray(existing) ? [...existing, pattern] : [existing, pattern];
}

function combineExcludeRegex(primary: RegExp, extra: RegExp | null): RegExp {
  if (!extra) return primary;
  return new RegExp(`(?:${primary.source}|${extra.source})`, 'i');
}

function listContainsPkg(list: readonly (string | RegExp)[], pkg: string): boolean {
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (typeof entry === 'string' && entry === pkg) return true;
  }
  return false;
}

function computeNoExternalPatch(existing: NoExternalOption | undefined, pkgs: readonly string[]): NoExternalOption | undefined {
  if (pkgs.length === 0 || existing === true) return undefined;
  if (Array.isArray(existing)) {
    const missing = pkgs.filter(pkg => !listContainsPkg(existing, pkg));
    return missing.length > 0 ? missing : undefined;
  }
  if (typeof existing === 'string') {
    const missing = pkgs.filter(pkg => pkg !== existing);
    return missing.length > 0 ? missing : undefined;
  }
  if (existing instanceof RegExp) {
    const missing = pkgs.filter(pkg => {
      if (existing.global || existing.sticky) {
        const prev = existing.lastIndex;
        existing.lastIndex = 0;
        const matched = existing.test(pkg);
        existing.lastIndex = prev;
        return !matched;
      }
      return !existing.test(pkg);
    });
    return missing.length > 0 ? missing : undefined;
  }
  return [...pkgs];
}

function computeTestInlinePatch(existing: TestInlineOption | undefined, pkgs: readonly string[]): TestInlineOption | undefined {
  if (pkgs.length === 0 || existing === true) return undefined;
  if (Array.isArray(existing)) {
    const missing = pkgs.filter(pkg => !listContainsPkg(existing, pkg));
    return missing.length > 0 ? missing : undefined;
  }
  return [...pkgs];
}

function computeOptimizeDepsExcludePatch(
  existing: readonly string[] | undefined,
  pkgs: readonly string[],
): ViteOptimizeDepsConfig | undefined {
  if (pkgs.length === 0) return undefined;
  if (Array.isArray(existing)) {
    const missing = pkgs.filter(pkg => !existing.includes(pkg));
    return missing.length > 0 ? { exclude: missing } : undefined;
  }
  return { exclude: [...pkgs] };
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
  // If the user explicitly configured legacy `esbuild` without `oxc`, preserve Vite 8's
  // built-in `esbuild -> oxc` compatibility translation by targeting `esbuild` instead of
  // injecting an `oxc` block that would suppress that translation.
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

const SOLID_DEDUPE: readonly string[] = ['solid-js', 'solid-js/web', 'solid-js/store', 'solid-js/html', 'solid-js/h'];

function prependUnique(prefix: readonly string[], base: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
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

function needsSolidConditionsUpdate(existing: readonly string[], prefix: readonly string[]): boolean {
  const nodeIdx = existing.indexOf('node');
  for (const cond of prefix) {
    const idx = existing.indexOf(cond);
    if (idx === -1) return true;
    if (nodeIdx !== -1 && idx > nodeIdx) return true;
  }
  return false;
}

function isSolidDevMode(command: string | undefined, mode: string | undefined, isVitest: boolean): boolean {
  return mode !== 'production' && (
    isVitest
    || Boolean(process.env.VITEST)
    || mode === 'test'
    || mode === 'development'
    || command === 'serve'
  );
}

function canResetConditionsProperty(resolveObj: ViteResolveConfig | undefined): boolean {
  if (!resolveObj || typeof resolveObj !== 'object' || Object.isFrozen(resolveObj)) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(resolveObj, 'conditions');
  if (!desc) return Object.isExtensible(resolveObj);
  return Boolean(desc.writable && !desc.set);
}

function hasNodePrecedingSolid(existing: readonly string[], prefix: readonly string[]): boolean {
  const nodeIdx = existing.indexOf('node');
  if (nodeIdx === -1) return false;
  for (const cond of prefix) {
    const idx = existing.indexOf(cond);
    if (idx === -1 || idx > nodeIdx) return true;
  }
  return false;
}

function getSolidResolveConfig(
  userConfig: ViteUserConfig | undefined,
  env: ViteConfigEnv | undefined,
  isVitest: boolean,
): ViteResolveConfig | null {
  const resolve: ViteResolveConfig = {};

  if (Array.isArray(userConfig?.resolve?.dedupe)) {
    const existingDedupe = userConfig.resolve.dedupe;
    const missingDedupe = SOLID_DEDUPE.filter(pkg => !existingDedupe.includes(pkg));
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

function getSolidEnvironmentResolveConfig(
  name: string,
  config: ViteEnvironmentConfig | undefined,
  opts: ViteEnvironmentOpts | undefined,
  state: ResolvedEnvState,
  isVitest: boolean,
): { resolve: { conditions: string[] } } | undefined {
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
  if (existing && config && config.resolve && canResetConditionsProperty(config.resolve)) {
    config.resolve.conditions = [];
  }
  return { resolve: { conditions } };
}

// `@pulsec/css` is an optional peer dependency, so it is loaded only for `cssMinify`.
function loadMinifyCss(): MinifyCss {
  if (!__dirname.includes(`${nodePath.sep}node_modules${nodePath.sep}`)) {
    try {
      return (require('../../css/dist/index.cjs') as { minifyCss: MinifyCss }).minifyCss;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  try {
    return (require('@pulsec/css') as { minifyCss: MinifyCss }).minifyCss;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'MODULE_NOT_FOUND' || !e.message.includes("'@pulsec/css'")) throw err;
    throw new Error('[pulsec:vite] `cssMinify: true` requires `@pulsec/css`. Install it with `npm install -D @pulsec/css`.', { cause: err });
  }
}

function minifyCssAssets(bundle: Record<string, OutputBundleItem>): void {
  let minifyCss: MinifyCss | undefined;
  for (const item of Object.values(bundle)) {
    if (item.type !== 'asset' || !item.fileName.endsWith('.css') || item.source === undefined) continue;
    minifyCss ??= loadMinifyCss();
    const source = typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
    item.source = minifyCss(source, { legalComments: 'inline' });
  }
}

/**
 * Vite plugin for ultra-fast TypeScript, TSX, and JSX transformation powered by pulsec.
 * Supports Vite 5-7 (`esbuild`) and Vite 8+ (`oxc` / Rolldown) natively.
 */
function pulsec(options: PulsecViteOptions = {}): PulsecVitePlugin {
  const engine = createPulsecTransform(options);
  const delegate = createBuiltinDelegate(options, false);
  const disableBuiltin = options.disableBuiltinTransform !== undefined
    ? options.disableBuiltinTransform
    : options.disableEsbuild;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const tsconfigOption = options.tsconfig !== undefined ? options.tsconfig : true;
  const effectiveTarget = options.target !== undefined
    ? options.target
    : (options.jsx === 'solid' ? 'esnext' : undefined);
  const resolvedEnvState: ResolvedEnvState = { command: undefined, mode: undefined };
  let vite8BuildPassthrough = false;
  let warnedSolid2 = false;

  function warnIfSolid2(rootDir: string | undefined): void {
    if (warnedSolid2 || options.jsx !== 'solid') return;
    const base = rootDir ? nodePath.resolve(rootDir) : process.cwd();
    try {
      const pkgPath = nodePath.join(base, 'node_modules', 'solid-js', 'package.json');
      const fsMod = require('node:fs') as typeof import('node:fs');
      if (!fsMod.existsSync(pkgPath)) return;
      const pkg = JSON.parse(fsMod.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (typeof pkg.version === 'string' && /^2\./.test(pkg.version)) {
        warnedSolid2 = true;
        console.warn(
          `[@pulsec/vite] Detected solid-js@${pkg.version}. pulsec's built-in jsx: 'solid' transform targets Solid 1.x runtime helpers (solid-js/web) and is not compatible with Solid 2.x.`,
        );
      }
    } catch {
      // ignore unreadable package.json
    }
  }

  function shouldUseVite8BuildPassthrough(
    pluginCtx: VitePluginContext | void,
    userConfig: ViteUserConfig | undefined,
    env: ViteConfigEnv | undefined,
  ): boolean {
    if (!isVite8Runtime(pluginCtx, userConfig)) return false;
    if (env?.command !== 'build') return false;
    if (disableBuiltin === true) return false;
    if (options.jsx !== undefined) return false;
    if (options.tsconfig !== undefined) return false;
    if (includeNodeModules) return false;
    if (options.emitDecoratorMetadata !== undefined) return false;
    if (options.experimentalDecorators !== undefined) return false;
    if (options.mode === 'strip') return false;
    if (options.target !== undefined) return false;
    if (options.include || options.exclude) return false;
    if (userConfig && userConfig.oxc === false) return false;
    return true;
  }

  // `.tsx`/`.jsx` (unless `options.jsx` is pinned) and `node_modules` stay with the built-in transform, so that a later
  // plugin or a tsconfig can still set a custom JSX runtime.
  function buildConfigPatch(
    pluginCtx: VitePluginContext | void,
    userConfig: ViteUserConfig | undefined,
    env: ViteConfigEnv | undefined,
  ): ConfigPatch | undefined {
    vite8BuildPassthrough = false;
    const hasUserFilter = Boolean(options.exclude || options.include);
    const solidResolve = options.jsx === 'solid'
      ? getSolidResolveConfig(userConfig, env, false)
      : null;
    const solidJsxPkgs = options.jsx === 'solid' && !hasUserFilter
      ? detectSolidJsxPackages(userConfig && userConfig.root)
      : [];
    const solidPkgExclude = options.jsx === 'solid' && !includeNodeModules && !hasUserFilter
      ? buildSolidJsxPackageExcludeRegex(solidJsxPkgs)
      : null;
    const vite8Runtime = isVite8Runtime(pluginCtx, userConfig);
    const useOxc = isVite8OrLater(pluginCtx, userConfig);
    const solidOptimizeDeps = options.jsx === 'solid' && disableBuiltin !== false && !hasUserFilter
      ? computeOptimizeDepsExcludePatch(userConfig?.optimizeDeps?.exclude, solidJsxPkgs)
      : undefined;
    const solidNoExternal = options.jsx === 'solid' && !hasUserFilter
      ? computeNoExternalPatch(userConfig?.ssr?.noExternal, solidJsxPkgs)
      : undefined;
    const includeTestInline = options.jsx === 'solid' && !hasUserFilter && (Boolean(process.env.VITEST) || env?.mode === 'test');
    const solidTestInline = includeTestInline
      ? computeTestInlinePatch(userConfig?.test?.server?.deps?.inline, solidJsxPkgs)
      : undefined;

    const withSolidConfig = (patch: ConfigPatch | undefined): ConfigPatch | undefined => {
      if (!solidResolve && !solidOptimizeDeps && solidNoExternal === undefined && solidTestInline === undefined) {
        return patch;
      }
      const merged: ConfigPatch = patch ? { ...patch } : {};
      if (solidResolve) merged.resolve = solidResolve;
      if (solidOptimizeDeps) merged.optimizeDeps = solidOptimizeDeps;
      if (solidNoExternal !== undefined) merged.ssr = { noExternal: solidNoExternal };
      if (solidTestInline !== undefined) merged.test = { server: { deps: { inline: solidTestInline } } };
      return merged;
    };

    if (disableBuiltin === false) return withSolidConfig(undefined);
    if (userConfig && (userConfig.oxc === false || userConfig.esbuild === false)) return withSolidConfig(undefined);

    // On Vite 8 (Rolldown) production builds, Rolldown's multi-threaded Rust OXC transform
    // avoids JS hook round-trips and is significantly faster for standard TS/TSX builds.
    // Delegate standard production builds to Rolldown OXC unless pulsec-specific features are requested.
    if (shouldUseVite8BuildPassthrough(pluginCtx, userConfig, env)) {
      vite8BuildPassthrough = true;
      return withSolidConfig(undefined);
    }
    vite8BuildPassthrough = false;

    if (disableBuiltin === true) {
      if (vite8Runtime) {
        return withSolidConfig(userConfig && userConfig.esbuild !== undefined
          ? { oxc: false, esbuild: false }
          : { oxc: false });
      }
      return withSolidConfig({ esbuild: false });
    }
    if (options.exclude || options.include) return withSolidConfig(undefined);

    // If root or nested tsconfig requires delegating classes or unsupported legacy targets,
    // keep the built-in transpiler active so delegated `.ts` files are never left untransformed.
    if (hasIncompatibleProjectTsconfig(userConfig && userConfig.root, tsconfigOption, effectiveTarget)) {
      if (solidPkgExclude) {
        if (useOxc) {
          const existing = userConfig && userConfig.oxc && typeof userConfig.oxc === 'object' ? userConfig.oxc.exclude : undefined;
          return withSolidConfig({ oxc: { exclude: mergeExclude(existing, solidPkgExclude) } });
        }
        const existing = userConfig && userConfig.esbuild && typeof userConfig.esbuild === 'object' ? userConfig.esbuild.exclude : undefined;
        return withSolidConfig({ esbuild: { exclude: mergeExclude(existing, solidPkgExclude) } });
      }
      return withSolidConfig(undefined);
    }

    // Only exclude .tsx/.jsx from built-in transpiler when user explicitly pins `options.jsx`;
    // otherwise keep .tsx/.jsx eligible in case a later plugin configures Preact/Solid JSX.
    const excludeJsx = options.jsx !== undefined && options.jsx !== 'preserve';
    const basePattern = buildBuiltinExcludeRegex(excludeJsx, includeNodeModules);
    const pattern = combineExcludeRegex(basePattern, solidPkgExclude);
    if (useOxc) {
      const existing = userConfig && userConfig.oxc && typeof userConfig.oxc === 'object' ? userConfig.oxc.exclude : undefined;
      return withSolidConfig({ oxc: { exclude: mergeExclude(existing, pattern) } });
    }
    const existing = userConfig && userConfig.esbuild && typeof userConfig.esbuild === 'object' ? userConfig.esbuild.exclude : undefined;
    return withSolidConfig({ esbuild: { exclude: mergeExclude(existing, pattern) } });
  }

  const mayRefreshSolid = options.jsx === 'solid' && options.hot !== false;

  function reportTransformError(ctx: VitePluginContext | void, id: string, err: unknown): null {
    if (ctx && typeof ctx.error === 'function') {
      const e = err as TransformError | null | undefined;
      ctx.error({
        message: err instanceof Error ? err.message : String(err),
        id: e && e.id ? e.id : id,
        loc: e && e.loc ? e.loc : undefined,
      });
      return null;
    }
    throw err;
  }

  function applySolidRefresh(
    ctx: VitePluginContext | void,
    id: string,
    ssr: boolean,
    result: PulsecTransformResult | null,
  ): PulsecTransformResult | null {
    if (!result || !mayRefreshSolid ||
        resolvedEnvState.command !== 'serve' || resolvedEnvState.mode === 'test' ||
        process.env.VITEST || ssr || /(?:^|[\\/])node_modules[\\/]/i.test(id)) return result;
    const refreshed = refreshSolid(result.code, ctx ? ctx.parse?.bind(ctx) : undefined, result.map);
    return { ...result, code: refreshed.code, map: refreshed.map ?? result.map };
  }

  const plugin: PulsecVitePlugin = {
    name: 'pulsec:vite',
    enforce: 'pre',

    config(this: VitePluginContext | void, userConfig?: ViteUserConfig, env?: ViteConfigEnv): ConfigPatch | undefined {
      clearTsconfigCache();
      resolvedEnvState.command = env && env.command;
      resolvedEnvState.mode = env && env.mode;
      if (userConfig && userConfig.root) {
        engine.setProjectRoot(nodePath.resolve(userConfig.root));
      }
      warnIfSolid2(userConfig && userConfig.root);
      const delegateJsx = options.jsx === undefined && detectCustomJsxSource(userConfig, tsconfigOption);
      if (delegateJsx) {
        engine.setDelegateJsx(true);
      }
      const patch = buildConfigPatch(this, userConfig, env);
      delegate.setConfigPatch(userConfig, patch);
      return patch;
    },

    configResolved(config: ViteUserConfig): void {
      clearTsconfigCache();
      if (config && config.oxc === false) {
        vite8BuildPassthrough = false;
      }
      delegate.setResolvedConfig(config ?? {});
      resolvedEnvState.command = config.command ?? resolvedEnvState.command;
      resolvedEnvState.mode = config.mode ?? resolvedEnvState.mode;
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

    transform(this: VitePluginContext | void, code: string, id: string, transformOptions?: { ssr?: boolean }): TransformHookResult {
      if (vite8BuildPassthrough) return null;
      const ssr = Boolean(transformOptions?.ssr);
      try {
        const result = delegate.transform(engine, code, id, this, ssr);
        if (result instanceof Promise) {
          return (mayRefreshSolid ? result.then(r => applySolidRefresh(this, id, ssr, r)) : result)
            .catch(err => reportTransformError(this, id, err));
        }
        return mayRefreshSolid ? applySolidRefresh(this, id, ssr, result) : result;
      } catch (err) {
        return reportTransformError(this, id, err);
      }
    },
  };

  if (options.jsx === 'solid') {
    plugin.resolveId = function resolveId(id) {
      return id === refreshId ? '\0' + refreshId : null;
    };
    plugin.load = function load(id) {
      return id === '\0' + refreshId ? refreshRuntime : null;
    };
    plugin.configEnvironment = function configEnvironment(name, config, opts) {
      return getSolidEnvironmentResolveConfig(name, config, opts, resolvedEnvState, false);
    };
  }

  if (options.cssMinify) {
    // `post`: Vite's own CSS plugin emits some stylesheets in its `generateBundle`.
    plugin.generateBundle = {
      order: 'post',
      handler(_outputOptions, bundle) {
        minifyCssAssets(bundle);
      },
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

const pulsecExport = Object.assign(pulsec, {
  default: pulsec,
  pulsec,
  createPulsecTransform,
});

module.exports = pulsecExport;
