'use strict';

import type * as AnalyzerTypes from '../index.js';
const path = require('node:path') as typeof import('node:path');

export interface NativeAnalyzer {
  OPT_TSX: number;
  OPT_UTF16_OFFS: number;
  OPT_CJS: number;
  REC_WORDS: number;
  HEADER_WORDS: number;
  NONE: number;
  REC_KIND: Record<string, number>;
  REC_FLAG: Record<string, number>;
  DECL_KIND: readonly string[];
  MOD_FLAG: Record<string, number>;
  analyzeModuleRaw(source: string | Uint8Array, opts: number): Uint32Array;
  analyzeBatchRaw(
    sources: Array<string | Uint8Array>,
    optsArr: number[],
    concurrency: number
  ): Array<Uint32Array | null>;
  analyzeFilesRaw(
    absPaths: string[],
    optsArr: number[],
    concurrency: number,
    includeSources: boolean
  ): {
    errors: Int32Array | number[];
    words: Array<Uint32Array | null>;
    sources: Array<Buffer | null>;
  };
}

function loadPulsecAnalyzer(): NativeAnalyzer {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/analyzer.cjs') as NativeAnalyzer;
    } catch (err: unknown) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/analyzer') as NativeAnalyzer;
}

const native = loadPulsecAnalyzer();
const {
  OPT_TSX,
  OPT_CJS,
  REC_WORDS,
  HEADER_WORDS,
  NONE,
  REC_KIND,
  REC_FLAG,
  DECL_KIND,
  MOD_FLAG,
} = native;

// Internal input flag of the native analyzer (AN_OPT_PLAIN_JS in native/compiler/analyzer.c): the
// file name says plain JavaScript, where `a < b > c` is always a comparison and never type
// arguments. Without a file name, or for TypeScript names, the analyzer's context rules decide.
const OPT_PLAIN_JS = 1 << 4;
const OPT_ESM_FILE = 1 << 5;
const PLAIN_JS_FILE = /\.(?:[cm]?js|jsx)$/i;
const ESM_EXT_FILE = /\.(?:mjs|mts)$/i;

function buildNativeOpts(options?: AnalyzerTypes.AnalyzeOptions): number {
  let opts = OPT_CJS;
  if (!options) return opts;
  if (options.cjs === false) opts &= ~OPT_CJS;
  if (options.tsx === true || options.jsx === true) {
    opts |= OPT_TSX;
  } else if (typeof options.file === 'string' && /\.[jt]sx$/i.test(options.file)) {
    opts |= OPT_TSX;
  }
  if (typeof options.file === 'string') {
    if (PLAIN_JS_FILE.test(options.file)) opts |= OPT_PLAIN_JS;
    if (ESM_EXT_FILE.test(options.file)) opts |= OPT_ESM_FILE;
  }
  return opts;
}

function unescapeJsString(s: string): string {
  if (s.indexOf('\\') < 0) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\' || i + 1 >= s.length) {
      out += ch;
      continue;
    }
    const next = s[++i];
    if (next === 'u') {
      if (s[i + 1] === '{') {
        const end = s.indexOf('}', i + 2);
        if (end > i + 2) {
          const cp = parseInt(s.slice(i + 2, end), 16);
          if (!Number.isNaN(cp) && cp <= 0x10FFFF) {
            out += String.fromCodePoint(cp);
            i = end;
            continue;
          }
        }
      } else if (i + 4 < s.length) {
        const cp = parseInt(s.slice(i + 1, i + 5), 16);
        if (!Number.isNaN(cp)) {
          out += String.fromCharCode(cp);
          i += 4;
          continue;
        }
      }
      out += 'u';
    } else if (next === 'x' && i + 2 < s.length) {
      const cp = parseInt(s.slice(i + 1, i + 3), 16);
      if (!Number.isNaN(cp)) {
        out += String.fromCharCode(cp);
        i += 2;
        continue;
      }
      out += 'x';
    } else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === 'v') out += '\v';
    else if (next === '0') out += '\0';
    else if (next === '\n' || next === '\r' || next === '\u2028' || next === '\u2029') {
      // a line continuation: nothing is added
      if (next === '\r' && s[i + 1] === '\n') i++;
    } else {
      out += next;
    }
  }
  return out;
}

function skipWsAndComments(text: string, pos: number): number {
  const n = text.length;
  while (pos < n) {
    const ch = text.charCodeAt(pos);
    // JavaScript's \s is exactly ECMAScript WhiteSpace and LineTerminator.
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || (ch > 127 && /\s/.test(text[pos])) || ch === 11 || ch === 12) {
      pos++;
      continue;
    }
    if (ch === 47 && pos + 1 < n) { // '/'
      const next = text.charCodeAt(pos + 1);
      if (next === 47) { // '//'
        pos += 2;
        while (pos < n && text.charCodeAt(pos) !== 10 && text.charCodeAt(pos) !== 13) pos++;
        continue;
      }
      if (next === 42) { // '/*'
        pos += 2;
        while (pos + 1 < n && !(text.charCodeAt(pos) === 42 && text.charCodeAt(pos + 1) === 47)) pos++;
        pos = pos + 1 < n ? pos + 2 : n;
        continue;
      }
    }
    break;
  }
  return pos;
}

function scanQuotedString(text: string, pos: number): { value: string; next: number } | null {
  const n = text.length;
  if (pos >= n) return null;
  const quote = text[pos];
  if (quote !== '\'' && quote !== '"' && quote !== '`') return null;
  let i = pos + 1;
  while (i < n) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && c === '$' && text[i + 1] === '{') return null;
    if (c === quote) {
      return { value: unescapeJsString(text.slice(pos + 1, i)), next: i + 1 };
    }
    if (quote !== '`' && (c === '\n' || c === '\r')) return null;
    i++;
  }
  return null;
}

/**
 * Parse `import.meta.hot.accept(...)` starting strictly at native-verified `import.meta.hot`
 * entry offsets (never scanning comments or string literals).
 */
function extractHmrAcceptSpecifiers(
  entries: Array<{ property: string | null; start: number; end: number }>,
  isStr: boolean,
  source: string | Uint8Array,
  buf: Buffer | null
): { selfAccept: boolean; acceptedSpecifiers: string[] } {
  const info: { selfAccept: boolean; acceptedSpecifiers: string[] } = { selfAccept: false, acceptedSpecifiers: [] };
  if (!entries || entries.length === 0) return info;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.property !== 'hot') continue;
    // Slice a bounded UTF-8 window starting at `entry.end` (UTF-16 for string, UTF-8 byte offset for Buffer).
    const tail = isStr
      ? (source as string).slice(entry.end, Math.min((source as string).length, entry.end + 4096))
      : buf!.toString('utf8', entry.end, Math.min(buf!.byteLength, entry.end + 4096));

    let p = skipWsAndComments(tail, 0);
    // Optional chaining `?.` or `.`
    if (tail[p] === '?' && tail[p + 1] === '.') p += 2;
    else if (tail[p] === '.') p += 1;
    else continue;

    p = skipWsAndComments(tail, p);
    if (!tail.startsWith('accept', p)) continue;
    const afterIdent = tail.charCodeAt(p + 6);
    if ((afterIdent >= 65 && afterIdent <= 90) || (afterIdent >= 97 && afterIdent <= 122) ||
        (afterIdent >= 48 && afterIdent <= 57) || afterIdent === 95 || afterIdent === 36) {
      continue;
    }
    p = skipWsAndComments(tail, p + 6);
    if (tail[p] !== '(') continue;
    p = skipWsAndComments(tail, p + 1);
    if (p >= tail.length) continue;

    if (tail[p] === ')') {
      info.selfAccept = true;
      continue;
    }
    if (tail[p] === '\'' || tail[p] === '"' || tail[p] === '`') {
      const s = scanQuotedString(tail, p);
      if (s && /[),]/.test(tail[skipWsAndComments(tail, s.next)])) info.acceptedSpecifiers.push(s.value);
      continue;
    }
    if (tail[p] === '[') {
      const deps: string[] = [];
      p = skipWsAndComments(tail, p + 1);
      while (p < tail.length && tail[p] !== ']') {
        const s = scanQuotedString(tail, p);
        if (!s) break;
        p = skipWsAndComments(tail, s.next);
        if (tail[p] !== ',' && tail[p] !== ']') break;
        deps.push(s.value);
        if (tail[p] === ',') {
          p = skipWsAndComments(tail, p + 1);
        } else {
          break;
        }
      }
      if (tail[p] === ']' && /[),]/.test(tail[skipWsAndComments(tail, p + 1)])) {
        for (const dep of deps) info.acceptedSpecifiers.push(dep);
      }
      continue;
    }
    // Only a recognizable inline callback proves self-acceptance.
    if (/^(?:async\s+)?(?:function\b|(?:[\w$]+|\([^()]*\))\s*=>)/.test(tail.slice(p))) info.selfAccept = true;
  }
  return info;
}

/**
 * Decode a flat Uint32Array produced by `analyzeModuleRaw` into a structured `ModuleAnalysis`.
 */
function decodeRawAnalysis(raw: Uint32Array, source: string | Uint8Array): AnalyzerTypes.ModuleAnalysis {
  const isStr = typeof source === 'string';
  const buf: Buffer | null = isStr
    ? null
    : (Buffer.isBuffer(source) ? source : Buffer.from(source.buffer, source.byteOffset, source.byteLength));

  const slice = isStr
    ? (s: number, e: number): string => source.slice(s, e)
    : (s: number, e: number): string => buf!.toString('utf8', s, e);
  // An ES module binding or export name as Node exposes it: escapes in an identifier
  // (`\u0061`) or a string name (`"\x61"`) are decoded. Spans still point at the source text.
  const moduleName = (s: number, e: number): string => {
    const text = slice(s, e);
    return text.indexOf('\\') < 0 ? text : unescapeJsString(text);
  };

  const mflags = raw[0];
  const count = raw[1];

  const imports: AnalyzerTypes.ImportRecord[] = [];
  const exportsList: AnalyzerTypes.ExportRecord[] = [];
  const reexports: AnalyzerTypes.ReexportRecord[] = [];
  const dynamicImports: AnalyzerTypes.DynamicImportRecord[] = [];
  const requires: AnalyzerTypes.RequireRecord[] = [];
  const cjsExports: AnalyzerTypes.CjsExportRecord[] = [];
  const importMetaEntries: Array<{ property: string | null; start: number; end: number }> = [];

  let i = 0;
  while (i < count) {
    const base = HEADER_WORDS + i * REC_WORDS;
    const kf = raw[base];
    const kind = kf & 0xFF;
    const flags = kf >>> 8;
    const start = raw[base + 1];
    const end = raw[base + 2];

    if (kind === REC_KIND.IMPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      const attrS = raw[base + 5];
      const attrE = raw[base + 6];
      const bindingCount = raw[base + 7];
      const bindings: AnalyzerTypes.ImportBinding[] = new Array(bindingCount);
      for (let b = 0; b < bindingCount; b++) {
        const bb = HEADER_WORDS + (i + 1 + b) * REC_WORDS;
        const bkf = raw[bb];
        const bf = bkf >>> 8;
        const impS = raw[bb + 3];
        const impE = raw[bb + 4];
        const locS = raw[bb + 5];
        const locE = raw[bb + 6];
        const bKind: AnalyzerTypes.ImportBinding['kind'] = (bf & REC_FLAG.DEFAULT)
          ? 'default'
          : (bf & REC_FLAG.NAMESPACE)
            ? 'namespace'
            : 'named';
        const imported = impS !== NONE ? moduleName(impS, impE) : (bKind === 'default' ? 'default' : '*');
        bindings[b] = {
          kind: bKind,
          imported,
          local: locS === NONE ? '' : (locS === impS && locE === impE ? imported : moduleName(locS, locE)),
          isType: (bf & REC_FLAG.TYPE_ONLY) !== 0,
        };
      }
      imports.push({
        ...((flags & REC_FLAG.TS_IMPORT_EQ) !== 0 ? { isTsImportEquals: true } : {}),
        specifier: specS !== NONE ? unescapeJsString(slice(specS, specE)) : '',
        kind: (flags & REC_FLAG.TYPE_ONLY) !== 0 ? 'type' : 'value',
        isSideEffectOnly: (flags & REC_FLAG.SIDE_EFFECT) !== 0,
        isDeferred: (flags & REC_FLAG.DEFER) !== 0,
        isSourcePhase: (flags & REC_FLAG.SOURCE) !== 0,
        bindings,
        attributes: (flags & REC_FLAG.HAS_ATTRS) !== 0 && attrS !== NONE ? slice(attrS, attrE) : null,
        start,
        end,
        specifierStart: specS !== NONE ? specS : start,
        specifierEnd: specE !== NONE ? specE : start,
      });
      i += 1 + bindingCount;
      continue;
    }

    if (kind === REC_KIND.EXPORT) {
      const nameS = raw[base + 3];
      const nameE = raw[base + 4];
      const locS = raw[base + 5];
      const locE = raw[base + 6];
      const declId = raw[base + 7];
      const isDefault = (flags & REC_FLAG.DEFAULT) !== 0;
      const isType = (flags & REC_FLAG.TYPE_ONLY) !== 0;
      const name = nameS !== NONE ? moduleName(nameS, nameE) : (isDefault ? 'default' : '');
      exportsList.push({
        name,
        local: locS === NONE ? null : (locS === nameS && locE === nameE ? name : moduleName(locS, locE)),
        kind: isDefault ? 'default' : (isType ? 'type' : 'value'),
        isType,
        declaration: DECL_KIND[declId] || 'none',
        start,
        end,
      });
      i++;
      continue;
    }

    if (kind === REC_KIND.REEXPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      const attrS = raw[base + 5];
      const attrE = raw[base + 6];
      const bindingCount = raw[base + 7];
      const isStar = (flags & REC_FLAG.STAR) !== 0;
      const isType = (flags & REC_FLAG.TYPE_ONLY) !== 0;
      const bindings: AnalyzerTypes.ReexportBinding[] = new Array(bindingCount);
      let namespaceAlias: string | null = null;
      for (let b = 0; b < bindingCount; b++) {
        const bb = HEADER_WORDS + (i + 1 + b) * REC_WORDS;
        const bf = raw[bb] >>> 8;
        const impS = raw[bb + 3];
        const impE = raw[bb + 4];
        const expS = raw[bb + 5];
        const expE = raw[bb + 6];
        const exported = expS !== NONE ? moduleName(expS, expE) : '';
        if ((bf & REC_FLAG.NAMESPACE) !== 0) {
          namespaceAlias = exported;
        }
        bindings[b] = {
          imported: impS === NONE ? '*' : (impS === expS && impE === expE ? exported : moduleName(impS, impE)),
          exported,
          isType: (bf & REC_FLAG.TYPE_ONLY) !== 0,
        };
      }
      reexports.push({
        specifier: specS !== NONE ? unescapeJsString(slice(specS, specE)) : '',
        kind: isType ? 'type' : 'value',
        isStar,
        namespaceAlias,
        bindings,
        attributes: (flags & REC_FLAG.HAS_ATTRS) !== 0 && attrS !== NONE ? slice(attrS, attrE) : null,
        start,
        end,
        specifierStart: specS !== NONE ? specS : start,
        specifierEnd: specE !== NONE ? specE : start,
      });
      i += 1 + bindingCount;
      continue;
    }

    if (kind === REC_KIND.DYNAMIC_IMPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      const isDynamic = (flags & REC_FLAG.DYNAMIC) !== 0 || specS === NONE;
      dynamicImports.push({
        specifier: isDynamic ? null : unescapeJsString(slice(specS, specE)),
        isDynamic,
        start,
        end,
        specifierStart: isDynamic ? -1 : specS,
        specifierEnd: isDynamic ? -1 : specE,
      });
      i++;
      continue;
    }

    if (kind === REC_KIND.REQUIRE) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      const isDynamic = (flags & REC_FLAG.DYNAMIC) !== 0 || specS === NONE;
      requires.push({
        specifier: isDynamic ? null : unescapeJsString(slice(specS, specE)),
        isDynamic,
        isResolve: (flags & REC_FLAG.REQUIRE_RESOLVE) !== 0,
        isTsImportEquals: (flags & REC_FLAG.TS_IMPORT_EQ) !== 0,
        start,
        end,
        specifierStart: isDynamic ? -1 : specS,
        specifierEnd: isDynamic ? -1 : specE,
      });
      i++;
      continue;
    }

    if (kind === REC_KIND.CJS_EXPORT) {
      const nameS = raw[base + 3];
      const nameE = raw[base + 4];
      cjsExports.push({
        name: nameS !== NONE ? slice(nameS, nameE) : 'default',
        isModuleExports: (flags & REC_FLAG.MODULE_EXPORTS) !== 0,
        start,
        end,
      });
      i++;
      continue;
    }

    if (kind === REC_KIND.IMPORT_META) {
      const propS = raw[base + 3];
      const propE = raw[base + 4];
      importMetaEntries.push({
        property: propS !== NONE ? slice(propS, propE) : null,
        start,
        end,
      });
      i++;
      continue;
    }

    i++;
  }

  const hasEsm = (mflags & MOD_FLAG.HAS_ESM) !== 0;
  const hasCjs = (mflags & MOD_FLAG.HAS_CJS) !== 0;
  const moduleFormat: AnalyzerTypes.ModuleFormat = hasEsm && hasCjs
    ? 'mixed'
    : hasEsm
      ? 'esm'
      : hasCjs
        ? 'cjs'
        : 'script';

  const supportsStrictSideEffect = typeof MOD_FLAG.SIDE_EFFECT_UNKNOWN === 'number';
  const rawFree = (mflags & MOD_FLAG.SIDE_EFFECT_FREE) !== 0;
  const isPure = supportsStrictSideEffect && rawFree;
  const isUnknownEffect = !isPure && (
    supportsStrictSideEffect ? (mflags & MOD_FLAG.SIDE_EFFECT_UNKNOWN) !== 0 : rawFree
  );
  const usesHot = typeof MOD_FLAG.META_HOT === 'number' && (mflags & MOD_FLAG.META_HOT) !== 0;
  const hmrAccept = usesHot
    ? extractHmrAcceptSpecifiers(importMetaEntries, isStr, source, buf)
    : { selfAccept: false, acceptedSpecifiers: [] };
  const sideEffectStatus: AnalyzerTypes.SideEffectStatus = isPure ? 'pure' : (isUnknownEffect ? 'unknown' : 'effectful');

  return {
    imports,
    exports: exportsList,
    reexports,
    dynamicImports,
    requires,
    cjsExports,
    importMeta: {
      hasImportMeta: (mflags & MOD_FLAG.HAS_IMPORT_META) !== 0,
      usesUrl: (mflags & MOD_FLAG.META_URL) !== 0,
      usesResolve: (mflags & MOD_FLAG.META_RESOLVE) !== 0,
      usesDirname: (mflags & MOD_FLAG.META_DIRNAME) !== 0,
      usesFilename: (mflags & MOD_FLAG.META_FILENAME) !== 0,
      usesHot,
      hmrAccept,
      entries: importMetaEntries,
    },
    moduleFormat,
    hasModuleSyntax: hasEsm,
    facade: (mflags & MOD_FLAG.FACADE) !== 0,
    sideEffectStatus,
    sideEffectFreeHint: isPure,
  };
}

/**
 * Lightweight fast-path: extract only static/dynamic/require specifiers and export names
 * without allocating nested binding objects (for bundler / resolver hot loops).
 */
function extractSpecifiersFromRaw(raw: Uint32Array, source: string | Uint8Array): AnalyzerTypes.SpecifierEntry[] {
  const isStr = typeof source === 'string';
  const buf: Buffer | null = isStr
    ? null
    : (Buffer.isBuffer(source) ? source : Buffer.from(source.buffer, source.byteOffset, source.byteLength));
  const slice = isStr
    ? (s: number, e: number): string => source.slice(s, e)
    : (s: number, e: number): string => buf!.toString('utf8', s, e);

  const count = raw[1];
  const specifiers: AnalyzerTypes.SpecifierEntry[] = [];
  let i = 0;
  while (i < count) {
    const base = HEADER_WORDS + i * REC_WORDS;
    const kf = raw[base];
    const kind = kf & 0xFF;
    const flags = kf >>> 8;
    if (kind === REC_KIND.IMPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      if (specS !== NONE) {
        specifiers.push({
          specifier: unescapeJsString(slice(specS, specE)),
          kind: (flags & REC_FLAG.TYPE_ONLY) !== 0 ? 'type-import' : 'import',
        });
      }
      i += 1 + raw[base + 7];
    } else if (kind === REC_KIND.REEXPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      if (specS !== NONE) {
        specifiers.push({
          specifier: unescapeJsString(slice(specS, specE)),
          kind: (flags & REC_FLAG.TYPE_ONLY) !== 0 ? 'type-reexport' : 'reexport',
        });
      }
      i += 1 + raw[base + 7];
    } else if (kind === REC_KIND.DYNAMIC_IMPORT) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      if ((flags & REC_FLAG.DYNAMIC) === 0 && specS !== NONE) {
        specifiers.push({ specifier: unescapeJsString(slice(specS, specE)), kind: 'dynamic-import' });
      }
      i++;
    } else if (kind === REC_KIND.REQUIRE) {
      const specS = raw[base + 3];
      const specE = raw[base + 4];
      if ((flags & REC_FLAG.DYNAMIC) === 0 && specS !== NONE) {
        specifiers.push({ specifier: unescapeJsString(slice(specS, specE)), kind: 'require' });
      }
      i++;
    } else {
      i++;
    }
  }
  return specifiers;
}

module.exports = {
  native,
  buildNativeOpts,
  decodeRawAnalysis,
  extractSpecifiersFromRaw,
};
