'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
import type { BuiltinDelegate } from './delegate.cjs';

type CompileDiagnostic = {
  code: string;
  message: string;
  start?: number;
  end?: number;
};

export type SourceMapLike = {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources?: string[];
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings: string;
};

type CompileOptions = {
  file: string;
  mode?: string;
  target?: string;
  module?: string;
  jsx?: string;
  sourceMap?: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
  useDefineForClassFields?: boolean;
  verbatimModuleSyntax?: boolean;
  cacheDir?: string;
};

type CompileResult = {
  code: string | null;
  sourceMap?: SourceMapLike | null;
  diagnostics?: CompileDiagnostic[];
};

type PulsecCompilerModule = {
  compile(code: string, options?: CompileOptions): CompileResult;
};

type NodeError = Error & {
  code?: string;
  id?: string;
  loc?: { file: string; line: number; column: number };
  diagnostics?: CompileDiagnostic[];
};

export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

export interface PulsecTransformOptions {
  mode?: string;
  cacheDir?: string;
  target?: string;
  module?: string;
  jsx?: string;
  sourceMap?: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
  skipPlainJs?: boolean;
  includeNodeModules?: boolean;
  include?: FilterPattern;
  exclude?: FilterPattern;
  tsconfig?: boolean | string;
  maxCacheSize?: number;
}

export interface PulsecTransformResult {
  code: string;
  map: SourceMapLike | { mappings: '' };
}

export interface PulsecTransformStats {
  hits: number;
  misses: number;
  skipped: number;
}

export type DelegationReason =
  | 'jsx'
  | 'class-fields'
  | 'syntax'
  | 'unsupported-target'
  | 'typescript'
  | 'unhandled-id';

/** A module that pulsec leaves to Vite's own transform (OXC or esbuild). */
export interface Delegation {
  kind: 'delegate';
  reason: DelegationReason;
  id: string;
  cleanId: string;
  /** `cleanId` with the extension that decides the dialect, such as `App.vue.ts`. */
  virtualId: string;
  sem: TsconfigSemantics | null;
  /** The compile error that led here, for a caller that cannot delegate. */
  error?: Error;
}

export type TransformOutcome =
  | { kind: 'output'; output: PulsecTransformResult }
  | { kind: 'skip' }
  | Delegation;

export interface PulsecTransformEngine {
  transform(code: string, id: string): PulsecTransformResult | null;
  /** Like `transform`, but tells a skipped module from one that Vite has to transform. */
  resolve(code: string, id: string): TransformOutcome;
  shouldTransform(id: string): string | null;
  setSourceMap(enabled: boolean): void;
  setDelegateJsx(enabled: boolean): void;
  setProjectRoot(rootDir: string): void;
  readonly sourceMap: boolean;
  readonly stats: PulsecTransformStats;
  clearCache(): void;
}

export interface TsconfigSemantics {
  jsx: string | undefined;
  delegateJsx: boolean;
  hasCustomImportSource: boolean;
  target: string | undefined;
  unsupportedTarget: boolean;
  experimentalDecorators: boolean;
  emitDecoratorMetadata: boolean;
  useDefineForClassFields: boolean | undefined;
  /** `useDefineForClassFields`, or its default for the tsconfig `target` (as Vite decides it). */
  definesClassFields: boolean;
  /** The merged `compilerOptions`, for the transform that a module is delegated to. */
  compilerOptions: Record<string, unknown>;
  verbatimModuleSyntax: boolean | undefined;
}

interface CacheEntry {
  code: string;
  output: PulsecTransformResult;
}

function loadPulsec(): PulsecCompilerModule {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/compiler.cjs') as PulsecCompilerModule;
    } catch (err) {
      if (!err || (err as NodeError).code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec') as PulsecCompilerModule;
}

const { compile } = loadPulsec();

const { createBuiltinDelegate } = require('./delegate.cjs') as {
  createBuiltinDelegate(options: PulsecTransformOptions, compileJsx: typeof compile, isVitest: boolean): BuiltinDelegate;
};

// `?init`, `?inline` and `?wasm` have no meaning for a TypeScript file, which then still has to be transformed.
const SKIP_QUERIES = ['raw', 'url', 'worker', 'sharedworker'];

function hasSkipQuery(query: string): boolean {
  if (!query) return false;
  const parts = query.split('&');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    const key = eq >= 0 ? parts[i].slice(0, eq) : parts[i];
    if (SKIP_QUERIES.includes(key)) return true;
  }
  return false;
}

function isTransformablePath(cleanId: string, skipPlainJs: boolean): boolean {
  const len = cleanId.length;
  if (len < 3) return false;
  // Fast suffix check without allocating a lowercased string on every call.
  const c1 = cleanId.charCodeAt(len - 1) | 32;
  const c2 = cleanId.charCodeAt(len - 2) | 32;
  const c3 = cleanId.charCodeAt(len - 3) | 32;
  // .ts
  if (c1 === 115 && c2 === 116 && cleanId.charCodeAt(len - 3) === 46) {
    // Reject .d.ts
    if (len >= 5 && (cleanId.charCodeAt(len - 4) | 32) === 100 && cleanId.charCodeAt(len - 5) === 46) return false;
    return true;
  }
  if (len >= 4 && cleanId.charCodeAt(len - 4) === 46) {
    // .tsx / .jsx
    if (c1 === 120 && c2 === 115 && (c3 === 116 || c3 === 106)) return true;
    // .mts / .cts
    if (c1 === 115 && c2 === 116 && (c3 === 109 || c3 === 99)) {
      if (len >= 6 && (cleanId.charCodeAt(len - 5) | 32) === 100 && cleanId.charCodeAt(len - 6) === 46) return false;
      return true;
    }
    // .mjs / .cjs
    if (!skipPlainJs && c1 === 115 && c2 === 106 && (c3 === 109 || c3 === 99)) return true;
  }
  // .js
  if (!skipPlainJs && c1 === 115 && c2 === 106 && cleanId.charCodeAt(len - 3) === 46) return true;
  return false;
}

function offsetToLineColumn(source: string, offset: number | undefined): { line: number; column: number } {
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

function compileFilter(matcher: FilterPattern | undefined): ((id: string) => boolean) | null {
  if (!matcher) return null;
  if (typeof matcher === 'function') return matcher;
  const list = Array.isArray(matcher) ? matcher : [matcher];
  return (id: string): boolean => {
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

const SUPPORTED_TARGETS = new Set([
  'es6', 'es2015', 'es2016', 'es2017', 'es2018', 'es2019',
  'es2020', 'es2021', 'es2022', 'es2023', 'es2024', 'es2025', 'esnext',
]);
const PRE_ES2022_TARGETS = new Set([
  'es6', 'es2015', 'es2016', 'es2017', 'es2018', 'es2019', 'es2020', 'es2021',
]);

const CLASS_SCAN_REGEX_KWS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield', 'do', 'else',
]);

function isUnicodeWsCode(cp: number): boolean {
  return cp <= 32 || cp === 0x00A0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200A) ||
         cp === 0x2028 || cp === 0x2029 || cp === 0x202F || cp === 0x205F || cp === 0x3000 || cp === 0xFEFF;
}

function isIdentCode(cp: number, allowDigit: boolean): boolean {
  if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95 || cp === 36) return true;
  if (allowDigit && cp >= 48 && cp <= 57) return true;
  return cp >= 0x80 && !isUnicodeWsCode(cp);
}

function isLineTerminatorCode(cp: number): boolean {
  return cp === 10 || cp === 13 || cp === 0x2028 || cp === 0x2029;
}

function skipLineComment(code: string, i: number): number {
  while (i < code.length && !isLineTerminatorCode(code.charCodeAt(i))) i++;
  return i;
}

// Syntax that V8 cannot run: standard decorators, `accessor`, and `using` before Node.js 24. A false positive only
// sends the module to Vite's own transform.
const MODERN_SYNTAX_HINT = /@|\baccessor\b|\busing\b/;

function hasModernSyntaxOutsideTrivia(code: string, decorators: boolean): boolean {
  return MODERN_SYNTAX_HINT.test(code) && scanOutsideTrivia(code, decorators ? 'modern' : 'using');
}

function hasClassKeywordOutsideTrivia(code: string): boolean {
  return code.includes('class') && scanOutsideTrivia(code, 'class');
}

// Whether a word is followed on its line by a name, as in `using x` and `accessor #x`.
function isFollowedByName(code: string, at: number): boolean {
  let i = at;
  while (i < code.length && isUnicodeWsCode(code.charCodeAt(i)) && !isLineTerminatorCode(code.charCodeAt(i))) i++;
  if (i >= code.length) return false;
  const next = code.charCodeAt(i);
  if (isIdentCode(next, false)) return !/^(?:in|of|as|instanceof|satisfies)\b/.test(code.slice(i, i + 11));
  return next === 35 || next === 91 || next === 34 || next === 39; // # [ " '
}

function scanOutsideTrivia(code: string, wanted: 'class' | 'modern' | 'using'): boolean {
  const n = code.length;
  let i = 0;
  let allowRegex = true;
  let prevWasDot = false;
  let prevWasExprOp = false;
  let lineBreak = false;
  let lastKw = '';
  const parenStack: boolean[] = [];
  const braceStack: Array<'template' | 'expr' | 'block'> = [];

  function scanTpl(): void {
    while (i < n) {
      const tc = code.charCodeAt(i);
      if (tc === 92 && i + 1 < n) { i += 2; continue; }
      if (tc === 36 && i + 1 < n && code.charCodeAt(i + 1) === 123) {
        i += 2;
        braceStack.push('template');
        allowRegex = true;
        prevWasDot = false;
        prevWasExprOp = true;
        lastKw = '';
        return;
      }
      if (tc === 96) {
        i++;
        allowRegex = false;
        prevWasDot = false;
        prevWasExprOp = false;
        lastKw = '';
        return;
      }
      i++;
    }
  }

  while (i < n) {
    const ch = code.charCodeAt(i);
    if (isUnicodeWsCode(ch)) {
      lineBreak ||= isLineTerminatorCode(ch);
      i++;
      continue;
    }
    if (ch === 47) { // '/'
      if (i + 1 < n && code.charCodeAt(i + 1) === 47) {
        i = skipLineComment(code, i + 2);
        continue;
      }
      if (i + 1 < n && code.charCodeAt(i + 1) === 42) {
        i += 2;
        while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) {
          lineBreak ||= isLineTerminatorCode(code.charCodeAt(i));
          i++;
        }
        i = Math.min(n, i + 2);
        continue;
      }
      lineBreak = false;
      if (allowRegex) {
        i++;
        let inClass = false;
        while (i < n) {
          const rc = code.charCodeAt(i);
          if (rc === 92 && i + 1 < n) { i += 2; continue; }
          if (isLineTerminatorCode(rc)) break;
          if (rc === 91) { inClass = true; i++; continue; }
          if (rc === 93) { inClass = false; i++; continue; }
          if (rc === 47 && !inClass) {
            i++;
            while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i++;
            break;
          }
          i++;
        }
        allowRegex = false;
        prevWasDot = false;
        lastKw = '';
        continue;
      }
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = true;
      lastKw = '';
      continue;
    }
    const afterLineBreak = lineBreak;
    lineBreak = false;
    if (ch === 39 || ch === 34) { // ' or "
      i++;
      while (i < n && code.charCodeAt(i) !== ch && !isLineTerminatorCode(code.charCodeAt(i))) { if (code.charCodeAt(i) === 92 && i + 1 < n) i += 2; else i++; }
      if (i < n) i++;
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (ch === 96) { // `
      i++;
      scanTpl();
      continue;
    }
    if (ch === 123) { // '{'
      braceStack.push(prevWasExprOp ? 'expr' : 'block');
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (ch === 125) { // '}'
      const top = braceStack.length > 0 ? braceStack.pop()! : 'block';
      if (top === 'template') {
        i++;
        scanTpl();
        continue;
      }
      i++;
      allowRegex = top !== 'expr';
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (ch === 40) { // '('
      parenStack.push(lastKw === 'if' || lastKw === 'while' || lastKw === 'for' || lastKw === 'with');
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = true;
      lastKw = '';
      continue;
    }
    if (ch === 41) { // ')'
      allowRegex = parenStack.length > 0 ? parenStack.pop()! : false;
      i++;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (isIdentCode(ch, false)) {
      const start = i;
      i++;
      while (i < n && isIdentCode(code.charCodeAt(i), true)) i++;
      const word = code.slice(start, i);
      if (!prevWasDot && wanted !== 'class' && (word === 'using' || (word === 'accessor' && wanted === 'modern')) &&
          isFollowedByName(code, i)) return true;
      if (wanted === 'class' && !prevWasDot && word === 'class') {
        // Ignore object property keys `{ class: "foo" }` (`:`) and method names `{ class() {} }` (`(`)
        let look = i;
        while (look < n) {
          const lc = code.charCodeAt(look);
          if (isUnicodeWsCode(lc)) { look++; continue; }
          if (lc === 47 && look + 1 < n && code.charCodeAt(look + 1) === 47) {
            look = skipLineComment(code, look + 2);
            continue;
          }
          if (lc === 47 && look + 1 < n && code.charCodeAt(look + 1) === 42) {
            look += 2; while (look + 1 < n && !(code.charCodeAt(look) === 42 && code.charCodeAt(look + 1) === 47)) look++; look = Math.min(n, look + 2); continue;
          }
          break;
        }
        const nc = look < n ? code.charCodeAt(look) : 0;
        if (nc !== 58 && nc !== 40) return true; // 58 === ':', 40 === '('
      }
      allowRegex = !prevWasDot && CLASS_SCAN_REGEX_KWS.has(word);
      prevWasExprOp = allowRegex && word !== 'do' && word !== 'else';
      if (!prevWasDot && word === 'await' && lastKw === 'for') {
        lastKw = 'for';
      } else {
        lastKw = !prevWasDot && (word === 'if' || word === 'while' || word === 'for' || word === 'with') ? word : '';
      }
      prevWasDot = false;
      continue;
    }
    if (ch === 64 && wanted === 'modern') return true; // '@'
    if (ch >= 48 && ch <= 57) {
      i++;
      while (i < n && /[A-Za-z0-9_$.]/.test(code[i])) i++;
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (ch === 93) { // ']'
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      i++;
      continue;
    }
    if ((ch === 43 || ch === 45) && code.charCodeAt(i + 1) === ch) { // '++' or '--'
      // An update after a line break cannot attach to the preceding operand.
      allowRegex ||= afterLineBreak;
      i += 2;
      prevWasDot = false;
      lastKw = '';
      continue;
    }
    if (ch === 33 && !allowRegex && !afterLineBreak && code.charCodeAt(i + 1) !== 61) { // Postfix '!'
      i++;
      continue;
    }
    if (ch === 61 && i + 1 < n && code.charCodeAt(i + 1) === 62) { // '=>'
      i += 2;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    if (ch === 59) { // ';'
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKw = '';
      continue;
    }
    prevWasDot = ch === 46; // '.'
    allowRegex = !prevWasDot;
    prevWasExprOp = !prevWasDot;
    lastKw = '';
    i++;
  }
  return false;
}

function needsClassFieldDelegation(sem: TsconfigSemantics | null, effTarget: string): boolean {
  if (!sem) return false;
  return !sem.definesClassFields || (sem.useDefineForClassFields === true && PRE_ES2022_TARGETS.has(effTarget));
}

const VITE_DEFAULT_INCLUDE = /\.(?:m?ts|[jt]sx)$/;

function isTypeScriptRequired(diagnostics: CompileDiagnostic[] | undefined): boolean {
  const code = diagnostics?.[0]?.code;
  return code === 'TYPESCRIPT_REQUIRED' || code === 'TYPESCRIPT_UNSUPPORTED_VERSION';
}

function extractVueScriptLangExt(cleanId: string, query: string): string | null {
  if (!query || !cleanId.endsWith('.vue')) return null;
  const parts = query.split('&');
  let isVue = false;
  let isScript = false;
  let langExt: string | null = null;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 'vue') isVue = true;
    else if (p === 'type=script') isScript = true;
    else if (p === 'lang.ts' || p === 'lang=ts') langExt = '.ts';
    else if (p === 'lang.tsx' || p === 'lang=tsx') langExt = '.tsx';
    else if (p === 'lang.mts' || p === 'lang=mts') langExt = '.mts';
    else if (p === 'lang.cts' || p === 'lang=cts') langExt = '.cts';
  }
  return isVue && isScript && langExt ? langExt : null;
}

/**
 * Creates a high-throughput, LRU-cached pulsec transform function shared by
 * `@pulsec/vite` and `@pulsec/vitest`.
 */
function createPulsecTransform(options: PulsecTransformOptions = {}): PulsecTransformEngine {
  const skipPlainJs = options.skipPlainJs !== false;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const includeFilter = compileFilter(options.include);
  const excludeFilter = compileFilter(options.exclude);
  const maxCacheSize = options.maxCacheSize ?? 512;
  const cache = maxCacheSize > 0 ? new Map<string, CacheEntry>() : null;
  const stats: PulsecTransformStats = { hits: 0, misses: 0, skipped: 0 };
  const tsconfigOption = options.tsconfig !== undefined ? options.tsconfig : true;

  let sourceMapEnabled = options.sourceMap ?? true;
  let delegateJsx = false;
  let projectRoot: string | null = null;
  const compileBase = {
    mode: options.mode || 'transform',
    target: options.target || 'esnext',
    module: options.module || 'preserve',
    jsx: options.jsx,
    experimentalDecorators: options.experimentalDecorators,
    emitDecoratorMetadata: options.emitDecoratorMetadata,
  };
  // Solid JSX lowering requires ESNext output; Vite/Rolldown handles final target downleveling.
  // Default to 'esnext' instead of inheriting tsconfig target unless the caller explicitly sets `options.target`.
  const explicitTarget = options.target !== undefined || options.jsx === 'solid';
  const explicitJsx = options.jsx !== undefined;
  const explicitExpDec = options.experimentalDecorators !== undefined;
  if (options.experimentalDecorators === false && options.emitDecoratorMetadata === true) {
    throw new Error('[pulsec] emitDecoratorMetadata requires experimentalDecorators');
  }
  const explicitEmitMeta = options.emitDecoratorMetadata !== undefined || options.experimentalDecorators === false;

  const isDefaultBase =
    compileBase.mode === 'transform' &&
    compileBase.target === 'esnext' &&
    compileBase.module === 'preserve' &&
    compileBase.jsx === undefined &&
    !compileBase.experimentalDecorators &&
    !compileBase.emitDecoratorMetadata;
  const reusableMappedOpts: CompileOptions = { file: '', sourceMap: true };
  const reusablePlainOpts: CompileOptions = { file: '' };

  function setSourceMap(enabled: boolean): void {
    if (options.sourceMap === undefined) {
      sourceMapEnabled = Boolean(enabled);
    }
  }

  function setDelegateJsx(enabled: boolean): void {
    if (options.jsx === undefined) {
      delegateJsx = Boolean(enabled);
    }
  }

  function setProjectRoot(rootDir: string): void {
    if (typeof rootDir === 'string' && rootDir.length > 0) {
      projectRoot = rootDir;
    }
  }

  let cacheGeneration = tsconfigGeneration;

  function resolveEffectiveTsconfig(cleanId: string): TsconfigSemantics | null {
    if (tsconfigOption === false) return null;
    const explicit = typeof tsconfigOption === 'string'
      ? path.resolve(projectRoot || process.cwd(), tsconfigOption)
      : null;
    const resolved = explicit ?? findTsconfigPathForDir(path.dirname(cleanId));
    const fallback = explicit ? null : findTsconfigPathForDir(projectRoot);
    const visited = new Set<string>();
    if ((resolved && configChanged(resolved, visited)) || (fallback && configChanged(fallback, visited))) {
      clearTsconfigCache();
    }
    if (cacheGeneration !== tsconfigGeneration) {
      cache?.clear();
      cacheGeneration = tsconfigGeneration;
    }
    return explicit
      ? getTsconfigSemanticsForPath(selectTsconfigForFile(explicit, cleanId))
      : getTsconfigSemanticsForFile(cleanId, projectRoot);
  }

  type ResolvedTarget = {
    virtualId: string;
    cleanId: string;
    sem: TsconfigSemantics | null;
    delegate?: DelegationReason;
  };

  function resolveTransformTarget(id: string): ResolvedTarget | null {
    if (typeof id !== 'string' || id.length === 0 || id.charCodeAt(0) === 0) {
      return null;
    }
    const qIdx = id.indexOf('?');
    let cleanId = id;
    let query = '';
    if (qIdx >= 0) {
      query = id.slice(qIdx + 1);
      if (hasSkipQuery(query)) return null;
      cleanId = id.slice(0, qIdx);
    }

    let isSolidNmJsx = false;
    if (!includeNodeModules && isInNodeModules(cleanId)) {
      if (compileBase.jsx === 'solid' && isSolidJsxNodeModuleFile(cleanId)) {
        isSolidNmJsx = true;
      } else {
        return null;
      }
    }

    let virtualId = cleanId;
    if (!isTransformablePath(cleanId, skipPlainJs)) {
      const vueLangExt = extractVueScriptLangExt(cleanId, query);
      if (vueLangExt) {
        virtualId = cleanId + vueLangExt;
      } else {
        // A declaration file, or a block whose dialect stands at the end of the query (Astro, Vue custom blocks).
        const lang = VITE_DEFAULT_INCLUDE.exec(cleanId) ?? VITE_DEFAULT_INCLUDE.exec(id);
        if (!lang) return null;
        if ((excludeFilter && excludeFilter(cleanId)) || (includeFilter && !includeFilter(cleanId))) return null;
        const named = cleanId.endsWith(lang[0]) ? cleanId : cleanId + lang[0];
        return { virtualId: named, cleanId, sem: resolveEffectiveTsconfig(cleanId), delegate: 'unhandled-id' };
      }
    }

    const isJsxLike = (virtualId.charCodeAt(virtualId.length - 1) | 32) === 120;
    if (excludeFilter && excludeFilter(cleanId)) return null;
    if (includeFilter && !includeFilter(cleanId)) return null;
    if (isJsxLike && delegateJsx) {
      return { virtualId, cleanId, sem: resolveEffectiveTsconfig(cleanId), delegate: 'jsx' };
    }

    let sem: TsconfigSemantics | null = null;
    if (!isSolidNmJsx && tsconfigOption !== false) {
      sem = resolveEffectiveTsconfig(cleanId);
      if (sem) {
        if (!explicitTarget && sem.unsupportedTarget) return { virtualId, cleanId, sem, delegate: 'unsupported-target' };
        if (isJsxLike && !explicitJsx && sem.delegateJsx) return { virtualId, cleanId, sem, delegate: 'jsx' };
      }
    }

    return { virtualId, cleanId, sem };
  }

  function shouldTransform(id: string): string | null {
    const target = resolveTransformTarget(id);
    return target && !target.delegate ? target.virtualId : null;
  }

  function cloneOutput(out: PulsecTransformResult): PulsecTransformResult {
    const map = out.map && typeof out.map === 'object'
      ? {
          ...out.map,
          ...(Array.isArray((out.map as SourceMapLike).sources) ? { sources: (out.map as SourceMapLike).sources!.slice() } : null),
          ...(Array.isArray((out.map as SourceMapLike).sourcesContent) ? { sourcesContent: (out.map as SourceMapLike).sourcesContent!.slice() } : null),
          ...(Array.isArray((out.map as SourceMapLike).names) ? { names: (out.map as SourceMapLike).names!.slice() } : null),
        }
      : out.map;
    return { code: out.code, map };
  }

  function transform(code: string, id: string): PulsecTransformResult | null {
    const outcome = resolve(code, id);
    if (outcome.kind === 'output') return outcome.output;
    if (outcome.kind === 'delegate' && outcome.error) throw outcome.error;
    return null;
  }

function isCtsPath(cleanId: string): boolean {
  const len = cleanId.length;
  return len >= 4 &&
    cleanId.charCodeAt(len - 4) === 46 /* . */ &&
    (cleanId.charCodeAt(len - 3) | 32) === 99 /* c */ &&
    (cleanId.charCodeAt(len - 2) | 32) === 116 /* t */ &&
    (cleanId.charCodeAt(len - 1) | 32) === 115 /* s */;
}

function isElidableTsPath(virtualId: string): boolean {
  const len = virtualId.length;
  if (len < 3) return false;
  const c1 = virtualId.charCodeAt(len - 1) | 32;
  const c2 = virtualId.charCodeAt(len - 2) | 32;
  const c3 = virtualId.charCodeAt(len - 3);
  if (c3 === 46 && c2 === 116 && c1 === 115) return true; // .ts
  if (len >= 4 && virtualId.charCodeAt(len - 4) === 46) {
    const c3l = c3 | 32;
    if (c3l === 109 && c2 === 116 && c1 === 115) return true; // .mts
    if (c3l === 116 && c2 === 115 && c1 === 120) return true; // .tsx
  }
  return false;
}

function resolve(code: string, id: string): TransformOutcome {
    const target = resolveTransformTarget(id);
    if (!target) {
      stats.skipped++;
      return { kind: 'skip' };
    }

    const { virtualId, cleanId, sem } = target;
    if (target.delegate) {
      stats.skipped++;
      // Leave preserved Solid TSX to the external plugin even with an explicit tsconfig path.
      if (target.delegate === 'jsx' && !explicitJsx && sem) {
        const { jsx, jsxImportSource } = sem.compilerOptions;
        if (typeof jsx === 'string' && jsx.trim().toLowerCase() === 'preserve' &&
            typeof jsxImportSource === 'string' && isCoreSolidRuntimeName(jsxImportSource.trim())) {
          return { kind: 'skip' };
        }
      }
      return { kind: 'delegate', reason: target.delegate, id, cleanId, virtualId, sem };
    }

    // Vite does not lower syntax to the tsconfig `target`, so it only decides the default of the class fields.
    const effTarget = compileBase.target;
    const effExpDec = explicitExpDec ? Boolean(compileBase.experimentalDecorators) : Boolean((sem && sem.experimentalDecorators) || compileBase.experimentalDecorators);
    const effEmitMeta = explicitEmitMeta ? Boolean(compileBase.emitDecoratorMetadata) : Boolean((sem && sem.emitDecoratorMetadata) || compileBase.emitDecoratorMetadata);

    // Delegate class declarations when tsconfig class-field semantics differ from ES2022+ native fields.
    // pulsec applies the setting itself for `.cts` (excluded by Vite's default filter) and for decorator
    // metadata, which esbuild cannot emit.
    const needsClassFields = needsClassFieldDelegation(sem, effTarget) && hasClassKeywordOutsideTrivia(code);
    const isCts = isCtsPath(cleanId);
    const isStrip = compileBase.mode === 'strip';
    const ownsClassFields = isCts || (effEmitMeta && !isStrip);
    if (needsClassFields && !ownsClassFields) {
      stats.skipped++;
      return { kind: 'delegate', reason: 'class-fields', id, cleanId, virtualId, sem };
    }
    if (!isCts && !effEmitMeta && hasModernSyntaxOutsideTrivia(code, !effExpDec)) {
      stats.skipped++;
      return { kind: 'delegate', reason: 'syntax', id, cleanId, virtualId, sem };
    }
    // Strip mode cannot rewrite fields. It rejects an explicit setting, and keeps the fields for a default one.
    const effUseDefineForClassFields = needsClassFields && sem && !(isStrip && sem.useDefineForClassFields === undefined)
      ? sem.definesClassFields
      : undefined;

    const effJsx = explicitJsx ? compileBase.jsx : (sem && sem.jsx !== undefined ? sem.jsx : compileBase.jsx);

    // Imports that only types read are dropped unless the tsconfig keeps them. Strip mode cannot drop them, and with
    // preserved JSX that is left to the transform that lowers the JSX.
    const elidesImports =
      !isStrip &&
      !(sem && sem.verbatimModuleSyntax === true) &&
      isElidableTsPath(virtualId) &&
      !(effJsx === 'preserve' && (virtualId.charCodeAt(virtualId.length - 1) | 32) === 120) &&
      (code.includes('import') || code.includes('from')) &&
      /\b(?:import|from)\b/.test(code);

    const isFastDefault =
      isDefaultBase &&
      !elidesImports &&
      effTarget === 'esnext' &&
      effJsx === undefined &&
      !effExpDec &&
      !effEmitMeta &&
      effUseDefineForClassFields === undefined;

    const useMap = Boolean(sourceMapEnabled);
    const cacheKey = cache
      ? `${virtualId}\0${useMap ? 1 : 0}${isFastDefault ? '' : `\0${effTarget}\0${effJsx || ''}\0${effExpDec ? 1 : 0}${effEmitMeta ? 1 : 0}\0${effUseDefineForClassFields === undefined ? '' : (effUseDefineForClassFields ? '1' : '0')}${elidesImports ? 'e' : ''}`}`
      : null;
    if (cache && cacheKey) {
      const entry = cache.get(cacheKey);
      if (entry && entry.code === code) {
        // Refresh LRU order and return an isolated copy.
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
        stats.hits++;
        return { kind: 'output', output: cloneOutput(entry.output) };
      }
      stats.misses++;
    }

    // Preserve undefined for unset optional flags so pulsec hits its fastest native V8 path.
    let compileOpts: CompileOptions;
    if (isFastDefault) {
      compileOpts = useMap ? reusableMappedOpts : reusablePlainOpts;
      compileOpts.file = virtualId;
    } else if (compileBase.mode === 'strip') {
      if (effUseDefineForClassFields !== undefined) {
        const err: NodeError = new Error(
          `[pulsec] UNSUPPORTED_CLASS_FIELDS: Cannot apply useDefineForClassFields=${effUseDefineForClassFields} in strip mode (${virtualId})`
        );
        err.id = cleanId;
        throw err;
      }
      compileOpts = { file: virtualId, mode: 'strip', target: 'esnext', module: 'preserve' };
    } else {
      compileOpts = {
        file: virtualId,
        mode: compileBase.mode,
        target: effTarget,
        module: compileBase.module,
      };
      if (effJsx !== undefined) compileOpts.jsx = effJsx;
      if (useMap) compileOpts.sourceMap = true;
      if (effExpDec || effEmitMeta) compileOpts.experimentalDecorators = true;
      if (effEmitMeta) compileOpts.emitDecoratorMetadata = true;
      if (effUseDefineForClassFields !== undefined) compileOpts.useDefineForClassFields = effUseDefineForClassFields;
      if (elidesImports) compileOpts.verbatimModuleSyntax = false;
    }
    if (options.cacheDir !== undefined) compileOpts.cacheDir = options.cacheDir;
    const res = compile(code, compileOpts);

    if (res.code === null) {
      const first = (res.diagnostics && res.diagnostics[0]) || { code: 'COMPILE_ERROR', message: 'Compilation failed', start: 0 };
      const loc = offsetToLineColumn(code, first.start);
      const err: NodeError = new Error(`[pulsec] ${first.code}: ${first.message} (${virtualId}:${loc.line}:${loc.column})`);
      err.id = cleanId;
      err.loc = { file: cleanId, line: loc.line, column: loc.column };
      err.diagnostics = res.diagnostics;
      if (isTypeScriptRequired(res.diagnostics)) {
        stats.skipped++;
        return { kind: 'delegate', reason: 'typescript', id, cleanId, virtualId, sem, error: err };
      }
      throw err;
    }

    const output: PulsecTransformResult = {
      code: res.code,
      map: useMap ? (res.sourceMap || { mappings: '' }) : { mappings: '' },
    };

    if (cache && cacheKey) {
      if (cache.has(cacheKey)) {
        cache.delete(cacheKey);
      } else if (cache.size >= maxCacheSize) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(cacheKey, { code, output });
      return { kind: 'output', output: cloneOutput(output) };
    }

    return { kind: 'output', output };
  }

  return {
    transform,
    resolve,
    shouldTransform,
    setSourceMap,
    setDelegateJsx,
    setProjectRoot,
    get sourceMap() {
      return Boolean(sourceMapEnabled);
    },
    stats,
    clearCache() {
      if (cache) cache.clear();
      stats.hits = 0;
      stats.misses = 0;
      stats.skipped = 0;
    },
  };
}

// Config resolution uses manifest order, including TypeScript's types condition.
const CONFIG_CONDITIONS = new Set(['types', 'require', 'node', 'default']);

function configExport(value: unknown, subpath: string = '.'): string | null {
  if (typeof value === 'string') return subpath === '.' && value.startsWith('./') ? value : null;
  if (!value || typeof value !== 'object') return null;
  const map = value as Record<string, unknown>;
  const keys = Object.keys(map);
  if (keys.some(key => key.startsWith('.'))) {
    if (Object.hasOwn(map, subpath)) return configExport(map[subpath]);
    // Match the most specific wildcard before evaluating its conditions.
    const patterns = keys.filter(key => key.includes('*'));
    patterns.sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length);
    for (const pattern of patterns) {
      const [prefix, suffix] = pattern.split('*');
      if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix) || subpath.length < pattern.length) continue;
      const match = subpath.slice(prefix.length, subpath.length - suffix.length);
      return configExport(map[pattern])?.replaceAll('*', () => match) ?? null;
    }
    return null;
  }
  if (subpath !== '.') return null;
  for (const [key, branch] of Object.entries(map)) {
    if (!Array.isArray(value) && !CONFIG_CONDITIONS.has(key)) continue;
    const target = configExport(branch);
    if (target) return target;
  }
  return null;
}

/**
 * Lightweight check for non-react `jsxImportSource` across `tsconfig.json` and its
 * `extends` chain without loading the TypeScript compiler.
 */
function resolveTsconfigExtends(fromDir: string, spec: string, inputs: Map<string, string>): string | null {
  const isRelOrAbs = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || path.isAbsolute(spec);
  if (isRelOrAbs) {
    const candidate = path.resolve(fromDir, spec);
    const paths = [candidate];
    if (!candidate.endsWith('.json')) paths.push(candidate + '.json');
    paths.push(path.join(candidate, 'tsconfig.json'));
    for (const file of paths) {
      inputs.set(file, configStamp(file));
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
    return null;
  }
  // Node resolves JavaScript main entries before TypeScript config defaults.
  const parts = spec.split('/');
  const name = parts.slice(0, spec.startsWith('@') ? 2 : 1).join('/');
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const root = path.join(dir, 'node_modules', name);
    const manifest = path.join(root, 'package.json');
    inputs.set(manifest, configStamp(manifest));
    const candidates = name === spec ? [path.join(root, 'tsconfig.json')] : [];
    if (inputs.get(manifest)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg.exports != null) {
          const target = configExport(pkg.exports, '.' + spec.slice(name.length));
          if (!target || target.slice(2).split(/[\\/]/).some(part => part === '..' || part === 'node_modules')) return null;
          const file = path.resolve(root, target);
          inputs.set(file, configStamp(file));
          return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
        }
        if (name === spec && typeof pkg.tsconfig === 'string') {
          candidates.unshift(path.resolve(root, pkg.tsconfig));
          if (!pkg.tsconfig.endsWith('.json')) candidates.unshift(path.resolve(root, pkg.tsconfig + '.json'));
        }
      } catch {
        // Fall back to the conventional config name.
      }
    }
    for (const file of candidates) {
      inputs.set(file, configStamp(file));
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
    if (inputs.get(manifest) || path.dirname(dir) === dir) break;
  }
  const pkgs = spec.endsWith('.json') ? [spec] : [spec, `${spec}.json`, `${spec}/tsconfig.json`];
  for (let i = 0; i < pkgs.length; i++) {
    try {
      return require.resolve(pkgs[i], { paths: [fromDir] });
    } catch {
      // try next
    }
  }
  // A missing package can be installed at any ancestor of the extending config.
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    for (const name of [...pkgs, spec + '/package.json']) {
      const file = path.join(dir, 'node_modules', name);
      inputs.set(file, configStamp(file));
    }
    if (path.dirname(dir) === dir) break;
  }
  return null;
}

function stripJsonc(input: string): string {
  let out = '';
  const len = input.length;
  let i = 0;
  while (i < len) {
    const ch = input[i];
    if (ch === '"') {
      const start = i++;
      while (i < len && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else i++;
      }
      if (i < len) i++;
      out += input.slice(start, i);
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  const clen = out.length;
  i = 0;
  while (i < clen) {
    const ch = out[i];
    if (ch === '"') {
      const start = i++;
      while (i < clen && out[i] !== '"') {
        if (out[i] === '\\') i += 2;
        else i++;
      }
      if (i < clen) i++;
      cleaned += out.slice(start, i);
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < clen && (out[j] === ' ' || out[j] === '\t' || out[j] === '\n' || out[j] === '\r')) j++;
      if (out[j] === '}' || out[j] === ']') {
        i++;
        continue;
      }
    }
    cleaned += ch;
    i++;
  }
  return cleaned;
}

interface TsconfigPatterns {
  baseDir: string;
  patterns: string[];
}

interface TsconfigProject {
  options: Record<string, unknown>;
  files?: TsconfigPatterns;
  include?: TsconfigPatterns;
  exclude?: TsconfigPatterns;
  /** Referenced tsconfig files. They are not inherited through `extends`. */
  references: string[];
}

function readTsconfigReferences(value: unknown, baseDir: string): string[] {
  if (!Array.isArray(value)) return [];
  const paths: string[] = [];
  for (const entry of value) {
    const spec: unknown = entry && typeof entry === 'object' ? (entry as { path?: unknown }).path : undefined;
    if (typeof spec !== 'string' || spec.length === 0) continue;
    const target = path.resolve(baseDir, spec);
    paths.push(target.toLowerCase().endsWith('.json') ? target : path.join(target, 'tsconfig.json'));
  }
  return paths;
}

function readTsconfigProject(configPath: string, ancestors: Set<string>, inputs: Map<string, string>): TsconfigProject {
  inputs.set(configPath, configStamp(configPath));
  const project: TsconfigProject = { options: {}, references: [] };
  try {
    const real = fs.realpathSync(configPath);
    if (ancestors.has(real)) return project;
    ancestors.add(real);
    try {
      const parsed: unknown = JSON.parse(stripJsonc(fs.readFileSync(real, 'utf8')));
      if (!parsed || typeof parsed !== 'object') return project;
      const record = parsed as Record<string, unknown>;
      if (record.extends) {
        const specs = Array.isArray(record.extends) ? record.extends : [record.extends];
        for (let i = 0; i < specs.length; i++) {
          if (typeof specs[i] !== 'string') continue;
          const nextPath = resolveTsconfigExtends(path.dirname(real), specs[i] as string, inputs);
          if (nextPath) {
            const base = readTsconfigProject(nextPath, ancestors, inputs);
            Object.assign(project.options, base.options);
            for (const key of ['files', 'include', 'exclude'] as const) {
              if (base[key]) project[key] = base[key];
            }
          }
        }
      }
      if (record.compilerOptions && typeof record.compilerOptions === 'object') {
        Object.assign(project.options, record.compilerOptions);
      }
      const baseDir = path.dirname(configPath);
      for (const key of ['files', 'include', 'exclude'] as const) {
        const list = record[key];
        if (Array.isArray(list)) {
          project[key] = { baseDir, patterns: list.filter((item): item is string => typeof item === 'string') };
        }
      }
      project.references = readTsconfigReferences(record.references, baseDir);
      return project;
    } finally {
      ancestors.delete(real);
    }
  } catch {
    return { options: {}, references: [] };
  }
}

const PATH_CASE_FLAG = process.platform === 'darwin' || process.platform === 'win32' ? 'i' : '';

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

// Compiles an `include` or `exclude` pattern. As in TypeScript, wildcards of `include` do not enter hidden or
// package directories, and a pattern that names a directory covers everything below it.
function tsconfigPatternToRegex(absolute: string, isInclude: boolean): RegExp {
  const segments = toPosixPath(absolute).replace(/\/+$/, '').split('/');
  let source = '^';
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    if (segment === '**') {
      const skipped = isInclude ? '(?!\\.|(?:node_modules|bower_components|jspm_packages)/)' : '';
      source += isLast ? `(?:${skipped}[^/]+/)*[^/]+` : `(?:${skipped}[^/]+/)*`;
      continue;
    }
    source += segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    if (!isLast) source += '/';
  }
  const last = segments[segments.length - 1];
  const namesDirectory = !isInclude || (last !== '**' && !/[*?.]/.test(last));
  return new RegExp(source + (namesDirectory ? '(?:/.*)?$' : '$'), PATH_CASE_FLAG);
}

function resolveTsconfigPattern(spec: string, baseDir: string, configDir: string): string {
  return path.resolve(baseDir, spec.replace(/^\$\{configDir\}/i, () => configDir));
}

function createTsconfigMatcher(project: TsconfigProject, configPath: string): (filePath: string) => boolean {
  const configDir = path.dirname(configPath);
  const compilePatterns = (list: TsconfigPatterns, isInclude: boolean): RegExp[] =>
    list.patterns.map(spec => tsconfigPatternToRegex(resolveTsconfigPattern(spec, list.baseDir, configDir), isInclude));
  const { files } = project;
  const foldCase = (value: string): string => (PATH_CASE_FLAG ? value.toLowerCase() : value);
  const fileSet = new Set(
    (files?.patterns ?? []).map(spec => foldCase(toPosixPath(resolveTsconfigPattern(spec, files!.baseDir, configDir)))),
  );
  const include = project.include ?? { baseDir: configDir, patterns: files ? [] : ['**/*'] };
  const outputDirs = [project.options.outDir, project.options.declarationDir]
    .filter((dir): dir is string => typeof dir === 'string' && dir.length > 0);
  const exclude = project.exclude ??
    { baseDir: configDir, patterns: ['node_modules', 'bower_components', 'jspm_packages', ...outputDirs] };
  const included = compilePatterns(include, true);
  const excluded = compilePatterns(exclude, false);
  return filePath => {
    const file = toPosixPath(filePath);
    return fileSet.has(foldCase(file)) || (included.some(re => re.test(file)) && !excluded.some(re => re.test(file)));
  };
}

function interpretTsconfigSemantics(co: Record<string, unknown> | null | undefined): TsconfigSemantics | null {
  if (!co || typeof co !== 'object') return null;

  let delegateJsx = false;
  let jsx: string | undefined;
  const rawImportSource = typeof co.jsxImportSource === 'string' ? co.jsxImportSource.trim() : '';
  const hasCustomImportSource = Boolean(rawImportSource && rawImportSource.toLowerCase() !== 'react');
  const rawFactory = typeof co.jsxFactory === 'string' ? co.jsxFactory.trim() : '';
  const hasCustomFactory = Boolean(rawFactory && rawFactory !== 'React.createElement');
  const rawFragFactory = typeof co.jsxFragmentFactory === 'string' ? co.jsxFragmentFactory.trim() : '';
  const hasCustomFragFactory = Boolean(rawFragFactory && rawFragFactory !== 'React.Fragment');

  const rawJsx = typeof co.jsx === 'string' ? co.jsx.trim().toLowerCase() : '';
  if (hasCustomImportSource || hasCustomFactory || hasCustomFragFactory || rawJsx === 'react-jsxdev') {
    delegateJsx = true;
  } else if (rawJsx === 'preserve' || rawJsx === 'react-native') {
    jsx = 'preserve';
  } else if (rawJsx === 'react') {
    jsx = 'classic';
  } else if (rawJsx === 'react-jsx') {
    jsx = 'automatic';
  }

  let target: string | undefined;
  let unsupportedTarget = false;
  if (typeof co.target === 'string' && co.target.trim().length > 0) {
    const normTarget = co.target.trim().toLowerCase();
    if (SUPPORTED_TARGETS.has(normTarget)) {
      target = normTarget;
    } else {
      unsupportedTarget = true;
    }
  }

  const experimentalDecorators = co.experimentalDecorators === true;
  const emitDecoratorMetadata = co.emitDecoratorMetadata === true;
  const useDefineForClassFields = typeof co.useDefineForClassFields === 'boolean'
    ? co.useDefineForClassFields
    : undefined;
  const verbatimModuleSyntax = typeof co.verbatimModuleSyntax === 'boolean'
    ? co.verbatimModuleSyntax
    : undefined;
  // Without a `target`, TypeScript 5 and Vite assign the fields.
  const definesClassFields = useDefineForClassFields ?? (target !== undefined && !PRE_ES2022_TARGETS.has(target));

  return {
    jsx,
    delegateJsx,
    hasCustomImportSource,
    target,
    unsupportedTarget,
    experimentalDecorators,
    emitDecoratorMetadata,
    useDefineForClassFields,
    definesClassFields,
    compilerOptions: co,
    verbatimModuleSyntax,
  };
}

let tsconfigGeneration = 0;

function configStamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}`;
  } catch {
    return '';
  }
}

// Check previously visited references before reusing a cached project selection.
function configChanged(file: string, visited: Set<string>): boolean {
  const loaded = tsconfigPathCache.get(file);
  if (!loaded || visited.has(file)) return false;
  visited.add(file);
  for (const [input, stamp] of loaded.inputs) {
    if (configStamp(input) !== stamp) return true;
  }
  return loaded.references.some(reference => configChanged(reference, visited));
}

interface LoadedTsconfig {
  inputs: Map<string, string>;
  sem: TsconfigSemantics | null;
  references: string[];
  includes(filePath: string): boolean;
}

const tsconfigPathCache = new Map<string, LoadedTsconfig>();
const dirTsconfigCache = new Map<string, { found: string | null; missing: string[] }>();
const fileTsconfigCache = new Map<string, string>();

function loadTsconfig(tcPath: string): LoadedTsconfig {
  const cached = tsconfigPathCache.get(tcPath);
  if (cached) return cached;
  const inputs = new Map<string, string>();
  let loaded: LoadedTsconfig = { inputs, sem: null, references: [], includes: () => false };
  try {
    if (fs.existsSync(tcPath)) {
      const project = readTsconfigProject(tcPath, new Set(), inputs);
      let matcher: ((filePath: string) => boolean) | undefined;
      loaded = {
        inputs,
        sem: interpretTsconfigSemantics(project.options),
        references: project.references,
        includes: filePath => (matcher ??= createTsconfigMatcher(project, tcPath))(filePath),
      };
    }
  } catch {
    // An unreadable tsconfig counts as absent.
  }
  if (!inputs.has(tcPath)) inputs.set(tcPath, '');
  tsconfigPathCache.set(tcPath, loaded);
  return loaded;
}

function getTsconfigSemanticsForPath(tcPath: string | null | undefined): TsconfigSemantics | null {
  return tcPath ? loadTsconfig(tcPath).sem : null;
}

// Finds the tsconfig that includes the file, in `tcPath` itself and then in its references, each visited once.
function findIncludingTsconfig(tcPath: string, candidates: readonly string[], visited: Set<string>): string | null {
  if (visited.has(tcPath)) return null;
  visited.add(tcPath);
  const loaded = loadTsconfig(tcPath);
  if (candidates.some(candidate => loaded.includes(candidate))) return tcPath;
  for (const reference of loaded.references) {
    const found = findIncludingTsconfig(reference, candidates, visited);
    if (found) return found;
  }
  return null;
}

// A solution-style tsconfig (`"files": []` and `references`) leaves its files to the projects it references.
function selectTsconfigForFile(tcPath: string, filePath: string): string {
  if (loadTsconfig(tcPath).references.length === 0) return tcPath;
  const key = `${tcPath}\0${filePath}`;
  const cached = fileTsconfigCache.get(key);
  if (cached !== undefined) return cached;
  const candidates = [filePath];
  try {
    const real = fs.realpathSync(filePath);
    if (real !== filePath) candidates.push(real);
  } catch {
    // A virtual module has no real path.
  }
  const selected = findIncludingTsconfig(tcPath, candidates, new Set()) ?? tcPath;
  fileTsconfigCache.set(key, selected);
  return selected;
}

function findTsconfigPathForDir(startDir: string | null | undefined): string | null {
  if (!startDir || !path.isAbsolute(startDir)) return null;
  const cached = dirTsconfigCache.get(startDir);
  if (cached) {
    if (!cached.missing.some(file => fs.existsSync(file))) return cached.found;
    clearTsconfigCache();
  }
  const missing: string[] = [];
  let found: string | null = null;
  for (let cur = startDir; ; cur = path.dirname(cur)) {
    const tcPath = path.join(cur, 'tsconfig.json');
    if (fs.existsSync(tcPath)) {
      found = tcPath;
      break;
    }
    missing.push(tcPath);
    if (path.dirname(cur) === cur) break;
  }
  dirTsconfigCache.set(startDir, { found, missing });
  return found;
}

function getTsconfigSemanticsForDir(startDir: string | null | undefined): TsconfigSemantics | null {
  return getTsconfigSemanticsForPath(findTsconfigPathForDir(startDir));
}

function getTsconfigSemanticsForFile(filePath: string, fallbackRoot: string | null): TsconfigSemantics | null {
  if (path.isAbsolute(filePath)) {
    const tcPath = findTsconfigPathForDir(path.dirname(filePath));
    const sem = tcPath ? getTsconfigSemanticsForPath(selectTsconfigForFile(tcPath, filePath)) : null;
    if (sem !== null) return sem;
  }
  if (fallbackRoot && path.isAbsolute(fallbackRoot)) {
    return getTsconfigSemanticsForDir(fallbackRoot);
  }
  return null;
}

function hasCustomTsconfigJsxImportSource(rootDir?: string): boolean {
  try {
    const tcPath = path.join(rootDir || process.cwd(), 'tsconfig.json');
    const sem = getTsconfigSemanticsForPath(tcPath);
    return Boolean(sem && sem.delegateJsx);
  } catch {
    return false;
  }
}

function isSemIncompatibleForBuiltinExclude(sem: TsconfigSemantics | null, explicitTarget: string | undefined): boolean {
  if (!sem) return false;
  if (explicitTarget === undefined && sem.unsupportedTarget) return true;
  // A default that differs from native fields is settled per file, inside the transform hook.
  if (sem.useDefineForClassFields === undefined) return false;
  return needsClassFieldDelegation(sem, explicitTarget ?? 'esnext');
}

const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.worktree', 'coverage', '.vite']);

function hasIncompatibleProjectTsconfig(
  rootDir: string | undefined,
  tsconfigOption: boolean | string,
  explicitTarget: string | undefined,
): boolean {
  if (tsconfigOption === false) return false;
  const root = path.resolve(rootDir || process.cwd());
  if (typeof tsconfigOption === 'string') {
    const resolved = path.isAbsolute(tsconfigOption) ? tsconfigOption : path.resolve(root, tsconfigOption);
    return isSemIncompatibleForBuiltinExclude(getTsconfigSemanticsForPath(resolved), explicitTarget);
  }
  const rootSem = getTsconfigSemanticsForDir(root);
  if (isSemIncompatibleForBuiltinExclude(rootSem, explicitTarget)) return true;

  // Scan project subdirectories for nested tsconfig.json overrides that may delegate `.ts` files.
  const seenDirs = new Set<string>();
  const stack: string[] = [root];
  let visitedDirs = 0;
  const MAX_SCAN_DIRS = 512;
  while (stack.length > 0) {
    if (visitedDirs >= MAX_SCAN_DIRS) {
      // Fail safe: if project tree exceeds scan cap, keep built-in transpiler active.
      return true;
    }
    const dir = stack.pop()!;
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (seenDirs.has(real)) continue;
    seenDirs.add(real);
    visitedDirs++;

    let entries: import('node:fs').Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      if (ent.name === 'tsconfig.json' && dir !== root && (ent.isFile() || ent.isSymbolicLink())) {
        const subSem = getTsconfigSemanticsForPath(path.join(dir, 'tsconfig.json'));
        if (isSemIncompatibleForBuiltinExclude(subSem, explicitTarget)) return true;
      } else if (ent.isDirectory() && !SKIP_SCAN_DIRS.has(ent.name)) {
        stack.push(path.join(dir, ent.name));
      }
    }
  }
  return false;
}

function stripQueryAndHash(id: string): string {
  const qIdx = id.indexOf('?');
  const hIdx = id.indexOf('#');
  let end = id.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return end < id.length ? id.slice(0, end) : id;
}

function isInNodeModules(cleanId: string): boolean {
  return cleanId.includes('node_modules') && (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\'));
}

function isSolidJsxSpecifier(value: string): boolean {
  const lower = stripQueryAndHash(value).toLowerCase();
  return (lower.endsWith('.jsx') || lower.endsWith('.tsx')) && !lower.endsWith('.d.tsx');
}

function exportsHasSolidJsx(node: unknown, insideSolid: boolean, depth: number): boolean {
  if (depth > 16 || node === null || node === undefined) return false;
  if (typeof node === 'string') {
    return insideSolid && isSolidJsxSpecifier(node);
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (exportsHasSolidJsx(node[i], insideSolid, depth + 1)) return true;
    }
    return false;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    const keys = Object.keys(rec);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (exportsHasSolidJsx(rec[k], insideSolid || k === 'solid', depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function isCoreSolidRuntimeName(name: string): boolean {
  return name === 'solid-js' || name.startsWith('solid-js/');
}

function hasSolidJsxEntry(pkgJson: Record<string, unknown>): boolean {
  if (typeof pkgJson.name === 'string' && isCoreSolidRuntimeName(pkgJson.name)) {
    return false;
  }
  if (typeof pkgJson.solid === 'string' && isSolidJsxSpecifier(pkgJson.solid)) {
    return true;
  }
  if (pkgJson.exports !== undefined && exportsHasSolidJsx(pkgJson.exports, false, 0)) {
    return true;
  }
  return false;
}

function readPackageJsonObject(pkgJsonPath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const solidDirCache = new Map<string, boolean>();
const solidRootPkgsCache = new Map<string, string[]>();

function isSolidJsxNodeModuleFile(id: string): boolean {
  if (typeof id !== 'string' || id.length === 0) return false;
  const cleanId = stripQueryAndHash(id);
  if (!isInNodeModules(cleanId) || !isSolidJsxSpecifier(cleanId)) return false;

  const startDir = path.dirname(cleanId);
  const cached = solidDirCache.get(startDir);
  if (cached !== undefined) return cached;

  const visited: string[] = [];
  let cur = startDir;
  let result = false;
  while (true) {
    const hit = solidDirCache.get(cur);
    if (hit !== undefined) {
      result = hit;
      break;
    }
    if (path.basename(cur) === 'node_modules') {
      result = false;
      break;
    }
    visited.push(cur);
    const pkgJsonPath = path.join(cur, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      const pkg = readPackageJsonObject(pkgJsonPath);
      if (pkg) {
        if (hasSolidJsxEntry(pkg)) {
          result = true;
          break;
        }
        // Skip bare subdirectory markers such as `{"type": "module"}` inside `dist/`.
        if (typeof pkg.name === 'string' && pkg.name.length > 0) {
          result = false;
          break;
        }
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  for (let i = 0; i < visited.length; i++) {
    solidDirCache.set(visited[i], result);
  }
  return result;
}

function isSafePackageName(name: string): boolean {
  if (!name || name.length === 0 || name.startsWith('/') || name.includes('\\')) return false;
  const parts = name.split('/');
  if (name.startsWith('@')) {
    if (parts.length !== 2) return false;
    const scope = parts[0];
    const pkg = parts[1];
    return scope.length > 1 && scope !== '@.' && scope !== '@..' && pkg.length > 0 && pkg !== '.' && pkg !== '..';
  }
  if (parts.length !== 1) return false;
  const pkg = parts[0];
  return pkg.length > 0 && pkg !== '.' && pkg !== '..';
}

const RUNTIME_DEP_FIELDS: readonly string[] = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const DEV_DEP_FIELDS: readonly string[] = ['devDependencies'];

function collectDependencyNames(pkg: Record<string, unknown>, fields: readonly string[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const deps = pkg[fields[i]];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
      const keys = Object.keys(deps as Record<string, unknown>);
      for (let j = 0; j < keys.length; j++) {
        if (isSafePackageName(keys[j])) {
          names.push(keys[j]);
        }
      }
    }
  }
  return names;
}

function resolveNodeModulePkgJson(fromDir: string, depName: string): string | null {
  const segs = depName.split('/');
  let cur = fromDir;
  while (true) {
    const candidate = path.join(cur, 'node_modules', ...segs, 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function detectSolidJsxPackages(rootDir: string | undefined): string[] {
  const root = path.resolve(rootDir || process.cwd());
  const cached = solidRootPkgsCache.get(root);
  if (cached !== undefined) return cached.slice();

  const rootPkgPath = path.join(root, 'package.json');
  const rootPkg = readPackageJsonObject(rootPkgPath);
  if (!rootPkg) {
    solidRootPkgsCache.set(root, []);
    return [];
  }

  const found = new Set<string>();
  const visitedReal = new Set<string>();
  // Prioritize runtime dependencies (and their transitive deps) ahead of devDependencies
  // so large devDependency trees cannot exhaust MAX_VISITED before runtime Solid packages.
  const runtimeQueue: Array<{ name: string; fromDir: string; depth: number }> = [];
  const devQueue: Array<{ name: string; fromDir: string; depth: number }> = [];
  const runtimeDeps = collectDependencyNames(rootPkg, RUNTIME_DEP_FIELDS);
  for (let i = 0; i < runtimeDeps.length; i++) {
    runtimeQueue.push({ name: runtimeDeps[i], fromDir: root, depth: 0 });
  }
  const devDeps = collectDependencyNames(rootPkg, DEV_DEP_FIELDS);
  for (let i = 0; i < devDeps.length; i++) {
    devQueue.push({ name: devDeps[i], fromDir: root, depth: 0 });
  }

  const MAX_DEPTH = 2;
  const MAX_VISITED = 512;
  let runtimeHead = 0;
  let devHead = 0;
  while ((runtimeHead < runtimeQueue.length || devHead < devQueue.length) && visitedReal.size < MAX_VISITED) {
    const fromRuntime = runtimeHead < runtimeQueue.length;
    const item = fromRuntime ? runtimeQueue[runtimeHead++] : devQueue[devHead++];
    if (isCoreSolidRuntimeName(item.name)) continue;

    const pkgJsonPath = resolveNodeModulePkgJson(item.fromDir, item.name);
    if (!pkgJsonPath) continue;

    let realPath: string;
    try {
      realPath = fs.realpathSync(pkgJsonPath);
    } catch {
      continue;
    }
    if (visitedReal.has(realPath)) continue;
    visitedReal.add(realPath);

    const pkg = readPackageJsonObject(realPath);
    if (!pkg) continue;

    if (hasSolidJsxEntry(pkg)) {
      found.add(item.name);
      if (typeof pkg.name === 'string' && isSafePackageName(pkg.name) && !isCoreSolidRuntimeName(pkg.name)) {
        found.add(pkg.name);
      }
    }

    if (item.depth < MAX_DEPTH) {
      const nextFromDir = path.dirname(realPath);
      const childDeps = collectDependencyNames(pkg, RUNTIME_DEP_FIELDS);
      const targetQueue = fromRuntime ? runtimeQueue : devQueue;
      for (let i = 0; i < childDeps.length; i++) {
        targetQueue.push({ name: childDeps[i], fromDir: nextFromDir, depth: item.depth + 1 });
      }
    }
  }

  const result = Array.from(found).sort();
  solidRootPkgsCache.set(root, result);
  return result.slice();
}

function escapeRegExpSegment(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The modules that pulsec takes over from the built-in transform. Only the path in front of `?` counts: the block of an
 * Astro or Vue file ends in `lang.ts` too and stays with Vite, as do declaration files.
 */
function buildBuiltinExcludeRegex(includesJsx: boolean, includeNodeModules: boolean): RegExp {
  const outsideNodeModules = includeNodeModules ? '' : '(?![^?]*[\\/\\\\]node_modules[\\/\\\\])';
  const extensions = includesJsx ? '[cm]?ts|tsx|jsx' : '[cm]?ts';
  return new RegExp(`^${outsideNodeModules}[^?]*(?<!\\.d)\\.(?:${extensions})(?:\\?|$)`, 'i');
}

function buildSolidJsxPackageExcludeRegex(pkgNames: readonly string[]): RegExp | null {
  if (!pkgNames || pkgNames.length === 0) return null;
  const alternatives: string[] = [];
  for (let i = 0; i < pkgNames.length; i++) {
    const name = pkgNames[i];
    if (!name || isCoreSolidRuntimeName(name)) continue;
    alternatives.push(name.split('/').map(escapeRegExpSegment).join('(?:\\/|\\\\)'));
  }
  if (alternatives.length === 0) return null;
  return new RegExp(
    `(?:\\/|\\\\)node_modules(?:\\/|\\\\)(?:${alternatives.join('|')})(?:\\/|\\\\)(?:(?!node_modules(?:\\/|\\\\))[^/\\\\]+(?:\\/|\\\\))*[^/\\\\]*\\.(?:[jt]sx)(?:\\?|$)`,
    'i',
  );
}

function clearSolidPkgCache(): void {
  solidDirCache.clear();
  solidRootPkgsCache.clear();
}

function clearTsconfigCache(): void {
  tsconfigGeneration++;
  tsconfigPathCache.clear();
  dirTsconfigCache.clear();
  fileTsconfigCache.clear();
  clearSolidPkgCache();
}

module.exports = {
  createPulsecTransform,
  createBuiltinDelegate: (options: PulsecTransformOptions, isVitest: boolean): BuiltinDelegate =>
    createBuiltinDelegate(options, compile, isVitest),
  buildBuiltinExcludeRegex,
  isTransformablePath,
  hasSkipQuery,
  offsetToLineColumn,
  hasCustomTsconfigJsxImportSource,
  getTsconfigSemanticsForPath,
  getTsconfigSemanticsForDir,
  hasIncompatibleProjectTsconfig,
  isSolidJsxNodeModuleFile,
  detectSolidJsxPackages,
  buildSolidJsxPackageExcludeRegex,
  clearSolidPkgCache,
  clearTsconfigCache,
};
