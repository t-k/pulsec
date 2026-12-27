'use strict';

import type * as BundlerTypes from '../index.js';
import type * as AnalyzerTypes from '../../analyzer/index.js';
const crypto = require('node:crypto') as typeof import('node:crypto');
const fs = require('node:fs') as typeof import('node:fs');
const http = require('node:http') as typeof import('node:http');
const path = require('node:path') as typeof import('node:path');
const { pathToFileURL } = require('node:url') as typeof import('node:url');

function loadAnalyzer(): typeof AnalyzerTypes {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../analyzer/dist/index.cjs') as typeof AnalyzerTypes;
    } catch {
      // fall through
    }
  }
  return require('@pulsec/analyzer') as typeof AnalyzerTypes;
}

interface NativePulsecCompiler {
  compile(source: string, opts: { file?: string; module?: string; jsx?: string }): { code?: string; diagnostics?: unknown[] };
}

function loadPulsec(): NativePulsecCompiler {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/compiler.cjs') as NativePulsecCompiler;
    } catch {
      // fall through
    }
  }
  return require('pulsec') as NativePulsecCompiler;
}

const { createPackageResolver } = require('./resolution.cjs') as {
  createPackageResolver(
    analyzer: typeof AnalyzerTypes,
    options: Partial<BundlerTypes.BundleOptions>,
    resolverOptions: AnalyzerTypes.ResolverOptions
  ): AnalyzerTypes.FastModuleResolver;
};
const analyzer = loadAnalyzer();
const pulsec = loadPulsec();

type BundleFn = (options: Partial<BundlerTypes.BundleOptions>) => BundlerTypes.BundleResult;
type GraphTsconfig = (options: BundlerTypes.BundleOptions) => {
  tsconfig: string | AnalyzerTypes.TsconfigInfo | undefined;
  jsx: 'automatic' | 'classic' | 'solid';
  jsxImportSource?: string;
};
type RuntimeUpdate = BundlerTypes.HmrModuleUpdate & { dependencyIds?: Record<string, string> };
type HmrFactory = (
  exports: Record<string, unknown>,
  require: (id: string) => unknown,
  hot: HotContextApi,
  module?: { exports: Record<string, unknown> }
) => void;

interface HotContextApi {
  data: Record<string, unknown>;
  accept(depOrCb?: string | string[] | ((mod: unknown) => void), maybeCb?: (mod: unknown) => void): void;
  dispose(cb: (data: Record<string, unknown>) => void): void;
  invalidate(): never;
}

interface HmrInstance {
  exports: Record<string, unknown>;
  data: Record<string, unknown>;
  disposeCbs: Array<(data: Record<string, unknown>) => void>;
  acceptSelfCb: ((mod: unknown) => void) | null;
  acceptDepCbs: Map<string, (mod: unknown) => void>;
  hot: HotContextApi | null;
}

type RuntimeBoundary = BundlerTypes.HmrPatch['boundaries'][number] & {
  acceptedIds?: Record<string, string>;
};

interface ActivePatchState {
  factories: Map<string, HmrFactory | undefined>;
  instances: Map<string, HmrInstance | undefined>;
  data: Map<string, Record<string, unknown>>;
  evaluated: string[];
}

interface ParenFrame {
  kw: string;
  forStart: number;
  awaitUsingStart: number;
  bindingStart: number;
  inForLhs: boolean;
  braceDepth: number;
  bracketDepth: number;
}

interface BraceFrame {
  kind: 'template' | 'expr' | 'block';
  ternaryDepth: number;
}

interface DevServerOptionsExt extends BundlerTypes.DevServerOptions {
  allowedHosts?: string[];
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeId(file: string, isVirtual: boolean, cwd?: string): string {
  if (isVirtual) {
    const norm = path.posix.normalize(toPosix(file));
    return norm.startsWith('./') ? norm.slice(2) : norm;
  }
  return toPosix(cwd ? path.resolve(cwd, file) : path.resolve(file));
}

function normalizeAcceptDepKey(ownerId: string, depSpec: string): string {
  if (typeof depSpec !== 'string') return depSpec;
  if (depSpec.startsWith('./') || depSpec.startsWith('../')) {
    const dir = path.posix.dirname(toPosix(ownerId));
    const joined = dir === '.' ? depSpec : path.posix.join(dir, depSpec);
    const norm = path.posix.normalize(joined);
    return norm.startsWith('./') ? norm.slice(2) : norm;
  }
  return depSpec;
}

function isIdentStart(ch: string): boolean {
  const cp = ch.charCodeAt(0);
  if ((cp >= 97 && cp <= 122) || (cp >= 65 && cp <= 90) || cp === 95 || cp === 36 || cp === 92) return true;
  if (cp >= 0x80) {
    // Exclude Unicode whitespace / line terminators
    return !(cp === 0x00A0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200A) ||
             cp === 0x2028 || cp === 0x2029 || cp === 0x202F || cp === 0x205F || cp === 0x3000 || cp === 0xFEFF);
  }
  return false;
}

function isIdentPart(ch: string): boolean {
  const cp = ch.charCodeAt(0);
  if (cp >= 48 && cp <= 57) return true;
  return isIdentStart(ch);
}

function isWsChar(ch: string): boolean {
  const cp = ch.charCodeAt(0);
  if (cp === 32 || cp === 9 || cp === 10 || cp === 13 || cp === 12 || cp === 11) return true;
  if (cp >= 0x80) {
    return cp === 0x00A0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200A) ||
           cp === 0x2028 || cp === 0x2029 || cp === 0x202F || cp === 0x205F || cp === 0x3000 || cp === 0xFEFF;
  }
  return false;
}

function isHmrLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function skipHmrTrivia(text: string, pos: number): number {
  const n = text.length;
  let i = pos;
  while (i < n) {
    const ch = text[i];
    if (isWsChar(ch)) { i++; continue; }
    if (ch === '/' && i + 1 < n && text[i + 1] === '/') {
      i += 2;
      while (i < n && !isHmrLineTerminator(text[i])) i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return i;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield', 'do', 'else', 'default',
]);

const EXPR_OP_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield',
]);

function decodeUnicodeEscapes(text: string): string {
  if (!text.includes('\\u')) return text;
  return text.replace(/\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g, (m, braced: string | undefined, hex4: string | undefined) => {
    const cp = parseInt(braced || hex4 || '0', 16);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

function toModuleUrl(file: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(file)) return file;
  if (path.isAbsolute(file)) return pathToFileURL(file).href;
  const norm = file.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = norm.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return new URL(encoded, 'file:///').href;
}

function chooseHotParam(text: string): string {
  const decoded = decodeUnicodeEscapes(text);
  let name = '__pulsec_hot__';
  let idx = 1;
  while (text.includes(name) || decoded.includes(name)) {
    name = `__pulsec_hot_${idx++}__`;
  }
  return name;
}

/* Lexer-aware rewrite of `import.meta.hot` / `import.meta.url` outside strings, regexes, template text, and comments. */
function rewriteImportMeta(text: string, file: string): { code: string; hotParam: string } {
  const n = text.length;
  let out = '';
  let i = 0;
  let segStart = 0;
  const hotParam = chooseHotParam(text);
  const urlLiteral = JSON.stringify(toModuleUrl(file));
  let allowRegex = true;
  let prevWasDot = false;
  let prevWasExprOp = false;
  let lastKeyword = '';
  let pendingExprBody = false;
  let pendingExprBodyParenDepth = 0;
  let rootTernaryDepth = 0;
  let bracketDepth = 0;
  let lineBreak = false;
  const parenStack: ParenFrame[] = []; // { kw, forStart, awaitUsingStart, bindingStart, inForLhs, braceDepth, bracketDepth }
  const braceStack: BraceFrame[] = []; // { kind: 'template' | 'expr' | 'block', ternaryDepth: number }

  function scanTemplateChunk(): void {
    while (i < n) {
      const tc = text[i];
      if (tc === '\\' && i + 1 < n) { i += 2; continue; }
      if (tc === '$' && i + 1 < n && text[i + 1] === '{') {
        i += 2;
        braceStack.push({ kind: 'template', ternaryDepth: 0 });
        allowRegex = true;
        prevWasDot = false;
        prevWasExprOp = true;
        lastKeyword = '';
        return;
      }
      if (tc === '`') {
        i++;
        allowRegex = false;
        prevWasDot = false;
        prevWasExprOp = false;
        lastKeyword = '';
        return;
      }
      i++;
    }
  }

  while (i < n) {
    const ch = text[i];
    // Whitespace
    if (isWsChar(ch)) {
      lineBreak ||= isHmrLineTerminator(ch);
      i++;
      continue;
    }
    // Single-line comment
    if (ch === '/' && i + 1 < n && text[i + 1] === '/') {
      i += 2;
      while (i < n && !isHmrLineTerminator(text[i])) i++;
      continue;
    }
    // Block comment
    if (ch === '/' && i + 1 < n && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(text[i] === '*' && text[i + 1] === '/')) {
        lineBreak ||= isHmrLineTerminator(text[i]);
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }
    const afterLineBreak = lineBreak;
    lineBreak = false;
    // Regex literal vs division operator
    if (ch === '/') {
      if (allowRegex) {
        i++;
        let inClass = false;
        while (i < n) {
          const rc = text[i];
          if (rc === '\\' && i + 1 < n) { i += 2; continue; }
          if (isHmrLineTerminator(rc)) break;
          if (rc === '[') { inClass = true; i++; continue; }
          if (rc === ']') { inClass = false; i++; continue; }
          if (rc === '/' && !inClass) {
            i++;
            while (i < n && isIdentPart(text[i])) i++;
            break;
          }
          i++;
        }
        allowRegex = false;
        prevWasDot = false;
        prevWasExprOp = false;
        lastKeyword = '';
        continue;
      }
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = true;
      lastKeyword = '';
      continue;
    }
    // Single/double quoted string
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n) i++;
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    // Template literal: skip literal text, but scan expressions inside `${...}`
    if (ch === '`') {
      i++;
      scanTemplateChunk();
      continue;
    }
    // Braces: distinguish template substitution end, expression object/fn/class body, and statement blocks
    if (ch === '{') {
      if (pendingExprBody && pendingExprBodyParenDepth === 0) {
        braceStack.push({ kind: 'expr', ternaryDepth: 0 });
        pendingExprBody = false;
      } else if (prevWasExprOp) {
        braceStack.push({ kind: 'expr', ternaryDepth: 0 });
      } else {
        braceStack.push({ kind: 'block', ternaryDepth: 0 });
      }
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    if (ch === '}') {
      const top = braceStack.length > 0 ? braceStack.pop()! : { kind: 'block' as const, ternaryDepth: 0 };
      if (top.kind === 'template') {
        i++;
        scanTemplateChunk();
        continue;
      }
      i++;
      allowRegex = top.kind !== 'expr';
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    // Parentheses: track control-header parens (`if (...)`, `while (...)`, `for (...)`, `with (...)`)
    if (ch === '(') {
      const ctrlKw = lastKeyword;
      const isFor = ctrlKw === 'for' || ctrlKw === 'for await';
      parenStack.push({
        kw: ctrlKw,
        forStart: isFor ? skipHmrTrivia(text, i + 1) : -1,
        awaitUsingStart: -1,
        bindingStart: -1,
        inForLhs: isFor,
        braceDepth: braceStack.length,
        bracketDepth,
      });
      if (pendingExprBody) pendingExprBodyParenDepth++;
      i++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = true;
      lastKeyword = '';
      continue;
    }
    if (ch === ')') {
      const topParen = parenStack.length > 0 ? parenStack.pop() : null;
      if (pendingExprBody && pendingExprBodyParenDepth > 0) pendingExprBodyParenDepth--;
      i++;
      allowRegex = !!(topParen && topParen.kw !== '');
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    // Identifier (including Unicode identifiers and `import /*...*/ . meta . hot|url`)
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(text[i])) i++;
      const word = text.slice(start, i);
      if (!prevWasDot && word === 'import') {
        const dot1 = skipHmrTrivia(text, i);
        if (dot1 < n && text[dot1] === '.') {
          const metaStart = skipHmrTrivia(text, dot1 + 1);
          if (text.startsWith('meta', metaStart) && (metaStart + 4 >= n || !isIdentPart(text[metaStart + 4]))) {
            const dot2 = skipHmrTrivia(text, metaStart + 4);
            if (dot2 < n && text[dot2] === '.') {
              const propStart = skipHmrTrivia(text, dot2 + 1);
              if (text.startsWith('hot', propStart) && (propStart + 3 >= n || !isIdentPart(text[propStart + 3]))) {
                out += text.slice(segStart, start) + hotParam;
                i = propStart + 3;
                segStart = i;
                allowRegex = false;
                prevWasDot = false;
                prevWasExprOp = false;
                lastKeyword = '';
                continue;
              }
              if (text.startsWith('url', propStart) && (propStart + 3 >= n || !isIdentPart(text[propStart + 3]))) {
                out += text.slice(segStart, start) + urlLiteral;
                i = propStart + 3;
                segStart = i;
                allowRegex = false;
                prevWasDot = false;
                prevWasExprOp = false;
                lastKeyword = '';
                continue;
              }
            }
          }
        }
      }
      const wasExprOp: boolean = prevWasExprOp;
      if (!prevWasDot && (word === 'function' || word === 'class') && wasExprOp) {
        pendingExprBody = true;
        pendingExprBodyParenDepth = 0;
      }
      const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
      const inForLhs = !prevWasDot && !!topParen?.inForLhs &&
        topParen.braceDepth === braceStack.length && topParen.bracketDepth === bracketDepth;
      const atForStart = inForLhs && start === topParen!.forStart;
      if (atForStart && word === 'await') topParen!.awaitUsingStart = skipHmrTrivia(text, i);
      const isForDeclaration = (atForStart && (word === 'const' || word === 'let' || word === 'var')) ||
        (inForLhs && start === topParen!.awaitUsingStart && word === 'using');
      if (isForDeclaration) topParen!.bindingStart = skipHmrTrivia(text, i);
      const isForBinding = (inForLhs && start === topParen!.bindingStart) ||
        (atForStart && topParen!.kw === 'for await' && word === 'async');
      const isForOf: boolean = inForLhs && word === 'of' && !wasExprOp;
      if (isForOf || (inForLhs && word === 'in' && !wasExprOp)) topParen!.inForLhs = false;
      allowRegex = !prevWasDot && !isForBinding && (REGEX_PRECEDING_KEYWORDS.has(word) || isForOf);
      if (!prevWasDot && word === 'await' && lastKeyword === 'for') {
        lastKeyword = 'for await';
      } else if (!prevWasDot && (word === 'if' || word === 'while' || word === 'for' || word === 'with')) {
        lastKeyword = word;
      } else {
        lastKeyword = '';
      }
      // Preserve `prevWasExprOp` across `async` in expression position (`= async function() {} / x`)
      prevWasExprOp = !prevWasDot && !isForBinding &&
        (EXPR_OP_KEYWORDS.has(word) || isForDeclaration || isForOf || (word === 'async' && wasExprOp));
      prevWasDot = false;
      continue;
    }
    // Number literal
    if (ch >= '0' && ch <= '9') {
      i++;
      while (i < n && (isIdentPart(text[i]) || text[i] === '.')) i++;
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    // Arrow `=>` (following `{` is a block body, not an object literal)
    if (ch === '=' && i + 1 < n && text[i + 1] === '>') {
      i += 2;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      continue;
    }
    // Punctuation
    if (ch === '[') bracketDepth++;
    if (ch === ']') {
      bracketDepth--;
      allowRegex = false;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      i++;
      continue;
    }
    if ((ch === '+' && i + 1 < n && text[i + 1] === '+') || (ch === '-' && i + 1 < n && text[i + 1] === '-')) {
      allowRegex ||= afterLineBreak;
      prevWasDot = false;
      prevWasExprOp = false;
      lastKeyword = '';
      i += 2;
      continue;
    }
    if (ch === '!' && !allowRegex && !afterLineBreak && text[i + 1] !== '=') { // Postfix TS non-null assertion
      i++;
      continue;
    }
    if (ch === ';') {
      if (parenStack.length > 0 && braceStack.length === parenStack[parenStack.length - 1].braceDepth) {
        parenStack[parenStack.length - 1].inForLhs = false;
      }
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = false;
      pendingExprBody = false;
      lastKeyword = '';
      i++;
      continue;
    }
    if (ch === '?') {
      // Optional chaining `?.` or nullish coalescing `??` is not a ternary `?`
      if (i + 1 < n && (text[i + 1] === '.' || text[i + 1] === '?')) {
        i += 2;
        prevWasDot = text[i - 1] === '.';
        allowRegex = !prevWasDot;
        prevWasExprOp = !prevWasDot;
        lastKeyword = '';
        continue;
      }
      if (braceStack.length > 0) braceStack[braceStack.length - 1].ternaryDepth++;
      else rootTernaryDepth++;
      allowRegex = true;
      prevWasDot = false;
      prevWasExprOp = true;
      lastKeyword = '';
      i++;
      continue;
    }
    if (ch === ':') {
      const curFrame = braceStack.length > 0 ? braceStack[braceStack.length - 1] : null;
      if (curFrame) {
        if (curFrame.ternaryDepth > 0) {
          curFrame.ternaryDepth--;
          prevWasExprOp = true;
        } else {
          prevWasExprOp = curFrame.kind === 'expr';
        }
      } else if (rootTernaryDepth > 0) {
        rootTernaryDepth--;
        prevWasExprOp = true;
      } else {
        prevWasExprOp = false;
      }
      allowRegex = true;
      prevWasDot = false;
      lastKeyword = '';
      i++;
      continue;
    }
    prevWasDot = ch === '.';
    allowRegex = !prevWasDot;
    prevWasExprOp = !prevWasDot;
    lastKeyword = '';
    i++;
  }
  const code = segStart === 0 ? text : (out + text.slice(segStart));
  return { code, hotParam };
}

function compileModuleForHmr(
  file: string,
  source: string | Uint8Array,
  config?: ReturnType<GraphTsconfig>
): { ok: boolean; code: string | null; esmImports?: string[]; hotParam: string; diagnostics: unknown[] } {
  const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
  if (file.endsWith('.json')) {
    // The file is data: only the text of a value that parsed reaches the patch, as a string.
    const json = text.replace(/^\uFEFF/, '');
    try {
      JSON.parse(json);
    } catch (err: unknown) {
      const message = `${file}: Invalid JSON: ${err instanceof Error ? err.message : String(err)}`;
      return { ok: false, code: null, hotParam: '__pulsec_hot__', diagnostics: [{ message }] };
    }
    const literal = JSON.stringify(json).replace(/[\u2028\u2029]/g, (ch) => (ch === '\u2028' ? '\\u2028' : '\\u2029'));
    return { ok: true, code: `module.exports = JSON.parse(${literal});`, hotParam: '__pulsec_hot__', diagnostics: [] };
  }
  const isJsx = /\.[jt]sx$/i.test(file);
  const hotParam = '__pulsec_hot__';
  // Compile both TS and ESM JS to CommonJS so `new Function('exports', 'require', hotParam, 'module', code)` executes real ESM modules.
  const compileFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) ? file : file + '.ts';
  let input = text;
  // The standalone compiler takes the automatic runtime source via a file pragma.
  if (isJsx && config?.jsx === 'automatic' && config.jsxImportSource) {
    const runtime = config.jsxImportSource;
    if (/\s|\*\//.test(runtime)) {
      return { ok: false, code: null, hotParam, diagnostics: [{ message: 'Invalid JSX import source' }] };
    }
    const offset = input.startsWith('#!') ? input.indexOf('\n') + 1 || input.length : 0;
    const trivia = input.slice(offset, skipHmrTrivia(input, offset));
    if (!/@jsx(?:ImportSource|Runtime|Frag)?\s/i.test(trivia)) {
      input = input.slice(0, offset) + '/** @jsxImportSource ' + runtime + ' */\n' + input.slice(offset);
    }
  }
  // Lower JSX text to strings while import.meta is still valid in ESM.
  let esmImports: string[] | undefined;
  if (isJsx) {
    const esm = pulsec.compile(input, { file: compileFile, module: 'esm', jsx: config?.jsx });
    if (typeof esm?.code !== 'string') {
      return { ok: false, code: null, hotParam, diagnostics: esm?.diagnostics || [] };
    }
    input = esm.code;
    esmImports = analyzer.analyzeModule(input).imports.map(imp => imp.specifier);
  }
  const rewritten = rewriteImportMeta(input, file);
  const res = pulsec.compile(rewritten.code, { file: compileFile, module: 'cjs', jsx: config?.jsx });
  if (!res || typeof res.code !== 'string') {
    return { ok: false, code: null, hotParam, diagnostics: (res && res.diagnostics) || [] };
  }
  return { ok: true, code: res.code, esmImports, hotParam: rewritten.hotParam, diagnostics: res.diagnostics || [] };
}

/**
 * Create an in-memory HMR client runtime (usable in both browser and Node.js tests).
 * Enforces strict `baseEpoch` continuity, `dispose`/`data` handoff, and automatic
 * `full-reload` fallback on missing/out-of-order patches or runtime errors.
 */
function createHmrRuntime(initialEpoch = 1): BundlerTypes.HmrRuntime {
  let clientEpoch = initialEpoch;
  const factories = new Map<string, HmrFactory>();     // stableId -> (exports, require, hot) => void
  const instances = new Map<string, HmrInstance>();     // stableId -> { exports, hot, disposeCbs, acceptSelfCb, acceptDepCbs, data }

  // Track first writes, including registrations and first loads from user callbacks.
  let active: ActivePatchState | null = null;

  function remember<T>(log: Map<string, T | undefined>, table: Map<string, T>, id: string): void {
    if (!log.has(id)) log.set(id, table.get(id));
  }

  function restore<T>(log: Map<string, T | undefined>, table: Map<string, T>): void {
    for (const [id, previous] of log) {
      if (previous === undefined) table.delete(id);
      else table.set(id, previous);
    }
  }

  function createHotContext(_id: string, prevData?: Record<string, unknown>): HmrInstance {
    const inst: HmrInstance = {
      exports: {},
      data: prevData || {},
      disposeCbs: [],
      acceptSelfCb: null,
      acceptDepCbs: new Map(),
      hot: null,
    };
    inst.hot = {
      data: inst.data,
      accept(depOrCb, maybeCb) {
        if (typeof depOrCb === 'function' || depOrCb === undefined) {
          inst.acceptSelfCb = depOrCb || (() => {});
        } else if (typeof depOrCb === 'string') {
          // Quoted and template specifiers both arrive here as evaluated strings.
          const cb = maybeCb || (() => {});
          inst.acceptDepCbs.set(depOrCb, cb);
        } else if (Array.isArray(depOrCb)) {
          const cb = maybeCb || (() => {});
          for (const d of depOrCb) {
            inst.acceptDepCbs.set(d, cb);
          }
        }
      },
      dispose(cb) {
        if (typeof cb === 'function') inst.disposeCbs.push(cb);
      },
      invalidate() {
        throw new Error('HMR_INVALIDATE');
      },
    };
    return inst;
  }

  function register(id: string, factory: HmrFactory): void {
    if (active) remember(active.factories, factories, id);
    factories.set(id, factory);
  }

  // Match the analyzer's runtime extension order. Keep this runtime self-contained
  // so browser clients can inline it without pulling in the file-system resolver.
  const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
  const remaps = new Map<string, string[]>([
    ['.js', ['.ts', '.tsx']],
    ['.jsx', ['.tsx', '.ts', '.jsx', '.js']],
    ['.mjs', ['.mts']],
    ['.cjs', ['.cts']],
  ]);
  const hasModule = (id: string): boolean => factories.has(id) || instances.has(id);

  function resolveRuntimeId(fromId: string, spec: string, acceptedIds?: Record<string, string>): string {
    if (acceptedIds && Object.prototype.hasOwnProperty.call(acceptedIds, spec)) return acceptedIds[spec];
    const base = normalizeAcceptDepKey(fromId, spec);
    const dot = base.lastIndexOf('.');
    const candidates = dot < 0 ? undefined : remaps.get(base.slice(dot).toLowerCase());
    if (candidates) {
      const stem = base.slice(0, dot);
      for (const ext of candidates) {
        if (hasModule(stem + ext)) return stem + ext;
      }
    }
    if (hasModule(base)) return base;
    if (base !== spec && hasModule(spec)) return spec;
    for (const prefix of [base, base + '/index']) {
      for (const ext of extensions) {
        if (hasModule(prefix + ext)) return prefix + ext;
      }
    }
    return base;
  }

  function makeLocalRequire(fromId: string, ids?: Record<string, string>): (spec: string) => Record<string, unknown> {
    return function localRequire(spec: string): Record<string, unknown> {
      return execModule(resolveRuntimeId(fromId, spec, ids));
    };
  }

  function execModule(id: string): Record<string, unknown> {
    const existing = instances.get(id);
    if (existing) return existing.exports;
    const factory = factories.get(id);
    if (!factory) throw new Error(`HMR module not registered: ${id}`);
    if (active) remember(active.instances, instances, id);
    const inst = createHotContext(id, active?.data.get(id));
    instances.set(id, inst);
    const modObj = {
      get exports() { return inst.exports; },
      set exports(v: Record<string, unknown>) { inst.exports = v; },
    };
    try {
      factory(inst.exports, makeLocalRequire(id), inst.hot!, modObj);
    } catch (error: unknown) {
      instances.delete(id);
      throw error;
    }
    if (active) active.evaluated.push(id);
    return inst.exports;
  }

  function applyPatch(patch: BundlerTypes.HmrPatch): {
    applied: boolean;
    action: 'updated' | 'full-reload';
    epoch: number;
    reason?: string;
    reEvaluated?: string[];
  } {
    if (!patch || typeof patch !== 'object') {
      return { applied: false, action: 'full-reload', reason: 'invalid-patch', epoch: clientEpoch };
    }
    if (patch.type === 'full-reload') {
      return { applied: false, action: 'full-reload', reason: patch.reason || 'unaccepted', epoch: clientEpoch };
    }
    /* Strict baseEpoch check: reject missing/out-of-order/stale patches (Astra Must Fix #8) */
    const nextEpoch = patch.epoch;
    const baseEpoch = patch.baseEpoch;
    if (baseEpoch !== clientEpoch) {
      return {
        applied: false,
        action: 'full-reload',
        reason: `epoch-mismatch (expected baseEpoch=${clientEpoch}, got ${baseEpoch})`,
        epoch: clientEpoch,
      };
    }

    if (active) {
      return { applied: false, action: 'full-reload', reason: 'patch-in-progress', epoch: clientEpoch };
    }
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch !== clientEpoch + 1) {
      return { applied: false, action: 'full-reload', reason: 'epoch-mismatch', epoch: clientEpoch };
    }
    const patchState: ActivePatchState = { factories: new Map(), instances: new Map(), data: new Map(), evaluated: [] };
    active = patchState;
    try {
      const boundaries: RuntimeBoundary[] = patch.boundaries || [];
      const updates: RuntimeUpdate[] = patch.updates || [];
      for (const upd of updates) {
        if (typeof upd.factory === 'function') {
          register(upd.id, upd.factory as HmrFactory);
        } else if (typeof upd.code === 'string') {
          const factory = new Function('exports', 'require', upd.hotParam || 'hot', 'module', upd.code) as HmrFactory;
          // Keep resolution with the factory so rollback also restores its dependencies.
          const { id, dependencyIds } = upd;
          const local = dependencyIds && makeLocalRequire(id, dependencyIds);
          register(id, local ? (exports, _, hot, module) => factory(exports, local, hot, module) : factory);
        }
      }

      const invalidated = new Set<string>(patch.invalidatedModules);
      if (!patch.invalidatedModules) {
        // Older producers only expose the union of recipients and propagation paths.
        const owners = new Set(boundaries.map((b) => b.file));
        for (const id of patch.affectedModules || []) {
          if (!owners.has(id)) invalidated.add(id);
        }
      }
      for (const upd of updates) invalidated.add(upd.id);
      const targets = new Set<string>();
      for (const b of boundaries) {
        for (const id of b.acceptedTargets || [b.file]) {
          invalidated.add(id);
          targets.add(id);
        }
      }

      // Dispose against the old graph, then evict the entire path at once.
      // execModule installs provisional instances to break cycles and deduplicate diamonds.
      for (const id of invalidated) {
        const old = instances.get(id);
        if (!old) continue;
        const data: Record<string, unknown> = {};
        patchState.data.set(id, data);
        for (const dispose of old.disposeCbs) dispose(data);
      }
      for (const id of invalidated) {
        remember(patchState.instances, instances, id);
        instances.delete(id);
      }
      for (const id of targets) execModule(id);

      // Resolve each specifier once, after registration, even for lazy dependencies.
      for (const b of boundaries) {
        const owner = instances.get(b.file);
        let callbacks: Map<string, (mod: unknown) => void> | undefined;
        for (const id of b.acceptedTargets || [b.file]) {
          const value = instances.get(id)?.exports;
          if (b.file === id) {
            patchState.instances.get(id)?.acceptSelfCb?.(value);
          } else if (owner) {
            if (!callbacks) {
              callbacks = new Map();
              for (const [spec, cb] of owner.acceptDepCbs) {
                callbacks.set(resolveRuntimeId(b.file, spec, b.acceptedIds), cb);
              }
            }
            callbacks.get(id)?.(value);
          }
        }
      }

      clientEpoch = nextEpoch;
      return { applied: true, action: 'updated', epoch: clientEpoch, reEvaluated: patchState.evaluated };
    } catch (err: unknown) {
      restore(patchState.factories, factories);
      restore(patchState.instances, instances);
      return {
        applied: false,
        action: 'full-reload',
        reason: err instanceof Error ? err.message : String(err),
        epoch: clientEpoch,
      };
    } finally {
      active = null;
    }
  }

  return {
    get epoch() { return clientEpoch; },
    register: register as BundlerTypes.HmrRuntime['register'],
    require: execModule,
    applyPatch,
    getExports(id: string) {
      const inst = instances.get(id);
      return inst ? inst.exports : undefined;
    },
  };
}

/**
 * Create a persistent incremental bundler context with HMR patch generation.
 */
function createBundler(options: BundlerTypes.BundleOptions = {}, bundleFn: BundleFn, graphTsconfig?: GraphTsconfig): BundlerTypes.BundlerContext {
  const isVirtual = Boolean(options.files && typeof options.files === 'object');
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const fileMap: Record<string, string | Uint8Array> | null = isVirtual
    ? Object.fromEntries(Object.entries(options.files!).map(([name, source]) => [normalizeId(name, true, cwd), source]))
    : null;
  const cache = analyzer.createAnalyzerCache();
  const rawEntries = Array.isArray(options.entries)
    ? options.entries
    : (options.entry ? [options.entry] : []);
  if (rawEntries.length === 0) {
    throw new Error('createBundler() requires `entry` or non-empty `entries`');
  }
  const entries = rawEntries.map(e => toPosix(e));

  let epoch = 0;
  function resolveEntries(resolver: AnalyzerTypes.FastModuleResolver) {
    return entries.map(entry => {
      const file = normalizeId(entry, isVirtual, cwd);
      if (/(?:^|\/)\.{0,2}$/.test(entry)) {
        return resolver.resolve(path.posix.join(file, 'index'), './').path ?? file;
      }
      return resolver.resolve(file, './' + path.posix.basename(file)).path ?? file;
    });
  }
  function createGraph(config?: ReturnType<GraphTsconfig>) {
    const resolver = createPackageResolver(analyzer, options, {
      fileMap,
      tsconfig: config?.tsconfig,
      external: options.external,
      resolveNodeModules: options.resolveNodeModules !== false,
      runtimeOnly: true,
    });
    const resolvedEntries = resolveEntries(resolver);
    const graph = analyzer.buildDependencyGraph({
      entries: resolvedEntries, files: fileMap || undefined, resolver, runtimeOnly: true, cache,
    });
    return { graph, resolver, config, resolvedEntries };
  }
  let { graph, resolver, config, resolvedEntries } = createGraph(graphTsconfig?.(options));

  // Generated imports have no source graph edge. Reload their consumers when the runtime changes.
  const generatedDeps = new Map<string, Map<string, string>>();
  function sourceFor(id: string) {
    return fileMap ? fileMap[id] : (fs.existsSync(id) ? fs.readFileSync(id, 'utf8') : null);
  }
  function trackGenerated(id: string, imports: string[] = []) {
    const explicit = new Set(graph.nodes.get(id)?.edges.filter(edge => edge.kind === 'import').map(edge => edge.specifier));
    const deps = new Map<string, string>();
    for (const spec of imports) {
      if (explicit.has(spec)) continue;
      const target = resolver.resolve(id, spec, 'import').path;
      if (target) deps.set(spec, target);
    }
    generatedDeps.set(id, deps);
  }
  function refreshGenerated(changed: Set<string>) {
    const compiled = new Map<string, ReturnType<typeof compileModuleForHmr>>();
    for (const id of generatedDeps.keys()) if (!graph.nodes.has(id)) generatedDeps.delete(id);
    for (const id of graph.nodes.keys()) {
      if (!/\.[jt]sx$/i.test(id) || (generatedDeps.has(id) && !changed.has(id))) continue;
      const src = sourceFor(id);
      if (src == null) continue;
      const result = compileModuleForHmr(id, src, config);
      trackGenerated(id, result.esmImports);
      if (changed.has(id)) compiled.set(id, result);
    }
    return compiled;
  }
  refreshGenerated(new Set());

  let lastResult: BundlerTypes.BundleResult | null = null;

  function build(): BundlerTypes.BundleResult & { epoch: number } {
    lastResult = bundleFn({
      ...options,
      entries,
      files: fileMap || undefined,
    });
    epoch++;
    return { ...lastResult, epoch };
  }

  function update(
    changedFiles: string | string[],
    updateOpts: { files?: Record<string, string | Uint8Array | null> } = {}
  ): BundlerTypes.HmrPatch {
    const list = Array.isArray(changedFiles) ? changedFiles : [changedFiles];
    const baseEpoch = epoch;
    const nextEpoch = epoch + 1;

    /* Detect deletions in BOTH virtual and disk modes before mutating graph (Astra P1) */
    const normChanged = list.map((f) => normalizeId(f, isVirtual, cwd));
    const deletedNodes: string[] = [];
    if (isVirtual && updateOpts.files && fileMap) {
      for (const [k, v] of Object.entries(updateOpts.files)) {
        const nk = normalizeId(k, true, cwd);
        if (v === null || v === undefined) {
          if (graph.nodes.has(nk)) deletedNodes.push(nk);
          delete fileMap[nk];
        } else {
          fileMap[nk] = v;
        }
      }
    } else if (!isVirtual) {
      for (const nf of normChanged) {
        if (graph.nodes.has(nf) && !fs.existsSync(nf)) deletedNodes.push(nf);
      }
    }

    resolver.clearCache();
    const entryChanged = resolveEntries(resolver).some((file, i) => file !== resolvedEntries[i]);
    // Re-read inherited settings in both disk and virtual projects.
    let mappingChanged = false;
    if (graphTsconfig && (entryChanged || [...normChanged, ...Object.keys(updateOpts.files || {})].some(
      id => id.endsWith('.json') || id === options.tsconfig
    ))) {
      const nextConfig = graphTsconfig(fileMap ? { ...options, files: fileMap } : options);
      if (JSON.stringify(nextConfig) !== JSON.stringify(config)) {
        ({ graph, resolver, config, resolvedEntries } = createGraph(nextConfig));
        mappingChanged = true;
      }
    }
    let resolutionChanged = entryChanged;
    const changed = new Set(normChanged);
    if (entryChanged && !mappingChanged) ({ graph, resolver, config, resolvedEntries } = createGraph(config));
    if (mappingChanged || entryChanged) {
      generatedDeps.clear();
    } else {
      // An unchanged factory retains the dependency IDs from its previous patch.
      const previous = new Map<string, AnalyzerTypes.DependencyEdge[]>();
      for (const [id, node] of graph.nodes) {
        if (!changed.has(id) && node.edges.length) previous.set(id, node.edges);
      }
      graph.update(normChanged, { files: updateOpts.files, pruneOrphans: true });
      for (const [id, oldEdges] of previous) {
        const edges = graph.nodes.get(id)?.edges;
        if (edges && edges !== oldEdges && (edges.length !== oldEdges.length || edges.some((edge, i) => edge.to !== oldEdges[i].to))) {
          resolutionChanged = true;
          break;
        }
      }
    }

    for (const [id, deps] of generatedDeps) {
      for (const [spec, target] of deps) {
        if (changed.has(target) || resolver.resolve(id, spec, 'import').path !== target) {
          resolutionChanged = true;
          generatedDeps.delete(id);
          break;
        }
      }
    }
    const compiledJsx = refreshGenerated(changed);
    if (deletedNodes.length > 0 || mappingChanged || resolutionChanged) {
      epoch = nextEpoch;
      return {
        type: 'full-reload',
        baseEpoch,
        epoch: nextEpoch,
        reason: deletedNodes.length ? 'module-deleted' : mappingChanged ? 'tsconfig-changed' : 'dependency-changed',
        boundaries: [],
        affectedModules: mappingChanged || resolutionChanged ? [...graph.nodes.keys()] : deletedNodes,
        unacceptedPaths: [],
        updates: [],
      };
    }

    const plan = graph.computeHmrUpdate(normChanged);
    epoch = nextEpoch;

    // The standalone HMR compiler cannot reproduce bundle-time define substitutions.
    if (plan.type === 'full-reload' || (options.define && Object.keys(options.define).length > 0)) {
      return {
        type: 'full-reload',
        baseEpoch,
        epoch: nextEpoch,
        boundaries: [],
        affectedModules: plan.affectedModules,
        unacceptedPaths: plan.unacceptedPaths,
        updates: [],
      };
    }

    /* Compile ONLY changed modules that belong to the reachable dependency graph (Astra P1 security) */
    const updates: RuntimeUpdate[] = [];
    const compileDiagnostics: unknown[] = [];
    for (const id of normChanged) {
      if (!graph.nodes.has(id)) continue;
      const src = sourceFor(id);
      if (src !== null && src !== undefined) {
        const compiled = compiledJsx.get(id) ?? compileModuleForHmr(id, src, config);
        if (!compiled.ok) {
          compileDiagnostics.push(...compiled.diagnostics);
          continue;
        }
        const dependencies = new Map<string, string>(generatedDeps.get(id));
        for (const edge of graph.nodes.get(id)?.edges ?? []) {
          if (!edge.to || edge.isTypeOnly || edge.isResolve) continue;
          const previous = dependencies.get(edge.specifier);
          if (previous && previous !== edge.to) {
            compileDiagnostics.push({ message: 'Conflicting HMR resolutions for ' + edge.specifier + ' in ' + id });
            break;
          }
          dependencies.set(edge.specifier, edge.to);
        }
        // Automatic JSX and other transforms can introduce new CommonJS dependencies.
        if (compiled.code?.includes('require')) {
          for (const req of analyzer.analyzeModule(compiled.code, { cjs: true }).requires) {
            if (!req.specifier || req.isResolve || dependencies.has(req.specifier)) continue;
            const target = resolver.resolve(id, req.specifier, 'require').path;
            if (target) dependencies.set(req.specifier, target);
          }
        }
        updates.push({
          id,
          ...(dependencies.size && { dependencyIds: Object.fromEntries(dependencies) }),
          code: compiled.code!,
          hotParam: compiled.hotParam,
        });
      }
    }

    if (compileDiagnostics.length > 0) {
      return {
        type: 'full-reload',
        baseEpoch,
        epoch: nextEpoch,
        boundaries: [],
        affectedModules: plan.affectedModules,
        unacceptedPaths: [],
        updates: [],
        diagnostics: compileDiagnostics,
      };
    }

    const boundaries: RuntimeBoundary[] = plan.boundaries.map(boundary => {
      const specs = graph.nodes.get(boundary.file)?.analysis?.importMeta?.hmrAccept?.acceptedSpecifiers ?? [];
      const ids = new Map<string, string>();
      for (const spec of specs) {
        const { path } = resolver.resolve(boundary.file, spec);
        if (path && boundary.acceptedTargets.includes(path)) ids.set(spec, path);
      }
      return ids.size ? { ...boundary, acceptedIds: Object.fromEntries(ids) } : boundary;
    });
    return {
      type: 'update',
      baseEpoch,
      epoch: nextEpoch,
      boundaries,
      invalidatedModules: plan.invalidatedModules,
      affectedModules: plan.affectedModules,
      unacceptedPaths: [],
      updates,
    };
  }

  function rebuild(
    changedFiles?: string | string[],
    updateOpts: { files?: Record<string, string | Uint8Array | null> } = {}
  ): BundlerTypes.BundleResult & { epoch: number } {
    if (changedFiles && (Array.isArray(changedFiles) ? changedFiles.length > 0 : true)) {
      update(changedFiles, updateOpts);
    }
    lastResult = bundleFn({
      ...options,
      entries,
      files: fileMap || undefined,
    });
    return { ...lastResult, epoch };
  }

  function dispose(): void {
    cache.clear();
    lastResult = null;
  }

  return {
    get epoch() { return epoch; },
    get graph() { return graph; },
    build,
    update,
    rebuild,
    dispose,
  };
}

/* Minimal RFC 6455 WebSocket text frame encoder (zero external deps). */
function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function isAllowedLocalHost(hostHeader: string | undefined, allowedHosts?: string[]): boolean {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (!raw) return true;
  let hostname: string;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return false;
    hostname = raw.slice(0, end + 1);
  } else {
    const colon = raw.indexOf(':');
    hostname = colon >= 0 ? raw.slice(0, colon) : raw;
  }
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') {
    return true;
  }
  if (Array.isArray(allowedHosts)) {
    for (const h of allowedHosts) {
      if (typeof h === 'string' && h.toLowerCase() === hostname) return true;
    }
  }
  return false;
}

function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true; /* Non-browser clients without Origin header */
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Create a lightweight zero-dependency HTTP + WebSocket HMR dev server.
 */
function createDevServer(options: DevServerOptionsExt = {}, bundleFn: BundleFn, graphTsconfig?: GraphTsconfig): BundlerTypes.DevServer {
  const bundler = createBundler(options, bundleFn, graphTsconfig);
  const initial = bundler.build();
  const sockets = new Set<import('node:stream').Duplex>();
  const host = options.host || '127.0.0.1';
  const port = typeof options.port === 'number' ? options.port : 0;
  const maxQueuedBytes = 1024 * 1024;

  const latestChunks = new Map<string, string>();
  function syncChunks(res: BundlerTypes.BundleResult): void {
    latestChunks.clear();
    for (const ch of res.chunks || []) {
      latestChunks.set(ch.fileName, ch.code);
    }
    latestChunks.set('bundle.js', res.code);
  }
  syncChunks(initial);

  const server = http.createServer((req, res) => {
    if (!isAllowedLocalHost(req.headers.host, options.allowedHosts)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    const urlPath = (req.url || '/').split('?')[0];
    const key = urlPath === '/' ? 'bundle.js' : urlPath.replace(/^\/+/, '');
    if (latestChunks.has(key)) {
      res.writeHead(200, { 'content-type': key.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' });
      res.end(latestChunks.get(key));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.on('upgrade', (req, socket) => {
    const reqPath = (req.url || '/').split('?')[0];
    const origin = req.headers.origin;
    const key = req.headers['sec-websocket-key'];
    if (!key || !isAllowedLocalHost(req.headers.host, options.allowedHosts) || !isAllowedLocalOrigin(origin) || (reqPath !== '/' && reqPath !== '/__pulsec_hmr')) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('data', (chunk: Buffer) => {
      /* Handle RFC 6455 Close frame (opcode 0x8) */
      if (chunk.length > 0 && (chunk[0] & 0x0F) === 0x08) {
        sockets.delete(socket);
        try { socket.end(Buffer.from([0x88, 0x00])); } catch { /* ignore */ }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  function broadcast(payload: unknown): void {
    const frame = encodeWsTextFrame(JSON.stringify(payload));
    for (const sock of sockets) {
      if (sock.destroyed || sock.writableLength > maxQueuedBytes) {
        sockets.delete(sock);
        try { sock.destroy(); } catch { /* ignore */ }
        continue;
      }
      try { sock.write(frame); } catch { sockets.delete(sock); }
    }
  }

  function notifyChange(
    changedFiles: string | string[],
    updateOpts: { files?: Record<string, string | Uint8Array | null> } = {}
  ): BundlerTypes.HmrPatch {
    const patch = bundler.update(changedFiles, updateOpts);
    /* Always keep HTTP chunk map fresh so newly connected or reloading clients get the latest epoch! */
    const rebuilt = bundler.rebuild();
    syncChunks(rebuilt);
    broadcast(patch);
    return patch;
  }

  return {
    bundler,
    server,
    notifyChange,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    close() {
      for (const sock of sockets) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      bundler.dispose();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = {
  createBundler,
  createHmrRuntime,
  createDevServer,
};
