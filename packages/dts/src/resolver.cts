'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
import type { ResolvedTsconfig } from './tsconfig.cjs';

const { isDtsWhitespace, readQuotedString, unescapeQuotedString } = require('./assemble-core.cjs') as {
  isDtsWhitespace(c: string): boolean;
  readQuotedString(text: string, pos: number): { raw: string; end: number } | null;
  unescapeQuotedString(raw: string): string;
};

const EXTENSION_GROUPS = [['.ts', '.tsx', '.d.ts'], ['.mts', '.cts', '.d.mts', '.d.cts']];
const NON_TS_ASSET_RE = /\.(?:json|css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|wasm|txt|md)$/i;

export type ExternalOption =
  | string
  | RegExp
  | Array<string | RegExp>
  | ((specifier: string) => boolean);

export interface ResolveSpecResult {
  path: string | null;
  external: boolean;
}

export interface FastModuleResolverOptions {
  fileMap?: Record<string, string | Uint8Array> | null;
  tsconfig?: ResolvedTsconfig | null;
  external?: ExternalOption;
}

interface DirEntries {
  files: Set<string>;
  dirs: Set<string>;
}

function isTsOrDtsFile(p: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/i.test(p);
}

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

function compileExternalMatcher(external: ExternalOption | undefined): (spec: string) => boolean {
  if (!external) return () => false;
  if (typeof external === 'function') return external;
  const list = Array.isArray(external) ? external : [external];
  const strings = new Set<string>();
  const prefixes: string[] = [];
  const regexes: RegExp[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      strings.add(item);
      prefixes.push(item.endsWith('/') ? item : `${item}/`);
    } else if (item instanceof RegExp) {
      regexes.push(item.global || item.sticky ? new RegExp(item) : item);
    }
  }
  return (spec: string): boolean => {
    if (strings.has(spec)) return true;
    for (let i = 0; i < prefixes.length; i++) {
      if (spec.startsWith(prefixes[i])) return true;
    }
    for (let i = 0; i < regexes.length; i++) {
      if (regexes[i].global || regexes[i].sticky) regexes[i].lastIndex = 0;
      if (regexes[i].test(spec)) return true;
    }
    return false;
  };
}

/**
 * Directory-cached filesystem file existence & resolution cache.
 * Reduces up to 14 stat syscalls per import to 1 readdir per directory + O(1) Set lookups.
 */
class FastModuleResolver {
  fileMap: Record<string, string | Uint8Array> | null;
  tsconfig: ResolvedTsconfig | null;
  isExternal: (spec: string) => boolean;
  dirCache: Map<string, DirEntries | null>;
  fileKindCache: Map<string, boolean>;
  resolveCache: Map<string, ResolveSpecResult>;

  constructor(options: FastModuleResolverOptions = {}) {
    this.fileMap = options.fileMap || null;
    this.tsconfig = options.tsconfig || null;
    this.isExternal = compileExternalMatcher(options.external);
    // Map<absDir, DirEntries | null> (null = unreadable / nonexistent)
    this.dirCache = new Map();
    // Map<absPath, boolean> for symlink/directory disambiguation when needed
    this.fileKindCache = new Map();
    // Map<`${fromFile}\0${spec}`, { path: string | null, external: boolean }>
    this.resolveCache = new Map();
  }

  getDirEntries(dirPath: string): DirEntries | null {
    let entries = this.dirCache.get(dirPath);
    if (entries !== undefined) return entries;
    try {
      const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      const fileSet = new Set<string>();
      const dirSet = new Set<string>();
      for (let i = 0; i < dirents.length; i++) {
        const d = dirents[i];
        if (d.isFile()) fileSet.add(d.name);
        else if (d.isDirectory()) dirSet.add(d.name);
        else if (d.isSymbolicLink()) {
          // Lazily resolve symlink kind only when hit.
          fileSet.add(d.name);
          dirSet.add(d.name);
        }
      }
      entries = { files: fileSet, dirs: dirSet };
    } catch {
      entries = null;
    }
    this.dirCache.set(dirPath, entries);
    return entries;
  }

  diskFileExists(candidatePath: string): boolean {
    const dir = path.dirname(candidatePath);
    const base = path.basename(candidatePath);
    const entries = this.getDirEntries(dir);
    if (!entries || !entries.files.has(base)) return false;
    // If name is in both files and dirs (symlink), verify isFile() once.
    if (entries.dirs.has(base)) {
      let isFile = this.fileKindCache.get(candidatePath);
      if (isFile === undefined) {
        try {
          isFile = fs.statSync(candidatePath).isFile();
        } catch {
          isFile = false;
        }
        this.fileKindCache.set(candidatePath, isFile);
      }
      return isFile;
    }
    return true;
  }

  probeCandidates(basePath: string, relativeSpec?: string): string | null {
    const directoryOnly = relativeSpec && /(?:^|\/)\.{1,2}$|\/$/.test(relativeSpec);
    if (directoryOnly) basePath = path.join(basePath, 'index');
    if (NON_TS_ASSET_RE.test(basePath)) return null;
    const candidates: string[] = [];
    if (relativeSpec && /\.d\.[mc]?ts$/i.test(basePath)) {
      candidates.push(basePath.replace(/\.d\.([mc]?ts)$/i, '.$1'));
      if (/\.d\.ts$/i.test(basePath)) candidates.push(basePath.slice(0, -5) + '.tsx');
    } else if (/\.mjs$/i.test(basePath)) {
      candidates.push(basePath.replace(/\.mjs$/i, '.mts'), basePath.replace(/\.mjs$/i, '.d.mts'));
    } else if (/\.cjs$/i.test(basePath)) {
      candidates.push(basePath.replace(/\.cjs$/i, '.cts'), basePath.replace(/\.cjs$/i, '.d.cts'));
    } else if (/\.jsx$/i.test(basePath)) {
      candidates.push(basePath.replace(/\.jsx$/i, '.tsx'), basePath.replace(/\.jsx$/i, '.ts'), basePath.replace(/\.jsx$/i, '.d.ts'));
    } else if (/\.js$/i.test(basePath)) {
      candidates.push(
        basePath.replace(/\.js$/i, '.ts'),
        basePath.replace(/\.js$/i, '.tsx'),
        basePath.replace(/\.js$/i, '.d.ts'),
      );
    }
    if (isTsOrDtsFile(basePath)) {
      candidates.push(basePath);
    }
    const exists = (candidate: string): boolean => this.fileMap
      ? Object.prototype.hasOwnProperty.call(this.fileMap, normalizeVirtualPath(candidate))
      : this.diskFileExists(candidate);
    const resolved = (candidate: string): string => this.fileMap ? normalizeVirtualPath(candidate) : toPosix(candidate);
    for (const candidate of candidates) if (exists(candidate)) return resolved(candidate);
    const hasDirectory = this.fileMap || this.getDirEntries(path.dirname(basePath))?.dirs.has(path.basename(basePath));
    for (const extensions of EXTENSION_GROUPS) {
      for (const ext of extensions) {
        const candidate = basePath + ext;
        if (exists(candidate)) return resolved(candidate);
      }
      if (!directoryOnly && hasDirectory) {
        for (const ext of extensions) {
          const candidate = path.join(basePath, 'index' + ext);
          if (exists(candidate)) return resolved(candidate);
        }
      }
    }
    return null;
  }

  resolveTsconfigPaths(spec: string): string | null {
    const tc = this.tsconfig;
    if (!tc) return null;

    const matchers = tc.pathMatchers || [];
    for (let i = 0; i < matchers.length; i++) {
      const m = matchers[i];
      let matchedWildcard = '';
      if (!m.hasWildcard) {
        if (spec !== m.prefix) continue;
      } else {
        if (!spec.startsWith(m.prefix) || !spec.endsWith(m.suffix)) continue;
        if (spec.length < m.prefix.length + m.suffix.length) continue;
        matchedWildcard = spec.slice(m.prefix.length, spec.length - m.suffix.length);
      }
      // TypeScript selects the single most-specific matching pattern and does not fall back to broader patterns.
      for (let j = 0; j < m.targets.length; j++) {
        const t = m.targets[j];
        const relTarget = t.hasWildcard
          ? `${t.prefix}${matchedWildcard}${t.suffix}`
          : t.prefix;
        const absTarget = path.resolve(t.baseDir, relTarget);
        const found = this.probeCandidates(absTarget);
        if (found) return found;
      }
      return null;
    }

    if (tc.baseUrl) {
      const absTarget = path.resolve(tc.baseUrl, spec);
      const found = this.probeCandidates(absTarget);
      if (found) return found;
    }
    return null;
  }

  /**
   * Resolves a module specifier from `fromFile`.
   * Returns `{ path: string | null, external: boolean }`.
   */
  resolve(fromFile: string, spec: string): ResolveSpecResult {
    const key = `${fromFile}\0${spec}`;
    const cached = this.resolveCache.get(key);
    if (cached !== undefined) return cached;

    let result: ResolveSpecResult;
    if (this.isExternal(spec) || NON_TS_ASSET_RE.test(spec)) {
      result = { path: null, external: true };
    } else if (isRelativeSpec(spec)) {
      if (this.fileMap) {
        const fromDir = path.posix.dirname(fromFile);
        const joined = normalizeVirtualPath(path.posix.join(fromDir, spec));
        result = { path: this.probeCandidates(joined, spec), external: false };
      } else {
        const fromDir = path.dirname(fromFile);
        const joined = path.resolve(fromDir, spec);
        result = { path: this.probeCandidates(joined, spec), external: false };
      }
    } else {
      const viaTsconfig = this.resolveTsconfigPaths(spec);
      if (viaTsconfig) {
        result = { path: viaTsconfig, external: false };
      } else {
        result = { path: null, external: true };
      }
    }

    this.resolveCache.set(key, result);
    return result;
  }
}

export type FastModuleResolverInstance = FastModuleResolver;

/**
 * Fast syntactic extractor for all module specifiers (relative + bare/alias)
 * in `import ... from "..."`, `export ... from "..."`, and `import("...")`.
 */
function extractModuleSpecifiers(sourceText: string): string[] {
  const specs: string[] = [];
  const len = sourceText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  // Tracks braceDepth levels where a template literal `${ ... }` expression was opened.
  const templateBraceStack: number[] = [];

  const isIdStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isIdPart = (c: number): boolean => isIdStart(c) || (c >= 48 && c <= 57);

  const skipWs = (pos: number): number => {
    while (pos < len) {
      const c = sourceText[pos];
      if (isDtsWhitespace(c)) { pos++; continue; }
      if (c === '/' && sourceText[pos + 1] === '/') {
        pos += 2;
        while (pos < len && sourceText[pos] !== '\n' && sourceText[pos] !== '\r' && sourceText[pos] !== '\u2028' && sourceText[pos] !== '\u2029') pos++;
        continue;
      }
      if (c === '/' && sourceText[pos + 1] === '*') {
        const end = sourceText.indexOf('*/', pos + 2);
        pos = end < 0 ? len : end + 2;
        continue;
      }
      break;
    }
    return pos;
  };

  const readStr = (pos: number) => readQuotedString(sourceText, pos);

  let prevNonWs = '';

  const canStartRegex = (ch: string): boolean => (
    ch === '' || ch === '(' || ch === '[' || ch === '{' || ch === ',' || ch === ';'
    || ch === ':' || ch === '=' || ch === '!' || ch === '&' || ch === '|' || ch === '?'
    || ch === '+' || ch === '-' || ch === '*' || ch === '%' || ch === '^' || ch === '~'
    || ch === '<' || ch === '>' || ch === '\n'
  );

  while (i < len) {
    const c = sourceText[i];
    if (isDtsWhitespace(c)) {
      if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') prevNonWs = '\n';
      i++;
      continue;
    }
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
    if (c === '/' && canStartRegex(prevNonWs)) {
      // Skip regex literal so braces/quotes inside regex do not corrupt depth tracking.
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && sourceText[j] !== '\n' && sourceText[j] !== '\r' && sourceText[j] !== '\u2028' && sourceText[j] !== '\u2029') {
        const rc = sourceText[j];
        if (rc === '\\') { j += 2; continue; }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < len && isIdStart(sourceText.charCodeAt(j))) j++;
        i = j;
        prevNonWs = 'r';
        continue;
      }
    }
    if (c === '"' || c === "'") {
      const s = readStr(i);
      i = s ? s.end : i + 1;
      prevNonWs = '"';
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
          prevNonWs = '{';
          hitExpr = true;
          break;
        }
        i++;
      }
      if (!hitExpr && i < len && sourceText[i] === '`') {
        i++;
        prevNonWs = '`';
      }
      continue;
    }
    if (c === '{') { braceDepth++; prevNonWs = '{'; i++; continue; }
    if (c === '}') {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        if (braceDepth > 0) braceDepth--;
        // Resume scanning the enclosing template literal.
        i++;
        let hitExpr = false;
        while (i < len && sourceText[i] !== '`') {
          if (sourceText[i] === '\\') { i += 2; continue; }
          if (sourceText[i] === '$' && sourceText[i + 1] === '{') {
            i += 2;
            braceDepth++;
            templateBraceStack.push(braceDepth);
            prevNonWs = '{';
            hitExpr = true;
            break;
          }
          i++;
        }
        if (!hitExpr && i < len && sourceText[i] === '`') {
          i++;
          prevNonWs = '`';
        }
        continue;
      }
      if (braceDepth > 0) braceDepth--;
      prevNonWs = '}';
      i++;
      continue;
    }
    if (c === '(') { parenDepth++; prevNonWs = '('; i++; continue; }
    if (c === ')') { if (parenDepth > 0) parenDepth--; prevNonWs = ')'; i++; continue; }
    if (c === '[') { bracketDepth++; prevNonWs = '['; i++; continue; }
    if (c === ']') { if (bracketDepth > 0) bracketDepth--; prevNonWs = ']'; i++; continue; }

    const cc = sourceText.charCodeAt(i);
    if (isIdStart(cc)) {
      const isMemberAccess = prevNonWs === '.';
      const start = i;
      i++;
      while (i < len && isIdPart(sourceText.charCodeAt(i))) i++;
      const word = sourceText.slice(start, i);
      prevNonWs = word === 'return' || word === 'case' || word === 'throw' || word === 'typeof' || word === 'in' || word === 'of'
        ? '='
        : 'a';

      if (isMemberAccess) continue;

      if (word === 'import') {
        const next = skipWs(i);
        if (sourceText[next] === '(') {
          const argPos = skipWs(next + 1);
          const s = readStr(argPos);
          if (s) {
            const delimiter = sourceText[skipWs(s.end)];
            if (delimiter === ')' || delimiter === ',') specs.push(unescapeQuotedString(s.raw));
          }
          // Let the main scanner track parentheses and nested expressions.
          continue;
        }
        if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          const s = readStr(next);
          if (s) {
            specs.push(unescapeQuotedString(s.raw));
            i = s.end;
            continue;
          }
        }
      }

      if ((word === 'import' || word === 'export') && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // Only scan for `from "..."` when the syntax after `export`/`import` can actually be a module specifier clause.
        // This guarantees O(N) linear scanning and avoids skipping past `export type X = import("./dep").T`.
        let canHaveFrom = true;
        if (word === 'export') {
          let p = skipWs(i);
          if (sourceText[p] !== '{' && sourceText[p] !== '*') {
            if (isIdStart(sourceText.charCodeAt(p))) {
              const kwStart = p;
              while (p < len && isIdPart(sourceText.charCodeAt(p))) p++;
              const kw = sourceText.slice(kwStart, p);
              if (kw === 'type') {
                const afterType = skipWs(p);
                canHaveFrom = sourceText[afterType] === '{' || sourceText[afterType] === '*';
              } else {
                canHaveFrom = false;
              }
            } else {
              canHaveFrom = false;
            }
          }
        }
        if (!canHaveFrom) continue;

        let scan = i;
        let innerBrace = 0;
        let sawExportClauseClose = false;
        while (scan < len) {
          const ch = sourceText[scan];
          if (ch === '/' && sourceText[scan + 1] === '/') {
            scan += 2;
            while (scan < len && sourceText[scan] !== '\n' && sourceText[scan] !== '\r' && sourceText[scan] !== '\u2028' && sourceText[scan] !== '\u2029') scan++;
            continue;
          }
          if (ch === '/' && sourceText[scan + 1] === '*') {
            const end = sourceText.indexOf('*/', scan + 2);
            scan = end < 0 ? len : end + 2;
            continue;
          }
          if (ch === '"' || ch === "'") {
            const s = readStr(scan);
            scan = s ? s.end : scan + 1;
            continue;
          }
          if (ch === '{') { innerBrace++; scan++; continue; }
          if (ch === '}') {
            if (innerBrace > 0) innerBrace--;
            scan++;
            if (innerBrace === 0) {
              // Immediately after closing `{ ... }`, a module clause MUST have `from "..."` next;
              // otherwise it is a local `export { A }` without semicolon. Stop immediately (O(N)).
              const afterClose = skipWs(scan);
              if (
                sourceText.startsWith('from', afterClose)
                && (afterClose + 4 >= len || !isIdPart(sourceText.charCodeAt(afterClose + 4)))
              ) {
                const afterFrom = skipWs(afterClose + 4);
                const s = readStr(afterFrom);
                if (s) {
                  specs.push(unescapeQuotedString(s.raw));
                  i = s.end;
                }
              }
              sawExportClauseClose = true;
              break;
            }
            continue;
          }
          if (ch === ';' && innerBrace === 0) break;
          if (innerBrace === 0 && ch === 'f' && sourceText.startsWith('from', scan)) {
            const prevOk = scan === 0 || !isIdPart(sourceText.charCodeAt(scan - 1));
            const nextOk = scan + 4 >= len || !isIdPart(sourceText.charCodeAt(scan + 4));
            if (prevOk && nextOk) {
              const afterFrom = skipWs(scan + 4);
              const s = readStr(afterFrom);
              if (s) {
                specs.push(unescapeQuotedString(s.raw));
                i = s.end;
              }
              break;
            }
          }
          scan++;
        }
        if (sawExportClauseClose) continue;
      }
      continue;
    }

    prevNonWs = c;
    i++;
  }
  return specs;
}

module.exports = {
  FastModuleResolver,
  extractModuleSpecifiers,
  compileExternalMatcher,
  isRelativeSpec,
  normalizeVirtualPath,
  toPosix,
};
