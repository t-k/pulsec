'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

type FileMap = Record<string, string | Uint8Array> | null;
type Diagnostic = {
  file: string;
  code: string;
  severity: string;
  message: string;
  start: number;
  end: number;
};
type ResolveSpecResult = { path: string | null; external: boolean };
type ResolveSpecFn = (fromFile: string, spec: string) => ResolveSpecResult;
type QuotedString = { value: string; raw: string; end: number };
type ImportTypeQuery = {
  spec: string;
  specStart: number;
  specEnd: number;
  member: string | null;
  start: number;
  end: number;
};
type ExportPrefix = { start: number; exportEnd: number; defaultStart: number; end: number };
type DeclHead = {
  start: number;
  end: number;
  kind: string;
  declared: boolean;
  name: string | null;
  nameStart: number;
  nameEnd: number;
};
type HeaderToken =
  | { kind: 'str'; value: string; raw: string; start: number; ch?: undefined; escaped?: undefined }
  | { kind: 'id'; value: string; raw: string; escaped: boolean; ch?: undefined }
  | { kind: 'p'; ch: string; value?: undefined; raw?: undefined; escaped?: undefined };
type DeclToken =
  | { s: true; literal?: string; id?: undefined; p?: undefined; n?: undefined; start?: undefined; end?: undefined }
  | { n: true; id?: undefined; p?: undefined; s?: undefined; start?: undefined; end?: undefined }
  | { id: string; start: number; end: number; p?: undefined; s?: undefined; n?: undefined }
  | { p: number; id?: undefined; s?: undefined; n?: undefined; start?: undefined; end?: undefined };
type DeclRec = {
  name: string | null;
  exported: boolean;
  isDefault: boolean;
  raw: string;
  start: number;
  kind: string;
  rebasedAssignment?: string;
  syntheticName?: string;
  syntheticOriginName?: string;
};
type TypeParamInfo = {
  header: string;
  args: string;
  paramNames: string[];
  refIds: string[];
  inlineDeclTemplate?: InlineDeclTemplate | null;
};
type InlineDeclTemplate = {
  rawDecl: string;
  declName: string | null;
  declKind: string | null;
  bodyRenames: Map<string, string>;
};
type ExtCtx = {
  filePath: string;
  ownLocalNames?: Set<string>;
  localAllNames: Set<string>;
  localTypeDecls: Map<string, DeclRec[]>;
  localExtImports: Map<string, { spec: string; imported: string }>;
  localIntImports: Map<string, ExtExportInfo>;
};
type ExtExportInfo = {
  kind: 'type' | 'namespace';
  tp: TypeParamInfo | null;
  resolvedTp?: { ok: boolean; tp: TypeParamInfo | null };
  nsMembers: ExtExportMap | null;
  ctx: ExtCtx;
  declName?: string;
  rawDecl?: string | null;
  declKind?: string | null;
  isValue?: boolean;
};
type ExtExportMap = Map<string, ExtExportInfo> & {
  allNames?: Set<string>;
  allNameOrigins?: Map<string, string>;
  typeOnlyExports?: Set<string>;
  hasOpaqueStar?: boolean;
  hasValueMember?: boolean;
};
type ExtTypeCache = Map<string, ExtExportMap> & {
  _fileExportsCache?: Map<string, ExtExportMap>;
};
type NamedItem = { isType: boolean; imported: string; local: string };
type ExternalImportRec =
  | { spec: string; kind: 'named'; isType: boolean; items: NamedItem[]; attrs: string | null }
  | { spec: string; kind: 'default' | 'ns'; isType: boolean; local: string; attrs: string | null };
type InternalImportRec =
  | { target: string; kind: 'named'; isType: boolean; items: NamedItem[] }
  | { target: string; kind: 'default' | 'ns'; isType: boolean; local: string };
type ExplicitExportRec =
  | { kind: 'intNs'; target: string; exported: string; alias: string; isType: boolean }
  | { kind: 'extNs'; spec: string; exported: string; alias: string; isType: boolean; attrs: string | null }
  | { kind: 'intNamed'; target: string; imported: string; exported: string; isType: boolean }
  | { kind: 'extNamed'; spec: string; imported: string; exported: string; isType: boolean; attrs: string | null }
  | { kind: 'local'; local: string; exported: string; isType: boolean }
  | { kind: 'defaultIdent'; exported: 'default'; local: string }
  | { kind: 'decl'; exported: string; name: string | null; isDefault: boolean; decl: DeclRec };
type StarExportRec =
  | { isExternal: false; target: string; isType: boolean }
  | { isExternal: true; spec: string; isType: boolean; attrs: string | null };
type ParsedModule = {
  source: string;
  filePath: string;
  externalImports: ExternalImportRec[];
  internalImports: InternalImportRec[];
  explicitExports: ExplicitExportRec[];
  allStars: StarExportRec[];
  decls: DeclRec[];
  hasDefaultExportExpr: { local: string; raw: string } | null;
  isScript: boolean;
  hasAmbientModule: boolean;
  internalSideEffects: Array<{ stmt: string; target: string }>;
};
type SymbolEntity =
  | { tag: 'internal'; globalName: string; originFile: string; originName: string }
  | { tag: 'ns'; globalName: string; targetFile: string }
  | { tag: 'ext'; spec: string; extKind: 'named' | 'default' | 'ns'; imported: string; viaImport: boolean; attrs: string | null };
type ResolvedSymbol = {
  entity: SymbolEntity;
  intrinsicTypeOnly: boolean;
  capturedTypeStarAlias: boolean;
  inTypeStarMap: boolean;
  typeStarLocksValue: boolean;
  extValStarSpecs: string[];
};
type ExtBindingRec = {
  spec: string;
  attrs: string | null;
  kind: 'named' | 'default' | 'ns';
  imported: string;
  globalLocal: string;
  isType: boolean;
};
type StarBindingRec = ExtBindingRec & { sourceFile: string };
type ExtStarTypeEntry = {
  globalName: string;
  info: ExtExportInfo;
  spec: string;
  attrs: string | null;
  sourceFile: string;
  resolvedTp?: { ok: boolean; tp: TypeParamInfo | null };
};
type NamespaceMemberRec = {
  globalName: string;
  typeOnly: boolean;
  safeNsGlobal?: string;
};
type InternalNamespaceRec = {
  globalName: string;
  targetFile: string;
  exported: boolean;
  exportAlias: string | undefined;
  typeOnly: boolean;
  hasValueUse: boolean;
  members: Map<string, NamespaceMemberRec>;
  starBindings: StarBindingRec[];
  extStarTypes: Map<string, ExtStarTypeEntry>;
  hasTypeOnlyExtStar: boolean;
};
type MergedNsEntry = {
  k: string;
  nsMembers: ExtExportMap;
  globalName: string;
  spec: string;
  discovered: ExtExportMap;
  attrs: string | null;
};
type TsCompilerModule = any;
type BoundModule = { sf: any; checker: any };

const DTS_FILE_RE = /\.d\.(?:[cm]?ts)$/i;

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function isRelativeSpec(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
}

function normalizeVirtualPath(p: string): string {
  const posix = toPosix(p);
  const norm = path.posix.normalize(posix);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

function resolveModuleSpec(fromFile: string, spec: string, fileMap: FileMap): string | null {
  if (!isRelativeSpec(spec)) return null;
  const fromDir = path.posix.dirname(fromFile);
  const joined = normalizeVirtualPath(path.posix.join(fromDir, spec));

  const candidates: string[] = [];
  const directoryOnly = /(?:^|\/)\.{1,2}$|\/$/.test(spec);
  if (directoryOnly) {
    for (const ext of ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.d.mts', '.d.cts']) {
      candidates.push(path.posix.join(joined, 'index' + ext));
    }
  } else {
    // Support TS ESM extension mapping: `./foo.js` -> `./foo.ts` / `./foo.tsx` / `./foo.d.ts`, `.mjs` -> `.mts`/`.d.mts`, `.cjs` -> `.cts`/`.d.cts`.
    if (/\.d\.[mc]?ts$/i.test(joined)) {
      candidates.push(joined.replace(/\.d\.([mc]?ts)$/i, '.$1'));
      if (/\.d\.ts$/i.test(joined)) candidates.push(joined.slice(0, -5) + '.tsx');
    } else if (/\.mjs$/i.test(joined)) {
      candidates.push(joined.replace(/\.mjs$/i, '.mts'), joined.replace(/\.mjs$/i, '.d.mts'));
    } else if (/\.cjs$/i.test(joined)) {
      candidates.push(joined.replace(/\.cjs$/i, '.cts'), joined.replace(/\.cjs$/i, '.d.cts'));
    } else if (/\.jsx$/i.test(joined)) {
      candidates.push(joined.replace(/\.jsx$/i, '.tsx'), joined.replace(/\.jsx$/i, '.ts'), joined.replace(/\.jsx$/i, '.d.ts'));
    } else if (/\.js$/i.test(joined)) {
      candidates.push(
        joined.replace(/\.js$/i, '.ts'),
        joined.replace(/\.js$/i, '.tsx'),
        joined.replace(/\.js$/i, '.d.ts'),
      );
    }
    candidates.push(
      joined, `${joined}.ts`, `${joined}.tsx`, `${joined}.d.ts`,
      `${joined}/index.ts`, `${joined}/index.tsx`, `${joined}/index.d.ts`,
      `${joined}.mts`, `${joined}.cts`, `${joined}.d.mts`, `${joined}.d.cts`,
      `${joined}/index.mts`, `${joined}/index.cts`, `${joined}/index.d.mts`, `${joined}/index.d.cts`,
    );
  }

  if (fileMap) {
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(fileMap, c)) return c;
    }
    return null;
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore fs errors
    }
  }
  return null;
}

function readSource(filePath: string, fileMap: FileMap): string | Uint8Array | undefined {
  if (fileMap) return fileMap[filePath];
  return fs.readFileSync(filePath);
}

// Identifiers follow ECMAScript (Unicode ID_Start / ID_Continue), not just ASCII: `export const 日本語`
// must be bundled like any other name. Code units of surrogate pairs count as identifier parts, so a
// name made of astral characters is never split.
const NON_ASCII_ID_START = /[\p{ID_Start}]/u;
const NON_ASCII_ID_PART = /[\p{ID_Continue}\u200C\u200D]/u;

// Global name reservation is conservative, including words in comments and literals.
// Ignore out-of-range escapes in that text while decoding all valid identifier escapes.
function decodeIdentifierEscapes(text: string): string {
  return text.replace(/\\u(?:\{([\da-fA-F]+)\}|([\da-fA-F]{4}))/g, (raw: string, braced?: string, fixed?: string) => {
    const point = parseInt(braced || fixed || '0', 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
}

// An IdentifierName as written, Unicode escapes included. Decode a match before comparing names:
// `D\u0061te` and `Date` are the same binding.
const IDENTIFIER_SOURCE = String.raw`(?:[\p{ID_Start}$_]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})(?:[\p{ID_Continue}$\u200C\u200D]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})*`;
const identifierPattern = (template: string, flags: string): RegExp => new RegExp(template.replaceAll('@ID', IDENTIFIER_SOURCE), flags);

function isIdStartChar(c: number): boolean {
  if (c < 128) return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  if (c >= 0xd800 && c <= 0xdfff) return true;
  return NON_ASCII_ID_START.test(String.fromCharCode(c));
}

function isIdPartChar(c: number): boolean {
  if (c < 128) return isIdStartChar(c) || (c >= 48 && c <= 57);
  if (c >= 0xd800 && c <= 0xdfff) return true;
  return NON_ASCII_ID_PART.test(String.fromCharCode(c));
}

function isDtsWhitespace(c: string): boolean {
  return /[\s\u0085\u200b]/.test(c);
}

function trimDts(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isDtsWhitespace(text[start])) start++;
  while (end > start && isDtsWhitespace(text[end - 1])) end--;
  return text.slice(start, end);
}

function skipWsAndComments(text: string, pos: number): number {
  const len = text.length;
  while (pos < len) {
    const c = text[pos];
    if (isDtsWhitespace(c)) { pos++; continue; }
    if (c === '/' && text[pos + 1] === '/') {
      pos += 2;
      while (pos < len && text[pos] !== '\n' && text[pos] !== '\r' && text[pos] !== '\u2028' && text[pos] !== '\u2029') pos++;
      continue;
    }
    if (c === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      pos = end < 0 ? len : end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function readQuotedString(text: string, pos: number): QuotedString | null {
  const len = text.length;
  const q = text[pos];
  if (q !== '"' && q !== "'") return null;
  let i = pos + 1;
  while (i < len && text[i] !== q) {
    if (text[i] === '\\') {
      i += (text[i + 1] === '\r' && text[i + 2] === '\n') ? 3 : 2;
    } else if (text[i] === '\n' || text[i] === '\r') {
      return null;
    } else {
      i++;
    }
  }
  if (i >= len) return null;
  return { value: text.slice(pos + 1, i), raw: text.slice(pos, i + 1), end: i + 1 };
}

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };

function unescapeQuotedString(rawToken: string): string {
  return rawToken.slice(1, -1).replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[\s\S]))/g,
    (_: string, braced?: string, fixed?: string, hex?: string, ch?: string) => {
      if (ch === undefined) {
        const point = parseInt(braced || fixed || hex || '0', 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : _;
      }
      if (/[\r\n\u2028\u2029]/.test(ch)) return '';
      return SIMPLE_ESCAPES[ch] ?? ch;
    });
}

// Returns the position after a backslash outside strings and comments: in declarations it can only
// start an identifier escape, and the braces of `\u{...}` belong to the name, not to a block.
function skipIdentifierEscape(text: string, i: number): number {
  if (text[i + 1] === 'u' && text[i + 2] === '{') {
    const end = text.indexOf('}', i + 3);
    return end < 0 ? text.length : end + 1;
  }
  return i + 2;
}

const IDENTIFIER_ESCAPE_AT = /\\u(?:\{([\da-fA-F]+)\}|[\da-fA-F]{4})/y;
function identifierEscapeLength(text: string, i: number): number {
  IDENTIFIER_ESCAPE_AT.lastIndex = i;
  const m = IDENTIFIER_ESCAPE_AT.exec(text);
  if (!m) return 0;
  return m[1] !== undefined && parseInt(m[1], 16) > 0x10ffff ? 0 : m[0].length;
}

// Import options contain nested attribute objects. Quoted strings and comments may
// contain braces or parentheses that do not terminate the query.
function readImportType(text: string, start: number): ImportTypeQuery | null {
  const open = skipWsAndComments(text, start + 6);
  if (text[open] !== '(') return null;
  const specStart = skipWsAndComments(text, open + 1);
  const literal = readQuotedString(text, specStart);
  if (!literal) return null;
  let pos = skipWsAndComments(text, literal.end);
  if (text[pos] === ',') {
    pos = skipWsAndComments(text, pos + 1);
    if (text[pos] === '{') {
      let depth = 1;
      pos++;
      while (pos < text.length && depth) {
        pos = skipWsAndComments(text, pos);
        const c = text[pos];
        if (c === '"' || c === "'") {
          const str = readQuotedString(text, pos);
          if (!str) return null;
          pos = str.end;
          continue;
        }
        if (c === '{') depth++;
        if (c === '}') depth--;
        pos++;
      }
      pos = skipWsAndComments(text, pos);
      if (text[pos] === ',') pos = skipWsAndComments(text, pos + 1);
    }
  }
  if (text[pos] !== ')') return null;
  let end = pos + 1;
  let member = null;
  const dot = skipWsAndComments(text, end);
  if (text[dot] === '.') {
    DTS_IDENTIFIER_AT.lastIndex = skipWsAndComments(text, dot + 1);
    const name = DTS_IDENTIFIER_AT.exec(text);
    if (name) {
      member = decodeIdentifierEscapes(name[0]);
      end = DTS_IDENTIFIER_AT.lastIndex;
    }
  }
  return { spec: unescapeQuotedString(literal.raw), specStart, specEnd: literal.end, member, start, end };
}

// Syntactically extracts relative module specifiers from:
// - `import ... from "./spec"` / `import "./spec"`
// - `export ... from "./spec"` (including multiline `export *\n from "./spec"`)
// - `import("./spec")` type queries
function extractRelativeSpecifiers(sourceText: string): string[] {
  return scanModuleSpecifiers(sourceText, null);
}

// During rewriting only inline queries are relevant, including nested template types.
function scanModuleSpecifiers(sourceText: string, visitInline: ((q: ImportTypeQuery) => void) | null): string[] {
  const specs: string[] = [];
  const len = sourceText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const templateBraceStack: number[] = [];

  while (i < len) {
    const c = sourceText[i];
    if (c === '/' && sourceText[i + 1] === '/') {
      i += 2;
      while (i < len && sourceText[i] !== '\n' && sourceText[i] !== '\r' && sourceText[i] !== '\u2028' && sourceText[i] !== '\u2029') i++;
      continue;
    }
    if (c === '/' && sourceText[i + 1] === '*') {
      const end = sourceText.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const s = readQuotedString(sourceText, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (c === '`') {
      i++;
      let hitExpr = false;
      while (i < len && sourceText[i] !== '`') {
        if (sourceText[i] === '\\') { i += 2; continue; }
        if (sourceText[i] === '$' && sourceText[i + 1] === '{') {
          i += 2;
          braceDepth++;
          templateBraceStack.push(braceDepth);
          hitExpr = true;
          break;
        }
        i++;
      }
      if (!hitExpr && i < len && sourceText[i] === '`') i++;
      continue;
    }
    if (c === '\\') { i = skipIdentifierEscape(sourceText, i); continue; }
    if (c === '{') { braceDepth++; i++; continue; }
    if (c === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        if (braceDepth > 0) braceDepth--;
        i++;
        let hitExpr = false;
        while (i < len && sourceText[i] !== '`') {
          if (sourceText[i] === '\\') { i += 2; continue; }
          if (sourceText[i] === '$' && sourceText[i + 1] === '{') {
            i += 2;
            braceDepth++;
            templateBraceStack.push(braceDepth);
            hitExpr = true;
            break;
          }
          i++;
        }
        if (!hitExpr && i < len && sourceText[i] === '`') i++;
        continue;
      }
      if (braceDepth > 0) braceDepth--;
      i++;
      continue;
    }
    if (c === '(') { parenDepth++; i++; continue; }
    if (c === ')') { if (parenDepth > 0) parenDepth--; i++; continue; }
    if (c === '[') { bracketDepth++; i++; continue; }
    if (c === ']') { if (bracketDepth > 0) bracketDepth--; i++; continue; }

    // Inline `import("./spec")` type query anywhere in types
    if (sourceText.startsWith('import', i) &&
        (i === 0 || !isIdPartChar(sourceText.charCodeAt(i - 1))) &&
        !isIdPartChar(sourceText.charCodeAt(i + 6) || 0)) {
      const query = readImportType(sourceText, i);
      if (query) {
        if (visitInline) visitInline(query);
        else if (isRelativeSpec(query.spec)) specs.push(query.spec);
        i = query.end;
        continue;
      }
    }

    // Top-level `import ...` or `export ... from "..."`
    if (!visitInline && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 &&
        (sourceText.startsWith('import', i) || sourceText.startsWith('export', i)) &&
        (i === 0 || !isIdPartChar(sourceText.charCodeAt(i - 1))) &&
        !isIdPartChar(sourceText.charCodeAt(i + 6) || 0)) {
      const isImport = sourceText[i] === 'i';
      let j = skipWsAndComments(sourceText, i + 6);

      if (isImport) {
        if (sourceText[j] === '"' || sourceText[j] === "'") {
          const q = readQuotedString(sourceText, j);
          if (q) {
            const val = unescapeQuotedString(q.raw);
            if (isRelativeSpec(val)) specs.push(val);
          }
          i = q ? q.end : j + 1;
          continue;
        }
      } else {
        let p = j;
        if (sourceText.startsWith('type', p) && !isIdPartChar(sourceText.charCodeAt(p + 4) || 0)) {
          p = skipWsAndComments(sourceText, p + 4);
        }
        if (sourceText[p] !== '{' && sourceText[p] !== '*') {
          i += 6;
          continue;
        }
      }

      let dBrace = 0;
      while (j < len) {
        j = skipWsAndComments(sourceText, j);
        if (j >= len) break;
        const ch = sourceText[j];
        if (ch === '\\') { j = skipIdentifierEscape(sourceText, j); continue; }
        if (ch === '{') { dBrace++; j++; continue; }
        if (ch === '}') {
          if (dBrace > 0) dBrace--;
          j = skipWsAndComments(sourceText, j + 1);
          // A local export list can end without a semicolon. Leave the next
          // statement to the outer scanner unless this is a re-export.
          if (!dtsKeywordAt(sourceText, j, 'from')) break;
          continue;
        }
        if (ch === ';' && dBrace === 0) { j++; break; }
        if (dBrace === 0 && sourceText.startsWith('from', j) &&
            !isIdPartChar(sourceText.charCodeAt(j + 4) || 0)) {
          const specPos = skipWsAndComments(sourceText, j + 4);
          const q = readQuotedString(sourceText, specPos);
          if (q) {
            const val = unescapeQuotedString(q.raw);
            if (isRelativeSpec(val)) specs.push(val);
            j = q.end;
            break;
          }
        }
        if (ch === '"' || ch === "'") {
          const q = readQuotedString(sourceText, j);
          j = q ? q.end : j + 1;
          continue;
        }
        j++;
      }
      i = j;
      continue;
    }

    i++;
  }
  return specs;
}

const DTS_IDENTIFIER_AT = identifierPattern('@ID', 'uy');
const DTS_DECL_KINDS = new Set(['const', 'let', 'var', 'function', 'class', 'interface', 'type', 'enum', 'namespace']);
const DTS_BLOCK_KINDS = new Set(['class', 'interface', 'enum', 'namespace']);
const DTS_AMBIENT_KINDS = new Set(['const', 'let', 'var', 'function', 'class', 'enum', 'namespace']);
const DTS_LINE_TERMINATOR = /[\r\n\u2028\u2029]/;

function dtsKeywordAt(text: string, start: number, word: string): boolean {
  const end = start + word.length;
  return text.startsWith(word, start) && !isIdPartChar(text.charCodeAt(end)) && text[end] !== '\\';
}

function readDtsExportPrefix(text: string, pos = 0): ExportPrefix | null {
  const start = skipWsAndComments(text, pos);
  if (!dtsKeywordAt(text, start, 'export')) return null;
  const exportEnd = start + 6;
  const afterExport = skipWsAndComments(text, exportEnd);
  const defaultStart = dtsKeywordAt(text, afterExport, 'default') ? afterExport : -1;
  return { start, exportEnd, defaultStart, end: defaultStart < 0 ? exportEnd : defaultStart + 7 };
}

function withoutDtsExportPrefix(text: string, prefix: ExportPrefix | null): string {
  if (!prefix) return text;
  const between = prefix.defaultStart < 0 ? '' : text.slice(prefix.exportEnd, prefix.defaultStart);
  return (text.slice(0, prefix.start) + between + text.slice(prefix.end)).replace(/^[\s\u0085\u200b]+/, '');
}

function readDtsDeclarationHead(text: string, pos = 0): DeclHead | null {
  const start = skipWsAndComments(text, pos);
  let kindStart = start;
  let declared = false;
  for (const word of ['declare', 'abstract']) {
    if (!dtsKeywordAt(text, kindStart, word)) continue;
    const end = kindStart + word.length;
    kindStart = skipWsAndComments(text, end);
    if (DTS_LINE_TERMINATOR.test(text.slice(end, kindStart))) return null;
    if (word === 'declare') declared = true;
  }
  if (dtsKeywordAt(text, kindStart, 'const')) {
    const afterConst = skipWsAndComments(text, kindStart + 5);
    if (dtsKeywordAt(text, afterConst, 'enum')) kindStart = afterConst;
  }
  DTS_IDENTIFIER_AT.lastIndex = kindStart;
  const kind = DTS_IDENTIFIER_AT.exec(text)?.[0];
  if (!kind || !DTS_DECL_KINDS.has(kind)) return null;
  const end = DTS_IDENTIFIER_AT.lastIndex;
  const nameStart = skipWsAndComments(text, end);
  DTS_IDENTIFIER_AT.lastIndex = nameStart;
  const rawName = DTS_IDENTIFIER_AT.exec(text)?.[0];
  const name = rawName && !(kind === 'class' && (rawName === 'extends' || rawName === 'implements'))
    ? decodeIdentifierEscapes(rawName)
    : null;
  return { start, end, kind, declared, name, nameStart, nameEnd: name ? DTS_IDENTIFIER_AT.lastIndex : nameStart };
}

// Splits emitted `.d.ts` text into top-level statements while respecting comments, strings, and `{ ... }` blocks.
function splitDtsStatements(dtsCode: string, splits?: Map<number, string>): Array<{ text: string; start: number }> {
  const stmts: Array<{ text: string; start: number }> = [];
  const len = dtsCode.length;
  let i = 0;

  while (i < len) {
    i = skipWsAndComments(dtsCode, i);
    if (i >= len) break;

    const start = i;
    let brace = 0, paren = 0, bracket = 0, angle = 0;
    const templateBraces: number[] = [];
    let sawBlock = false;
    const prefix = readDtsExportPrefix(dtsCode, start);
    const head = readDtsDeclarationHead(dtsCode, prefix?.end ?? start);
    const headEnd = head?.end ?? start;
    const isBlockDecl = !!head && DTS_BLOCK_KINDS.has(head.kind);

    while (i < len) {
      const c = dtsCode[i];
      if (c === '/' && dtsCode[i + 1] === '/') {
        i += 2;
        while (i < len && dtsCode[i] !== '\n' && dtsCode[i] !== '\r' && dtsCode[i] !== '\u2028' && dtsCode[i] !== '\u2029') i++;
        continue;
      }
      if (c === '/' && dtsCode[i + 1] === '*') {
        const end = dtsCode.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const s = readQuotedString(dtsCode, i);
        i = s ? s.end : i + 1;
        continue;
      }
      if (c === '`' || (c === '}' && templateBraces.at(-1) === brace)) {
        if (c === '}') {
          templateBraces.pop();
          brace--;
        }
        i++;
        while (i < len) {
          if (dtsCode[i] === '\\') { i += 2; continue; }
          if (dtsCode[i] === '`') { i++; break; }
          if (dtsCode[i] === '$' && dtsCode[i + 1] === '{') {
            templateBraces.push(++brace);
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (c === '\\') {
        i = skipIdentifierEscape(dtsCode, i);
        continue;
      }
      if (c === '(') paren++;
      else if (c === ')') { if (paren > 0) paren--; }
      else if (c === '[') bracket++;
      else if (c === ']') { if (bracket > 0) bracket--; }
      else if (c === '<' && brace === 0 && paren === 0 && bracket === 0) angle++;
      else if (c === '>' && brace === 0 && paren === 0 && bracket === 0 && dtsCode[i - 1] !== '=') {
        if (angle > 0) angle--;
      }
      else if (c === '{') {
        if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) sawBlock = true;
        brace++;
      }
      else if (c === '}') {
        if (brace > 0) brace--;
        if (isBlockDecl && sawBlock && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
          i++;
          while (i < len && isDtsWhitespace(dtsCode[i]) && !/[\r\n\u2028\u2029]/.test(dtsCode[i])) i++;
          if (dtsCode[i] === ';') i++;
          break;
        }
      } else if (c === ',' && !brace && !paren && !bracket && !angle && splits && head &&
                 (head.kind === 'const' || head.kind === 'let' || head.kind === 'var')) {
        splits.set(i, '; ' + dtsCode.slice(start, head.end) + (isDtsWhitespace(dtsCode[i + 1]) ? '' : ' '));
      } else if (c === ';' && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
        i++;
        break;
      } else if ((c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') && brace === 0 && paren === 0 && bracket === 0 && angle === 0 && i >= headEnd && i > start) {
        let nextPos = i + 1;
        while (nextPos < len && isDtsWhitespace(dtsCode[nextPos])) {
          nextPos++;
        }
        if (!(dtsKeywordAt(dtsCode, nextPos, 'import') && dtsCode[skipWsAndComments(dtsCode, nextPos + 6)] === '(') &&
            /^(?:export|import|declare|type|interface|class|enum|const|let|var|function|abstract|namespace)\b/.test(dtsCode.slice(nextPos, nextPos + 20))) {
          break;
        }
      }
      i++;
    }
    const stmt = trimDts(dtsCode.slice(start, i));
    if (stmt) stmts.push({ text: stmt, start });
  }
  return stmts;
}

// ---------------------------------------------------------------------------
// Token-stream `.d.ts` Import/Export Header Lexer & Declaration AST Parser
// ---------------------------------------------------------------------------

function lexDtsHeaderTokens(stmt: string): { tokens: HeaderToken[]; unclosedComment: boolean; invalidToken: boolean } {
  const tokens: HeaderToken[] = [];
  let unclosedComment = false;
  let invalidToken = false;
  const len = stmt.length;
  let i = 0;

  while (i < len) {
    const ch = stmt[i];
    if (isDtsWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && stmt[i + 1] === '/') {
      i += 2;
      while (i < len && stmt[i] !== '\n' && stmt[i] !== '\r' && stmt[i] !== '\u2028' && stmt[i] !== '\u2029') i++;
      continue;
    }
    if (ch === '/' && stmt[i + 1] === '*') {
      const end = stmt.indexOf('*/', i + 2);
      if (end < 0) {
        unclosedComment = true;
        break;
      }
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = readQuotedString(stmt, i);
      if (!q) {
        invalidToken = true;
        break;
      }
      tokens.push({ kind: 'str', value: unescapeQuotedString(q.raw), raw: q.raw, start: i });
      i = q.end;
      continue;
    }
    const code = stmt.charCodeAt(i);
    if (isIdStartChar(code) || (code === 92 && identifierEscapeLength(stmt, i) > 0)) {
      let j = i;
      let escaped = false;
      while (j < len) {
        const cj = stmt.charCodeAt(j);
        if (isIdPartChar(cj)) { j++; continue; }
        const skip = cj === 92 ? identifierEscapeLength(stmt, j) : 0;
        if (skip === 0) break;
        escaped = true;
        j += skip;
      }
      const raw = stmt.slice(i, j);
      tokens.push({ kind: 'id', value: escaped ? decodeIdentifierEscapes(raw) : raw, raw, escaped });
      i = j;
      continue;
    }
    tokens.push({ kind: 'p', ch });
    i++;
  }
  return { tokens, unclosedComment, invalidToken };
}

function isKwToken(tok: HeaderToken | undefined, word: string): tok is { kind: 'id'; value: string; raw: string; escaped: boolean } {
  return !!tok && tok.kind === 'id' && !tok.escaped && tok.raw === word;
}

function isModuleExportNameTok(tok: HeaderToken | undefined): tok is Extract<HeaderToken, { kind: 'id' | 'str' }> {
  return !!tok && (tok.kind === 'id' || tok.kind === 'str');
}

function parseBraceSpecifiers<F extends string, T extends string>(
  tokens: HeaderToken[],
  openIdx: number,
  parentIsType: boolean,
  fromKey: F,
  toKey: T,
  requireIdentTo: boolean,
  diagnostics: Diagnostic[],
  filePath: string,
): { items: Array<{ isType: boolean } & Record<F | T, string>>; nextIdx: number; ok: boolean } {
  const items: Array<{ isType: boolean } & Record<F | T, string>> = [];
  let k = openIdx + 1;
  while (k < tokens.length) {
    const t = tokens[k];
    if (t.kind === 'p' && t.ch === '}') {
      return { items, nextIdx: k + 1, ok: true };
    }
    let itemIsType = parentIsType;
    if (isKwToken(t, 'type')) {
      const next = tokens[k + 1];
      // `type` is an inline modifier when followed by a ModuleExportName that is not `as`
      // (unless `type as as Alias`, where the first `as` is the imported name and the second is the `as` keyword!).
      if (isModuleExportNameTok(next) && (!isKwToken(next, 'as') || isKwToken(tokens[k + 2], 'as'))) {
        itemIsType = true;
        k++;
      }
    }
    const first = tokens[k];
    if (!isModuleExportNameTok(first)) {
      diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
      return { items, nextIdx: k, ok: false };
    }
    k++;
    let second = first;
    if (isKwToken(tokens[k], 'as')) {
      k++;
      const aliasTok = tokens[k];
      if (!isModuleExportNameTok(aliasTok) || (requireIdentTo && aliasTok.kind !== 'id')) {
        diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
        return { items, nextIdx: k, ok: false };
      }
      second = aliasTok;
      k++;
    } else if (requireIdentTo && first.kind !== 'id') {
      diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'String import specifier requires an identifier alias', start: 0, end: 0 });
      return { items, nextIdx: k, ok: false };
    }
    items.push({ isType: itemIsType, [fromKey]: first.value, [toKey]: second.value } as { isType: boolean } & Record<F | T, string>);
    if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === ',') {
      k++;
    } else if (!(tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '}')) {
      diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
      return { items, nextIdx: k, ok: false };
    }
  }
  diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Unclosed import or export specifier list', start: 0, end: 0 });
  return { items, nextIdx: k, ok: false };
}

function consumeTrailingSemi(tokens: HeaderToken[], idx: number): boolean {
  if (idx < tokens.length && tokens[idx].kind === 'p' && tokens[idx].ch === ';') idx++;
  return idx === tokens.length;
}

function parseImportAttributes(tokens: HeaderToken[], idx: number): { ok: boolean; attrs: string | null } {
  let k = idx;
  let attrs: string | null = null;
  if (isKwToken(tokens[k], 'with') || isKwToken(tokens[k], 'assert')) {
    const kw = tokens[k].raw;
    k++;
    if (!tokens[k] || tokens[k].kind !== 'p' || tokens[k].ch !== '{') {
      return { ok: false, attrs: null };
    }
    k++;
    const entries: string[] = [];
    while (k < tokens.length) {
      if (tokens[k].kind === 'p' && tokens[k].ch === '}') {
        k++;
        attrs = entries.length > 0 ? ` ${kw} { ${entries.join(', ')} }` : ` ${kw} {}`;
        break;
      }
      const keyTok = tokens[k];
      if (!isModuleExportNameTok(keyTok)) return { ok: false, attrs: null };
      k++;
      if (!tokens[k] || tokens[k].kind !== 'p' || tokens[k].ch !== ':') return { ok: false, attrs: null };
      k++;
      const valTok = tokens[k];
      if (!valTok || valTok.kind !== 'str') return { ok: false, attrs: null };
      k++;
      const renderedKey = keyTok.kind === 'str' ? JSON.stringify(keyTok.value) : keyTok.raw;
      entries.push(`${renderedKey}: ${JSON.stringify(valTok.value)}`);
      if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === ',') {
        k++;
      } else if (!(tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '}')) {
        return { ok: false, attrs: null };
      }
    }
    if (attrs === null) return { ok: false, attrs: null };
  }
  return { ok: consumeTrailingSemi(tokens, k), attrs };
}

const DEFAULT_DECL_HEAD_KWS = new Set(['interface', 'class', 'function', 'abstract', 'declare', 'async', 'enum', 'namespace', 'module']);

function parseDtsModule(
  filePath: string,
  dtsCode: string,
  fileMap: FileMap,
  diagnostics: Diagnostic[],
  resolveSpec: ResolveSpecFn | null,
  entryFile: string | null,
): ParsedModule {
  const resolveOne = (spec: string): ResolveSpecResult => {
    if (resolveSpec) return resolveSpec(filePath, spec);
    if (!isRelativeSpec(spec)) return { path: null, external: true };
    return { path: resolveModuleSpec(filePath, spec, fileMap), external: false };
  };
  const rebaseExt = (spec: string): string => (entryFile ? rebaseExternalSpec(entryFile, filePath, spec) : spec);
  const splits = new Map<number, string>();
  let stmts = splitDtsStatements(dtsCode, splits);
  // Bind and emit the same expanded source so identifier offsets remain aligned.
  if (splits.size) {
    let expanded = '', from = 0;
    for (const [pos, prefix] of splits) {
      expanded += dtsCode.slice(from, pos) + prefix;
      from = pos + 1;
    }
    dtsCode = expanded + dtsCode.slice(from);
    stmts = splitDtsStatements(dtsCode);
  }
  const isScript = !stmts.some(({ text: st }) => /^(?:import|export)\b/.test(st));
  const hasAmbientModule = stmts.some(({ text: st }) => /^(?:declare[\s\u0085\u200b]+)?module[\s\u0085\u200b]*["']/.test(st));

  const internalSideEffects: Array<{ stmt: string; target: string }> = [];
  const externalImports: ExternalImportRec[] = [];
  const internalImports: InternalImportRec[] = [];
  const explicitExports: ExplicitExportRec[] = [];
  const allStars: StarExportRec[] = [];
  const decls: DeclRec[] = [];
  let hasDefaultExportExpr: { local: string; raw: string } | null = null;

  for (const { text: rawStmt, start } of stmts) {
    if (/^(?:import|export)\b/.test(rawStmt)) {
      const lexed = lexDtsHeaderTokens(rawStmt);
      const { tokens } = lexed;

      if (isKwToken(tokens[0], 'export') && isKwToken(tokens[1], 'as') &&
          isKwToken(tokens[2], 'namespace') && tokens[3]?.kind === 'id') {
        decls.push({ name: null, exported: true, isDefault: false, raw: rawStmt, start, kind: 'umdNamespace' });
        continue;
      }
      const importAt = isKwToken(tokens[0], 'export') ? 1 : 0;
      if (isKwToken(tokens[importAt], 'import')) {
        const nameAt = importAt + (isKwToken(tokens[importAt + 1], 'type') && tokens[importAt + 2]?.kind === 'id' ? 2 : 1);
        const eq = tokens[nameAt + 1], open = tokens[nameAt + 3], spec = tokens[nameAt + 4];
        if (eq?.kind === 'p' && eq.ch === '=' && isKwToken(tokens[nameAt + 2], 'require') &&
            open?.kind === 'p' && open.ch === '(' && spec?.kind === 'str') {
          if (!resolveOne(spec.value).external) {
            diagnostics.push({ file: filePath, code: 'UNSUPPORTED_IMPORT_TYPE', severity: 'error', message: `Cannot bundle internal import assignment "${spec.value}"`, start, end: start + rawStmt.length });
          } else {
            const rebased = rebaseExt(spec.value);
            const binding = tokens[nameAt];
            const name = binding?.kind === 'id' ? binding.value : null;
            const decl: DeclRec = { name, exported: importAt === 1, isDefault: false, raw: rawStmt, start, kind: 'importAssignment',
              rebasedAssignment: rebased === spec.value ? undefined : rebased };
            decls.push(decl);
            if (decl.exported && name) explicitExports.push({ kind: 'decl', exported: name, name, isDefault: false, decl });
          }
          continue;
        }
      }

      // 1. `import ...`
      if (isKwToken(tokens[0], 'import')) {
        // Side-effect import `import "spec" [with { ... }];`
        if (tokens[1] && tokens[1].kind === 'str') {
          const tail = parseImportAttributes(tokens, 2);
          if (tail.ok) {
            const spec = tokens[1].value;
            const r = resolveOne(spec);
            if (!r.external && r.path) {
              internalSideEffects.push({ stmt: rawStmt, target: r.path });
              continue;
            }
          }
          // External side-effect import falls through to `decls` so it stays in output!
        } else if (!(tokens[1] && tokens[1].kind === 'id' && tokens[2] && tokens[2].kind === 'p' && tokens[2].ch === '=')) {
          // Check `import [type] ... from "spec"` (excluding `import X = A.B;`)
          if (lexed.unclosedComment || lexed.invalidToken) {
            diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
            continue;
          }
          let k = 1;
          let isType = false;
          if (isKwToken(tokens[k], 'type') && tokens[k + 1] &&
              !(isKwToken(tokens[k + 1], 'from') && tokens[k + 2] && tokens[k + 2].kind === 'str') &&
              !(tokens[k + 1].kind === 'p' && tokens[k + 1].ch === ',')) {
            isType = true;
            k++;
          }

          let defLocal: string | null = null;
          let nsLocal: string | null = null;
          let namedItems: NamedItem[] | null = null;
          let validImport = true;

          if (tokens[k] && tokens[k].kind === 'id' && !isKwToken(tokens[k], 'from')) {
            defLocal = tokens[k].value!;
            k++;
            if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === ',') {
              k++;
            }
          }
          if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '*' && (defLocal === null || tokens[k - 1]?.ch === ',')) {
            if (isKwToken(tokens[k + 1], 'as') && tokens[k + 2] && tokens[k + 2].kind === 'id') {
              nsLocal = tokens[k + 2].value!;
              k += 3;
            } else {
              validImport = false;
            }
          } else if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '{') {
            const parsed = parseBraceSpecifiers(tokens, k, isType, 'imported', 'local', true, diagnostics, filePath);
            if (!parsed.ok) continue;
            namedItems = parsed.items;
            k = parsed.nextIdx;
          }

          if (validImport && (defLocal !== null || nsLocal !== null || namedItems !== null) &&
              isKwToken(tokens[k], 'from') && tokens[k + 1] && tokens[k + 1].kind === 'str') {
            const tail = parseImportAttributes(tokens, k + 2);
            if (tail.ok) {
              const spec = tokens[k + 1].value!;
              const res = resolveOne(spec);
              if (!res.external) {
                if (!res.path) {
                  diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
                } else {
                  if (defLocal !== null) internalImports.push({ target: res.path, kind: 'default', isType, local: defLocal });
                  if (nsLocal !== null) internalImports.push({ target: res.path, kind: 'ns', isType, local: nsLocal });
                  if (namedItems !== null) internalImports.push({ target: res.path, kind: 'named', isType, items: namedItems });
                }
              } else {
                const rspec = rebaseExt(spec);
                if (defLocal !== null) externalImports.push({ spec: rspec, kind: 'default', isType, local: defLocal, attrs: tail.attrs });
                if (nsLocal !== null) externalImports.push({ spec: rspec, kind: 'ns', isType, local: nsLocal, attrs: tail.attrs });
                if (namedItems !== null) externalImports.push({ spec: rspec, kind: 'named', isType, items: namedItems, attrs: tail.attrs });
              }
              continue;
            }
          }
        }
      }

      // Reject unparsed static imports before they can be retained as raw declarations.
      if (isKwToken(tokens[0], 'import') && tokens[1]?.kind !== 'str') {
        for (const spec of scanModuleSpecifiers(rawStmt, null)) {
          if (!resolveOne(spec).external) {
            diagnostics.push({ file: filePath, code: 'UNSUPPORTED_IMPORT_TYPE', severity: 'error', message: `Bundled declaration still references internal module "${spec}"`, start, end: start + rawStmt.length });
          }
        }
      }

      // 2. `export ...`
      if (isKwToken(tokens[0], 'export')) {
        let k = 1;
        let isType = false;
        if (isKwToken(tokens[k], 'type') && tokens[k + 1] &&
            tokens[k + 1].kind === 'p' && (tokens[k + 1].ch === '{' || tokens[k + 1].ch === '*')) {
          isType = true;
          k++;
        }

        // 2a. `export [type] * [as Alias] from "spec"`
        if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '*') {
          if (lexed.unclosedComment || lexed.invalidToken) {
            diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read export * statement', start: 0, end: 0 });
            continue;
          }
          k++;
          let alias: string | null = null;
          if (isKwToken(tokens[k], 'as') && isModuleExportNameTok(tokens[k + 1])) {
            alias = tokens[k + 1].value!;
            k += 2;
          }
          if (isKwToken(tokens[k], 'from') && tokens[k + 1] && tokens[k + 1].kind === 'str') {
            const tail = parseImportAttributes(tokens, k + 2);
            if (tail.ok) {
              const spec = tokens[k + 1].value!;
              const res = resolveOne(spec);
              if (!res.external) {
                if (!res.path) {
                  diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
                } else if (alias !== null) {
                  explicitExports.push({ kind: 'intNs', target: res.path, exported: alias, alias, isType });
                } else {
                  allStars.push({ isExternal: false, target: res.path, isType });
                }
              } else {
                const rspec = rebaseExt(spec);
                if (alias !== null) {
                  explicitExports.push({ kind: 'extNs', spec: rspec, exported: alias, alias, isType, attrs: tail.attrs });
                } else {
                  allStars.push({ isExternal: true, spec: rspec, isType, attrs: tail.attrs });
                }
              }
              continue;
            }
          }
        }

        // 2b. `export [type] { ... } [from "spec"]`
        if (tokens[k] && tokens[k].kind === 'p' && tokens[k].ch === '{') {
          if (lexed.unclosedComment || lexed.invalidToken) {
            diagnostics.push({ file: filePath, code: 'INVALID_SPECIFIER', severity: 'error', message: 'Cannot read named import or export', start: 0, end: 0 });
            continue;
          }
          const parsed = parseBraceSpecifiers(tokens, k, isType, 'src', 'exported', false, diagnostics, filePath);
          if (!parsed.ok) continue;
          const afterBrace = parsed.nextIdx;
          if (isKwToken(tokens[afterBrace], 'from') && tokens[afterBrace + 1] && tokens[afterBrace + 1].kind === 'str') {
            const tail = parseImportAttributes(tokens, afterBrace + 2);
            if (tail.ok) {
              const spec = tokens[afterBrace + 1].value!;
              const res = resolveOne(spec);
              if (!res.external) {
                if (!res.path) {
                  diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve relative module "${spec}"`, start: 0, end: 0 });
                } else {
                  for (const it of parsed.items) {
                    explicitExports.push({ kind: 'intNamed', target: res.path, imported: it.src, exported: it.exported, isType: it.isType });
                  }
                }
              } else {
                const rspec = rebaseExt(spec);
                for (const it of parsed.items) {
                  explicitExports.push({ kind: 'extNamed', spec: rspec, imported: it.src, exported: it.exported, isType: it.isType, attrs: tail.attrs });
                }
              }
              continue;
            }
          }
          if (consumeTrailingSemi(tokens, afterBrace)) {
            for (const it of parsed.items) {
              explicitExports.push({ kind: 'local', local: it.src, exported: it.exported, isType: it.isType });
            }
            continue;
          }
        }

        // 2c. `export default Identifier;`
        if (isKwToken(tokens[1], 'default') && tokens[2] && tokens[2].kind === 'id' &&
            !( !tokens[2].escaped && DEFAULT_DECL_HEAD_KWS.has(tokens[2].raw) ) &&
            consumeTrailingSemi(tokens, 3)) {
          hasDefaultExportExpr = { local: tokens[2].value, raw: rawStmt };
          explicitExports.push({ kind: 'defaultIdent', exported: 'default', local: tokens[2].value });
          continue;
        }
      }
    }

    // 3. Declaration statement (including `export default interface/class/function ...`)
    const prefix = readDtsExportPrefix(rawStmt);
    const isExported = prefix !== null;
    const isDefault = isExported && prefix.defaultStart >= 0;
    const head = readDtsDeclarationHead(rawStmt, prefix?.end ?? 0);
    const declRec = {
      name: head?.name ?? null,
      exported: isExported,
      isDefault,
      raw: rawStmt,
      start,
      kind: head?.kind ?? (prefix && rawStmt[skipWsAndComments(rawStmt, prefix.end)] === '=' ? 'exportAssignment' : 'other'),
    };
    decls.push(declRec);
    if (isExported) {
      if (isDefault) {
        explicitExports.push({ kind: 'decl', exported: 'default', name: declRec.name, isDefault: true, decl: declRec });
      } else if (declRec.name) {
        explicitExports.push({ kind: 'decl', exported: declRec.name, name: declRec.name, isDefault: false, decl: declRec });
      }
    }
  }

  return {
    filePath,
    source: dtsCode,
    externalImports,
    internalImports,
    explicitExports,
    allStars,
    decls,
    hasDefaultExportExpr,
    isScript,
    hasAmbientModule,
    internalSideEffects,
  };
}

// ---------------------------------------------------------------------------
// TypeScript Single-Module Binder & Global Reference Reservation
// ---------------------------------------------------------------------------

function bindDeclarationModule(ts: TsCompilerModule, source: string, cache: Map<string, BoundModule | null> | null): BoundModule | null {
  if (cache && cache.has(source)) return cache.get(source) ?? null;
  const bound = bindDeclarationModuleUncached(ts, source);
  if (cache) cache.set(source, bound);
  return bound;
}

function bindDeclarationModuleUncached(ts: TsCompilerModule, source: string): BoundModule | null {
  const input = 'module.d.ts';
  const sf = ts.createSourceFile(input, source, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) return null;
  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name: string) => name === input ? sf : undefined;
  return { sf, checker: ts.createProgram([input], options, host).getTypeChecker() };
}

function globalReferences(source: string, candidates: (name: string) => boolean, cache: Map<string, BoundModule | null> | null): Set<string> | null {
  const loaded = require('./ts-loader.cjs').tryLoadTypeScript() as { ts: TsCompilerModule | null; error?: Error | null };
  if (!loaded.ts) return null;
  const ts = loaded.ts;
  const found = new Set<string>();
  const bound = bindDeclarationModule(ts, source, cache);
  if (!bound) return found;
  const { sf, checker } = bound;
  const inGlobalAugmentation = (decl: any): boolean => {
    for (let n = decl.parent; n; n = n.parent) {
      if (ts.isModuleDeclaration(n) && ts.isGlobalScopeAugmentation(n)) return true;
    }
    return false;
  };
  const isGlobal = (symbol: any): boolean => !symbol || !symbol.declarations || !symbol.declarations.length || symbol.declarations.some(inGlobalAugmentation);
  const referencedSymbol = (node: any): any => {
    const p = node.parent;
    if (ts.isExportSpecifier(p)) {
      if (p.parent.parent.moduleSpecifier || node !== (p.propertyName || p.name)) return false;
      return checker.getExportSpecifierLocalTargetSymbol(p);
    }
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isImportEqualsDeclaration(p)) return false;
    if ((ts.isQualifiedName(p) && p.right === node) || (ts.isPropertyAccessExpression(p) && p.name === node)) return false;
    if (p.name === node || p.propertyName === node || p.parameterName === node || p.qualifier === node) return false;
    return checker.getSymbolAtLocation(node);
  };
  const visit = (node: any): void => {
    if (ts.isIdentifier(node) && !found.has(node.text) && candidates(node.text)) {
      const symbol = referencedSymbol(node);
      if (symbol !== false && isGlobal(symbol)) found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function renameDeclarations(
  file: string,
  source: string,
  decls: DeclRec[],
  renames: Map<string, string>,
  diagnostics: Diagnostic[],
  cache: Map<string, BoundModule | null> | null,
): void {
  if (!renames.size) return;
  const fail = (message: string, start = 0, end = start): void => {
    diagnostics.push({ file, code: 'UNSAFE_DECLARATION_RENAME', severity: 'error', message, start, end });
  };
  const loaded = require('./ts-loader.cjs').tryLoadTypeScript() as { ts: TsCompilerModule | null; error?: Error | null };
  if (!loaded.ts) {
    const unsafe = (name: string, start: number): void => {
      fail(`Cannot safely rename "${name}" without TypeScript because its scope is ambiguous. ` +
        (loaded.error?.message || 'Install TypeScript 5.9.3-6.x to resolve nested bindings.'), start);
    };
    // Augmentations can affect bindings beyond the retained declaration bodies.
    const tokens = tokenizeDeclaration(source);
    const affected = new Set([...renames.keys(), ...renames.values()]);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].id === 'declare' && tokens[i + 1]?.id === 'global' && tokens[i + 2]?.p === 123) {
        unsafe(renames.keys().next().value!, tokens[i].start!);
        return;
      }
      if (tokens[i].id !== 'module' || !tokens[i + 1]?.s || tokens[i + 2]?.p !== 123) continue;
      let depth = 1;
      for (let j = i + 3; depth && j < tokens.length; j++) {
        const t = tokens[j];
        if (t.p === 123) depth++;
        if (t.p === 125) depth--;
        if (t.id && affected.has(t.id)) {
          unsafe(t.id, t.start);
          return;
        }
      }
    }
    for (const d of decls) {
      const prefix = readDtsExportPrefix(d.raw);
      const head = readDtsDeclarationHead(d.raw, prefix?.end ?? 0);
      const end = head && head.name === d.name ? head.nameEnd : 0;
      const body = decodeIdentifierEscapes(d.raw.slice(end));
      const reference = Array.from(body.matchAll(/[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/gu)).find(m => renames.has(m[0]));
      if (reference) {
        unsafe(reference[0], d.start);
        return;
      }
      if (end && head && d.name && renames.has(d.name)) d.raw = d.raw.slice(0, head.nameStart) + renames.get(d.name)! + d.raw.slice(end);
    }
    return;
  }
  const ts = loaded.ts;
  const bound = bindDeclarationModule(ts, source, cache);
  if (!bound) {
    fail('Cannot resolve names in a declaration module with syntax errors');
    return;
  }
  const { sf, checker } = bound;
  const meanings = ts.SymbolFlags.Type | ts.SymbolFlags.Value | ts.SymbolFlags.Namespace | ts.SymbolFlags.Alias;
  const top = (name: string): any => checker.resolveName(name, sf, meanings, false);
  const symbols = new Map<any, string>();
  for (const [name, target] of renames) {
    const symbol = top(name);
    if (!symbol) {
      fail(`Cannot resolve the declaration binding "${name}"`);
      return;
    }
    symbols.set(symbol, target);
  }
  const statements = new Map<number, any>(sf.statements.map((st: any) => [st.getStart(sf), st] as [number, any]));
  for (const d of decls) {
    const st = statements.get(d.start);
    if (!st || st.end > d.start + d.raw.length) {
      fail('Cannot align the declaration with its syntax tree', d.start);
      return;
    }
    let text = '', from = d.start;
    const visit = (node: any): void => {
      if (ts.isIdentifier(node) && renames.has(node.text)) {
        const spec = node.parent;
        const localExport = ts.isExportSpecifier(spec) && !spec.parent.parent.moduleSpecifier &&
          node === (spec.propertyName || spec.name);
        const symbol = localExport ? checker.getExportSpecifierLocalTargetSymbol(spec) : checker.getSymbolAtLocation(node);
        const target = symbols.get(symbol);
        if (target) {
          const visible = checker.resolveName(target, node, meanings, false);
          if (visible && visible !== top(target)) {
            fail(`Renaming "${node.text}" to "${target}" would capture a nested binding`, node.getStart(sf), node.end);
            return;
          }
          text += source.slice(from, node.getStart(sf)) + target;
          if (localExport && !spec.propertyName) text += ` as ${node.getText(sf)}`;
          from = node.end;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(st);
    if (from !== d.start) d.raw = text + source.slice(from, d.start + d.raw.length);
  }
}

function rebaseExternalSpec(entryFile: string, fromFile: string, spec: string): string {
  if (!isRelativeSpec(spec)) return spec;
  const fromDir = path.posix.dirname(toPosix(fromFile));
  const entryDir = path.posix.dirname(toPosix(entryFile));
  if (fromDir === entryDir) return spec;
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  const rel = path.posix.relative(entryDir, joined);
  if (!rel) return '.';
  const suffix = spec.endsWith('/.') ? '/.' : spec.endsWith('/') ? '/' : '';
  return (rel.startsWith('.') ? rel : `./${rel}`) + suffix;
}

type InlineResolution = { globalName: string } | { unsafe: string } | null;

function rewriteInlineImportTypes(
  stmt: string,
  filePath: string,
  fileMap: FileMap,
  resolveExportFn: (targetFile: string, memberName: string) => InlineResolution,
  diagnostics: Diagnostic[],
  resolveSpec: ResolveSpecFn | null,
  entryFile: string | null,
  externalQueries: Set<string>,
): string {
  if (!stmt.includes('import')) return stmt;
  let out = '';
  let lastCopy = 0;
  scanModuleSpecifiers(stmt, ({ spec, member, start, end, specStart, specEnd }) => {
    const res = resolveSpec
      ? resolveSpec(filePath, spec)
      : { path: resolveModuleSpec(filePath, spec, fileMap), external: !isRelativeSpec(spec) };
    if (res.external) {
      const rebased = entryFile ? rebaseExternalSpec(entryFile, filePath, spec) : spec;
      if (isRelativeSpec(rebased)) externalQueries.add(rebased);
      if (rebased !== spec) {
        out += stmt.slice(lastCopy, specStart) + JSON.stringify(rebased);
        lastCopy = specEnd;
      }
      return;
    }
    if (!res.path) {
      diagnostics.push({ file: filePath, code: 'UNRESOLVED_MODULE', severity: 'error', message: `Cannot resolve module "${spec}"`, start: 0, end: 0 });
      return;
    }
    if (!member) {
      diagnostics.push({ file: filePath, code: 'UNSUPPORTED_IMPORT_TYPE', severity: 'error', message: `Cannot inline the entire module "${spec}" without a named member`, start: 0, end: 0 });
      return;
    }
    const resolved = resolveExportFn(res.path, member);
    if (!resolved) {
      diagnostics.push({ file: filePath, code: 'UNRESOLVED_EXPORT', severity: 'error', message: `Module "${res.path}" does not export "${member}"`, start: 0, end: 0 });
      return;
    }
    if ('unsafe' in resolved) {
      diagnostics.push({ file: filePath, code: 'UNSAFE_DECLARATION_RENAME', severity: 'error', message: resolved.unsafe, start, end });
      return;
    }
    out += stmt.slice(lastCopy, start) + resolved.globalName;
    lastCopy = end;
  });
  return lastCopy === 0 ? stmt : out + stmt.slice(lastCopy);
}

function injectSyntheticDefaultName(stmt: string, syntheticName: string): string {
  const prefix = readDtsExportPrefix(stmt);
  const head = readDtsDeclarationHead(stmt, prefix?.end ?? 0);
  if (!head || head.name || (head.kind !== 'function' && head.kind !== 'class')) return stmt;
  return withoutDtsExportPrefix(stmt.slice(0, head.end) + ' ' + syntheticName + stmt.slice(head.end), prefix);
}

function stripExportPrefix(stmt: string, keepDeclare: boolean, forceAmbientInterface = false): string {
  const s = withoutDtsExportPrefix(stmt, readDtsExportPrefix(stmt));
  const head = readDtsDeclarationHead(s);
  if (head && !head.declared &&
      ((keepDeclare && DTS_AMBIENT_KINDS.has(head.kind)) || (forceAmbientInterface && head.kind === 'interface'))) {
    return s.slice(0, head.start) + 'declare ' + s.slice(head.start);
  }
  return s;
}

const RESERVED_WORDS = new Set(('break case catch class const continue debugger default delete do else enum export extends false ' +
  'finally for function if import in instanceof new null return super switch this throw true try typeof var void while ' +
  'with implements interface let package private protected public static yield await').split(' '));

function renderModuleName(name: string): string {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u.test(name) ? name : JSON.stringify(name);
}

function namespaceLocalName(alias: string): string {
  return renderModuleName(alias) === alias && !RESERVED_WORDS.has(alias) ? alias : '_ns';
}

function discoverGraph(entry: string, fileMap: FileMap): {
  entry: string;
  order: string[];
  sources: Map<string, string | Uint8Array>;
  diagnostics: Diagnostic[];
} {
  const normalizedEntry = fileMap ? normalizeVirtualPath(entry) : toPosix(path.resolve(entry));
  const visited = new Set<string>();
  const order: string[] = [];
  const sources = new Map<string, string | Uint8Array>();
  const diagnostics: Diagnostic[] = [];

  function visit(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const raw = readSource(file, fileMap);
    if (raw === undefined) {
      diagnostics.push({
        file,
        code: 'UNRESOLVED_MODULE',
        severity: 'error',
        message: `Cannot read module "${file}"`,
        start: 0,
        end: 0,
      });
      return;
    }
    sources.set(file, raw);
    const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
    const relSpecs = extractRelativeSpecifiers(text);
    for (const spec of relSpecs) {
      const resolved = resolveModuleSpec(file, spec, fileMap);
      if (!resolved) {
        diagnostics.push({
          file,
          code: 'UNRESOLVED_MODULE',
          severity: 'error',
          message: `Cannot resolve relative module "${spec}"`,
          start: 0,
          end: 0,
        });
      } else {
        visit(resolved);
      }
    }
    order.push(file);
  }

  visit(normalizedEntry);
  return { entry: normalizedEntry, order, sources, diagnostics };
}

const DECLARING_WORDS = new Set(['interface', 'type', 'class', 'enum', 'namespace', 'module', 'function', 'const', 'let', 'var', 'infer']);
const MEMBER_MODIFIERS = new Set(['readonly', 'static', 'public', 'private', 'protected', 'abstract', 'declare', 'get', 'set', 'accessor', 'override']);
const HEADER_MODIFIERS = new Set(['export', 'declare', 'default', 'abstract']);
const TYPE_CONTINUATION_KEYWORDS = new Set(['extends', 'infer', 'keyof', 'typeof', 'readonly', 'unique', 'is', 'asserts', 'in', 'out']);
const TYPE_PARAMETER_MODIFIERS = new Set(['in', 'out', 'const']);

function tokenizeDeclaration(text: string): DeclToken[] {
  const tokens: DeclToken[] = [];
  const len = text.length;
  const braces: boolean[] = [];
  let i = 0;
  const readTemplate = (): void => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 96) { i++; return; }
      if (c === 36 && text.charCodeAt(i + 1) === 123) { i += 2; braces.push(true); return; }
      i++;
    }
  };
  while (i < len) {
    const c = text.charCodeAt(i);
    if (isDtsWhitespace(text[i])) {
      i++;
    } else if (c === 47 && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && !/[\r\n\u2028\u2029]/.test(text[i])) i++;
    } else if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
    } else if (c === 34 || c === 39) {
      const start = i++;
      while (i < len && text.charCodeAt(i) !== c) i += text.charCodeAt(i) === 92 ? 2 : 1;
      i++;
      tokens.push({ s: true, literal: text.slice(start, i) });
    } else if (c === 96) {
      i++;
      tokens.push({ s: true });
      readTemplate();
    } else if (c === 125 && braces.length > 0 && braces[braces.length - 1]) {
      braces.pop();
      readTemplate();
    } else if (isIdStartChar(c) || (c === 92 && identifierEscapeLength(text, i) > 0)) {
      let j = i;
      let escaped = false;
      while (j < len) {
        const cj = text.charCodeAt(j);
        if (isIdPartChar(cj)) { j++; continue; }
        const skip = cj === 92 ? identifierEscapeLength(text, j) : 0;
        if (skip === 0) break;
        escaped = true;
        j += skip;
      }
      const word = text.slice(i, j);
      tokens.push({ id: escaped ? decodeIdentifierEscapes(word) : word, start: i, end: j });
      i = j;
    } else if (c >= 48 && c <= 57) {
      i++;
      while (i < len && isIdPartChar(text.charCodeAt(i))) i++;
      tokens.push({ n: true });
    } else {
      if (c === 123) braces.push(false);
      else if (c === 125) braces.pop();
      tokens.push({ p: c });
      i++;
    }
  }
  return tokens;
}

type NamespaceBody = { start: number; end: number; names: Set<string> };

function declarationLocals(tokens: DeclToken[], merged?: Map<string, Set<string>>, scopes?: NamespaceBody[]): (name: string, index: number) => boolean {
  const header = new Set<string>();
  let i = 0;
  while (i < tokens.length && tokens[i].id && HEADER_MODIFIERS.has(tokens[i].id!)) i++;
  const kind = tokens[i]?.id;
  if ((kind === 'type' || kind === 'interface' || kind === 'class' || kind === 'function') && tokens[i + 1]?.id && tokens[i + 2]?.p === 60) {
    let angle = 0;
    let other = 0;
    for (let j = i + 2; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.p === 60) angle++;
      else if (t.p === 62 && tokens[j - 1].p !== 61) { if (--angle === 0) break; }
      else if (t.p === 40 || t.p === 91 || t.p === 123) other++;
      else if (t.p === 41 || t.p === 93 || t.p === 125) other--;
      else if (t.id && angle === 1 && other === 0) {
        let k = j - 1;
        while (tokens[k].id && TYPE_PARAMETER_MODIFIERS.has(tokens[k].id!)) k--;
        if (tokens[k].p === 60 || tokens[k].p === 44) {
          if (TYPE_PARAMETER_MODIFIERS.has(t.id) && tokens[j + 1]?.id) continue;
          header.add(t.id);
        }
      }
    }
  }
  const bodies: NamespaceBody[] = scopes ?? [];
  const frames: Array<{ start: number; path: string; names: Set<string> | null }> = [];
  let headerPath = '';
  for (let j = 0; j < tokens.length; j++) {
    const t = tokens[j];
    const parent = frames.at(-1);
    if (t.p === 123) {
      const names = headerPath ? merged?.get(headerPath) ?? new Set<string>() : null;
      if (names) merged?.set(headerPath, names);
      frames.push({ start: j, path: headerPath, names });
      headerPath = '';
    } else if (t.p === 125) {
      const frame = frames.pop();
      if (frame?.names) {
        bodies.push({ start: frame.start, end: j, names: frame.names });
      }
    } else if (t.p === 59) {
      headerPath = '';
    } else if ((t.id === 'namespace' || t.id === 'module') && tokens[j - 1]?.p !== 46 && (tokens[j + 1]?.id || tokens[j + 1]?.s)) {
      const name = tokens[j + 1];
      headerPath = (parent?.path ?? '') + '.' + (name.s ? JSON.stringify(unescapeQuotedString(name.literal ?? '')) : name.id);
      for (let k = j + 2; tokens[k]?.p === 46 && tokens[k + 1]?.id; k += 2) headerPath += '.' + tokens[k + 1].id;
    } else if (t.id === 'global' && tokens[j - 1]?.id === 'declare') {
      headerPath = '#global';
    }
    const names = parent?.names;
    if (!names || !t.id || tokens[j - 1]?.p === 46) continue;
    if (t.id !== 'infer' && DECLARING_WORDS.has(t.id) && tokens[j + 1]?.id) {
      names.add(tokens[j + 1].id!);
      if (merged && /^(const|let|var)$/.test(t.id) && tokens[j + 1].id !== 'enum') {
        let depth = 0;
        for (let k = j + 2; k < tokens.length; k++) {
          const p = tokens[k].p;
          if (!depth && (p === 59 || p === 125)) break;
          if (!depth && p === 44 && tokens[k + 1]?.id) names.add(tokens[k + 1].id!);
          if (p === 40 || p === 91 || p === 123 || p === 60) depth++;
          else if (p === 41 || p === 93 || p === 125 || (p === 62 && tokens[k - 1].p !== 61)) depth--;
        }
      }
    } else if (t.id === 'import' && tokens[j + 1]?.p !== 40) {
      let k = j + 1;
      if (tokens[k]?.id === 'type' && tokens[k + 1]?.id !== 'from' && tokens[k + 1]?.p !== 61) k++;
      if (tokens[k]?.id) {
        names.add(tokens[k++].id!);
        if (tokens[k]?.p === 44) k++;
      }
      if (tokens[k]?.p === 42 && tokens[k + 2]?.id) names.add(tokens[k + 2].id!);
      if (tokens[k]?.p === 123) {
        for (k++; k < tokens.length && tokens[k].p !== 125; k++) {
          if (tokens[k].id && (tokens[k + 1]?.p === 44 || tokens[k + 1]?.p === 125)) names.add(tokens[k].id!);
        }
      }
    }
  }
  return (name: string, index: number): boolean => header.has(name) || bodies.some(({ start, end, names }) => start < index && index < end && names.has(name));
}

type InlineSite = { index: number; names: Set<string>; shadowed: Set<string> };
type InlineNames = { sites: InlineSite[]; tokens: DeclToken[]; scopes: NamespaceBody[] };

// Follow aliases before global allocation. An external star has no local
// declaration, so its synthesized import uses the original query member.
function inlineBindingNames(modules: Map<string, ParsedModule>, file: string, member: string, names: Set<string>): void {
  const seen = new Set<string>();
  const visit = (target: string, name: string): void => {
    const mod = modules.get(target);
    const key = target + '\0' + name;
    if (!mod || seen.has(key)) return;
    seen.add(key);
    const exp = mod.explicitExports.find(e => e.exported === name);
    if (!exp) {
      for (const star of mod.allStars) {
        if (star.isExternal) names.add(member);
        else visit(star.target, name);
      }
    } else if (exp.kind === 'intNamed') {
      visit(exp.target, exp.imported);
    } else if (exp.kind === 'local' || exp.kind === 'defaultIdent') {
      for (const imp of mod.internalImports) {
        if (imp.kind === 'named') {
          const item = imp.items.find(it => it.local === exp.local);
          if (item) return visit(imp.target, item.imported);
        } else if (imp.local === exp.local && imp.kind === 'default') {
          return visit(imp.target, 'default');
        }
      }
      names.add(exp.local);
    } else if (exp.kind === 'decl') {
      names.add(exp.name ?? '_default');
    } else if (exp.kind === 'intNs') {
      names.add(namespaceLocalName(exp.alias));
    } else {
      names.add(member);
    }
  };
  visit(file, member);
}

// Collect lexical bindings once per query, before allocating any global names.
// Token indices belong to the original declaration. Renaming can shift offsets,
// but preserves the order of the internal queries within that declaration.
function collectInlineScopes(text: string, inline: InlineNames, used: Set<string>): void {
  const { tokens, sites } = inline;
  const reserve = (open: number, end: number, name: string, valueOnly = false): void => {
    for (const site of sites) {
      if (site.index <= open || site.index >= end) continue;
      if (valueOnly && tokens[site.index - 1]?.id !== 'typeof') continue;
      site.shadowed.add(name);
      if (site.names.has(name) || site.names.has(name.replace(/\$\d+$/, ''))) used.add(name);
    }
  };
  for (const { start, end, names } of inline.scopes) {
    for (const name of names) reserve(start, end, name);
  }
  const stack: number[] = [];
  const memberOpens = new Set<number>();
  const closes = new Map<number, number>();
  for (let i = 0; i < tokens.length; i++) {
    const p = tokens[i].p;
    if (p === 40 || p === 91 || p === 123 || p === 60) {
      if (tokens[stack[stack.length - 1]]?.p === 123) memberOpens.add(i);
      stack.push(i);
    } else if (p === 41 || p === 93 || p === 125 || (p === 62 && tokens[i - 1]?.p !== 61)) {
      const open = stack.pop();
      if (open !== undefined) closes.set(open, i);
    }
  }
  const isIndexSignature = (i: number): boolean =>
    tokens[i].p === 91 && memberOpens.has(i) && !!tokens[i + 1]?.id &&
    tokens[i + 2]?.p === 58 && tokens[(closes.get(i) ?? tokens.length) + 1]?.p === 58;
  // Skip balanced return types and constraints. Stop at the next member,
  // including newline-separated methods without an explicit semicolon.
  const scopeEnd = (start: number, open: number, container = false, alias = false): number => {
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i];
      if (container) {
        if (t.p === 123) return closes.get(i) ?? tokens.length;
        i = closes.get(i) ?? i;
        continue;
      }
      if (isIndexSignature(i) || t.p === 59 || t.p === 44 || t.p === 125 || t.p === 41 || t.p === 93 ||
          (t.p === 62 && tokens[i - 1]?.p !== 61)) return i;
      const prev = tokens[i - 1];
      const next = tokens[i + (tokens[i + 1]?.p === 63 ? 2 : 1)];
      if (alias && (t.id === 'export' || t.id === 'declare' || (t.id && DTS_DECL_KINDS.has(t.id) && tokens[i + 1]?.id)) &&
          /[\r\n]/.test(text.slice(prev.end, t.start))) return i;
      if (!alias && memberOpens.has(open) && t.id && (next?.p === 40 || next?.p === 60 || next?.p === 58) &&
          // Only completed types can precede a new member. Exclude prefix keywords and the > in =>.
          ((prev?.id && !TYPE_CONTINUATION_KEYWORDS.has(prev.id)) || prev?.s || prev?.n || prev?.p === 41 || prev?.p === 93 || prev?.p === 125 ||
            (prev?.p === 62 && tokens[i - 2]?.p !== 61)) &&
          t.id !== 'import' && /[\r\n\u2028\u2029][\s\u0085\u200b]*$/.test(text.slice(0, t.start))) return i;
      i = closes.get(i) ?? i;
    }
    return tokens.length;
  };
  for (const [open, close] of closes) {
    if (isIndexSignature(open)) {
      reserve(open, scopeEnd(close + 1, open), tokens[open + 1].id!, true);
      continue;
    }
    const generic = tokens[open].p === 60;
    const kind = tokens[open - 2]?.id;
    const container = generic && (kind === 'interface' || kind === 'class' || tokens[open - 1]?.id === 'class');
    if (generic) {
      if (!container && kind !== 'type' && tokens[close + 1]?.p !== 40) continue;
    } else if (tokens[open].p !== 40 || tokens[open - 1]?.id === 'import') continue;
    let end: number | undefined;
    for (let j = open + 1; j < close; j++) {
      if (j === open + 1 || tokens[j - 1].p === 44) {
        let k = j;
        const modifiers = generic ? TYPE_PARAMETER_MODIFIERS : MEMBER_MODIFIERS;
        while (tokens[k]?.id && modifiers.has(tokens[k].id!) && tokens[k + 1]?.id) k++;
        if (!generic && tokens[k]?.p === 46) k += 3;
        const binding = tokens[k];
        if (!generic && binding?.id && k + 1 !== close && ![44, 58, 63].includes(tokens[k + 1]?.p ?? 0)) continue;
        end ??= scopeEnd(close + 1, open, container, generic && kind === 'type' && tokens[close + 1]?.p === 61);
        if (binding?.id) reserve(open, end, binding.id, !generic);
        else if (!generic && (binding?.p === 123 || binding?.p === 91)) {
          // Only binding names in the pattern are visible, not property keys
          // or the identifiers in the parameter's type annotation.
          const patternEnd = closes.get(k) ?? close;
          for (let p = k + 1; p < patternEnd; p++) {
            const name = tokens[p].id;
            if (name && tokens[p + 1]?.p !== 58) reserve(open, end, name, true);
          }
        }
      }
      j = closes.get(j) ?? j;
    }
  }
  for (let i = 1; i < tokens.length; i++) {
    const name = tokens[i].id;
    if (name && (tokens[i - 1].id === 'infer' || (tokens[i - 1].p === 91 && tokens[i + 1]?.id === 'in'))) {
      const bracket = closes.get(i - 1);
      reserve(i - 1, bracket === undefined ? tokens.length : scopeEnd(bracket + 1, i - 1), name);
    }
  }
}

function scanReferenceNames(text: string, visit: (name: string) => void, tokens = tokenizeDeclaration(text)): void {
  const isLocal = declarationLocals(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i].id;
    if (!name || isLocal(name, i)) continue;
    const prev: Partial<DeclToken> = tokens[i - 1] || {};
    const beforePrev: Partial<DeclToken> = tokens[i - 2] || {};
    if (prev.p === 46 && beforePrev.p !== 46) continue;
    if (prev.id && DECLARING_WORDS.has(prev.id)) continue;
    const atKeyStart = prev.p === 123 || prev.p === 59;
    const afterModifier = prev.id && MEMBER_MODIFIERS.has(prev.id) &&
      (beforePrev.p === 123 || beforePrev.p === 59 || beforePrev.p === 44 || beforePrev.p === 40);
    if (atKeyStart || afterModifier || prev.p === 44 || prev.p === 40) {
      let next: Partial<DeclToken> = tokens[i + 1] || {};
      if (next.p === 63) next = tokens[i + 2] || {};
      if (next.p === 58) continue;
      if ((atKeyStart || afterModifier) && (next.p === 40 || next.p === 60)) continue;
    }
    visit(name);
  }
}

function reserveGlobalReferences(
  files: string[],
  modules: Map<string, ParsedModule>,
  usedGlobalNames: Set<string>,
  bindCache: Map<string, BoundModule | null>,
  inlineNames: Map<DeclRec, InlineNames>,
): void {
  const allocatable = new Set<string>(['_default']);
  const topLevel = new Map<string, Set<string>>();
  for (const [file, mod] of modules) {
    const names = new Set<string>();
    for (const d of mod.decls) if (d.name) names.add(d.name);
    for (const list of [mod.externalImports, mod.internalImports]) {
      for (const imp of list) {
        if (imp.kind === 'named') for (const it of imp.items) names.add(it.local);
        else names.add(imp.local);
      }
    }
    for (const name of names) allocatable.add(name);
    for (const exp of mod.explicitExports) {
      allocatable.add(exp.exported);
      if (exp.kind === 'intNs') allocatable.add(namespaceLocalName(exp.alias));
    }
    topLevel.set(file, names);
  }
  for (const inline of inlineNames.values()) {
    for (const site of inline.sites) for (const name of site.names) allocatable.add(name);
  }
  const isCandidate = (name: string): boolean => {
    if (allocatable.has(name)) return true;
    if (!name.includes('$')) return false;
    const numbered = /^(.+)\$\d+$/.exec(name);
    return !!numbered && allocatable.has(numbered[1]);
  };
  for (const file of files) {
    const own = topLevel.get(file)!;
    let mentioned: Set<string> | null = null;
    for (const d of modules.get(file)!.decls) {
      scanReferenceNames(d.raw, name => {
        if (!own.has(name) && isCandidate(name)) (mentioned ||= new Set()).add(name);
      }, inlineNames.get(d)?.tokens);
    }
    if (!mentioned) continue;
    const found = globalReferences(modules.get(file)!.source, name => mentioned!.has(name), bindCache) ?? mentioned;
    for (const name of found) usedGlobalNames.add(name);
  }
}

const TS_BUILTIN_TYPE_KEYWORDS = new Set([
  'extends', 'keyof', 'typeof', 'infer', 'readonly', 'unique', 'in', 'out', 'const', 'is', 'asserts',
  'any', 'unknown', 'never', 'void', 'null', 'undefined', 'boolean', 'number', 'string', 'symbol', 'bigint', 'object',
  'true', 'false',
]);

function extractDeclTypeParameters(rawDecl: string): TypeParamInfo | null {
  // Extracts `<T, U = string>` header from `interface Foo<T, U = string>` / `type Foo<T> = ...` / `class Foo<T>` if present.
  const prefix = readDtsExportPrefix(rawDecl);
  const head = readDtsDeclarationHead(rawDecl, prefix?.end ?? 0);
  if (!head?.name) return null;
  let i = skipWsAndComments(rawDecl, head.nameEnd);
  if (rawDecl[i] !== '<') return null;
  const open = i;
  let angle = 0;
  let nest = 0;
  while (i < rawDecl.length) {
    const c = rawDecl[i];
    if (c === '"' || c === "'") {
      const q = readQuotedString(rawDecl, i);
      i = q ? q.end : i + 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') nest++;
    else if (c === ')' || c === ']' || c === '}') { if (nest > 0) nest--; }
    else if (c === '<' && nest === 0) angle++;
    else if (c === '>' && nest === 0 && rawDecl[i - 1] !== '=') {
      angle--;
      if (angle === 0) {
        const paramHeader = rawDecl.slice(open, i + 1);
        // Extract bare type parameter names for the RHS application `<T, U>` and free referenced type identifiers
        const tokens = tokenizeDeclaration(`type _X${paramHeader} = 1;`);
        const paramNames: string[] = [];
        let a = 0, o = 0, endTIdx = tokens.length;
        for (let tIdx = 2; tIdx < tokens.length; tIdx++) {
          const tok = tokens[tIdx];
          if (tok.p === 60) a++;
          else if (tok.p === 62 && tokens[tIdx - 1]?.p !== 61) { if (--a === 0) { endTIdx = tIdx; break; } }
          else if (tok.p === 40 || tok.p === 91 || tok.p === 123) o++;
          else if (tok.p === 41 || tok.p === 93 || tok.p === 125) o--;
          else if (tok.id && a === 1 && o === 0) {
            let prevK = tIdx - 1;
            while (tokens[prevK]?.id && TYPE_PARAMETER_MODIFIERS.has(tokens[prevK].id!)) prevK--;
            if (tokens[prevK]?.p === 60 || tokens[prevK]?.p === 44) {
              if (TYPE_PARAMETER_MODIFIERS.has(tok.id) && tokens[tIdx + 1]?.id) continue;
              paramNames.push(tok.id);
            }
          }
        }
        if (paramNames.length === 0) return null;
        const paramSet = new Set(paramNames);
        const refIds: string[] = [];
        let braceLvl = 0;
        for (let tIdx = 2; tIdx < endTIdx; tIdx++) {
          const tok = tokens[tIdx];
          if (tok.p === 123) { braceLvl++; continue; }
          if (tok.p === 125) { if (braceLvl > 0) braceLvl--; continue; }
          if (!tok.id || paramSet.has(tok.id) || TS_BUILTIN_TYPE_KEYWORDS.has(tok.id)) continue;
          const prevP = tokens[tIdx - 1]?.p;
          const nextP = tokens[tIdx + 1]?.p;
          if (prevP === 46) continue; // `.Member`
          if (braceLvl > 0 && (prevP === 123 || prevP === 59 || prevP === 44) &&
              (nextP === 58 || nextP === 63 || nextP === 40 || nextP === 60)) {
            continue; // object type literal property/method key `{ prop: T }`
          }
          if (nextP === 58 && (prevP === 40 || prevP === 44)) {
            continue; // function type parameter label `(x: T) => U`
          }
          refIds.push(tok.id);
        }
        return { header: paramHeader, args: `<${paramNames.join(', ')}>`, paramNames, refIds };
      }
    }
    i++;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Unified Symbol-Graph `.d.ts` Assembler (Single-Source Core)
// ---------------------------------------------------------------------------

function rewriteDeclarationIdentifiers(text: string, renameMap: Map<string, string>, alsoRenameDeclName = false): string {
  if (!renameMap || renameMap.size === 0) return text;
  const tokens = tokenizeDeclaration(text);
  const isLocal = declarationLocals(tokens);
  const edits: Array<[number, number, string]> = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const name = tok.id;
    if (!name || !renameMap.has(name)) continue;
    const prev: Partial<DeclToken> = tokens[i - 1] || {};
    const beforePrev: Partial<DeclToken> = tokens[i - 2] || {};
    if (prev.p === 46 && beforePrev.p !== 46) continue;
    if (prev.id && DECLARING_WORDS.has(prev.id) && prev.id !== 'infer') {
      if (alsoRenameDeclName) {
        edits.push([tok.start!, tok.end!, renameMap.get(name)!]);
      }
      continue;
    }
    if (isLocal(name, i)) continue;
    const atKeyStart = prev.p === 123 || prev.p === 59;
    const afterModifier = prev.id && MEMBER_MODIFIERS.has(prev.id) &&
      (beforePrev.p === 123 || beforePrev.p === 59 || beforePrev.p === 44 || beforePrev.p === 40);
    if (atKeyStart || afterModifier || prev.p === 44 || prev.p === 40) {
      let next: Partial<DeclToken> = tokens[i + 1] || {};
      if (next.p === 63) next = tokens[i + 2] || {};
      if (next.p === 58) continue;
      if ((atKeyStart || afterModifier) && (next.p === 40 || next.p === 60)) continue;
    }
    edits.push([tok.start!, tok.end!, renameMap.get(name)!]);
  }
  if (edits.length === 0) return text;
  let out = text;
  for (let k = edits.length - 1; k >= 0; k--) {
    const [s, e, rep] = edits[k];
    out = out.slice(0, s) + rep + out.slice(e);
  }
  return out;
}

function extractNamespaceBodyText(rawDecl: string): string {
  let brace = 0, paren = 0, bracket = 0, angle = 0;
  let openIdx = -1;
  for (let i = 0; i < rawDecl.length; i++) {
    const c = rawDecl[i];
    if (c === '"' || c === "'") {
      const q = readQuotedString(rawDecl, i);
      i = q ? q.end - 1 : i;
      continue;
    }
    if (c === '/' && rawDecl[i + 1] === '/') {
      i += 2;
      while (i < rawDecl.length && rawDecl[i] !== '\n' && rawDecl[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && rawDecl[i + 1] === '*') {
      const end = rawDecl.indexOf('*/', i + 2);
      i = end < 0 ? rawDecl.length : end + 1;
      continue;
    }
    if (c === '(') paren++;
    else if (c === ')') { if (paren > 0) paren--; }
    else if (c === '[') bracket++;
    else if (c === ']') { if (bracket > 0) bracket--; }
    else if (c === '<' && brace === 0 && paren === 0 && bracket === 0) angle++;
    else if (c === '>' && brace === 0 && paren === 0 && bracket === 0 && rawDecl[i - 1] !== '=') { if (angle > 0) angle--; }
    else if (c === '{') {
      if (brace === 0 && paren === 0 && bracket === 0 && angle === 0 && openIdx < 0) openIdx = i;
      brace++;
    } else if (c === '}') {
      if (brace > 0) brace--;
      if (brace === 0 && openIdx >= 0) {
        return rawDecl.slice(openIdx + 1, i);
      }
    }
  }
  return '';
}

function extractResolutionMode(attrs: string | null | undefined): 'require' | 'import' | null {
  if (!attrs || typeof attrs !== 'string') return null;
  const m = /["']?resolution-mode["']?[\s\u0085\u200b]*:[\s\u0085\u200b]*["'](require|import)["']/.exec(attrs);
  return m ? (m[1] as 'require' | 'import') : null;
}

function discoverExternalTypeNames(
  spec: string,
  fromFile: string,
  fileMap: FileMap,
  cache: ExtTypeCache,
  resolutionMode: 'require' | 'import' | null = null,
): ExtExportMap {
  const readFileText = (p: string): string | null => {
    if (fileMap) {
      if (!Object.prototype.hasOwnProperty.call(fileMap, p)) return null;
      const v = fileMap[p];
      return typeof v === 'string' ? v : Buffer.from(v).toString('utf8');
    }
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p, 'utf8');
    } catch {
      // ignore fs errors
    }
    return null;
  };

  const isInsideDir = (cand: string, dir: string): boolean => cand.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

  const resolveRelativeDts = (referrer: string, relSpec: string, rootPkgDir: string | null): string | null => {
    const resolved = resolveModuleSpec(referrer, relSpec, fileMap);
    if (resolved && DTS_FILE_RE.test(resolved) && (!rootPkgDir || isInsideDir(resolved, rootPkgDir)) && readFileText(resolved) !== null) {
      return resolved;
    }
    const baseDir = path.posix.dirname(toPosix(referrer));
    const rawTarget = normalizeVirtualPath(path.posix.join(baseDir, relSpec));
    const stripped = rawTarget.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
    for (const cand of [rawTarget, `${rawTarget}.d.ts`, `${rawTarget}.d.mts`, `${rawTarget}.d.cts`, `${stripped}.d.ts`, `${stripped}.d.mts`, `${stripped}.d.cts`, `${rawTarget}/index.d.ts`]) {
      if (DTS_FILE_RE.test(cand) && (!rootPkgDir || isInsideDir(cand, rootPkgDir)) && readFileText(cand) !== null) {
        return cand;
      }
    }
    return null;
  };

  const inferDefaultResolutionMode = (referrer: string): 'require' | 'import' | null => {
    const p = toPosix(referrer || '');
    if (/\.(?:d\.cts|cts|cjs)$/i.test(p)) return 'require';
    if (/\.(?:d\.mts|mts|mjs)$/i.test(p)) return 'import';
    let dir = path.posix.dirname(p);
    for (let guard = 0; guard < 32; guard++) {
      const pj = readFileText(normalizeVirtualPath(path.posix.join(dir, 'package.json')));
      if (pj !== null) {
        try {
          const parsed = JSON.parse(pj);
          if (parsed && parsed.type === 'module') return 'import';
          return 'require';
        } catch {
          // ignore invalid package.json
        }
        return 'require';
      }
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };

  const effectiveMode = resolutionMode || inferDefaultResolutionMode(fromFile);

  const resolveExtDtsEntry = (pkgSpec: string, referrer: string): { entryPath: string; pkgDir: string | null } | null => {
    if (isRelativeSpec(pkgSpec)) {
      const entry = resolveRelativeDts(referrer, pkgSpec, null);
      return entry ? { entryPath: entry, pkgDir: null } : null;
    }
    const modeForRef = resolutionMode || inferDefaultResolutionMode(referrer);
    const parts = pkgSpec.startsWith('@') ? pkgSpec.split('/').slice(0, 2) : [pkgSpec.split('/')[0]];
    const pkgName = parts.join('/');
    const subpath = pkgSpec.slice(pkgName.length);
    let curDir = path.posix.dirname(toPosix(referrer));
    for (let guard = 0; guard < 32; guard++) {
      const pkgDir = normalizeVirtualPath(path.posix.join(curDir, 'node_modules', pkgName));
      const pkgJsonText = readFileText(normalizeVirtualPath(path.posix.join(pkgDir, 'package.json')));
      const condSets = modeForRef === 'require'
        ? [new Set(['types', 'require', 'default'])]
        : modeForRef === 'import'
          ? [new Set(['types', 'import', 'default'])]
          : [new Set(['types', 'require', 'default']), new Set(['types', 'import', 'default'])];
      const EXPORT_BLOCKED = Symbol('blocked');
      type ExportHit = { entryPath: string; pkgDir: string } | typeof EXPORT_BLOCKED | null;
      const resolveExportTargetWithConds = (exp: unknown, wildcardVal: string | null, activeConds: Set<string>): ExportHit => {
        if (exp === null) return EXPORT_BLOCKED;
        if (!exp) return null;
        if (typeof exp === 'string') {
          const resolvedT = wildcardVal !== null ? exp.replace(/\*/g, () => wildcardVal) : exp;
          return tryDtsCandidate(resolvedT);
        }
        if (Array.isArray(exp)) {
          for (const item of exp) {
            const hit = resolveExportTargetWithConds(item, wildcardVal, activeConds);
            if (hit === EXPORT_BLOCKED) return EXPORT_BLOCKED;
            if (hit) return hit;
          }
          return null;
        }
        if (typeof exp === 'object') {
          const expObj = exp as Record<string, unknown>;
          for (const key of Object.keys(expObj)) {
            if (!activeConds.has(key)) continue;
            const hit = resolveExportTargetWithConds(expObj[key], wildcardVal, activeConds);
            if (hit === EXPORT_BLOCKED) return EXPORT_BLOCKED;
            if (hit) return hit;
          }
        }
        return null;
      };
      const resolveExportTarget = (exp: unknown, wildcardVal: string | null): ExportHit => {
        for (const activeConds of condSets) {
          const hit = resolveExportTargetWithConds(exp, wildcardVal, activeConds);
          if (hit === EXPORT_BLOCKED) return EXPORT_BLOCKED;
          if (hit) return hit;
        }
        return null;
      };
      const tryDtsCandidate = (relT: unknown): { entryPath: string; pkgDir: string } | null => {
        if (typeof relT !== 'string') return null;
        const cand = normalizeVirtualPath(path.posix.join(pkgDir, relT));
        if (isInsideDir(cand, pkgDir) && DTS_FILE_RE.test(cand) && readFileText(cand) !== null) {
          return { entryPath: cand, pkgDir };
        }
        const stripped = cand.replace(/\.(?:[cm]?js)$/i, '');
        if (stripped !== cand) {
          const exts = /\.mjs$/i.test(cand)
            ? ['.d.mts', '.d.ts', '.d.cts']
            : /\.cjs$/i.test(cand)
              ? ['.d.cts', '.d.ts', '.d.mts']
              : ['.d.ts', '.d.mts', '.d.cts'];
          for (const ext of exts) {
            const dCand = `${stripped}${ext}`;
            if (isInsideDir(dCand, pkgDir) && readFileText(dCand) !== null) {
              return { entryPath: dCand, pkgDir };
            }
          }
        }
        return null;
      };
      if (!subpath) {
        if (pkgJsonText) {
          try {
            const pkg = JSON.parse(pkgJsonText);
            const rootExp = pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports) && Object.prototype.hasOwnProperty.call(pkg.exports, '.')
              ? pkg.exports['.']
              : pkg.exports;
            if (rootExp !== undefined) {
              const hit = resolveExportTarget(rootExp, null);
              if (hit === EXPORT_BLOCKED) return null;
              if (hit) return hit;
            }
            const relT = pkg.types || pkg.typings;
            const hit = tryDtsCandidate(relT);
            if (hit) return hit;
          } catch {
            // ignore invalid JSON
          }
        }
        for (const idx of ['index.d.ts', 'index.d.mts', 'index.d.cts']) {
          const cand = normalizeVirtualPath(path.posix.join(pkgDir, idx));
          if (isInsideDir(cand, pkgDir) && readFileText(cand) !== null) return { entryPath: cand, pkgDir };
        }
      } else {
        if (pkgJsonText) {
          try {
            const pkg = JSON.parse(pkgJsonText);
            if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
              const subKey = `.${subpath}`;
              let matchedKeyFound = false;
              let matchedTarget: unknown = null;
              let wildcardMatch: string | null = null;
              if (Object.prototype.hasOwnProperty.call(pkg.exports, subKey)) {
                matchedKeyFound = true;
                matchedTarget = pkg.exports[subKey];
              } else {
                let bestPrefixLen = -1;
                let bestSuffixLen = -1;
                for (const key of Object.keys(pkg.exports)) {
                  const starIdx = key.indexOf('*');
                  if (starIdx < 0 || key.indexOf('*', starIdx + 1) >= 0) continue;
                  const prefix = key.slice(0, starIdx);
                  const suffix = key.slice(starIdx + 1);
                  if (subKey.length >= prefix.length + suffix.length &&
                      subKey.startsWith(prefix) && subKey.endsWith(suffix) &&
                      (prefix.length > bestPrefixLen || (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen))) {
                    bestPrefixLen = prefix.length;
                    bestSuffixLen = suffix.length;
                    matchedKeyFound = true;
                    matchedTarget = pkg.exports[key];
                    wildcardMatch = subKey.slice(prefix.length, subKey.length - suffix.length);
                  }
                }
              }
              if (!matchedKeyFound || matchedTarget === null) {
                return null;
              }
              const hit = resolveExportTarget(matchedTarget, wildcardMatch);
              if (hit === EXPORT_BLOCKED) return null;
              if (hit) return hit;
              return null;
            }
          } catch {
            // ignore invalid JSON
          }
        }
        const subBase = normalizeVirtualPath(path.posix.join(pkgDir, subpath));
        if (isInsideDir(subBase, pkgDir)) {
          const stripped = subBase.replace(/\.(?:[cm]?[jt]sx?)$/i, '');
          for (const cand of [subBase, `${subBase}.d.ts`, `${subBase}.d.mts`, `${subBase}.d.cts`, `${stripped}.d.ts`, `${subBase}/index.d.ts`]) {
            if (isInsideDir(cand, pkgDir) && DTS_FILE_RE.test(cand) && readFileText(cand) !== null) {
              return { entryPath: cand, pkgDir };
            }
          }
        }
      }
      const parent = path.posix.dirname(curDir);
      if (parent === curDir) break;
      curDir = parent;
    }
    return null;
  };

  const missKey = `miss:${effectiveMode || 'auto'}\0${spec}\0${path.posix.dirname(toPosix(fromFile))}`;
  if (cache.has(missKey)) return cache.get(missKey)!;
  const resolvedEntry = resolveExtDtsEntry(spec, fromFile);
  if (!resolvedEntry) {
    const empty: ExtExportMap = new Map();
    empty.allNames = new Set();
    empty.allNameOrigins = new Map();
    empty.typeOnlyExports = new Set();
    empty.hasOpaqueStar = true;
    cache.set(missKey, empty);
    return empty;
  }
  const entryKey = `entry:${resolvedEntry.entryPath}\0${resolvedEntry.pkgDir || ''}`;
  if (cache.has(entryKey)) return cache.get(entryKey)!;
  const out: ExtExportMap = new Map(); // exportedName -> { kind: 'type'|'namespace', tp, nsMembers, ctx }
  out.allNames = new Set();
  out.allNameOrigins = new Map();
  out.typeOnlyExports = new Set();
  out.hasOpaqueStar = false;
  cache.set(entryKey, out);

  if (!cache._fileExportsCache) cache._fileExportsCache = new Map();
  const fileExportsCache = cache._fileExportsCache;

  const parseNamespaceBodyMembers = (bodyText: string, virtualPath: string, parentCtx: ExtCtx | null): ExtExportMap => {
    const nsMap: ExtExportMap = new Map();
    if (!bodyText || !trimDts(bodyText)) return nsMap;
    const diags: Diagnostic[] = [];
    const parsed = parseDtsModule(virtualPath, bodyText, fileMap, diags, null, null);
    nsMap.hasValueMember = parsed.decls.some(d =>
      d.kind === 'var' || d.kind === 'const' || d.kind === 'let' || d.kind === 'function' || d.kind === 'class' || d.kind === 'enum'
    );
    const hasExplicitExport = parsed.explicitExports.length > 0 || parsed.decls.some(d => /^export\b/.test(d.raw));
    const localDeclsByName = new Map<string, DeclRec[]>();
    for (const d of parsed.decls) {
      if (!d.name) continue;
      if (!localDeclsByName.has(d.name)) localDeclsByName.set(d.name, []);
      localDeclsByName.get(d.name)!.push(d);
    }
    const nsCtx: ExtCtx = {
      filePath: virtualPath,
      ownLocalNames: new Set(localDeclsByName.keys()),
      localAllNames: new Set([...(parentCtx ? parentCtx.localAllNames : []), ...localDeclsByName.keys()]),
      localTypeDecls: new Map([...(parentCtx ? parentCtx.localTypeDecls : [])]),
      localExtImports: new Map([...(parentCtx ? parentCtx.localExtImports : [])]),
      localIntImports: new Map([...(parentCtx ? parentCtx.localIntImports : [])]),
    };
    for (const [nm, ds] of localDeclsByName.entries()) {
      const td = ds.find(d => d.kind === 'interface' || d.kind === 'type' || d.kind === 'class' || d.kind === 'enum');
      if (td) {
        nsCtx.localTypeDecls.set(nm, ds.filter(d => d.kind === 'interface' || d.kind === 'type' || d.kind === 'class' || d.kind === 'enum'));
        nsCtx.localExtImports.delete(nm);
        nsCtx.localIntImports.delete(nm);
      }
    }
    const addMember = (expName: string, localName: string): void => {
      if (expName === 'default' || nsMap.has(expName)) return;
      const ds = localDeclsByName.get(localName);
      if (!ds) return;
      const td = ds.find(d => d.kind === 'interface' || d.kind === 'type' || d.kind === 'class' || d.kind === 'enum');
      const nd = ds.find(d => d.kind === 'namespace');
      let nsMembers: ExtExportMap | null = null;
      if (nd) {
        nsMembers = parseNamespaceBodyMembers(extractNamespaceBodyText(nd.raw), `${virtualPath}#${localName}`, nsCtx);
        if (nsMembers && nsMembers.hasValueMember) nsMap.hasValueMember = true;
      }
      if (td) {
        nsMap.set(expName, { kind: 'type', tp: extractDeclTypeParameters(td.raw), nsMembers: nsMembers && nsMembers.size > 0 ? nsMembers : null, ctx: nsCtx, declName: localName, rawDecl: td.raw, declKind: td.kind });
      } else if (nsMembers && (nsMembers.size > 0 || nsMembers.hasValueMember)) {
        nsMap.set(expName, { kind: 'namespace', tp: null, nsMembers, ctx: nsCtx });
      }
    };
    if (!hasExplicitExport) {
      for (const nm of localDeclsByName.keys()) addMember(nm, nm);
    } else {
      for (const e of parsed.explicitExports) {
        if (e.kind === 'decl' && e.name) addMember(e.exported, e.name);
        else if (e.kind === 'local' && e.local) addMember(e.exported, e.local);
      }
    }
    return nsMap;
  };

  const checkBoundedTarget = (targetPath: string | null | undefined, rootPkgDir: string | null): string | null => {
    if (!targetPath || !DTS_FILE_RE.test(targetPath)) return null;
    if (rootPkgDir && !isInsideDir(targetPath, rootPkgDir)) return null;
    return readFileText(targetPath) !== null ? targetPath : null;
  };

  const scanFile = (dtsPath: string, rootPkgDir: string | null): ExtExportMap => {
    if (!dtsPath) return new Map();
    const fKey = `${dtsPath}\0${rootPkgDir || ''}`;
    if (fileExportsCache.has(fKey)) return fileExportsCache.get(fKey)!;
    const modOut: ExtExportMap = new Map();
    fileExportsCache.set(fKey, modOut);
    const text = readFileText(dtsPath);
    if (text === null) return modOut;
    const diags: Diagnostic[] = [];
    const parsed = parseDtsModule(dtsPath, text, fileMap, diags, (from, spec) =>
      isRelativeSpec(spec) ? { path: resolveRelativeDts(from, spec, rootPkgDir), external: false }
        : { path: null, external: true }, null);
    const localTypeTp = new Map<string, TypeParamInfo | null>();
    const localHasType = new Set<string>();
    const localNsMembers = new Map<string, ExtExportMap>();
    const localAllNames = new Set<string>();
    const localTypeDecls = new Map<string, DeclRec[]>();
    const localExtImports = new Map<string, { spec: string; imported: string }>();
    const localIntImports = new Map<string, ExtExportInfo>();

    const localHasValue = new Set<string>();
    for (const d of parsed.decls) {
      if (d.name) localAllNames.add(d.name);
      if (d.name && (d.kind === 'var' || d.kind === 'const' || d.kind === 'let' || d.kind === 'function' || d.kind === 'class' || d.kind === 'enum')) {
        localHasValue.add(d.name);
      }
      if (d.name && (d.kind === 'interface' || d.kind === 'type' || d.kind === 'class' || d.kind === 'enum')) {
        localHasType.add(d.name);
        if (!localTypeTp.has(d.name)) {
          localTypeTp.set(d.name, extractDeclTypeParameters(d.raw));
        }
        if (!localTypeDecls.has(d.name)) localTypeDecls.set(d.name, []);
        localTypeDecls.get(d.name)!.push(d);
      }
    }

    const fileCtx: ExtCtx = {
      filePath: dtsPath,
      localAllNames,
      localTypeDecls,
      localExtImports,
      localIntImports,
    };

    const localImportedEntry = new Map<string, ExtExportInfo>();
    for (const imp of parsed.externalImports) {
      const extMap = discoverExternalTypeNames(imp.spec, dtsPath, fileMap, cache, extractResolutionMode(imp.attrs));
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          localAllNames.add(it.local);
          localExtImports.set(it.local, { spec: imp.spec, imported: it.imported });
          if (extMap.has(it.imported)) {
            localImportedEntry.set(it.local, extMap.get(it.imported)!);
          }
        }
      } else if (imp.local) {
        localAllNames.add(imp.local);
        if (imp.kind === 'default') {
          localExtImports.set(imp.local, { spec: imp.spec, imported: 'default' });
          if (extMap.has('default')) localImportedEntry.set(imp.local, extMap.get('default')!);
        } else if (imp.kind === 'ns' && extMap.size > 0) {
          localImportedEntry.set(imp.local, { kind: 'namespace', tp: null, nsMembers: extMap, ctx: fileCtx });
        }
      }
    }
    for (const imp of parsed.internalImports) {
      const targetDts = checkBoundedTarget(imp.target, rootPkgDir);
      const subMap = targetDts ? scanFile(targetDts, rootPkgDir) : null;
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          localAllNames.add(it.local);
          if (subMap && subMap.has(it.imported)) {
            localImportedEntry.set(it.local, subMap.get(it.imported)!);
            localIntImports.set(it.local, subMap.get(it.imported)!);
          }
        }
      } else if (imp.local) {
        localAllNames.add(imp.local);
        if (imp.kind === 'default' && subMap && subMap.has('default')) {
          localImportedEntry.set(imp.local, subMap.get('default')!);
          localIntImports.set(imp.local, subMap.get('default')!);
        } else if (imp.kind === 'ns' && subMap && subMap.size > 0) {
          localImportedEntry.set(imp.local, { kind: 'namespace', tp: null, nsMembers: subMap, ctx: fileCtx });
        }
      }
    }
    for (const d of parsed.decls) {
      if (d.name && d.kind === 'namespace') {
        const members = parseNamespaceBodyMembers(extractNamespaceBodyText(d.raw), `${dtsPath}#${d.name}`, fileCtx);
        if (members.size > 0 || members.hasValueMember) {
          const prev = localNsMembers.get(d.name);
          if (prev) {
            if (members.hasValueMember) prev.hasValueMember = true;
            for (const [mk, mv] of members.entries()) if (!prev.has(mk)) prev.set(mk, mv);
          } else {
            localNsMembers.set(d.name, members);
          }
        }
      }
    }
    const makeLocalEntry = (localName: string): ExtExportInfo | null => {
      const hasT = localHasType.has(localName);
      const nsM = localNsMembers.get(localName) || null;
      if (hasT) {
        const tDecls = localTypeDecls.get(localName) || [];
        const firstT = tDecls[0];
        return { kind: 'type', tp: localTypeTp.get(localName) || null, nsMembers: nsM, ctx: fileCtx, declName: localName, rawDecl: firstT ? firstT.raw : null, declKind: firstT ? firstT.kind : null };
      }
      if (nsM) {
        return { kind: 'namespace', tp: null, nsMembers: nsM, ctx: fileCtx, declName: localName, isValue: localHasValue.has(localName) || !!nsM.hasValueMember };
      }
      return null;
    };
    const localImportOrigin = new Map<string, string>();
    const localTypeOnlyImport = new Set<string>();
    const setOrigin = (expName: string, origin: string): void => {
      if (!modOut.allNameOrigins) modOut.allNameOrigins = new Map();
      if (!modOut.allNameOrigins.has(expName)) modOut.allNameOrigins.set(expName, origin);
    };
    for (const imp of parsed.externalImports) {
      const extMap = discoverExternalTypeNames(imp.spec, dtsPath, fileMap, cache, extractResolutionMode(imp.attrs));
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          if (extMap.allNameOrigins && extMap.allNameOrigins.has(it.imported)) {
            localImportOrigin.set(it.local, extMap.allNameOrigins.get(it.imported)!);
          }
          if (imp.isType || it.isType || (extMap.typeOnlyExports && extMap.typeOnlyExports.has(it.imported))) {
            localTypeOnlyImport.add(it.local);
          }
        }
      } else if (imp.local && imp.isType) {
        localTypeOnlyImport.add(imp.local);
      }
    }
    for (const imp of parsed.internalImports) {
      const targetDts = checkBoundedTarget(imp.target, rootPkgDir);
      const subMap = targetDts ? scanFile(targetDts, rootPkgDir) : null;
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          if (subMap && subMap.allNameOrigins && subMap.allNameOrigins.has(it.imported)) {
            localImportOrigin.set(it.local, subMap.allNameOrigins.get(it.imported)!);
          }
          if (imp.isType || it.isType || (subMap && subMap.typeOnlyExports && subMap.typeOnlyExports.has(it.imported))) {
            localTypeOnlyImport.add(it.local);
          }
        }
      } else if (imp.local && imp.isType) {
        localTypeOnlyImport.add(imp.local);
      }
    }
    const explicitNames = new Set<string>();
    for (const e of parsed.explicitExports) {
      if (e.exported && e.exported !== 'default') {
        explicitNames.add(e.exported);
        if (!modOut.allNames) modOut.allNames = new Set();
        modOut.allNames.add(e.exported);
        if ('isType' in e && e.isType) {
          if (!modOut.typeOnlyExports) modOut.typeOnlyExports = new Set();
          modOut.typeOnlyExports.add(e.exported);
        }
      }
      if (e.kind === 'decl' && e.name) {
        if (e.exported && e.exported !== 'default') setOrigin(e.exported, `${dtsPath}\0${e.name}`);
        const ent = makeLocalEntry(e.name);
        if (ent && !modOut.has(e.exported)) modOut.set(e.exported, ent);
      } else if (e.kind === 'local' && e.local) {
        if (e.exported && e.exported !== 'default') {
          setOrigin(e.exported, localImportOrigin.get(e.local) || `${dtsPath}\0${e.local}`);
          if (localTypeOnlyImport.has(e.local)) {
            if (!modOut.typeOnlyExports) modOut.typeOnlyExports = new Set();
            modOut.typeOnlyExports.add(e.exported);
          }
        }
        const ent = makeLocalEntry(e.local) || localImportedEntry.get(e.local);
        if (ent && !modOut.has(e.exported)) modOut.set(e.exported, ent);
      } else if (e.kind === 'intNamed') {
        const targetDts = checkBoundedTarget(e.target, rootPkgDir);
        if (targetDts) {
          const subMap = scanFile(targetDts, rootPkgDir);
          if (e.exported && e.exported !== 'default') {
            setOrigin(e.exported, (subMap.allNameOrigins && subMap.allNameOrigins.get(e.imported)) || `${targetDts}\0${e.imported}`);
            if (subMap.typeOnlyExports && subMap.typeOnlyExports.has(e.imported)) {
              if (!modOut.typeOnlyExports) modOut.typeOnlyExports = new Set();
              modOut.typeOnlyExports.add(e.exported);
            }
          }
          if (subMap.has(e.imported) && !modOut.has(e.exported)) {
            modOut.set(e.exported, subMap.get(e.imported)!);
          }
        }
      } else if (e.kind === 'intNs') {
        const targetDts = checkBoundedTarget(e.target, rootPkgDir);
        if (targetDts) {
          const subMap = scanFile(targetDts, rootPkgDir);
          if (e.exported && e.exported !== 'default') setOrigin(e.exported, `${targetDts}\0*`);
          if (subMap.size > 0 && !modOut.has(e.exported)) {
            modOut.set(e.exported, { kind: 'namespace', tp: null, nsMembers: subMap, ctx: fileCtx });
          }
        }
      } else if (e.kind === 'extNamed' && e.spec) {
        const extMap = discoverExternalTypeNames(e.spec, dtsPath, fileMap, cache, extractResolutionMode(e.attrs));
        if (e.exported && e.exported !== 'default') {
          setOrigin(e.exported, (extMap.allNameOrigins && extMap.allNameOrigins.get(e.imported)) || `ext:${e.spec}\0${e.imported}`);
          if (extMap.typeOnlyExports && extMap.typeOnlyExports.has(e.imported)) {
            if (!modOut.typeOnlyExports) modOut.typeOnlyExports = new Set();
            modOut.typeOnlyExports.add(e.exported);
          }
        }
        if (extMap.has(e.imported) && !modOut.has(e.exported)) {
          modOut.set(e.exported, extMap.get(e.imported)!);
        }
      } else if (e.kind === 'extNs' && e.spec) {
        const extMap = discoverExternalTypeNames(e.spec, dtsPath, fileMap, cache, extractResolutionMode(e.attrs));
        if (e.exported && e.exported !== 'default') setOrigin(e.exported, `ext:${e.spec}\0*`);
        if (extMap.size > 0 && !modOut.has(e.exported)) {
          modOut.set(e.exported, { kind: 'namespace', tp: null, nsMembers: extMap, ctx: fileCtx });
        }
      }
    }
    const starOrigins = new Map<string, string | null>(); // k -> origin string | null (ambiguous)
    const mergeStarMap = (subMap: ExtExportMap, fallbackPrefix: string, isTypeStar: boolean): void => {
      if (subMap.allNames) {
        if (!modOut.allNames) modOut.allNames = new Set();
        for (const k of subMap.allNames) {
          if (k === 'default' || explicitNames.has(k)) continue;
          const orig = (subMap.allNameOrigins && subMap.allNameOrigins.get(k)) || `${fallbackPrefix}\0${k}`;
          if (!starOrigins.has(k)) {
            starOrigins.set(k, orig);
            modOut.allNames.add(k);
            setOrigin(k, orig);
            if (subMap.has(k) && !modOut.has(k)) modOut.set(k, subMap.get(k)!);
            if (isTypeStar || (subMap.typeOnlyExports && subMap.typeOnlyExports.has(k))) {
              if (!modOut.typeOnlyExports) modOut.typeOnlyExports = new Set();
              modOut.typeOnlyExports.add(k);
            }
          } else if (starOrigins.get(k) !== orig) {
            starOrigins.set(k, null);
          }
        }
      }
      if (subMap.hasOpaqueStar) modOut.hasOpaqueStar = true;
    };
    for (const st of parsed.allStars) {
      if (!st.isExternal) {
        const targetDts = checkBoundedTarget(st.target, rootPkgDir);
        if (targetDts) {
          mergeStarMap(scanFile(targetDts, rootPkgDir), targetDts, !!st.isType);
        } else {
          modOut.hasOpaqueStar = true;
        }
      } else if (st.isExternal && st.spec) {
        mergeStarMap(discoverExternalTypeNames(st.spec, dtsPath, fileMap, cache, extractResolutionMode(st.attrs)), `ext:${st.spec}`, !!st.isType);
      }
    }
    for (const [k, orig] of starOrigins.entries()) {
      if (orig === null) {
        modOut.delete(k);
        if (modOut.allNames) modOut.allNames.delete(k);
        if (modOut.allNameOrigins) modOut.allNameOrigins.delete(k);
        if (modOut.typeOnlyExports) modOut.typeOnlyExports.delete(k);
      }
    }
    return modOut;
  };

  const rawExports = scanFile(resolvedEntry.entryPath, resolvedEntry.pkgDir);
  for (const [k, info] of rawExports.entries()) {
    if (k !== 'default') out.set(k, info);
  }
  if (rawExports.allNames) {
    for (const k of rawExports.allNames) {
      if (k !== 'default') {
        out.allNames.add(k);
        if (rawExports.allNameOrigins && rawExports.allNameOrigins.has(k)) {
          out.allNameOrigins.set(k, rawExports.allNameOrigins.get(k)!);
        }
        if (rawExports.typeOnlyExports && rawExports.typeOnlyExports.has(k)) {
          out.typeOnlyExports.add(k);
        }
      }
    }
  }
  out.hasOpaqueStar = !!rawExports.hasOpaqueStar;
  return out;
}

function uniqueStrings(arr: string[]): string[] {
  if (arr.length <= 1) return arr;
  return Array.from(new Set(arr));
}

function assembleBundle(
  entry: string,
  order: string[],
  dtsByFile: Map<string, string>,
  fileMap: FileMap,
  resolveSpec?: ResolveSpecFn,
): { code: string | null; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const modules = new Map<string, ParsedModule>();
  for (const file of order) {
    modules.set(file, parseDtsModule(file, dtsByFile.get(file)!, fileMap, diagnostics, resolveSpec ?? null, entry));
  }
  if (diagnostics.length > 0) return { code: null, diagnostics };

  const usedGlobalNames = new Set<string>();
  const allocateName = (preferred: string): string => {
    const base = renderModuleName(preferred) === preferred && !RESERVED_WORDS.has(preferred) ? preferred : '_sym';
    if (!usedGlobalNames.has(base)) {
      usedGlobalNames.add(base);
      return base;
    }
    let idx = 1;
    while (usedGlobalNames.has(`${base}$${idx}`)) idx++;
    const chosen = `${base}$${idx}`;
    usedGlobalNames.add(chosen);
    return chosen;
  };

  const symbolGlobalName = new Map<string, string>(); // `${file}#${declName}` -> globalName
  const defaultGlobalName = new Map<string, string>(); // file -> globalName
  const moduleRenameMap = new Map<string, Map<string, string>>();  // file -> Map<localName, globalName>
  const declsByOrigin = new Map<string, DeclRec[]>();    // `${file}#${declName}` -> DeclRec[]
  const declByGlobal = new Map<string, DeclRec[]>();     // globalName -> DeclRec[]
  for (const file of order) moduleRenameMap.set(file, new Map());

  // 0. Global script reservation (`declare global` preservation).
  const entryIsModule = !modules.get(entry)!.isScript;
  const isGlobalScript = (file: string): boolean => file !== entry && entryIsModule && modules.get(file)!.isScript && !modules.get(file)!.hasAmbientModule;
  const ANY_IDENTIFIER = /[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/gu;
  for (const file of order) {
    if (!isGlobalScript(file)) continue;
    for (const d of modules.get(file)!.decls) {
      if (d.name) usedGlobalNames.add(d.name);
      for (const m of decodeIdentifierEscapes(d.raw).matchAll(ANY_IDENTIFIER)) usedGlobalNames.add(m[0]);
    }
  }
  const bindCache = new Map<string, BoundModule | null>();
  // Star exports have no explicit member list. Collect internal queries before
  // allocation, including the local spelling behind a renamed export.
  const inlineNames = new Map<DeclRec, InlineNames>();
  const inlineTargets: Array<[string, string]> = [];
  for (const [file, mod] of modules) {
    for (const d of mod.decls) {
      if (!d.raw.includes('import')) continue;
      let index = 0;
      scanModuleSpecifiers(d.raw, ({ spec, member, start }) => {
        if (!member) return;
        const target = resolveSpec ? resolveSpec(file, spec)
          : { external: !isRelativeSpec(spec), path: resolveModuleSpec(file, spec, fileMap) };
        if (target.external || !target.path) return;
        inlineTargets.push([target.path, member]);
        let inline = inlineNames.get(d);
        if (!inline) {
          inline = { sites: [], scopes: [], tokens: tokenizeDeclaration(d.raw) };
          inlineNames.set(d, inline);
        }
        const { tokens } = inline;
        while (index < tokens.length && tokens[index].start !== start) index++;
        const names = new Set<string>();
        inlineBindingNames(modules, target.path, member, names);
        inline.sites.push({ index, names, shadowed: new Set() });
      });
    }
    if (!mod.decls.some(d => inlineNames.has(d))) continue;
    // Accumulate merged namespace bodies before reading any site's bindings.
    const merged = new Map<string, Set<string>>();
    for (const d of mod.decls) {
      const inline = inlineNames.get(d);
      if (inline || d.kind === 'namespace' || (d.kind === 'other' && d.raw.includes('module'))) {
        declarationLocals(inline?.tokens ?? tokenizeDeclaration(d.raw), merged, inline?.scopes);
      }
    }
    for (const d of mod.decls) {
      const inline = inlineNames.get(d);
      if (inline) collectInlineScopes(d.raw, inline, usedGlobalNames);
    }
  }
  reserveGlobalReferences(order.filter(file => !isGlobalScript(file)), modules, usedGlobalNames, bindCache, inlineNames);

  // 1. Allocate globally unique names for external imports across all modules.
  // Key: `${spec}\0${attrs || ''}\0${kind}\0${imported}` -> { spec, attrs, kind, imported, globalLocal, isType }
  const extBindings = new Map<string, ExtBindingRec>();
  const ensureExtBinding = (
    spec: string,
    kind: 'named' | 'default' | 'ns',
    imported: string,
    preferredLocal: string,
    isType: boolean,
    attrs: string | null = null,
  ): ExtBindingRec => {
    const attrKey = attrs || '';
    const key = kind === 'named' ? `${spec}\0${attrKey}\0named\0${imported}` : `${spec}\0${attrKey}\0${kind}\0*`;
    let rec = extBindings.get(key);
    if (!rec) {
      const gname = allocateName(preferredLocal);
      rec = { spec, attrs: attrs || null, kind, imported: kind === 'named' ? imported : '*', globalLocal: gname, isType: !!isType };
      extBindings.set(key, rec);
    } else if (!isType) {
      rec.isType = false;
    }
    return rec;
  };

  for (const file of order) {
    const mod = modules.get(file)!;
    const rmap = moduleRenameMap.get(file)!;
    for (const imp of mod.externalImports) {
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          const rec = ensureExtBinding(imp.spec, 'named', it.imported, it.local, imp.isType || it.isType, imp.attrs);
          if (rec.globalLocal !== it.local) rmap.set(it.local, rec.globalLocal);
        }
      } else {
        const rec = ensureExtBinding(imp.spec, imp.kind, '*', imp.local, imp.isType, imp.attrs);
        if (rec.globalLocal !== imp.local) rmap.set(imp.local, rec.globalLocal);
      }
    }
  }

  // 2. Allocate globally unique names for all internal declarations (entry gets name priority).
  const declOriginByGlobal = new Map<string, { file: string; name: string }>(); // globalName -> { file, name }
  const mergedWithValue = new Set<string>();    // `${file}#${name}` where any merged declaration is a value/namespace
  const allocOrder = [entry, ...order.filter(f => f !== entry)];
  for (const file of allocOrder) {
    if (isGlobalScript(file)) continue;
    const mod = modules.get(file)!;
    const rmap = moduleRenameMap.get(file)!;
    const namedDefaultDecl = mod.decls.find(d => d.isDefault && d.name);
    let namedDefaultGlobal: string | null = null;
    if (namedDefaultDecl) {
      const originKey = `${file}#${namedDefaultDecl.name}`;
      let group = declsByOrigin.get(originKey);
      if (!group) {
        group = [];
        declsByOrigin.set(originKey, group);
      }
      let gname = symbolGlobalName.get(originKey);
      if (gname === undefined) {
        gname = allocateName(namedDefaultDecl.name!);
        symbolGlobalName.set(originKey, gname);
        declByGlobal.set(gname, group);
        if (namedDefaultDecl.exported) declOriginByGlobal.set(gname, { file, name: 'default' });
        if (gname !== namedDefaultDecl.name) rmap.set(namedDefaultDecl.name!, gname);
      }
      defaultGlobalName.set(file, gname);
      namedDefaultGlobal = gname;
    }
    for (const d of mod.decls) {
      if (d.name) {
        const originKey = `${file}#${d.name}`;
        let group = declsByOrigin.get(originKey);
        if (!group) {
          group = [];
          declsByOrigin.set(originKey, group);
        }
        group.push(d);
        if (d.kind !== 'type' && d.kind !== 'interface') {
          mergedWithValue.add(originKey);
        }

        const known = symbolGlobalName.get(originKey);
        if (known !== undefined) {
          if (d.exported && !declOriginByGlobal.has(known)) {
            declOriginByGlobal.set(known, { file, name: d.isDefault ? 'default' : d.name });
          }
          continue;
        }
        const gname = allocateName(d.name);
        symbolGlobalName.set(originKey, gname);
        declByGlobal.set(gname, group);
        if (d.exported) declOriginByGlobal.set(gname, { file, name: d.isDefault ? 'default' : d.name });
        if (gname !== d.name) rmap.set(d.name, gname);
        if (d.isDefault) defaultGlobalName.set(file, gname);
      } else if (d.isDefault) {
        const existing = namedDefaultGlobal || defaultGlobalName.get(file);
        const gname = existing || allocateName('_default');
        d.syntheticName = gname;
        if (namedDefaultDecl && namedDefaultDecl.name) d.syntheticOriginName = namedDefaultDecl.name;
        if (existing) {
          const prev = declByGlobal.get(gname);
          if (prev) prev.push(d);
          else declByGlobal.set(gname, [d]);
        } else {
          declByGlobal.set(gname, [d]);
          if (d.exported) declOriginByGlobal.set(gname, { file, name: 'default' });
          defaultGlobalName.set(file, gname);
        }
      }
    }
  }

  const isDeclGroupTypeOnly = (file: string, name: string, exportedOnly = false): boolean => {
    const group = declsByOrigin.get(`${file}#${name}`);
    if (!group || group.length === 0) return false;
    const list = exportedOnly ? group.filter(d => d.exported) : group;
    if (list.length === 0) return false;
    return list.every(d => d.kind === 'type' || d.kind === 'interface');
  };

  // 3. Internal Namespace Registry (`import * as ns from "./a"` & `export * as ns from "./a"`).
  const internalNamespaces: InternalNamespaceRec[] = [];
  const nsByGlobal = new Map<string, InternalNamespaceRec>();
  const nsKeyMap = new Map<string, InternalNamespaceRec>();

  const getOrAllocNs = (key: string, targetFile: string, preferredAlias: string, isType: boolean): string => {
    let rec = nsKeyMap.get(key);
    if (!rec) {
      const gns = allocateName(namespaceLocalName(preferredAlias));
      rec = {
        globalName: gns,
        targetFile,
        exported: false,
        exportAlias: undefined,
        typeOnly: !!isType,
        hasValueUse: !isType,
        members: new Map(),
        starBindings: [],
        extStarTypes: new Map(),
        hasTypeOnlyExtStar: false,
      };
      nsKeyMap.set(key, rec);
      nsByGlobal.set(gns, rec);
      internalNamespaces.push(rec);
    } else if (!isType) {
      rec.typeOnly = false;
      rec.hasValueUse = true;
    }
    return rec.globalName;
  };

  const getOrAllocImportedNs = (targetFile: string, local: string, isType: boolean): string =>
    getOrAllocNs(`imp\0${targetFile}\0${local}`, targetFile, local, isType);
  const getOrAllocExportedNs = (ownerFile: string, targetFile: string, alias: string, isType: boolean): string =>
    getOrAllocNs(`exp\0${ownerFile}\0${targetFile}\0${alias}`, targetFile, alias, isType);

  // 4. Unified Symbol-Graph Export Resolver (TypeScript `getExportsOfModuleWorker` + `typeOnlyExportStarMap`).
  const namesExplicitly = (mod: ParsedModule, name: string): boolean => mod.explicitExports.some(e => e.exported === name);

  const entityIdentity = (entity: SymbolEntity): string => {
    if (entity.tag === 'internal') return `i\0${entity.globalName}`;
    if (entity.tag === 'ns') return `ns\0${entity.targetFile}`;
    return 'e';
  };

  // True iff `getExportsOfModule(startFile).get(origin.name) === origin` without stepping through an alias.
  const exportsDirectDecl = (startFile: string, origin: { file: string; name: string } | null): boolean => {
    if (!origin) return false;
    if (origin.name === 'default') {
      const m = modules.get(startFile);
      return !!(startFile === origin.file && m && m.decls.some(d => d.exported && d.isDefault));
    }
    const seen = new Set<string>();
    const visit = (f: string): 'direct' | 'other' | 'none' => {
      if (seen.has(f)) return 'none';
      seen.add(f);
      const m = modules.get(f);
      if (!m) return 'none';
      for (const e of m.explicitExports) {
        if (e.exported !== origin.name) continue;
        if (e.kind === 'decl' && !e.isDefault) return f === origin.file ? 'direct' : 'other';
        return 'other';
      }
      let starRes: 'direct' | 'other' | 'none' = 'none';
      for (const st of m.allStars) {
        if (st.isExternal) continue;
        const sub = visit(st.target);
        if (starRes === 'none' && sub !== 'none') starRes = sub;
      }
      return starRes;
    };
    return visit(startFile) === 'direct';
  };

  const collectUnshadowedExtStarsForName = (
    startFile: string,
    name: string,
    inheritedTypeOnly = false,
    seen: Set<string> = new Set(),
  ): Array<{ spec: string; isType: boolean; attrs: string | null; sourceFile: string }> => {
    const out: Array<{ spec: string; isType: boolean; attrs: string | null; sourceFile: string }> = [];
    const walk = (f: string, typeFlag: boolean): void => {
      if (seen.has(f)) return;
      seen.add(f);
      const m = modules.get(f);
      if (!m || namesExplicitly(m, name)) return;
      for (const st of m.allStars) {
        if (st.isExternal) {
          out.push({ spec: st.spec, isType: !!(typeFlag || st.isType), attrs: st.attrs || null, sourceFile: f });
        } else {
          walk(st.target, !!(typeFlag || st.isType));
        }
      }
    };
    walk(startFile, inheritedTypeOnly);
    return out;
  };

  const applyExplicitHop = (sub: ResolvedSymbol | null, hopIsType: boolean, viaLocal: boolean): ResolvedSymbol | null => {
    if (!sub) return null;
    if (hopIsType) {
      return {
        entity: viaLocal && sub.entity.tag === 'ext' && !sub.entity.viaImport ? { ...sub.entity, viaImport: true } : sub.entity,
        intrinsicTypeOnly: true,
        capturedTypeStarAlias: false,
        inTypeStarMap: false,
        typeStarLocksValue: false,
        extValStarSpecs: [],
      };
    }
    const nextCaptured = !!(sub.inTypeStarMap || sub.capturedTypeStarAlias);
    if (sub.entity.tag === 'ns') {
      const nsRec = nsByGlobal.get(sub.entity.globalName);
      if (nsRec && !sub.intrinsicTypeOnly && !nextCaptured) nsRec.hasValueUse = true;
    }
    return {
      ...sub,
      entity: viaLocal && sub.entity.tag === 'ext' && !sub.entity.viaImport ? { ...sub.entity, viaImport: true } : sub.entity,
      capturedTypeStarAlias: nextCaptured,
      inTypeStarMap: false,
    };
  };

  const symbolMemo = new Map<string, ResolvedSymbol | null>(); // `${file}\0${name}` -> resolved symbol (without ext-star fallback)
  let cycleCuts = 0;

  const resolveLocalIdentifier = (file: string, localName: string, path: Set<string>): ResolvedSymbol | null => {
    const mod = modules.get(file);
    if (!mod) return null;
    for (const imp of mod.externalImports) {
      if (imp.kind === 'named') {
        const it = imp.items.find(i => i.local === localName);
        if (it) {
          return {
            entity: { tag: 'ext', spec: imp.spec, extKind: 'named', imported: it.imported, viaImport: true, attrs: imp.attrs || null },
            intrinsicTypeOnly: !!(imp.isType || it.isType),
            capturedTypeStarAlias: false,
            inTypeStarMap: false,
            typeStarLocksValue: false,
            extValStarSpecs: [],
          };
        }
      } else if (imp.local === localName) {
        return {
          entity: { tag: 'ext', spec: imp.spec, extKind: imp.kind, imported: imp.kind === 'default' ? 'default' : '*', viaImport: true, attrs: imp.attrs || null },
          intrinsicTypeOnly: !!imp.isType,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
    }
    for (const imp of mod.internalImports) {
      if (imp.kind === 'named') {
        const it = imp.items.find(i => i.local === localName);
        if (it) {
          const sub = resolveSymbol(imp.target, it.imported, path, true);
          return applyExplicitHop(sub, imp.isType || it.isType, true);
        }
      } else if (imp.kind === 'default' && imp.local === localName) {
        const sub = resolveSymbol(imp.target, 'default', path, false);
        return applyExplicitHop(sub, imp.isType, true);
      } else if (imp.kind === 'ns' && imp.local === localName) {
        const gns = getOrAllocImportedNs(imp.target, imp.local, imp.isType);
        return {
          entity: { tag: 'ns', globalName: gns, targetFile: imp.target },
          intrinsicTypeOnly: !!imp.isType,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
    }
    if (symbolGlobalName.has(`${file}#${localName}`)) {
      return {
        entity: { tag: 'internal', globalName: symbolGlobalName.get(`${file}#${localName}`)!, originFile: file, originName: localName },
        intrinsicTypeOnly: isDeclGroupTypeOnly(file, localName, false),
        capturedTypeStarAlias: false,
        inTypeStarMap: false,
        typeStarLocksValue: false,
        extValStarSpecs: [],
      };
    }
    return null;
  };

  const resolveExplicitInModule = (file: string, name: string, path: Set<string>): ResolvedSymbol | null | undefined => {
    const mod = modules.get(file);
    if (!mod) return null;

    // Merged exported declarations (`export interface A` + `export const A`) combine meanings.
    let matchedExplicit = false;
    let combinedDeclFound = false;
    for (const e of mod.explicitExports) {
      if (e.exported !== name) continue;
      matchedExplicit = true;
      if (e.kind === 'extNamed') {
        return {
          entity: { tag: 'ext', spec: e.spec, extKind: 'named', imported: e.imported, viaImport: false, attrs: e.attrs || null },
          intrinsicTypeOnly: !!e.isType,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
      if (e.kind === 'extNs') {
        return {
          entity: { tag: 'ext', spec: e.spec, extKind: 'ns', imported: '*', viaImport: false, attrs: e.attrs || null },
          intrinsicTypeOnly: !!e.isType,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
      if (e.kind === 'local') {
        const target = resolveLocalIdentifier(file, e.local, path);
        return applyExplicitHop(target, e.isType, true);
      }
      if (e.kind === 'intNamed') {
        const target = resolveSymbol(e.target, e.imported, path, true);
        return applyExplicitHop(target, e.isType, false);
      }
      if (e.kind === 'intNs') {
        const gns = getOrAllocExportedNs(file, e.target, e.alias, e.isType);
        return {
          entity: { tag: 'ns', globalName: gns, targetFile: e.target },
          intrinsicTypeOnly: !!e.isType,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
      if (e.kind === 'defaultIdent') {
        const target = resolveLocalIdentifier(file, e.local, path);
        return applyExplicitHop(target, false, true);
      }
      if (e.kind === 'decl') {
        combinedDeclFound = true;
      }
    }

    if (combinedDeclFound) {
      if (name === 'default') {
        const gdef = defaultGlobalName.get(file);
        if (!gdef) return null;
        const defDecls = mod.decls.filter(d => d.exported && d.isDefault);
        const defTypeOnly = defDecls.length > 0 && defDecls.every(d => d.kind === 'type' || d.kind === 'interface') &&
          !(defDecls[0].name && mergedWithValue.has(`${file}#${defDecls[0].name}`));
        return {
          entity: { tag: 'internal', globalName: gdef, originFile: file, originName: 'default' },
          intrinsicTypeOnly: defTypeOnly,
          capturedTypeStarAlias: false,
          inTypeStarMap: false,
          typeStarLocksValue: false,
          extValStarSpecs: [],
        };
      }
      const gname = symbolGlobalName.get(`${file}#${name}`);
      if (!gname) return null;
      return {
        entity: { tag: 'internal', globalName: gname, originFile: file, originName: name },
        intrinsicTypeOnly: isDeclGroupTypeOnly(file, name, true),
        capturedTypeStarAlias: false,
        inTypeStarMap: false,
        typeStarLocksValue: false,
        extValStarSpecs: [],
      };
    }

    return matchedExplicit ? null : undefined;
  };

  function resolveSymbolCore(file: string, name: string, path: Set<string>): ResolvedSymbol | null {
    const key = `${file}\0${name}`;
    if (symbolMemo.has(key)) return symbolMemo.get(key) ?? null;
    if (path.has(key)) { cycleCuts++; return null; }
    path.add(key);
    const cutsBefore = cycleCuts;

    const explicitRes = resolveExplicitInModule(file, name, path);
    let result: ResolvedSymbol | null = explicitRes === undefined ? null : explicitRes;
    if (explicitRes === undefined) {
      const mod = modules.get(file);
      if (mod && name !== 'default') {
        const precedingExtValStars: string[] = [];

        for (const st of mod.allStars) {
          if (st.isExternal) {
            if (!st.isType) {
              if (!result) {
                if (!precedingExtValStars.includes(st.spec)) precedingExtValStars.push(st.spec);
              } else if (!result.intrinsicTypeOnly && result.inTypeStarMap && result.entity.tag === 'ext') {
                if (!result.extValStarSpecs.includes(st.spec)) {
                  result = { ...result, extValStarSpecs: [...result.extValStarSpecs, st.spec] };
                }
              }
            }
            continue;
          }

          const found = resolveSymbolCore(st.target, name, path);
          if (!found) {
            if (!st.isType) {
              const nestedExt = collectUnshadowedExtStarsForName(st.target, name, false);
              for (const ne of nestedExt) {
                if (ne.isType) continue;
                if (!result) {
                  if (!precedingExtValStars.includes(ne.spec)) precedingExtValStars.push(ne.spec);
                } else if (!result.intrinsicTypeOnly && result.inTypeStarMap && result.entity.tag === 'ext') {
                  if (!result.extValStarSpecs.includes(ne.spec)) {
                    result = { ...result, extValStarSpecs: [...result.extValStarSpecs, ne.spec] };
                  }
                }
              }
            }
            continue;
          }

          let hit;
          if (st.isType) {
            const locks = found.entity.tag === 'internal' &&
              exportsDirectDecl(st.target, { file: found.entity.originFile, name: found.entity.originName });
            hit = {
              ...found,
              inTypeStarMap: true,
              typeStarLocksValue: locks,
              extValStarSpecs: [],
            };
          } else {
            hit = found;
          }

          if (!result) {
            const mergedSpecs = hit.entity.tag === 'ext' && precedingExtValStars.length > 0
              ? uniqueStrings([...precedingExtValStars, ...hit.extValStarSpecs])
              : hit.extValStarSpecs;
            result = mergedSpecs === hit.extValStarSpecs ? hit : { ...hit, extValStarSpecs: mergedSpecs };
          } else if (!st.isType && !hit.inTypeStarMap && result.inTypeStarMap &&
                     entityIdentity(result.entity) === entityIdentity(hit.entity)) {
            const nextSpecs = (!result.intrinsicTypeOnly && !result.capturedTypeStarAlias && precedingExtValStars.length === 0)
              ? []
              : result.extValStarSpecs;
            if (result.entity.tag === 'ns' && !result.intrinsicTypeOnly && !result.capturedTypeStarAlias) {
              const nsRec = nsByGlobal.get(result.entity.globalName);
              if (nsRec) nsRec.hasValueUse = true;
            }
            result = {
              ...result,
              inTypeStarMap: false,
              typeStarLocksValue: false,
              extValStarSpecs: nextSpecs,
            };
          }
        }
      }
    }

    path.delete(key);
    if (cycleCuts === cutsBefore) symbolMemo.set(key, result);
    return result;
  }

  function resolveSymbol(file: string, name: string, path: Set<string> = new Set(), allowExtStarFallback = false): ResolvedSymbol | null {
    const res = resolveSymbolCore(file, name, path);
    if (res || !allowExtStarFallback || name === 'default') return res;
    const extStars = collectUnshadowedExtStarsForName(file, name, false);
    if (extStars.length === 0) return null;
    const valStar = extStars.find(s => !s.isType) || extStars[0];
    return {
      entity: { tag: 'ext', spec: valStar.spec, extKind: 'named', imported: name, viaImport: false, attrs: valStar.attrs || null },
      intrinsicTypeOnly: !!valStar.isType,
      capturedTypeStarAlias: false,
      inTypeStarMap: false,
      typeStarLocksValue: false,
      extValStarSpecs: [],
    };
  }

  const memberNames = (file: string): Set<string> => {
    const names = new Set<string>();
    const gathered = new Set<string>();
    const gather = (f: string): void => {
      if (gathered.has(f)) return;
      gathered.add(f);
      const mod = modules.get(f);
      if (!mod) return;
      for (const e of mod.explicitExports) {
        if (e.exported !== 'default' || f === file) names.add(e.exported);
      }
      for (const st of mod.allStars) {
        if (!st.isExternal) gather(st.target);
      }
    };
    gather(file);
    return names;
  };

  // 5. Resolve internal imports across all modules.
  for (const file of order) {
    const mod = modules.get(file)!;
    const rmap = moduleRenameMap.get(file)!;
    for (const imp of mod.internalImports) {
      if (imp.kind === 'named') {
        for (const it of imp.items) {
          const r = resolveSymbol(imp.target, it.imported, new Set(), true);
          if (!r) {
            diagnostics.push({
              file,
              code: 'UNRESOLVED_EXPORT',
              severity: 'error',
              message: `Module "${imp.target}" does not export "${it.imported}"`,
              start: 0,
              end: 0,
            });
            continue;
          }
          if (r.entity.tag === 'internal' || r.entity.tag === 'ns') {
            if (r.entity.tag === 'ns' && !imp.isType && !it.isType) {
              const nsRec = nsByGlobal.get(r.entity.globalName);
              if (nsRec) nsRec.hasValueUse = true;
            }
            if (r.entity.globalName !== it.local) rmap.set(it.local, r.entity.globalName);
          } else {
            const isType = !!(imp.isType || it.isType || r.intrinsicTypeOnly || r.inTypeStarMap || r.capturedTypeStarAlias);
            const rec = ensureExtBinding(r.entity.spec, r.entity.extKind, r.entity.imported, it.local, isType, r.entity.attrs);
            if (rec.globalLocal !== it.local) rmap.set(it.local, rec.globalLocal);
          }
        }
      } else if (imp.kind === 'default') {
        const r = resolveSymbol(imp.target, 'default', new Set(), false);
        if (!r) {
          diagnostics.push({
            file,
            code: 'UNRESOLVED_EXPORT',
            severity: 'error',
            message: `Module "${imp.target}" has no default export`,
            start: 0,
            end: 0,
          });
          continue;
        }
        if (r.entity.tag === 'internal' || r.entity.tag === 'ns') {
          if (r.entity.globalName !== imp.local) rmap.set(imp.local, r.entity.globalName);
        } else {
          const isType = !!(imp.isType || r.intrinsicTypeOnly || r.inTypeStarMap || r.capturedTypeStarAlias);
          const rec = ensureExtBinding(r.entity.spec, r.entity.extKind, r.entity.imported, imp.local, isType, r.entity.attrs);
          if (rec.globalLocal !== imp.local) rmap.set(imp.local, rec.globalLocal);
        }
      } else if (imp.kind === 'ns') {
        const gns = getOrAllocImportedNs(imp.target, imp.local, imp.isType);
        if (gns !== imp.local) rmap.set(imp.local, gns);
      }
    }
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };

  // 6. Determine Entry Module Public Exports, External Re-Exports & Conditional Value Bridges (Single Pass).
  const entryMod = modules.get(entry)!;
  const entryPublicExports = new Map<string, { globalName: string; typeOnly: boolean }>();
  const extNamedReExports = new Map<string, { spec: string; imported: string; exported: string; isType: boolean; attrs: string | null }>();
  const extStarReExports = new Map<string, { spec: string; isType: boolean; attrs: string | null }>();
  const extNsReExports = new Map<string, { spec: string; alias: string; isType: boolean; attrs: string | null }>();
  const bridgeChunks: string[] = [];
  const claimedDirectExportNs = new Set<string>();

  const addExtNamed = (spec: string, imported: string, exported: string, isType: boolean, attrs: string | null = null): void => {
    const k = `${spec}\0${attrs || ''}\0${exported}`;
    const prev = extNamedReExports.get(k);
    if (!prev) extNamedReExports.set(k, { spec, imported, exported, isType: !!isType, attrs: attrs || null });
    else if (!isType) prev.isType = false;
  };
  const addExtStar = (spec: string, isType: boolean, attrs: string | null = null): void => {
    const k = `${spec}\0${attrs || ''}`;
    const prev = extStarReExports.get(k);
    if (!prev) extStarReExports.set(k, { spec, isType: !!isType, attrs: attrs || null });
    else if (!isType) prev.isType = false;
  };
  const addExtNs = (spec: string, alias: string, isType: boolean, attrs: string | null = null): void => {
    const k = `${spec}\0${attrs || ''}\0${alias}`;
    const prev = extNsReExports.get(k);
    if (!prev) extNsReExports.set(k, { spec, alias, isType: !!isType, attrs: attrs || null });
    else if (!isType) prev.isType = false;
  };

  // 6a. Collect all external `*` re-exports reachable from `entry` (matching TypeScript's `visitedSymbols` per-module visit guard).
  {
    const visitedStarMods = new Set<string>();
    const walkEntryStars = (f: string, inheritedTypeOnly: boolean): void => {
      if (visitedStarMods.has(f)) return;
      visitedStarMods.add(f);
      const m = modules.get(f);
      if (!m) return;
      for (const st of m.allStars) {
        const nextType = !!(inheritedTypeOnly || st.isType);
        if (st.isExternal) addExtStar(st.spec, nextType, st.attrs);
        else walkEntryStars(st.target, nextType);
      }
    };
    walkEntryStars(entry, false);
  }

  // 6b. Resolve `default` export of `entry` if explicitly exported.
  let emitEntryDefaultExprTarget: string | null = null;
  if (namesExplicitly(entryMod, 'default')) {
    const defR = resolveSymbol(entry, 'default', new Set(), false);
    if (!defR) {
      const badLocal = entryMod.explicitExports.find(e => e.exported === 'default');
      const msg = badLocal && badLocal.kind === 'intNamed'
        ? `Module "${badLocal.target}" does not export "${badLocal.imported}"`
        : `Cannot resolve export "default"`;
      diagnostics.push({ file: entry, code: 'UNRESOLVED_EXPORT', severity: 'error', message: msg, start: 0, end: 0 });
    } else if (entryMod.decls.some(d => d.exported && d.isDefault)) {
      // Inline `export default class/interface/function` in entry is emitted directly in Step 7b.
    } else if (entryMod.hasDefaultExportExpr) {
      if (defR.entity.tag === 'internal' || defR.entity.tag === 'ns') {
        emitEntryDefaultExprTarget = defR.entity.globalName;
      } else {
        const rec = ensureExtBinding(defR.entity.spec, defR.entity.extKind, defR.entity.imported, entryMod.hasDefaultExportExpr.local, defR.intrinsicTypeOnly || defR.inTypeStarMap || defR.capturedTypeStarAlias, defR.entity.attrs);
        emitEntryDefaultExprTarget = rec.globalLocal;
      }
    } else {
      const defTypeOnly = !!(defR.intrinsicTypeOnly || defR.inTypeStarMap || defR.capturedTypeStarAlias);
      if (defR.entity.tag === 'internal' || defR.entity.tag === 'ns') {
        entryPublicExports.set('default', { globalName: defR.entity.globalName, typeOnly: defTypeOnly });
      } else if (defR.entity.extKind === 'ns') {
        addExtNs(defR.entity.spec, 'default', defTypeOnly, defR.entity.attrs);
      } else {
        const impName = defR.entity.extKind === 'default' ? 'default' : defR.entity.imported;
        addExtNamed(defR.entity.spec, impName, 'default', defTypeOnly, defR.entity.attrs);
      }
    }
  }

  // 6c. Resolve all non-`default` exports of `entry` from the unified symbol graph.
  for (const name of memberNames(entry)) {
    if (name === 'default') continue;
    const explicitAtEntry = namesExplicitly(entryMod, name);
    const r = resolveSymbol(entry, name, new Set(), true);
    if (!r) {
      if (explicitAtEntry) {
        const srcExp = entryMod.explicitExports.find(e => e.exported === name);
        const msg = srcExp && srcExp.kind === 'intNamed'
          ? `Module "${srcExp.target}" does not export "${srcExp.imported}"`
          : `Cannot resolve export "${srcExp && srcExp.kind === 'local' ? srcExp.local : name}"`;
        diagnostics.push({ file: entry, code: 'UNRESOLVED_EXPORT', severity: 'error', message: msg, start: 0, end: 0 });
      }
      continue;
    }

    const isTypeOnly = !!(r.intrinsicTypeOnly || r.inTypeStarMap || r.capturedTypeStarAlias);
    if (r.entity.tag === 'internal') {
      entryPublicExports.set(name, { globalName: r.entity.globalName, typeOnly: isTypeOnly });
    } else if (r.entity.tag === 'ns') {
      const nsRec = nsByGlobal.get(r.entity.globalName);
      if (nsRec && !isTypeOnly) nsRec.hasValueUse = true;
      const isDirectEntryNs = explicitAtEntry && entryMod.explicitExports.some(e => e.kind === 'intNs' && e.alias === name);
      if (nsRec && isDirectEntryNs && !claimedDirectExportNs.has(nsRec.globalName)) {
        claimedDirectExportNs.add(nsRec.globalName);
        nsRec.exported = true;
        nsRec.exportAlias = name;
        nsRec.typeOnly = isTypeOnly;
      } else {
        entryPublicExports.set(name, { globalName: r.entity.globalName, typeOnly: isTypeOnly });
      }
    } else {
      const e = r.entity;
      const impName = e.extKind === 'default' ? 'default' : e.imported;
      const needsBridge = r.extValStarSpecs.length > 0 &&
        (isTypeOnly || (e.viaImport && e.extKind === 'named' && impName !== name));

      if (needsBridge) {
        let valExpr = 'never';
        if (!isTypeOnly && e.extKind === 'named') {
          const ownNs = ensureExtBinding(e.spec, 'ns', '*', '_ext', true);
          valExpr = `(typeof ${ownNs.globalLocal}) extends { readonly ${renderModuleName(impName)}: infer _VOwn } ? _VOwn : never`;
        }
        for (let sIdx = r.extValStarSpecs.length - 1; sIdx >= 0; sIdx--) {
          const starSpec = r.extValStarSpecs[sIdx];
          const starNs = ensureExtBinding(starSpec, 'ns', '*', '_ext', true);
          valExpr = `(typeof ${starNs.globalLocal}) extends { readonly ${renderModuleName(name)}: infer _V${sIdx} } ? _V${sIdx} : ${valExpr}`;
        }
        const bridgeG = allocateName(namespaceLocalName(name));
        bridgeChunks.push(`declare var ${bridgeG}: ${valExpr};`);
        if (e.extKind === 'ns') {
          bridgeChunks.push(`declare namespace ${bridgeG} {}`);
        } else {
          const typeBind = impName === 'default'
            ? ensureExtBinding(e.spec, 'default', '*', `_${namespaceLocalName(name)}_t`, true)
            : ensureExtBinding(e.spec, 'named', impName, `_${namespaceLocalName(name)}_t`, true);
          bridgeChunks.push(`type ${bridgeG} = ${typeBind.globalLocal};`);
        }
        entryPublicExports.set(name, { globalName: bridgeG, typeOnly: false });
      } else if (e.extKind === 'ns') {
        addExtNs(e.spec, name, isTypeOnly, e.attrs);
      } else {
        addExtNamed(e.spec, impName, name, isTypeOnly, e.attrs);
      }
    }
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };

  // 6d. Compute members of all synthesized internal namespaces (supports nested synthesized namespaces via index loop!).
  const extTypeCache: ExtTypeCache = new Map();
  const namespaceMembers = (targetFile: string): {
    members: Map<string, NamespaceMemberRec>;
    starBindings: StarBindingRec[];
    extStarTypes: Map<string, ExtStarTypeEntry>;
    hasTypeOnlyExtStar: boolean;
  } => {
    const out = new Map<string, NamespaceMemberRec>();
    const candNames = new Set<string>(['default', ...memberNames(targetFile)]);
    for (const name of candNames) {
      const r = resolveSymbol(targetFile, name, new Set(), false);
      if (!r) continue;
      // Inside `export * as Outer`, TypeScript exposes `Outer.X` as a value when `X` was re-exported explicitly
      // over an `export type *` of an alias (`!r.inTypeStarMap && !r.typeStarLocksValue && !r.intrinsicTypeOnly`).
      const nsTypeOnly = !!(r.intrinsicTypeOnly || r.inTypeStarMap || (r.capturedTypeStarAlias && r.typeStarLocksValue));
      if (r.entity.tag === 'internal') {
        out.set(name, { globalName: r.entity.globalName, typeOnly: nsTypeOnly });
      } else if (r.entity.tag === 'ns') {
        const subNs = nsByGlobal.get(r.entity.globalName);
        if (subNs && !nsTypeOnly) subNs.hasValueUse = true;
        out.set(name, { globalName: r.entity.globalName, typeOnly: nsTypeOnly });
      } else {
        const e = r.entity;
        if (e.extKind === 'ns') {
          const rec = ensureExtBinding(e.spec, 'ns', '*', namespaceLocalName(name), nsTypeOnly, e.attrs);
          out.set(name, { globalName: rec.globalLocal, typeOnly: nsTypeOnly });
        } else {
          const impName = e.extKind === 'default' ? 'default' : e.imported;
          const want = name === 'default' || RESERVED_WORDS.has(name) || renderModuleName(name) !== name ? '_ext' : name;
          const rec = ensureExtBinding(e.spec, e.extKind === 'default' ? 'default' : 'named', impName, want, nsTypeOnly, e.attrs);
          out.set(name, { globalName: rec.globalLocal, typeOnly: nsTypeOnly });
        }
      }
    }
    const allExtStars = collectUnshadowedExtStarsForName(targetFile, '__pulsec_probe_unshadowed__', false);
    const readPkgTextForMode = (p: string): string | null => {
      if (fileMap) {
        if (!Object.prototype.hasOwnProperty.call(fileMap, p)) return null;
        const v = fileMap[p];
        return typeof v === 'string' ? v : Buffer.from(v).toString('utf8');
      }
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p, 'utf8');
      } catch {
        // ignore fs errors
      }
      return null;
    };
    const inferFileResMode = (fp: string): 'require' | 'import' | null => {
      const p = toPosix(fp || '');
      if (/\.(?:d\.cts|cts|cjs)$/i.test(p)) return 'require';
      if (/\.(?:d\.mts|mts|mjs)$/i.test(p)) return 'import';
      let dir = path.posix.dirname(p);
      for (let guard = 0; guard < 32; guard++) {
        const pj = readPkgTextForMode(normalizeVirtualPath(path.posix.join(dir, 'package.json')));
        if (pj !== null) {
          try {
            const parsed = JSON.parse(pj);
            if (parsed && parsed.type === 'module') return 'import';
          } catch {
            // ignore invalid package.json
          }
          return 'require';
        }
        const parent = path.posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return null;
    };
    const entryMode = inferFileResMode(entry);
    const effectiveStarAttrs = (st: { attrs: string | null; sourceFile: string }): string | null => {
      if (st.attrs) return st.attrs;
      const sfMode = inferFileResMode(st.sourceFile || targetFile);
      if (sfMode && sfMode !== entryMode) return ` with { "resolution-mode": "${sfMode}" }`;
      return null;
    };
    const seenValStarKeys = new Set<string>();
    const extValStars: Array<{ spec: string; attrs: string | null; sourceFile: string }> = [];
    let hasTypeOnlyExtStar = false;
    for (const s of allExtStars) {
      if (s.isType) { hasTypeOnlyExtStar = true; continue; }
      const effAttrs = effectiveStarAttrs(s);
      const key = `${s.spec}\0${effAttrs || ''}`;
      if (!seenValStarKeys.has(key)) {
        seenValStarKeys.add(key);
        extValStars.push({ spec: s.spec, attrs: effAttrs, sourceFile: s.sourceFile || targetFile });
      }
    }
    const extStarTypes = new Map<string, ExtStarTypeEntry>();
    for (const st of allExtStars) {
      const effAttrs = effectiveStarAttrs(st);
      const discovered = discoverExternalTypeNames(st.spec, st.sourceFile || targetFile, fileMap, extTypeCache, extractResolutionMode(effAttrs));
      for (const [expName, info] of discovered.entries()) {
        if (out.has(expName) || extStarTypes.has(expName) || expName === 'default') continue;
        if (renderModuleName(expName) !== expName || RESERVED_WORDS.has(expName)) continue;
        const rec = ensureExtBinding(st.spec, 'named', expName, `_${namespaceLocalName(expName)}_t`, true, effAttrs);
        extStarTypes.set(expName, { globalName: rec.globalLocal, info, spec: st.spec, attrs: effAttrs, sourceFile: st.sourceFile || targetFile });
      }
    }
    const starBindings = extValStars.map(s => {
      const hasResMode = !!extractResolutionMode(s.attrs);
      return { ...ensureExtBinding(s.spec, 'ns', '*', '_star', hasResMode, s.attrs), sourceFile: s.sourceFile };
    });
    return { members: out, starBindings, extStarTypes, hasTypeOnlyExtStar };
  };

  // Discover namespaces reached only through import types before preparing their helpers.
  for (const [target, member] of inlineTargets) resolveSymbol(target, member, new Set(), true);
  for (let i = 0; i < internalNamespaces.length; i++) {
    const info = namespaceMembers(internalNamespaces[i].targetFile);
    internalNamespaces[i].members = info.members;
    internalNamespaces[i].starBindings = info.starBindings;
    internalNamespaces[i].extStarTypes = info.extStarTypes;
    internalNamespaces[i].hasTypeOnlyExtStar = info.hasTypeOnlyExtStar;
  }

  // Pre-7a preparation for synthesized namespaces with unresolved external value stars (`starBindings.length > 0`):
  // materialize any external constraint imports (`ensureExtBinding`) and private external helper declarations
  // BEFORE `7a` emits top-level external `import` statements!
  const extHelperChunks: string[] = [];
  const materializedPrivateHelpers = new Map<string, string>(); // `${filePath}#${localName}` -> globalHelperName
  const nominalHelperNames = new Set<string>();
  const internalNsByGlobal = new Map<string, InternalNamespaceRec>();
  for (const ns of internalNamespaces) internalNsByGlobal.set(ns.globalName, ns);
  const extByGlobalLocal = new Map<string, ExtBindingRec>();
  const refreshExtByGlobal = (): void => {
    extByGlobalLocal.clear();
    for (const rec of extBindings.values()) extByGlobalLocal.set(rec.globalLocal, rec);
  };
  refreshExtByGlobal();

  const stripClassPrivateBrandMembers = (rawClass: string): string => {
    const bodyText = extractNamespaceBodyText(rawClass);
    if (!bodyText) return rawClass;
    const openIdx = rawClass.indexOf(bodyText) - 1;
    const closeIdx = openIdx + 1 + bodyText.length;
    if (openIdx < 0) return rawClass;
    const memberStmts = splitDtsStatements(bodyText);
    const kept: string[] = [];
    for (const st of memberStmts) {
      const t = trimDts(st.text);
      if (/^(?:static[\s\u0085\u200b]+)?(?:readonly[\s\u0085\u200b]+)?(?:private|protected)\b/.test(t) || /^(?:static[\s\u0085\u200b]+)?(?:readonly[\s\u0085\u200b]+)?#/.test(t)) {
        continue;
      }
      kept.push(t);
    }
    return `${rawClass.slice(0, openIdx + 1)} ${kept.join(' ')} ${rawClass.slice(closeIdx)}`;
  };

  const materializeExtRefId = (
    id: string,
    ctx: ExtCtx | null | undefined,
    pkgSpec: string,
    pkgExportedMap: ExtExportMap | null,
    attrs: string | null,
    visiting: Set<string> = new Set(),
  ): string | null | undefined => {
    if (!ctx || !ctx.localAllNames.has(id)) return null; // global / ambient type
    const shadowedInNs = !!(ctx.ownLocalNames && ctx.ownLocalNames.has(id));
    if (pkgExportedMap && !shadowedInNs) {
      for (const [expK, expInfo] of pkgExportedMap.entries()) {
        if (expInfo.kind === 'type' && ((expK === id && expInfo.ctx === ctx) || expInfo.declName === id)) {
          const hRec = ensureExtBinding(pkgSpec, 'named', expK, `_${namespaceLocalName(expK)}_c`, true, attrs);
          refreshExtByGlobal();
          return hRec.globalLocal;
        }
      }
    }
    if (ctx.localExtImports && ctx.localExtImports.has(id)) {
      const imp = ctx.localExtImports.get(id)!;
      const hRec = ensureExtBinding(imp.spec, imp.imported === 'default' ? 'default' : 'named', imp.imported, `_${namespaceLocalName(id)}_c`, true);
      refreshExtByGlobal();
      return hRec.globalLocal;
    }
    if (ctx.localIntImports && ctx.localIntImports.has(id)) {
      const targetInfo = ctx.localIntImports.get(id);
      if (targetInfo && targetInfo.declName && targetInfo.ctx) {
        return materializeExtRefId(targetInfo.declName, targetInfo.ctx, pkgSpec, pkgExportedMap, attrs, visiting);
      }
    }
    if (ctx.localTypeDecls && ctx.localTypeDecls.has(id)) {
      const hKey = `${ctx.filePath}#${id}`;
      if (materializedPrivateHelpers.has(hKey)) return materializedPrivateHelpers.get(hKey)!;
      if (visiting.has(hKey)) return null;
      visiting.add(hKey);
      const hName = allocateName(`_${namespaceLocalName(id)}`);
      materializedPrivateHelpers.set(hKey, hName);
      const decls = ctx.localTypeDecls.get(id)!;
      let isNominal = false;
      for (const d of decls) {
        if (d.kind === 'enum' || (d.kind === 'class' && /\b(?:private|protected)\b|#/.test(d.raw))) {
          isNominal = true;
        }
      }
      // For nominal private types (e.g. classes with `private`/`protected`/`#` members or enums),
      // stripping private members breaks nominal type compatibility (`TS2345`) and weakens constraints.
      // Instead, recover the exact original nominal type via conditional type `infer` from any
      // exported generic type in the same package whose type parameter defaults to `id`.
      const targetIsGeneric = decls.some(d => extractDeclTypeParameters(d.raw) !== null);
      if (isNominal && !targetIsGeneric && pkgExportedMap) {
        const splitTopLevelParams = (header: string): string[] => {
          const inner = header.slice(1, -1);
          const parts: string[] = [];
          let depthA = 0, depthP = 0, depthB = 0, depthC = 0, start = 0;
          for (let ci = 0; ci < inner.length; ci++) {
            const ch = inner[ci];
            if (ch === '<') depthA++;
            else if (ch === '>') depthA = Math.max(0, depthA - 1);
            else if (ch === '(') depthP++;
            else if (ch === ')') depthP = Math.max(0, depthP - 1);
            else if (ch === '[') depthB++;
            else if (ch === ']') depthB = Math.max(0, depthB - 1);
            else if (ch === '{') depthC++;
            else if (ch === '}') depthC = Math.max(0, depthC - 1);
            else if (ch === ',' && depthA === 0 && depthP === 0 && depthB === 0 && depthC === 0) {
              parts.push(trimDts(inner.slice(start, ci)));
              start = ci + 1;
            }
          }
          const tail = trimDts(inner.slice(start));
          if (tail) parts.push(tail);
          return parts;
        };
        const getParamDefault = (paramStr: string): string | null => {
          let depthA = 0, depthP = 0, depthB = 0, depthC = 0;
          for (let ci = 0; ci < paramStr.length; ci++) {
            const ch = paramStr[ci];
            if (ch === '<') depthA++;
            else if (ch === '>') depthA = Math.max(0, depthA - 1);
            else if (ch === '(') depthP++;
            else if (ch === ')') depthP = Math.max(0, depthP - 1);
            else if (ch === '[') depthB++;
            else if (ch === ']') depthB = Math.max(0, depthB - 1);
            else if (ch === '{') depthC++;
            else if (ch === '}') depthC = Math.max(0, depthC - 1);
            else if (ch === '=' && paramStr[ci + 1] !== '>' && depthA === 0 && depthP === 0 && depthB === 0 && depthC === 0) {
              return trimDts(paramStr.slice(ci + 1));
            }
          }
          return null;
        };
        const getParamName = (paramStr: string): string | null => {
          const m = /^(?:(?:in|out|const)[\s\u0085\u200b]+)*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimDts(paramStr));
          return m ? m[1] : null;
        };
        const declBodyUsesParam = (rawDecl: string | null | undefined, declKind: string | null | undefined, paramName: string | null): boolean => {
          if (!rawDecl || !paramName) return false;
          const openAngle = rawDecl.indexOf('<');
          if (openAngle < 0) return false;
          let depthA = 0, closeAngle = -1;
          for (let ci = openAngle; ci < rawDecl.length; ci++) {
            const ch = rawDecl[ci];
            if (ch === '<') depthA++;
            else if (ch === '>') {
              depthA--;
              if (depthA === 0) { closeAngle = ci; break; }
            }
          }
          if (closeAngle < 0) return false;
          const body = trimDts(rawDecl.slice(closeAngle + 1));
          if (declKind === 'type') {
            const eqIdx = body.indexOf('=');
            if (eqIdx < 0) return false;
            const rhs = trimDts(body.slice(eqIdx + 1));
            if (!rhs.startsWith('{')) return false;
          } else if (declKind !== 'interface') {
            return false;
          }
          let found = false;
          let hasUnsafeOp = false;
          scanReferenceNames(body, refName => {
            if (refName === paramName) found = true;
            if (refName === 'extends' || refName === 'keyof' || refName === 'typeof' || refName === 'infer') {
              hasUnsafeOp = true;
            }
          });
          return found && !hasUnsafeOp;
        };
        for (const [expK, expInfo] of pkgExportedMap.entries()) {
          if (expInfo.kind !== 'type' || !expInfo.tp || !expInfo.tp.header || expInfo.ctx !== ctx) continue;
          const params = splitTopLevelParams(expInfo.tp.header);
          if (params.length === 0) continue;
          let targetIdx = -1;
          let reqPrefix = 0;
          for (let pi = 0; pi < params.length; pi++) {
            const def = getParamDefault(params[pi]);
            if (def === null) reqPrefix = pi + 1;
            if (def === id && targetIdx < 0 && declBodyUsesParam(expInfo.rawDecl, expInfo.declKind, getParamName(params[pi]))) targetIdx = pi;
          }
          if (targetIdx >= 0 && reqPrefix <= targetIdx) {
            let reqHasConstraint = false;
            for (let pi = 0; pi < reqPrefix; pi++) {
              if (/\bextends\b/.test(params[pi])) { reqHasConstraint = true; break; }
            }
            if (reqHasConstraint) continue;
            const hRec = ensureExtBinding(pkgSpec, 'named', expK, `_${namespaceLocalName(expK)}_c`, true, attrs);
            refreshExtByGlobal();
            const lhsArgs = reqPrefix > 0 ? `<${Array(reqPrefix).fill('any').join(', ')}>` : '';
            const rhsArgs = params.map((_, pi) => (pi === targetIdx ? 'infer __T' : 'any')).join(', ');
            extHelperChunks.push(`type ${hName} = ${hRec.globalLocal}${lhsArgs} extends ${hRec.globalLocal}<${rhsArgs}> ? __T : never;`);
            return hName;
          }
        }
      }
      for (const d of decls) {
        const subRenames = new Map([[id, hName]]);
        const depIds = new Set<string>();
        scanReferenceNames(d.raw, refName => {
          if (refName !== id && !TS_BUILTIN_TYPE_KEYWORDS.has(refName) && ctx.localAllNames.has(refName)) {
            depIds.add(refName);
          }
        });
        for (const depId of depIds) {
          const mapped = materializeExtRefId(depId, ctx, pkgSpec, pkgExportedMap, attrs, new Set(visiting));
          if (!mapped) {
            materializedPrivateHelpers.delete(hKey);
            return null;
          }
          if (nominalHelperNames.has(mapped)) isNominal = true;
          subRenames.set(depId, mapped);
        }
        let stripped = stripExportPrefix(d.raw, true, false);
        if (d.kind === 'class' && isNominal) {
          stripped = stripClassPrivateBrandMembers(stripped);
        }
        extHelperChunks.push(rewriteDeclarationIdentifiers(stripped, subRenames, true));
      }
      if (isNominal) nominalHelperNames.add(hName);
      return hName;
    }
    return undefined; // unresolved local (e.g. pure value) -> cannot represent in type position
  };

  const resolveSafeExternalTp = (
    tp: TypeParamInfo | null,
    info: ExtExportInfo | null | undefined,
    pkgSpec: string,
    pkgExportedMap: ExtExportMap | null,
    attrs: string | null,
  ): { ok: boolean; tp: TypeParamInfo | null } => {
    if (!tp) return { ok: true, tp: null };
    if (!info || !info.ctx || !tp.refIds || tp.refIds.length === 0) return { ok: true, tp };
    const renameMap = new Map<string, string>();
    let usesNominalHelper = false;
    for (const id of tp.refIds) {
      if (!info.ctx.localAllNames.has(id)) continue;
      const mapped = materializeExtRefId(id, info.ctx, pkgSpec, pkgExportedMap, attrs);
      if (mapped === undefined || mapped === null) return { ok: false, tp: null };
      if (nominalHelperNames.has(mapped)) usesNominalHelper = true;
      if (mapped !== id) renameMap.set(id, mapped);
    }
    let inlineDeclTemplate: InlineDeclTemplate | null = null;
    if (usesNominalHelper && info.rawDecl && (info.declKind === 'type' || info.declKind === 'interface')) {
      const bodyRenames = new Map(renameMap);
      const bodyDeps = new Set<string>();
      scanReferenceNames(info.rawDecl, refName => {
        if (refName !== info.declName && !TS_BUILTIN_TYPE_KEYWORDS.has(refName) && info.ctx.localAllNames.has(refName)) {
          bodyDeps.add(refName);
        }
      });
      let bodyOk = true;
      for (const depId of bodyDeps) {
        if (bodyRenames.has(depId)) continue;
        const mapped = materializeExtRefId(depId, info.ctx, pkgSpec, pkgExportedMap, attrs);
        if (mapped === undefined || mapped === null) { bodyOk = false; break; }
        if (mapped !== depId) bodyRenames.set(depId, mapped);
      }
      if (bodyOk) {
        inlineDeclTemplate = { rawDecl: stripExportPrefix(info.rawDecl, true, false).replace(/^declare[\s\u0085\u200b]+/, ''), declName: info.declName ?? null, declKind: info.declKind, bodyRenames };
      }
    }
    const wrapped = `type _X${tp.header} = 1;`;
    const rewritten = renameMap.size > 0 ? rewriteDeclarationIdentifiers(wrapped, renameMap, false) : wrapped;
    const openAngle = rewritten.indexOf('<');
    const eqIdx = rewritten.lastIndexOf('=');
    const newHeader = openAngle >= 0 && eqIdx > openAngle ? trimDts(rewritten.slice(openAngle, eqIdx)) : tp.header;
    return { ok: true, tp: { ...tp, header: newHeader, inlineDeclTemplate } };
  };

  const renderInlinedNominalDecl = (expName: string, tp: TypeParamInfo | null, rhsName: string, indent: string): string | null => {
    const tpl = tp && tp.inlineDeclTemplate;
    if (!tpl) return null;
    const rmap = new Map(tpl.bodyRenames);
    if (tpl.declName && tpl.declName !== expName) rmap.set(tpl.declName, expName);
    const rewritten = rewriteDeclarationIdentifiers(tpl.rawDecl, rmap, true);
    if (tpl.declKind === 'type' && tp.paramNames && tp.paramNames.length === 1) {
      // Preserve exact nominal default type identity (`ns.Box` === `ext.Box`) when called with default argument
      const defMatch = /=[\s\u0085\u200b]*([^>=]+)>[\s\u0085\u200b]*=/.exec(rewritten);
      const closeHdr = rewritten.indexOf(tp.header);
      if (defMatch && closeHdr >= 0) {
        const afterHdr = closeHdr + tp.header.length;
        const eqPos = rewritten.indexOf('=', afterHdr);
        if (eqPos >= 0) {
          const defType = trimDts(defMatch[1]);
          const p0 = tp.paramNames[0];
          const rhsBody = trimDts(rewritten.slice(eqPos + 1)).replace(/;$/, '');
          return `${indent}type ${expName}${tp.header} = [${p0}] extends [${defType}] ? ([${defType}] extends [${p0}] ? ${rhsName} : (${rhsBody})) : (${rhsBody});`;
        }
      }
    }
    return `${indent}${rewritten}`;
  };

  const prewarmExtNsTree = (
    nsMembers: ExtExportMap | null,
    pkgSpec: string,
    pkgExportedMap: ExtExportMap | null,
    attrs: string | null,
    seenMaps: Set<ExtExportMap> = new Set(),
  ): void => {
    if (!nsMembers || seenMaps.has(nsMembers)) return;
    seenMaps.add(nsMembers);
    for (const [, mInfo] of nsMembers.entries()) {
      if (mInfo.tp) mInfo.resolvedTp = resolveSafeExternalTp(mInfo.tp, mInfo, pkgSpec, pkgExportedMap, attrs);
      if (mInfo.nsMembers && mInfo.nsMembers.size > 0) {
        prewarmExtNsTree(mInfo.nsMembers, pkgSpec, pkgExportedMap, attrs, seenMaps);
      }
    }
  };

  // Pre-scan all `starBindings.length > 0` namespaces (and any nested namespaces inside them) so all helper imports
  // are registered in `extBindings` before `7a` emits top-level imports.
  const prewarmNonInstantiatedNs = (ns: InternalNamespaceRec, seen: Set<string> = new Set()): void => {
    if (seen.has(ns.globalName)) return;
    seen.add(ns.globalName);
    for (const [expName, rec] of ns.members.entries()) {
      const childNs = internalNsByGlobal.get(rec.globalName);
      if (childNs) {
        prewarmNonInstantiatedNs(childNs, seen);
        continue;
      }
      const targetDecls = declByGlobal.get(rec.globalName);
      const extRec = !targetDecls ? extByGlobalLocal.get(rec.globalName) : null;
      if (extRec) {
        const discovered = discoverExternalTypeNames(extRec.spec, ns.targetFile, fileMap, extTypeCache, extractResolutionMode(extRec.attrs));
        if (extRec.kind === 'ns') {
          if (rec.globalName === expName && discovered.size > 0) {
            const oldGlobal = extRec.globalLocal;
            const newGlobal = allocateName(`_${namespaceLocalName(expName)}_ns`);
            extRec.globalLocal = newGlobal;
            for (const otherNs of internalNamespaces) {
              for (const [, mRec] of otherNs.members.entries()) {
                if (mRec.globalName === oldGlobal) mRec.globalName = newGlobal;
              }
            }
            for (const [pubK, pubV] of entryPublicExports.entries()) {
              if (pubV.globalName === oldGlobal) entryPublicExports.set(pubK, { ...pubV, globalName: newGlobal });
            }
            rec.safeNsGlobal = newGlobal;
            refreshExtByGlobal();
          }
          prewarmExtNsTree(discovered, extRec.spec, discovered, extRec.attrs);
        } else if (discovered.has(extRec.imported)) {
          const dInfo = discovered.get(extRec.imported)!;
          if (dInfo.tp) dInfo.resolvedTp = resolveSafeExternalTp(dInfo.tp, dInfo, extRec.spec, discovered, extRec.attrs);
          if (dInfo.nsMembers) prewarmExtNsTree(dInfo.nsMembers, extRec.spec, discovered, extRec.attrs);
        }
      }
    }
    if (ns.extStarTypes) {
      for (const [, rec] of ns.extStarTypes.entries()) {
        const discovered = discoverExternalTypeNames(rec.spec, ns.targetFile, fileMap, extTypeCache, extractResolutionMode(rec.attrs));
        if (rec.info && rec.info.tp) {
          rec.resolvedTp = resolveSafeExternalTp(rec.info.tp, rec.info, rec.spec, discovered, rec.attrs);
        }
        if (rec.info && rec.info.nsMembers) {
          prewarmExtNsTree(rec.info.nsMembers, rec.spec, discovered, rec.attrs);
        }
      }
    }
  };
  type ExportImportStarPlan = {
    importLines: string[];
    extraValueItems: string[];
    extraTypeItems: string[];
    mergedNsList: MergedNsEntry[];
    hasTypeOnlyVal: boolean;
  };
  const buildExportImportStarPlan = (ns: InternalNamespaceRec): ExportImportStarPlan | null => {
    const starBindings = ns.starBindings || [];
    if (starBindings.length === 0) return null;
    const subExports = ns.members;
    const extStarTypes = ns.extStarTypes || null;
    const starMaps: Array<{ sb: StarBindingRec; discovered: ExtExportMap }> = [];
    const nameOriginByKey = new Map<string, string | null>(); // k -> origin string | null (ambiguous)
    const starGlobals = new Set(starBindings.map(sb => sb.globalLocal));
    const ownGlobalNames = new Set<string>();
    for (const rec of subExports.values()) {
      if (rec && rec.globalName) ownGlobalNames.add(rec.globalName);
    }
    for (const sb of starBindings) {
      const discovered = discoverExternalTypeNames(sb.spec, sb.sourceFile || ns.targetFile, fileMap, extTypeCache, extractResolutionMode(sb.attrs));
      if (!discovered || discovered.hasOpaqueStar || !discovered.allNames || discovered.allNames.size === 0) return null;
      for (const k of discovered.allNames) {
        if (k === 'default' || subExports.has(k)) continue;
        const isStringName = renderModuleName(k) !== k;
        if (RESERVED_WORDS.has(k) || starGlobals.has(k) || ownGlobalNames.has(k)) return null;
        if (isStringName && sb.isType && !(discovered.typeOnlyExports && discovered.typeOnlyExports.has(k))) return null;
        const origin = (discovered.allNameOrigins && discovered.allNameOrigins.get(k)) || `star:${sb.spec}\0${k}`;
        if (!nameOriginByKey.has(k)) {
          nameOriginByKey.set(k, origin);
        } else if (nameOriginByKey.get(k) !== origin) {
          nameOriginByKey.set(k, null);
        }
      }
      starMaps.push({ sb, discovered });
    }
    const importLines: string[] = [];
    const extraValueItems: string[] = [];
    const extraTypeItems: string[] = [];
    const mergedNsList: MergedNsEntry[] = [];
    const pendingTypeOnlyVals: Array<{ sb: StarBindingRec; k: string }> = [];
    const pendingStringVals: Array<{ sb: StarBindingRec; k: string }> = [];
    const emitted = new Set<string>();
    for (const { sb, discovered } of starMaps) {
      for (const k of discovered.allNames!) {
        if (k === 'default' || subExports.has(k) || emitted.has(k)) continue;
        if (nameOriginByKey.get(k) === null) continue;
        emitted.add(k);
        const isTypeOnlyExp = !!(discovered.typeOnlyExports && discovered.typeOnlyExports.has(k));
        const isStringName = renderModuleName(k) !== k;
        if (isStringName) {
          if (isTypeOnlyExp) pendingTypeOnlyVals.push({ sb, k });
          else pendingStringVals.push({ sb, k });
          continue;
        }
        if (!sb.isType && !isTypeOnlyExp) {
          importLines.push(`    export import ${k} = ${sb.globalLocal}.${k};`);
        } else {
          // Type-only star (`resolution-mode`) or `export type { k }` member: preserve exact nominal type identity
          // and value binding (when not type-only) without aborting the plan for sibling private-brand types.
          const info = discovered.get(k);
          const isMergedValueType = !isTypeOnlyExp && info && (info.declKind === 'class' || info.declKind === 'enum');
          if (isMergedValueType && extStarTypes && extStarTypes.has(k)) {
            const tRec = extStarTypes.get(k)!;
            let tpDecl = '';
            let tpArgs = '';
            if (info.tp) {
              const safeTp = resolveSafeExternalTp(info.tp, info, sb.spec, discovered, sb.attrs);
              if (!safeTp.ok) return null;
              if (safeTp.tp) {
                tpDecl = safeTp.tp.header;
                tpArgs = safeTp.tp.args;
              }
            }
            importLines.push(`    export type ${k}${tpDecl} = ${tRec.globalName}${tpArgs};`);
            importLines.push(`    export const ${k}: typeof ${sb.globalLocal}.${k};`);
            if (info.nsMembers && info.nsMembers.size > 0) {
              mergedNsList.push({ k, nsMembers: info.nsMembers, globalName: tRec.globalName, spec: sb.spec, discovered, attrs: sb.attrs });
            }
          } else if (!isTypeOnlyExp && info && info.kind === 'namespace' && (info.isValue || (info.nsMembers && info.nsMembers.hasValueMember))) {
            importLines.push(`    export const ${k}: typeof ${sb.globalLocal}.${k};`);
            if (info.nsMembers && info.nsMembers.size > 0 && extStarTypes && extStarTypes.has(k)) {
              const tRec = extStarTypes.get(k)!;
              mergedNsList.push({ k, nsMembers: info.nsMembers, globalName: tRec.globalName, spec: sb.spec, discovered, attrs: sb.attrs });
            }
          } else {
            if (info && extStarTypes && extStarTypes.has(k)) {
              const tRec = extStarTypes.get(k)!;
              const tSpec = k === tRec.globalName ? k : `${tRec.globalName} as ${renderModuleName(k)}`;
              extraTypeItems.push(tSpec);
            } else if (isTypeOnlyExp && !RESERVED_WORDS.has(k)) {
              pendingTypeOnlyVals.push({ sb, k });
            }
            const isPureType = isTypeOnlyExp || (info && (info.declKind === 'type' || info.declKind === 'interface' || info.kind === 'namespace'));
            if (!isPureType) {
              importLines.push(`    export const ${k}: typeof ${sb.globalLocal}.${k};`);
            }
          }
        }
      }
    }
    const hasRuntimeMember = importLines.length > 0 || pendingStringVals.length > 0 || Array.from(subExports.values()).some(r => !r.typeOnly);
    if (!ns.typeOnly && !hasRuntimeMember && pendingTypeOnlyVals.length === 0) {
      return null;
    }
    for (const { sb, k } of pendingStringVals) {
      const vRec = ensureExtBinding(sb.spec, 'named', k, `_${namespaceLocalName(k)}_v`, false, sb.attrs);
      extraValueItems.push(`${vRec.globalLocal} as ${renderModuleName(k)}`);
    }
    for (const { sb, k } of pendingTypeOnlyVals) {
      const tRec = ensureExtBinding(sb.spec, 'named', k, `_${namespaceLocalName(k)}_t`, true, sb.attrs);
      const tSpec = k === tRec.globalLocal && renderModuleName(k) === k ? k : `${tRec.globalLocal} as ${renderModuleName(k)}`;
      extraTypeItems.push(tSpec);
    }
    if (extStarTypes) {
      for (const [expName, rec] of extStarTypes.entries()) {
        if (expName === 'default' || subExports.has(expName) || emitted.has(expName)) continue;
        if (nameOriginByKey.has(expName) && nameOriginByKey.get(expName) === null) continue;
        emitted.add(expName);
        const tSpec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
        extraTypeItems.push(tSpec);
      }
    }
    return { importLines, extraValueItems, extraTypeItems, mergedNsList, hasTypeOnlyVal: pendingTypeOnlyVals.length > 0 };
  };

  const exportImportStarPlanByNs = new Map<string, ExportImportStarPlan>();
  for (const ns of internalNamespaces) {
    if (ns.starBindings && ns.starBindings.length > 0) {
      const plan = buildExportImportStarPlan(ns);
      if (plan) {
        exportImportStarPlanByNs.set(ns.globalName, plan);
        if (plan.mergedNsList) {
          for (const mn of plan.mergedNsList) {
            prewarmExtNsTree(mn.nsMembers, mn.spec, mn.discovered, mn.attrs);
          }
        }
      } else {
        prewarmNonInstantiatedNs(ns);
      }
    }
  }

  // 7. Emit final bundled `.d.ts`.
  const chunks: string[] = [];

  const extHelperChunkEndIdx = chunks.length + extHelperChunks.length;
  let extHelperFlushed = 0;
  for (; extHelperFlushed < extHelperChunks.length; extHelperFlushed++) {
    chunks.push(extHelperChunks[extHelperFlushed]);
  }

  // 7b. All module declarations in dependency order.
  const emittedDirectExports = new Set<string>();
  let hasExportStatement = false;
  const globalScriptChunks: string[] = [];
  const inlineExportedMerge = new Map<string, string>();

  // The resolver matches the original path, which may differ after rebasing.
  const externalQueries = new Set<string>();
  const extraBindings = new Map<ExtBindingRec, ExtBindingRec[]>();
  const resolveInlineExportForQuery = (decl: DeclRec) => {
    const inline = inlineNames.get(decl);
    let ordinal = 0;
    return (targetFile: string, memberName: string): InlineResolution => {
      const site = inline?.sites[ordinal++];
      if (!inline || !site || site.index >= inline.tokens.length) {
        return { unsafe: `Cannot determine the scope of inline import "${memberName}"` };
      }
      const { shadowed } = site;
      const r = resolveSymbol(targetFile, memberName, new Set(), true);
      if (!r) return null;
      if (r.entity.tag === 'internal' || r.entity.tag === 'ns') {
        if (shadowed.has(r.entity.globalName)) {
          return { unsafe: `Inlining "${memberName}" as "${r.entity.globalName}" would capture a nested binding` };
        }
        return { globalName: r.entity.globalName };
      }
      const impName = r.entity.extKind === 'default' ? 'default' : r.entity.imported;
      const rec = ensureExtBinding(r.entity.spec, r.entity.extKind, impName, memberName, true, r.entity.attrs);
      // A pre-existing import may use a different spelling from the query member.
      if (shadowed.has(rec.globalLocal)) {
        const alternatives = extraBindings.get(rec) ?? [];
        const existing = alternatives.find(it => !shadowed.has(it.globalLocal));
        if (existing) return { globalName: existing.globalLocal };
        let globalLocal = allocateName(memberName);
        while (shadowed.has(globalLocal)) globalLocal = allocateName(memberName);
        alternatives.push({ ...rec, globalLocal, isType: true });
        extraBindings.set(rec, alternatives);
        return { globalName: globalLocal };
      }
      return { globalName: rec.globalLocal };
    };
  };

  for (const file of order) {
    const mod = modules.get(file)!;
    for (const se of mod.internalSideEffects) {
      const target = modules.get(se.target);
      if (target && target.isScript && target.hasAmbientModule) chunks.push(se.stmt);
    }
    if (isGlobalScript(file)) {
      for (const d of mod.decls) {
        const rewritten = rewriteInlineImportTypes(d.raw, file, fileMap, resolveInlineExportForQuery(d), diagnostics, resolveSpec ?? null, entry, externalQueries);
        globalScriptChunks.push(rewritten.replace(/^declare[\s\u0085\u200b]+/, ''));
      }
      continue;
    }
    renameDeclarations(file, mod.source, mod.decls, moduleRenameMap.get(file)!, diagnostics, bindCache);
    if (diagnostics.length) return { code: null, diagnostics };
    for (const d of mod.decls) {
      const gname = d.name ? symbolGlobalName.get(`${file}#${d.name}`) : (d.syntheticName || null);
      const rewritten = rewriteInlineImportTypes(d.raw, file, fileMap, resolveInlineExportForQuery(d), diagnostics, resolveSpec ?? null, entry, externalQueries);

      if (d.kind === 'importAssignment') {
        // Re-lex after renaming so offsets still match the emitted statement.
        let line = rewritten;
        if (d.rebasedAssignment) {
          const literal = lexDtsHeaderTokens(line).tokens.find(t => t.kind === 'str');
          if (literal) line = line.slice(0, literal.start) + JSON.stringify(d.rebasedAssignment) + line.slice(literal.start + literal.raw.length);
        }
        chunks.push(file === entry ? line : stripExportPrefix(line, false));
        if (file === entry && d.exported && d.name && gname === d.name) emittedDirectExports.add(d.name);
        continue;
      }
      if (d.kind === 'exportAssignment' || d.kind === 'umdNamespace') {
        if (file === entry) {
          chunks.push(rewritten);
          if (d.kind === 'exportAssignment') hasExportStatement = true;
        }
        continue;
      }
      if (file === entry && d.isDefault && namesExplicitly(entryMod, 'default')) {
        chunks.push(rewritten);
        continue;
      }

      const namedRewritten = (!d.name && d.isDefault && d.syntheticName)
        ? injectSyntheticDefaultName(rewritten, d.syntheticName)
        : rewritten;

      const pub = gname ? entryPublicExports.get(gname) : null;
      const mergeKey = d.name
        ? `${file}#${d.name}`
        : (d.syntheticName ? `${file}#${d.syntheticOriginName || 'default'}` : null);
      const isMergePartner = !!(mergeKey && gname && inlineExportedMerge.get(gname) === mergeKey);
      const hasMergedVal = !!(mergeKey && mergedWithValue.has(mergeKey));
      const canInlineExport = !!(gname && pub && pub.globalName === gname && (!emittedDirectExports.has(gname) || isMergePartner) &&
        (!pub.typeOnly || ((d.kind === 'type' || d.kind === 'interface') && !hasMergedVal)));

      if (canInlineExport) {
        let line = namedRewritten;
        if (d.isDefault || !readDtsExportPrefix(line)) {
          line = `export ${stripExportPrefix(line, true, hasMergedVal)}`;
        }
        chunks.push(line);
        emittedDirectExports.add(gname!);
        if (mergeKey) inlineExportedMerge.set(gname!, mergeKey);
      } else {
        chunks.push(stripExportPrefix(namedRewritten, true, hasMergedVal));
      }
    }
  }

  if (diagnostics.length > 0) return { code: null, diagnostics };
  if (globalScriptChunks.length > 0) {
    chunks.push(`declare global {\n${globalScriptChunks.join('\n')}\n}`);
  }

  // 7c. Synthesized internal/exported namespaces.
  refreshExtByGlobal();

  const emitExternalNsTypeTree = (
    nsMembers: ExtExportMap | null,
    basePath: string,
    pkgSpec: string,
    pkgExportedMap: ExtExportMap | null,
    attrs: string | null,
    outLines: string[],
    indent: string,
    seenMaps: Set<ExtExportMap> = new Set(),
  ): void => {
    if (!nsMembers || seenMaps.has(nsMembers)) return;
    const nextSeen = new Set(seenMaps);
    nextSeen.add(nsMembers);
    for (const [mName, mInfo] of nsMembers.entries()) {
      if (renderModuleName(mName) !== mName || RESERVED_WORDS.has(mName) || mName === 'default') continue;
      const qual = `${basePath}.${mName}`;
      if (mInfo.kind === 'type') {
        const resTp = mInfo.resolvedTp || resolveSafeExternalTp(mInfo.tp, mInfo, pkgSpec, pkgExportedMap, attrs);
        if (resTp.ok) {
          const tp = resTp.tp;
          const inlined = tp && tp.inlineDeclTemplate ? renderInlinedNominalDecl(mName, tp, qual, indent) : null;
          if (inlined) {
            outLines.push(inlined);
          } else {
            outLines.push(tp
              ? `${indent}type ${mName}${tp.header} = ${qual}${tp.args};`
              : `${indent}type ${mName} = ${qual};`);
          }
        }
      }
      if (mInfo.nsMembers && mInfo.nsMembers.size > 0 && !nextSeen.has(mInfo.nsMembers)) {
        const subLines: string[] = [];
        emitExternalNsTypeTree(mInfo.nsMembers, qual, pkgSpec, pkgExportedMap, attrs, subLines, `${indent}    `, nextSeen);
        if (subLines.length > 0) {
          outLines.push(`${indent}namespace ${mName} {\n${subLines.join('\n')}\n${indent}}`);
        }
      }
    }
  };

  const pushNonInstantiatedTypeAliases = (
    ns: InternalNamespaceRec,
    entries: IterableIterator<[string, NamespaceMemberRec]>,
    extStarTypes: Map<string, ExtStarTypeEntry> | null,
    typeAliasLines: string[],
    indent = '    ',
    seenNs: Set<string> = new Set(),
  ): void => {
    seenNs.add(ns.globalName);
    for (const [expName, rec] of entries) {
      if (renderModuleName(expName) !== expName || RESERVED_WORDS.has(expName)) continue;
      const childNs = internalNsByGlobal.get(rec.globalName);
      if (childNs) {
        if (seenNs.has(childNs.globalName)) continue;
        const nestedLines: string[] = [];
        pushNonInstantiatedTypeAliases(childNs, childNs.members.entries(), childNs.extStarTypes || null, nestedLines, `${indent}    `, new Set(seenNs));
        typeAliasLines.push(`${indent}namespace ${expName} {\n${nestedLines.join('\n')}\n${indent}}`);
        continue;
      }
      const targetDecls = declByGlobal.get(rec.globalName);
      const extRec = !targetDecls ? extByGlobalLocal.get(rec.globalName) : null;
      if (extRec && extRec.kind === 'ns') {
        const discovered = discoverExternalTypeNames(extRec.spec, ns.targetFile, fileMap, extTypeCache, extractResolutionMode(extRec.attrs));
        if (discovered.size > 0) {
          const baseGlobal = rec.safeNsGlobal || rec.globalName;
          const subLines: string[] = [];
          emitExternalNsTypeTree(discovered, baseGlobal, extRec.spec, discovered, extRec.attrs, subLines, `${indent}    `);
          if (subLines.length > 0) {
            typeAliasLines.push(`${indent}namespace ${expName} {\n${subLines.join('\n')}\n${indent}}`);
          }
        }
        continue;
      }
      let hasTypeMeaning = false;
      let tp: TypeParamInfo | null = null;
      let nestedExtNs: ExtExportMap | null = null;
      let nestedPkgSpec: string | null = null;
      let nestedDiscovered: ExtExportMap | null = null;
      let nestedAttrs: string | null = null;
      if (targetDecls) {
        hasTypeMeaning = targetDecls.some(d => d.kind === 'interface' || d.kind === 'type' || d.kind === 'class' || d.kind === 'enum');
        if (hasTypeMeaning) {
          for (const td of targetDecls) {
            tp = extractDeclTypeParameters(td.raw);
            if (tp) break;
          }
        }
      } else if (extRec) {
        const discovered = discoverExternalTypeNames(extRec.spec, ns.targetFile, fileMap, extTypeCache, extractResolutionMode(extRec.attrs));
        if (discovered.size > 0) {
          if (discovered.has(extRec.imported)) {
            const dInfo = discovered.get(extRec.imported)!;
            nestedPkgSpec = extRec.spec;
            nestedDiscovered = discovered;
            nestedAttrs = extRec.attrs;
            nestedExtNs = dInfo.nsMembers || null;
            if (dInfo.kind === 'type') {
              const resTp = dInfo.resolvedTp || resolveSafeExternalTp(dInfo.tp, dInfo, extRec.spec, discovered, extRec.attrs);
              if (resTp.ok) {
                hasTypeMeaning = true;
                tp = resTp.tp;
              }
            }
          }
        } else {
          hasTypeMeaning = rec.typeOnly;
        }
      } else {
        hasTypeMeaning = rec.typeOnly;
      }
      if (hasTypeMeaning) {
        const inlined = tp && tp.inlineDeclTemplate ? renderInlinedNominalDecl(expName, tp, rec.globalName, indent) : null;
        if (inlined) {
          typeAliasLines.push(inlined);
        } else {
          let rhsName = rec.globalName;
          if (rhsName === expName) {
            rhsName = allocateName(`_${ns.globalName}_${expName}`);
            chunks.push(tp
              ? `type ${rhsName}${tp.header} = ${rec.globalName}${tp.args};`
              : `type ${rhsName} = ${rec.globalName};`);
          }
          typeAliasLines.push(tp
            ? `${indent}type ${expName}${tp.header} = ${rhsName}${tp.args};`
            : `${indent}type ${expName} = ${rhsName};`);
        }
      }
      if (nestedExtNs && nestedExtNs.size > 0) {
        let baseName = rec.globalName;
        if (baseName === expName) {
          const nsAlias = allocateName(`_${ns.globalName}_${expName}_ns`);
          chunks.push(`import ${nsAlias} = ${rec.globalName};`);
          baseName = nsAlias;
        }
        const subLines: string[] = [];
        emitExternalNsTypeTree(nestedExtNs, baseName, nestedPkgSpec!, nestedDiscovered, nestedAttrs, subLines, `${indent}    `);
        if (subLines.length > 0) {
          typeAliasLines.push(`${indent}namespace ${expName} {\n${subLines.join('\n')}\n${indent}}`);
        }
      }
    }
    if (extStarTypes) {
      for (const [expName, rec] of extStarTypes.entries()) {
        const info = rec.info;
        const discovered = discoverExternalTypeNames(rec.spec, ns.targetFile, fileMap, extTypeCache, extractResolutionMode(rec.attrs));
        if (info && info.kind === 'type') {
          const resTp = rec.resolvedTp || resolveSafeExternalTp(info.tp, info, rec.spec, discovered, rec.attrs);
          if (resTp.ok) {
            const tp = resTp.tp;
            const inlined = tp && tp.inlineDeclTemplate ? renderInlinedNominalDecl(expName, tp, rec.globalName, indent) : null;
            if (inlined) {
              typeAliasLines.push(inlined);
            } else {
              let rhsName = rec.globalName;
              if (rhsName === expName) {
                rhsName = allocateName(`_${ns.globalName}_${expName}`);
                chunks.push(tp
                  ? `type ${rhsName}${tp.header} = ${rec.globalName}${tp.args};`
                  : `type ${rhsName} = ${rec.globalName};`);
              }
              typeAliasLines.push(tp
                ? `${indent}type ${expName}${tp.header} = ${rhsName}${tp.args};`
                : `${indent}type ${expName} = ${rhsName};`);
            }
          }
        }
        if (info && info.nsMembers && info.nsMembers.size > 0) {
          const subLines: string[] = [];
          emitExternalNsTypeTree(info.nsMembers, rec.globalName, rec.spec, discovered, rec.attrs, subLines, `${indent}    `);
          if (subLines.length > 0) {
            typeAliasLines.push(`${indent}namespace ${expName} {\n${subLines.join('\n')}\n${indent}}`);
          }
        }
      }
    }
  };

  for (const ns of internalNamespaces) {
    const subExports = ns.members;
    const starBindings = ns.starBindings || [];
    const extStarTypes = ns.extStarTypes || null;

    if (starBindings.length > 0) {
      const exportImportPlan = exportImportStarPlanByNs.get(ns.globalName);
      const hasExportImportValue = exportImportPlan && (
        ns.typeOnly ||
        exportImportPlan.importLines.length > 0 ||
        (exportImportPlan.extraValueItems && exportImportPlan.extraValueItems.length > 0) ||
        exportImportPlan.hasTypeOnlyVal ||
        Array.from(subExports.values()).some(r => !r.typeOnly)
      );
      if (hasExportImportValue) {
        const valueItems = [];
        const typeItems = [];
        for (const [expName, rec] of subExports.entries()) {
          const spec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
          if (rec.typeOnly) typeItems.push(spec);
          else valueItems.push(spec);
        }
        if (exportImportPlan.extraValueItems) {
          for (const vSpec of exportImportPlan.extraValueItems) valueItems.push(vSpec);
        }
        for (const tSpec of exportImportPlan.extraTypeItems) typeItems.push(tSpec);
        const bodyLines = [];
        if (valueItems.length > 0) bodyLines.push(`    export { ${valueItems.join(', ')} };`);
        else if (exportImportPlan.importLines.length === 0 && !ns.typeOnly) bodyLines.push('    export {};');
        if (typeItems.length > 0) bodyLines.push(`    export type { ${typeItems.join(', ')} };`);
        for (const line of exportImportPlan.importLines) bodyLines.push(line);
        if (exportImportPlan.mergedNsList) {
          for (const mn of exportImportPlan.mergedNsList) {
            const subLines: string[] = [];
            emitExternalNsTypeTree(mn.nsMembers, mn.globalName, mn.spec, mn.discovered, mn.attrs, subLines, '        ');
            if (subLines.length > 0) {
              bodyLines.push(`    export namespace ${mn.k} {\n${subLines.join('\n')}\n    }`);
            }
          }
        }
        const inlineExport = ns.exported && !ns.typeOnly && ns.exportAlias === ns.globalName;
        if (inlineExport) {
          chunks.push(`export declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
        } else {
          chunks.push(`declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
          if (ns.exported) {
            const spec = ns.exportAlias === ns.globalName ? ns.globalName : `${ns.globalName} as ${renderModuleName(ns.exportAlias!)}`;
            chunks.push(ns.typeOnly ? `export type { ${spec} };` : `export { ${spec} };`);
            hasExportStatement = true;
          }
        }
        continue;
      }
      // Target module has unresolved external value stars (`export * from "lib"`):
      // Emit `declare var NS: [typeof NS$own & ] Omit<typeof _star, "default" | ...>` merged with non-instantiated `declare namespace NS`!
      const valueItems: string[] = [];
      const typeAliasLines: string[] = [];
      const omitKeys = new Set(['"default"']);
      for (const [expName, rec] of subExports.entries()) {
        omitKeys.add(JSON.stringify(expName));
        if (!rec.typeOnly) {
          const spec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
          valueItems.push(spec);
        }
      }
      pushNonInstantiatedTypeAliases(ns, subExports.entries(), extStarTypes, typeAliasLines);

      const typeParts = [];
      if (valueItems.length > 0) {
        const ownNs = allocateName(`${ns.globalName}$own`);
        chunks.push(`declare namespace ${ownNs} {\n    export { ${valueItems.join(', ')} };\n}`);
        typeParts.push(`typeof ${ownNs}`);
      }
      const omitUnion = Array.from(omitKeys).join(' | ');
      for (const sb of starBindings) {
        typeParts.push(`Omit<typeof ${sb.globalLocal}, ${omitUnion}>`);
      }

      const inlineExport = ns.exported && !ns.typeOnly && ns.exportAlias === ns.globalName;
      const prefix = inlineExport ? 'export declare' : 'declare';
      chunks.push(`${prefix} var ${ns.globalName}: ${typeParts.join(' & ')};`);
      chunks.push(`${prefix} namespace ${ns.globalName} {\n${typeAliasLines.join('\n')}\n}`);
      if (!inlineExport && ns.exported) {
        const spec = ns.exportAlias === ns.globalName ? ns.globalName : `${ns.globalName} as ${renderModuleName(ns.exportAlias!)}`;
        chunks.push(ns.typeOnly ? `export type { ${spec} };` : `export { ${spec} };`);
        hasExportStatement = true;
      }
      continue;
    }

    const valueItems = [];
    const typeItems = [];
    for (const [expName, rec] of subExports.entries()) {
      const spec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
      if (rec.typeOnly) typeItems.push(spec);
      else valueItems.push(spec);
    }

    if (extStarTypes && extStarTypes.size > 0) {
      for (const [expName, rec] of extStarTypes.entries()) {
        const spec = expName === rec.globalName ? expName : `${rec.globalName} as ${renderModuleName(expName)}`;
        typeItems.push(spec);
      }
    }

    const hasValueBackedTypeExport = Array.from(subExports.values()).some(rec => {
      if (!rec.typeOnly) return false;
      const targetDecls = declByGlobal.get(rec.globalName);
      return !!(targetDecls && targetDecls.some(d => d.kind !== 'type' && d.kind !== 'interface'));
    });

    const bodyLines = [];
    if (valueItems.length > 0) {
      bodyLines.push(`    export { ${valueItems.join(', ')} };`);
    } else if (ns.hasValueUse && !hasValueBackedTypeExport) {
      const privInst = allocateName('_ns_inst');
      bodyLines.push(`    namespace ${privInst} { const _: never; }`);
    }
    if (typeItems.length > 0) bodyLines.push(`    export type { ${typeItems.join(', ')} };`);

    const inlineExport = ns.exported && !ns.typeOnly && ns.exportAlias === ns.globalName;
    if (inlineExport) {
      chunks.push(`export declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
    } else {
      chunks.push(`declare namespace ${ns.globalName} {\n${bodyLines.join('\n')}\n}`);
      if (ns.exported) {
        const spec = ns.exportAlias === ns.globalName ? ns.globalName : `${ns.globalName} as ${renderModuleName(ns.exportAlias!)}`;
        chunks.push(ns.typeOnly ? `export type { ${spec} };` : `export { ${spec} };`);
        hasExportStatement = true;
      }
    }
  }

  if (extHelperFlushed < extHelperChunks.length) {
    chunks.splice(extHelperChunkEndIdx, 0, ...extHelperChunks.slice(extHelperFlushed));
  }

  // 7d. Conditional Value Bridges for external stars + type/aliased paths.
  for (const bchunk of bridgeChunks) {
    chunks.push(bchunk);
  }

  // 7e. Entry default export expression (`export default Foo;`).
  if (emitEntryDefaultExprTarget !== null) {
    chunks.push(`export default ${emitEntryDefaultExprTarget};`);
    hasExportStatement = true;
  }

  // 7f. Entry external re-exports (`export ... from "bare"`).
  for (const rec of extStarReExports.values()) {
    chunks.push(`export ${rec.isType ? 'type ' : ''}* from ${JSON.stringify(rec.spec)}${rec.attrs || ''};`);
    hasExportStatement = true;
  }
  for (const rec of extNsReExports.values()) {
    if (entryPublicExports.has(rec.alias)) continue;
    chunks.push(`export ${rec.isType ? 'type ' : ''}* as ${renderModuleName(rec.alias)} from ${JSON.stringify(rec.spec)}${rec.attrs || ''};`);
    hasExportStatement = true;
  }
  const namedReBySpec = new Map<string, { spec: string; attrs: string; list: Array<{ spec: string; imported: string; exported: string; isType: boolean; attrs: string | null }> }>();
  for (const rec of extNamedReExports.values()) {
    if (entryPublicExports.has(rec.exported)) continue;
    const sk = `${rec.spec}\0${rec.attrs || ''}`;
    let bucket = namedReBySpec.get(sk);
    if (!bucket) {
      bucket = { spec: rec.spec, attrs: rec.attrs || '', list: [] };
      namedReBySpec.set(sk, bucket);
    }
    bucket.list.push(rec);
  }
  for (const { spec, attrs, list } of namedReBySpec.values()) {
    const allType = list.every(it => it.isType);
    const parts = list.map(it => {
      const prefix = !allType && it.isType ? 'type ' : '';
      return it.imported === it.exported ? `${prefix}${renderModuleName(it.imported)}` : `${prefix}${renderModuleName(it.imported)} as ${renderModuleName(it.exported)}`;
    });
    chunks.push(`export ${allType ? 'type ' : ''}{ ${parts.join(', ')} } from ${JSON.stringify(spec)}${attrs};`);
    hasExportStatement = true;
  }

  // 7g. Trailing explicit export lists (preserving value vs type-only distinction).
  const trailingValues = [];
  const trailingTypes = [];
  for (const [exportedName, rec] of entryPublicExports.entries()) {
    if (emittedDirectExports.has(exportedName)) continue;
    const spec = exportedName === rec.globalName ? exportedName : `${rec.globalName} as ${renderModuleName(exportedName)}`;
    if (rec.typeOnly) trailingTypes.push(spec);
    else trailingValues.push(spec);
  }
  if (trailingValues.length > 0) {
    chunks.push(`export { ${trailingValues.join(', ')} };`);
    hasExportStatement = true;
  }
  if (trailingTypes.length > 0) {
    chunks.push(`export type { ${trailingTypes.join(', ')} };`);
    hasExportStatement = true;
  }

  // A declaration file without an `export { … }`, `export * from` or `export default x` statement exports every
  // top-level declaration, also the ones that the bundle keeps private.
  if (!hasExportStatement) {
    chunks.push('export {};');
  }

  // Inline queries can introduce external bindings until the last declaration is rewritten.
  const imports: string[] = [];
  for (const alternatives of extraBindings.values()) {
    for (const rec of alternatives) {
      const binding = rec.kind === 'named' ? `{ ${renderModuleName(rec.imported)} as ${rec.globalLocal} }`
        : rec.kind === 'ns' ? `* as ${rec.globalLocal}` : rec.globalLocal;
      imports.push(`import type ${binding} from ${JSON.stringify(rec.spec)}${rec.attrs || ''};`);
    }
  }
  const bySpec = new Map<string, { spec: string; attrs: string; def: ExtBindingRec | null; ns: ExtBindingRec | null; named: ExtBindingRec[] }>();
  for (const rec of extBindings.values()) {
    const sk = `${rec.spec}\0${rec.attrs || ''}`;
    let b = bySpec.get(sk);
    if (!b) {
      b = { spec: rec.spec, attrs: rec.attrs || '', def: null, ns: null, named: [] };
      bySpec.set(sk, b);
    }
    if (rec.kind === 'default') b.def = rec;
    else if (rec.kind === 'ns') b.ns = rec;
    else b.named.push(rec);
  }
  for (const sk of Array.from(bySpec.keys()).sort()) {
    const b = bySpec.get(sk)!;
    const attrSuffix = b.attrs || '';
    if (b.def) {
      imports.push(`import ${b.def.isType ? 'type ' : ''}${b.def.globalLocal} from ${JSON.stringify(b.spec)}${attrSuffix};`);
    }
    if (b.ns) {
      imports.push(`import ${b.ns.isType ? 'type ' : ''}* as ${b.ns.globalLocal} from ${JSON.stringify(b.spec)}${attrSuffix};`);
    }
    if (b.named.length > 0) {
      const allType = b.named.every(it => it.isType);
      const rendered = b.named.map(it => {
        const prefix = !allType && it.isType ? 'type ' : '';
        return it.imported === it.globalLocal ? `${prefix}${renderModuleName(it.imported)}` : `${prefix}${renderModuleName(it.imported)} as ${it.globalLocal}`;
      });
      imports.push(`import ${allType ? 'type ' : ''}{ ${rendered.join(', ')} } from ${JSON.stringify(b.spec)}${attrSuffix};`);
    }
  }
  const code = imports.concat(chunks).join('\n') + '\n';
  // Synthetic namespace members can be emitted outside the declaration pass.
  if (code.includes('import') && code.includes('(')) {
    scanModuleSpecifiers(code, ({ spec }) => {
      if (!isRelativeSpec(spec)) return;
      if (externalQueries.has(spec)) return;
      diagnostics.push({ file: entry, code: 'UNSUPPORTED_IMPORT_TYPE', severity: 'error', message: `Bundled declaration still references internal module "${spec}"`, start: 0, end: 0 });
    });
  }
  return { code: diagnostics.length ? null : code, diagnostics };
}

function normalizeFileMap(rawFiles: FileMap | undefined): FileMap {
  if (!rawFiles) return null;
  const out: Record<string, string | Uint8Array> = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    out[normalizeVirtualPath(k)] = v;
  }
  return out;
}

module.exports = {
  isDtsWhitespace,
  readQuotedString,
  unescapeQuotedString,
  symbolGraphVersion: 3,
  assembleBundle,
  discoverGraph,
  extractRelativeSpecifiers,
  normalizeVirtualPath,
  normalizeFileMap,
  isRelativeSpec,
  DTS_FILE_RE,
};
