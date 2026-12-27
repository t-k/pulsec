'use strict';

import type {
  Delegation,
  PulsecTransformEngine,
  PulsecTransformOptions,
  PulsecTransformResult,
  SourceMapLike,
} from './transform.cjs';

// Runs Vite's own transform (OXC on Vite 8+, esbuild on Vite 5-7) for the modules that pulsec leaves to it.
// `config()` takes TypeScript away from the built-in plugin as a whole, while pulsec decides per module. A module that
// neither of them handles would reach the browser or Node.js as TypeScript.

const { composeSourceMaps, decodeVlqSegment, encodeVlq } = require('./source-map.cjs') as {
  decodeVlqSegment(segment: string): number[];
  encodeVlq(value: number): string;
  composeSourceMaps(outer: SourceMapLike, inner: SourceMapLike): SourceMapLike;
};

const { inlineHelpers } = require('./inline-helpers.cjs') as {
  inlineHelpers(used: Record<string, unknown> | undefined): string | null;
};

type PatternList = string | RegExp | ReadonlyArray<string | RegExp> | null | undefined;

interface BuiltinOptions {
  include?: PatternList;
  exclude?: PatternList;
  jsxInject?: string;
  jsxRefreshInclude?: PatternList;
  jsxRefreshExclude?: PatternList;
  jsx?: unknown;
  [key: string]: unknown;
}

type BuiltinSetting = BuiltinOptions | false | undefined;

interface BuiltinConfig {
  oxc?: unknown;
  esbuild?: unknown;
}

interface BuiltinTransformResult {
  code: string;
  map?: SourceMapLike | string | null;
  helpersUsed?: Record<string, unknown>;
}

type BuiltinTransform = (code: string, filename: string, options: Record<string, unknown>) => Promise<BuiltinTransformResult>;

interface ViteModule {
  createFilter(include?: PatternList, exclude?: PatternList): (id: string) => boolean;
  transformWithOxc?: BuiltinTransform;
  transformWithEsbuild?: BuiltinTransform;
}

export interface HookContext {
  environment?: { config?: { consumer?: string } };
}

export interface BuiltinDelegate {
  /** Records what `config()` returned, for hooks that run before `configResolved()`. */
  setConfigPatch(userConfig: BuiltinConfig | undefined, patch: BuiltinConfig | undefined): void;
  setResolvedConfig(config: BuiltinConfig): void;
  transform(
    engine: PulsecTransformEngine,
    code: string,
    id: string,
    context: HookContext | void,
    ssr: boolean,
  ): PulsecTransformResult | null | Promise<PulsecTransformResult>;
}

type CompileJsx = (code: string, options: { file: string; jsx: string; sourceMap: boolean }) => {
  code: string | null;
  sourceMap?: SourceMapLike | null;
  diagnostics?: Array<{ code: string; message: string }>;
};

const DEFAULT_INCLUDE = /\.(?:m?ts|[jt]sx)$/;
const DEFAULT_EXCLUDE = /\.js$/;

function cleanUrl(id: string): string {
  return id.replace(/[?#].*$/, '');
}

function asSetting(value: unknown): BuiltinSetting {
  if (value === false) return false;
  return value && typeof value === 'object' ? (value as BuiltinOptions) : undefined;
}

// Tests a Vite filter list. Returns null for a glob, which only Vite itself resolves.
function matchesPatterns(patterns: PatternList, fallback: RegExp, id: string): boolean | null {
  const list = patterns ? (Array.isArray(patterns) ? patterns : [patterns]) as ReadonlyArray<string | RegExp> : [];
  if (list.length === 0) return fallback.test(id);
  let unknown = false;
  for (const pattern of list) {
    if (typeof pattern === 'string') {
      unknown = true;
      continue;
    }
    pattern.lastIndex = 0;
    const matched = pattern.test(id);
    pattern.lastIndex = 0;
    if (matched) return true;
  }
  return unknown ? null : false;
}

// Whether the built-in plugin certainly transforms the module. When in doubt the answer is no: transforming the
// JavaScript that a delegated module became once more changes nothing.
function builtinHandles(setting: BuiltinSetting, id: string): boolean {
  if (setting === false) return false;
  return [id, cleanUrl(id)].some(candidate =>
    matchesPatterns(setting?.include, DEFAULT_INCLUDE, candidate) === true &&
    matchesPatterns(setting?.exclude, DEFAULT_EXCLUDE, candidate) === false);
}

function toLang(virtualId: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  const ext = /\.([^./\\]+)$/.exec(virtualId)?.[1].toLowerCase();
  if (ext === 'tsx' || ext === 'jsx') return ext;
  return ext === 'js' || ext === 'mjs' || ext === 'cjs' ? 'js' : 'ts';
}

function directiveEnd(code: string): number {
  const trivia = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)*/y;
  const literal = /(?:"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*')/y;
  let end = code.match(/^#![^\r\n]*(?:\r?\n|$)/)?.[0].length ?? 0;
  while (end < code.length) {
    trivia.lastIndex = end;
    trivia.exec(code);
    literal.lastIndex = trivia.lastIndex;
    if (!literal.exec(code)) break;
    trivia.lastIndex = literal.lastIndex;
    const gap = trivia.exec(code)![0];
    const next = trivia.lastIndex;
    if (code[next] === ';') end = next + 1;
    else if (next === code.length || (/[\r\n\u2028\u2029]/.test(gap) && !/^(?:[.(\[`+*/%<>=&|^?-]|!=|in\b|instanceof\b)/.test(code.slice(next)))) {
      end = literal.lastIndex;
    } else break;
  }
  return end;
}

function insertJsx(result: PulsecTransformResult, inject: string): PulsecTransformResult {
  const { code, map } = result;
  const end = directiveEnd(code);
  const prefix = code.slice(0, end);
  const separator = !end ? '' : /['"]$/.test(prefix) ? ';\n' : '\n';
  const insertion = separator + inject + ';\n';
  const output = prefix + insertion + code.slice(end);
  if (!map.mappings) return { ...result, code: output };

  // Only the first moved segment needs a new generated-column delta. Source,
  // original position and name deltas carry across generated line boundaries.
  const newline = /\r\n|[\r\n\u2028\u2029]/;
  const before = prefix.split(newline);
  const line = before.length - 1;
  const column = before[line].length;
  const rows = map.mappings.split(';');
  const segments = rows[line] ? rows[line].split(',') : [];
  let generated = 0;
  let split = 0;
  for (; split < segments.length; split++) {
    const values = decodeVlqSegment(segments[split]);
    generated += values[0];
    if (generated >= column) {
      segments[split] = encodeVlq(generated - column) + values.slice(1).map(encodeVlq).join('');
      break;
    }
  }
  if (line < rows.length) {
    rows[line] = segments.slice(0, split).join(',') + ';'.repeat(insertion.split(newline).length - 1) + segments.slice(split).join(',');
  }
  return { ...result, code: output, map: { ...map, mappings: rows.join(';') } };
}

function toSourceMap(map: BuiltinTransformResult['map']): PulsecTransformResult['map'] {
  if (!map) return { mappings: '' };
  return typeof map === 'string' ? (JSON.parse(map) as SourceMapLike) : map;
}

// Runs OXC without the helper imports that nothing would resolve while the built-in transform is off.
async function transformWithInlineHelpers(
  transform: BuiltinTransform,
  code: string,
  id: string,
  options: Record<string, unknown>,
): Promise<BuiltinTransformResult> {
  const result = await transform(code, id, { ...options, helpers: { mode: 'External' } });
  const helpers = inlineHelpers(result.helpersUsed);
  if (helpers === null) return transform(code, id, options);
  if (helpers === '') return result;
  const map = toSourceMap(result.map);
  return { code: helpers + result.code, map: map.mappings ? { ...map, mappings: `;${map.mappings}` } : map };
}

// The options of the user or a framework plugin, without those of the built-in plugin itself. `refresh` needs the
// runtime that only a module of the built-in pipeline gets.
function inheritedOptions(setting: BuiltinSetting): Record<string, unknown> {
  if (!setting) return {};
  const { include, exclude, jsxInject, jsxRefreshInclude, jsxRefreshExclude, ...rest } = setting;
  if (rest.jsx && typeof rest.jsx === 'object') rest.jsx = { ...rest.jsx, refresh: false };
  return rest;
}

const TSCONFIG_JSX: Record<string, string> = { automatic: 'react-jsx', classic: 'react', preserve: 'preserve' };

function createBuiltinDelegate(
  options: PulsecTransformOptions,
  compile: CompileJsx,
  isVitest: boolean,
): BuiltinDelegate {
  let builtin: BuiltinSetting;
  let viteModule: Promise<ViteModule> | undefined;

  const lowersSolidJsx = (delegation: Delegation): boolean =>
    options.jsx === 'solid' && /\.[jt]sx$/i.test(delegation.virtualId);

  // The built-in plugin reads the tsconfig by itself, so it does not know what only the plugin options say.
  function needsPluginOptions(delegation: Delegation): boolean {
    return lowersSolidJsx(delegation) ||
      options.experimentalDecorators !== undefined ||
      options.emitDecoratorMetadata !== undefined ||
      typeof options.tsconfig === 'string';
  }

  function compilerOptionsFor(delegation: Delegation): Record<string, unknown> {
    const { sem } = delegation;
    const merged: Record<string, unknown> = { ...sem?.compilerOptions };
    // The nearest tsconfig is already chosen here, and a missing one means native fields.
    merged.useDefineForClassFields = sem ? sem.definesClassFields : true;
    if (options.experimentalDecorators !== undefined) merged.experimentalDecorators = options.experimentalDecorators;
    if (options.emitDecoratorMetadata !== undefined || options.experimentalDecorators === false) {
      merged.emitDecoratorMetadata = options.emitDecoratorMetadata ?? false;
    }
    if (options.jsx !== undefined && TSCONFIG_JSX[options.jsx]) merged.jsx = TSCONFIG_JSX[options.jsx];
    return merged;
  }

  async function runBuiltin(
    code: string,
    delegation: Delegation,
    sourceMap: boolean,
    runsInNode: boolean,
  ): Promise<PulsecTransformResult> {
    const vite = await (viteModule ??= import('vite') as unknown as Promise<ViteModule>);
    const inherited = inheritedOptions(builtin);
    const compilerOptions = compilerOptionsFor(delegation);
    const lang = toLang(delegation.virtualId);
    const preservesJsx = lowersSolidJsx(delegation) || options.jsx === 'preserve';
    // Syntax that this Node.js cannot run has to be lowered for it.
    const fallbackTarget = delegation.reason === 'syntax' && runsInNode
      ? `node${process.versions.node.split('.')[0]}`
      : 'esnext';
    const target = options.target ?? inherited.target ?? fallbackTarget;
    const shared = { ...inherited, target, sourcemap: sourceMap, ...(preservesJsx ? { jsx: 'preserve' } : null) };
    let result: BuiltinTransformResult;
    if (typeof vite.transformWithOxc === 'function') {
      const oxcOptions = { ...shared, lang, tsconfig: { compilerOptions } };
      result = builtin === false
        ? await transformWithInlineHelpers(vite.transformWithOxc, code, delegation.id, oxcOptions)
        : await vite.transformWithOxc(code, delegation.id, oxcOptions);
    } else if (typeof vite.transformWithEsbuild === 'function') {
      // As a string, the tsconfig replaces the one that Vite would look up again.
      result = await vite.transformWithEsbuild(code, delegation.id, {
        charset: 'utf8',
        ...shared,
        loader: lang,
        keepNames: false,
        minify: false,
        minifyIdentifiers: false,
        minifySyntax: false,
        minifyWhitespace: false,
        treeShaking: false,
        tsconfigRaw: JSON.stringify({ compilerOptions }),
      });
    } else {
      throw new Error('[pulsec] The installed Vite has neither transformWithOxc nor transformWithEsbuild');
    }
    return { code: result.code, map: sourceMap ? toSourceMap(result.map) : { mappings: '' } };
  }

  // esbuild cannot emit decorator metadata, so an error is better than metadata that silently goes missing.
  async function assertKeepsMetadata(delegation: Delegation): Promise<void> {
    const emitsMetadata = options.emitDecoratorMetadata ?? (options.experimentalDecorators !== false && delegation.sem?.emitDecoratorMetadata);
    if (!delegation.error || !emitsMetadata) return;
    const vite = await (viteModule ??= import('vite') as unknown as Promise<ViteModule>);
    if (typeof vite.transformWithOxc !== 'function') throw delegation.error;
  }

  function injectJsx(result: PulsecTransformResult, id: string): PulsecTransformResult | Promise<PulsecTransformResult> {
    const setting = builtin;
    if (!setting || !setting.jsxInject || !/\.[jt]sx\b/.test(id)) return result;
    return (viteModule ??= import('vite') as unknown as Promise<ViteModule>).then(({ createFilter }) => {
      // Match the downstream plugin exactly before taking over its injection.
      const filter = createFilter(setting.include || DEFAULT_INCLUDE, setting.exclude || DEFAULT_EXCLUDE);
      const refresh = setting.jsxRefreshInclude || setting.jsxRefreshExclude
        ? createFilter(setting.jsxRefreshInclude, setting.jsxRefreshExclude)
        : undefined;
      if (filter(id) || filter(cleanUrl(id)) || refresh?.(id)) return result;
      return insertJsx(result, setting.jsxInject!);
    });
  }

  async function run(
    code: string,
    delegation: Delegation,
    sourceMap: boolean,
    runsInNode: boolean,
  ): Promise<PulsecTransformResult> {
    await assertKeepsMetadata(delegation);
    const result = await runBuiltin(code, delegation, sourceMap, runsInNode);
    if (!lowersSolidJsx(delegation)) return injectJsx(result, delegation.id);
    // Vite has removed the types and set the class semantics. What is left is JSX for pulsec to lower.
    const file = delegation.virtualId.replace(/\.[jt]sx$/i, '.jsx');
    const lowered = compile(result.code, { file, jsx: 'solid', sourceMap });
    if (lowered.code === null) {
      const first = lowered.diagnostics?.[0];
      throw new Error(`[pulsec] ${first?.code ?? 'COMPILE_ERROR'}: ${first?.message ?? 'Compilation failed'} (${delegation.virtualId})`);
    }
    const map = sourceMap && lowered.sourceMap ? composeSourceMaps(lowered.sourceMap, result.map) : { mappings: '' as const };
    return { code: lowered.code, map };
  }

  return {
    setConfigPatch(userConfig, patch) {
      const settings = [patch?.oxc, patch?.esbuild, userConfig?.oxc, userConfig?.esbuild].map(asSetting);
      builtin = settings.includes(false) ? false : settings.find(setting => setting !== undefined);
    },
    setResolvedConfig(config) {
      // Vite 8 resolves both keys and reads `oxc`.
      if ('oxc' in config && config.oxc !== undefined) builtin = asSetting(config.oxc);
      else if ('esbuild' in config && config.esbuild !== undefined) builtin = asSetting(config.esbuild);
    },
    transform(engine, code, id, context, ssr) {
      const outcome = engine.resolve(code, id);
      if (outcome.kind === 'output') return injectJsx(outcome.output, id);
      if (outcome.kind === 'skip') return null;
      if (!needsPluginOptions(outcome) && builtinHandles(builtin, id)) return null;
      const consumer = context ? context.environment?.config?.consumer : undefined;
      const runsInNode = consumer === undefined ? ssr || isVitest : consumer === 'server';
      return run(code, outcome, engine.sourceMap, runsInNode);
    },
  };
}

module.exports = { createBuiltinDelegate };
