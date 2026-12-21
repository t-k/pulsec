'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type CompileDiagnostic = {
  code: string;
  message: string;
  start?: number;
  end?: number;
};

type SourceMapLike = {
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

export interface PulsecTransformEngine {
  transform(code: string, id: string): PulsecTransformResult | null;
  shouldTransform(id: string): string | null;
  setSourceMap(enabled: boolean): void;
  setDelegateJsx(enabled: boolean): void;
  setProjectRoot(rootDir: string): void;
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

const SKIP_QUERIES = ['raw', 'url', 'worker', 'sharedworker', 'inline', 'init', 'wasm'];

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

function hasClassKeywordOutsideTrivia(code: string): boolean {
  if (!code.includes('class')) return false;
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
      while (i < n && code.charCodeAt(i) !== ch) { if (code.charCodeAt(i) === 92 && i + 1 < n) i += 2; else i++; }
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
      if (!prevWasDot && word === 'class') {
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
  if (sem.useDefineForClassFields === false) return true;
  if (sem.useDefineForClassFields === true && PRE_ES2022_TARGETS.has(effTarget)) return true;
  return false;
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
  const explicitEmitMeta = options.emitDecoratorMetadata !== undefined;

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

  function resolveEffectiveTsconfig(cleanId: string): TsconfigSemantics | null {
    if (tsconfigOption === false) return null;
    if (typeof tsconfigOption === 'string') {
      const resolved = path.isAbsolute(tsconfigOption)
        ? tsconfigOption
        : path.resolve(projectRoot || process.cwd(), tsconfigOption);
      return getTsconfigSemanticsForPath(resolved);
    }
    return getTsconfigSemanticsForFile(cleanId, projectRoot);
  }

  function resolveTransformTarget(id: string): { virtualId: string; cleanId: string; sem: TsconfigSemantics | null } | null {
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
      if (!vueLangExt) return null;
      virtualId = cleanId + vueLangExt;
    }

    const isJsxLike = (virtualId.charCodeAt(virtualId.length - 1) | 32) === 120;
    if (isJsxLike && delegateJsx) {
      return null;
    }

    if (excludeFilter && excludeFilter(cleanId)) return null;
    if (includeFilter && !includeFilter(cleanId)) return null;

    let sem: TsconfigSemantics | null = null;
    if (!isSolidNmJsx && tsconfigOption !== false) {
      sem = resolveEffectiveTsconfig(cleanId);
      if (sem) {
        if (!explicitTarget && sem.unsupportedTarget) return null;
        if (isJsxLike && !explicitJsx && sem.delegateJsx) return null;
      }
    }

    return { virtualId, cleanId, sem };
  }

  function shouldTransform(id: string): string | null {
    const target = resolveTransformTarget(id);
    return target ? target.virtualId : null;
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
    const target = resolveTransformTarget(id);
    if (!target) {
      stats.skipped++;
      return null;
    }

    const { virtualId, cleanId, sem } = target;

    const effTarget = explicitTarget ? compileBase.target : ((sem && sem.target) || compileBase.target);

    // Delegate class declarations when tsconfig class-field semantics differ from ES2022+ native fields
    // (`useDefineForClassFields: false`, or `useDefineForClassFields: true` on pre-ES2022 targets).
    // For `.cts` (excluded by Vite 8's default OXC filter), preserve semantics directly via pulsec's
    // `useDefineForClassFields` option instead of silently dropping the setting.
    const needsClassFields = needsClassFieldDelegation(sem, effTarget) && hasClassKeywordOutsideTrivia(code);
    const isCts = cleanId.toLowerCase().endsWith('.cts');
    if (needsClassFields && !isCts) {
      stats.skipped++;
      return null;
    }
    const effUseDefineForClassFields = needsClassFields && isCts && sem ? sem.useDefineForClassFields : undefined;

    const effJsx = explicitJsx ? compileBase.jsx : (sem && sem.jsx !== undefined ? sem.jsx : compileBase.jsx);
    const effExpDec = explicitExpDec ? Boolean(compileBase.experimentalDecorators) : Boolean((sem && sem.experimentalDecorators) || compileBase.experimentalDecorators);
    const effEmitMeta = explicitEmitMeta ? Boolean(compileBase.emitDecoratorMetadata) : Boolean((sem && sem.emitDecoratorMetadata) || compileBase.emitDecoratorMetadata);

    const isFastDefault =
      isDefaultBase &&
      effTarget === 'esnext' &&
      effJsx === undefined &&
      !effExpDec &&
      !effEmitMeta &&
      effUseDefineForClassFields === undefined;

    const useMap = Boolean(sourceMapEnabled);
    const optsSig = isFastDefault
      ? ''
      : `\0${effTarget}\0${effJsx || ''}\0${effExpDec ? 1 : 0}${effEmitMeta ? 1 : 0}\0${effUseDefineForClassFields === undefined ? '' : (effUseDefineForClassFields ? '1' : '0')}`;
    const cacheKey = cache ? `${virtualId}\0${useMap ? 1 : 0}${optsSig}` : null;
    if (cache && cacheKey) {
      const entry = cache.get(cacheKey);
      if (entry && entry.code === code) {
        // Refresh LRU order and return an isolated copy.
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
        stats.hits++;
        return cloneOutput(entry.output);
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
      return cloneOutput(output);
    }

    return output;
  }

  return {
    transform,
    shouldTransform,
    setSourceMap,
    setDelegateJsx,
    setProjectRoot,
    stats,
    clearCache() {
      if (cache) cache.clear();
      stats.hits = 0;
      stats.misses = 0;
      stats.skipped = 0;
    },
  };
}

/**
 * Lightweight check for non-react `jsxImportSource` across `tsconfig.json` and its
 * `extends` chain without loading the TypeScript compiler.
 */
function resolveTsconfigExtends(fromDir: string, spec: string): string | null {
  const isRelOrAbs = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || path.isAbsolute(spec);
  if (isRelOrAbs) {
    const candidate = path.resolve(fromDir, spec);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    if (!candidate.endsWith('.json') && fs.existsSync(`${candidate}.json`) && fs.statSync(`${candidate}.json`).isFile()) {
      return `${candidate}.json`;
    }
    const dirCfg = path.join(candidate, 'tsconfig.json');
    if (fs.existsSync(dirCfg) && fs.statSync(dirCfg).isFile()) return dirCfg;
    return null;
  }
  const pkgs = spec.endsWith('.json') ? [spec] : [spec, `${spec}.json`, `${spec}/tsconfig.json`];
  for (let i = 0; i < pkgs.length; i++) {
    try {
      return require.resolve(pkgs[i], { paths: [fromDir] });
    } catch {
      // try next
    }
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

function readTsconfigCompilerOptions(configPath: string, ancestors: Set<string>): Record<string, unknown> {
  try {
    const real = fs.realpathSync(configPath);
    if (ancestors.has(real)) return {};
    ancestors.add(real);
    try {
      const parsed: unknown = JSON.parse(stripJsonc(fs.readFileSync(real, 'utf8')));
      if (!parsed || typeof parsed !== 'object') return {};
      const record = parsed as Record<string, unknown>;
      const merged: Record<string, unknown> = {};
      if (record.extends) {
        const specs = Array.isArray(record.extends) ? record.extends : [record.extends];
        for (let i = 0; i < specs.length; i++) {
          if (typeof specs[i] !== 'string') continue;
          const nextPath = resolveTsconfigExtends(path.dirname(real), specs[i] as string);
          if (nextPath) {
            Object.assign(merged, readTsconfigCompilerOptions(nextPath, ancestors));
          }
        }
      }
      if (record.compilerOptions && typeof record.compilerOptions === 'object') {
        Object.assign(merged, record.compilerOptions);
      }
      return merged;
    } finally {
      ancestors.delete(real);
    }
  } catch {
    return {};
  }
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

  return {
    jsx,
    delegateJsx,
    hasCustomImportSource,
    target,
    unsupportedTarget,
    experimentalDecorators,
    emitDecoratorMetadata,
    useDefineForClassFields,
    verbatimModuleSyntax,
  };
}

const tsconfigPathCache = new Map<string, TsconfigSemantics | null>();
const dirTsconfigCache = new Map<string, TsconfigSemantics | null>();

function getTsconfigSemanticsForPath(tcPath: string | null | undefined): TsconfigSemantics | null {
  if (!tcPath) return null;
  if (tsconfigPathCache.has(tcPath)) return tsconfigPathCache.get(tcPath) ?? null;
  let sem: TsconfigSemantics | null = null;
  try {
    if (fs.existsSync(tcPath)) {
      sem = interpretTsconfigSemantics(readTsconfigCompilerOptions(tcPath, new Set()));
    }
  } catch {
    sem = null;
  }
  tsconfigPathCache.set(tcPath, sem);
  return sem;
}

function getTsconfigSemanticsForDir(startDir: string | null | undefined): TsconfigSemantics | null {
  if (!startDir || !path.isAbsolute(startDir)) return null;
  if (dirTsconfigCache.has(startDir)) return dirTsconfigCache.get(startDir) ?? null;

  const visited: string[] = [];
  let cur = startDir;
  let sem: TsconfigSemantics | null = null;
  while (true) {
    if (dirTsconfigCache.has(cur)) {
      sem = dirTsconfigCache.get(cur) ?? null;
      break;
    }
    visited.push(cur);
    const tcPath = path.join(cur, 'tsconfig.json');
    if (fs.existsSync(tcPath)) {
      sem = getTsconfigSemanticsForPath(tcPath);
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = 0; i < visited.length; i++) {
    dirTsconfigCache.set(visited[i], sem);
  }
  return sem;
}

function getTsconfigSemanticsForFile(filePath: string, fallbackRoot: string | null): TsconfigSemantics | null {
  if (path.isAbsolute(filePath)) {
    const sem = getTsconfigSemanticsForDir(path.dirname(filePath));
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
  const effTarget = explicitTarget !== undefined ? explicitTarget : (sem.target || 'esnext');
  if (needsClassFieldDelegation(sem, effTarget)) return true;
  return false;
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
  tsconfigPathCache.clear();
  dirTsconfigCache.clear();
  clearSolidPkgCache();
}

module.exports = {
  createPulsecTransform,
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
