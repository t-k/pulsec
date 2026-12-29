'use strict';

import type * as AnalyzerTypes from '../index.js';
const { packageTsconfigCandidates, splitPackageSpecifier } = require('./tsconfig-extends.cjs') as import('./tsconfig-extends.cjs').ConfigHelpers;
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { builtinModules, createRequire } = require('node:module') as typeof import('node:module');

const BUILTIN_SET = new Set<string>(builtinModules);
const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.d.mts', '.d.cts', '.json'];
const RUNTIME_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

// `./b.js` names the TypeScript source or the JavaScript that runs. A handwritten `.d.ts` beside that file does
// not replace it, so a declaration is the answer only when there is no implementation.
const TS_EXT_REMAP = new Map<string, string[]>([
  ['.js', ['.ts', '.tsx', '.js', '.d.ts']],
  ['.jsx', ['.tsx', '.ts', '.jsx', '.js', '.d.ts']],
  ['.mjs', ['.mts', '.mjs', '.d.mts']],
  ['.cjs', ['.cts', '.cjs', '.d.cts']],
]);

// A declaration file imports types only, so the declaration beside an implementation comes first there.
const DECLARATION_TS_EXT_REMAP = new Map<string, string[]>([
  ['.js', ['.ts', '.tsx', '.d.ts', '.js']],
  ['.jsx', ['.tsx', '.ts', '.d.ts', '.jsx', '.js']],
  ['.mjs', ['.mts', '.d.mts', '.mjs']],
  ['.cjs', ['.cts', '.d.cts', '.cjs']],
]);

const RUNTIME_TS_EXT_REMAP = new Map<string, string[]>([
  ['.js', ['.ts', '.tsx', '.js']],
  ['.jsx', ['.tsx', '.ts', '.jsx', '.js']],
  ['.mjs', ['.mts', '.mjs']],
  ['.cjs', ['.cts', '.cjs']],
]);

interface CompiledGlob {
  regex: RegExp;
  matchBasename: boolean;
}

interface DirEntries {
  files: Set<string>;
  dirs: Set<string>;
}

interface TsconfigPathTarget {
  pattern: string;
  baseDir: string;
}

type CompiledPathEntry =
  | { wildcard: true; prefix: string; suffix: string; targets: TsconfigPathTarget[] }
  | { wildcard: false; exact: string; targets: TsconfigPathTarget[] };

interface PackageJsonData {
  sideEffects?: boolean | string[];
  imports?: unknown;
  exports?: unknown;
  main?: string;
  module?: string;
}

interface ResolverOptionsExt extends AnalyzerTypes.ResolverOptions {
  requireConditions?: string[];
}

function isDeclarationFile(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts');
}

function compileGlobRegex(pattern: string): CompiledGlob {
  const raw = toPosix(pattern);
  // Webpack/Rollup convention: only patterns without any '/' (before stripping leading './') match basename anywhere.
  const matchBasename = !raw.includes('/');
  const norm = raw.startsWith('./') ? raw.slice(2) : raw;
  // Unsupported extglob patterns conservatively match (sideEffects = true).
  if (/[!@+?]\(/.test(norm)) {
    return { regex: /.*/, matchBasename: false };
  }
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (ch === '[') {
      const close = norm.indexOf(']', i + 1);
      if (close > i + 1) {
        let cls = norm.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += '[' + cls + ']';
        i = close + 1;
      } else {
        re += '\\[';
        i++;
      }
    } else if (ch === '{') {
      const close = norm.indexOf('}', i + 1);
      if (close > i + 1) {
        const alts = norm.slice(i + 1, close).split(',').map((s) => s.replace(/[\\^$.|+()[\]{}*?]/g, '\\$&'));
        re += '(?:' + alts.join('|') + ')';
        i = close + 1;
      } else {
        re += '\\{';
        i++;
      }
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return { regex: new RegExp(re), matchBasename };
}

function matchSideEffectsPattern(relPath: string, compiled: CompiledGlob): boolean {
  const target = compiled.matchBasename ? path.posix.basename(relPath) : relPath;
  return compiled.regex.test(target);
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeVirtualPath(p: string): string {
  const posix = toPosix(p);
  const norm = path.posix.normalize(posix);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

function isRelativeSpec(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
}

/** `.`, `..`, `./`, `../lib/`, `./a/..`: the specifier names a directory, so a file of the same name is no answer. */
function isDirectorySpec(spec: string): boolean {
  return /(?:^|\/)\.{0,2}$/.test(spec);
}

function isBuiltinSpec(spec: string): boolean {
  if (spec.startsWith('node:')) return true;
  return BUILTIN_SET.has(spec);
}

/**
 * Minimal JSONC parser (strips //, /* *\/ comments and trailing commas) for tsconfig.json.
 */
function parseJsonc(text: string): unknown {
  let out = '';
  let pendingComma = -1; // position in `out` of a comma that nothing but whitespace has followed so far
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      pendingComma = -1;
      out += ch;
      i++;
      while (i < n) {
        const c = text[i];
        out += c;
        i++;
        if (c === '\\' && i < n) {
          out += text[i];
          i++;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '/') {
      i += 2;
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === ',') {
      pendingComma = out.length;
    } else if (ch === '}' || ch === ']') {
      if (pendingComma >= 0) out = out.slice(0, pendingComma) + out.slice(pendingComma + 1);
      pendingComma = -1;
    } else if (!/\s/.test(ch)) {
      pendingComma = -1;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out);
}

function virtualKey(file: string, keys: object, entries?: readonly string[]): string {
  const key = normalizeVirtualPath(file);
  const has = (name: string) => keys instanceof Set ? keys.has(name) : Object.hasOwn(keys, name);
  if (has(key)) return key;
  const driveLess = key.replace(/^[A-Za-z]:(?=\/)/, '');
  if (driveLess !== key && (has(driveLess) || entries?.includes(driveLess))) return driveLess;
  const alternate = normalizeVirtualPath(path.isAbsolute(key) ? path.relative(process.cwd(), key) || '.' : path.resolve(key));
  // A deleted entry retains its original spelling until it is restored.
  return has(alternate) || entries?.includes(alternate) ? alternate : key;
}

// Config chains can mix virtual files with files on disk.
function configHost(files?: Record<string, string | Uint8Array> | null) {
  function lookup(file: string) {
    if (!files) return undefined;
    const key = virtualKey(file, files);
    return Object.hasOwn(files, key) ? files[key] : undefined;
  }
  return {
    exists: (file: string) => lookup(file) !== undefined || fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
    read(file: string) {
      const value = lookup(file);
      return value === undefined ? fs.readFileSync(file, 'utf8') : Buffer.from(value).toString('utf8');
    },
  };
}

type ConfigHost = ReturnType<typeof configHost>;

/** The file that `extends` names: a path, or a configuration inside a package. */
function resolveExtends(configPath: string, spec: string, configFiles: Set<string>, host: ConfigHost): string {
  function exists(file: string) {
    configFiles.add(toPosix(file));
    return host.exists(file);
  }
  if (isRelativeSpec(spec) || path.isAbsolute(spec)) {
    const base = path.resolve(path.dirname(configPath), spec);
    if (exists(base)) return base;
    if (exists(base + '.json')) return base + '.json';
  } else {
    const parsed = splitPackageSpecifier(spec);
    if (parsed) {
      for (const dir of createRequire(configPath).resolve.paths(spec) ?? []) {
        const root = path.join(dir, parsed.name);
        const manifest = path.join(root, 'package.json');
        const present = exists(manifest);
        const pkg = present ? JSON.parse(host.read(manifest)) : {};
        const file = packageTsconfigCandidates(root, pkg, parsed.subpath).find(exists);
        if (file) return file;
        if (present) break;
      }
    }
  }
  throw new Error(`Cannot find the tsconfig that ${configPath} extends: ${spec}`);
}

interface TsconfigRefInfo extends AnalyzerTypes.TsconfigInfo {
  files?: string[] | null;
  include?: string[] | null;
  exclude?: string[] | null;
  failed?: boolean;
}

interface TsconfigWithRefs extends TsconfigRefInfo {
  references?: TsconfigRefInfo[];
}

interface CompiledRefProject {
  configDir: string;
  baseUrl: string | null;
  compiledPaths: CompiledPathEntry[];
  files: Set<string> | null;
  include: RegExp[] | null;
  exclude: RegExp[] | null;
  explicitScope: boolean;
}

function isFileUnderDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, filePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function toMatchPath(p: string): string {
  const norm = toPosixPath(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isNodeModulesFile(filePath: string, rootDir?: string): boolean {
  const rel = rootDir ? path.relative(rootDir, filePath) : filePath;
  const norm = toPosixPath(rel);
  return norm === 'node_modules' || norm.startsWith('node_modules/') || norm.includes('/node_modules/') || norm.endsWith('/node_modules');
}

function hasLeadingDotSegment(relPath: string): boolean {
  const norm = toPosixPath(relPath);
  const slash = norm.indexOf('/');
  const first = slash >= 0 ? norm.slice(0, slash) : norm;
  return first.length > 0 && first[0] === '.' && first !== '.' && first !== '..';
}

function compileTsconfigGlob(rawResolvedPattern: string, isExclude = false): RegExp {
  let pat = toPosixPath(rawResolvedPattern).replace(/\/+$/, '');
  const lastSeg = pat.slice(pat.lastIndexOf('/') + 1);
  // TypeScript treats a directory-like include/exclude entry without wildcards or a file extension as matching everything under it.
  if (lastSeg && !lastSeg.includes('*') && !lastSeg.includes('?') && !lastSeg.includes('.')) {
    pat = `${pat}/**`;
  }
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    const atSegStart = i === 0 || pat[i - 1] === '/';
    if (ch === '*' && pat[i + 1] === '*') {
      if (pat[i + 2] === '/') {
        // In `include`, TypeScript `**/` skips dot-prefixed directories unless explicitly named; in `exclude`, it matches them too.
        re += isExclude ? '(?:.*/)?' : '(?:[^/.][^/]*/)*';
        i += 2;
      } else {
        re += isExclude ? '.*' : '(?:[^/.][^/]*(?:/[^/.][^/]*)*)?';
        i += 1;
      }
    } else if (ch === '*') {
      re += !isExclude && atSegStart ? '(?:[^/.][^/]*)?' : '[^/]*';
    } else if (ch === '?') {
      re += !isExclude && atSegStart ? '[^/.]' : '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  // In tsconfig `exclude`, matching a directory prefix excludes everything beneath it.
  re += isExclude ? '(?:/.*)?$' : '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function matchesRefProject(absFile: string, proj: CompiledRefProject, rootDir?: string): boolean {
  if (isNodeModulesFile(absFile, rootDir)) return false;
  const norm = toPosixPath(absFile);
  if (proj.files && proj.files.has(toMatchPath(absFile))) return true;
  if (proj.include) {
    if (!proj.include.some((re) => re.test(norm))) return false;
    if (proj.exclude && proj.exclude.some((re) => re.test(norm))) return false;
    return true;
  }
  if (proj.files) return false;
  if (!isFileUnderDir(absFile, proj.configDir)) return false;
  if (proj.exclude && proj.exclude.some((re) => re.test(norm))) return false;
  return true;
}

function compilePathsForTsconfig(tsconfig: AnalyzerTypes.TsconfigInfo | null): CompiledPathEntry[] {
  if (!tsconfig || !tsconfig.paths) return [];
  const entries: CompiledPathEntry[] = [];
  for (const [pattern, rawTargets] of Object.entries(tsconfig.paths)) {
    const targets: TsconfigPathTarget[] = rawTargets.map((t) =>
      typeof t === 'string'
        ? { pattern: t, baseDir: tsconfig.baseUrl || tsconfig.configDir || process.cwd() }
        : t
    );
    const star = pattern.indexOf('*');
    if (star >= 0) {
      entries.push({
        prefix: pattern.slice(0, star),
        suffix: pattern.slice(star + 1),
        wildcard: true,
        targets,
      });
    } else {
      entries.push({
        exact: pattern,
        wildcard: false,
        targets,
      });
    }
  }
  entries.sort((a, b) => {
    if (!a.wildcard && b.wildcard) return -1;
    if (a.wildcard && !b.wildcard) return 1;
    if (!a.wildcard && !b.wildcard) return b.exact.length - a.exact.length;
    if (a.wildcard && b.wildcard) return b.prefix.length - a.prefix.length;
    return 0;
  });
  return entries;
}

/**
 * Reads `baseUrl` and `paths` of a tsconfig, its parents and referenced projects. Throws when the root or an
 * `extends` target cannot be read or parsed: without its aliases the graph would silently lack edges.
 */
function loadTsconfig(tsconfigPath: string): TsconfigWithRefs {
  return readProjectConfig(tsconfigPath, new Set());
}

function readProjectConfig(tsconfigPath: string, configFiles: Set<string>, host = configHost()): TsconfigWithRefs {
  const abs = path.resolve(tsconfigPath);
  const memo = new Map<string, TsconfigWithRefs>();
  const collectedRefs = new Map<string, TsconfigRefInfo>();
  const visitingRefs = new Set<string>([abs]);
  const root = loadTsconfigChain(abs, path.dirname(abs), new Set(), visitingRefs, memo, collectedRefs, configFiles, host, true, true);
  const references = [...collectedRefs.values()];
  return references.length > 0 ? { ...root, references } : root;
}

function loadTsconfigChain(
  abs: string,
  rootDir: string,
  extendsVisiting: Set<string>,
  visitingRefs: Set<string>,
  memo: Map<string, TsconfigWithRefs>,
  collectedRefs: Map<string, TsconfigRefInfo>,
  configFiles: Set<string>,
  host: ConfigHost,
  strict: boolean,
  collectReferences: boolean,
): TsconfigWithRefs {
  const configDir = path.dirname(abs);
  configFiles.add(toPosix(abs));
  const memoKey = `${abs}\0${rootDir}\0${strict ? '1' : '0'}\0${collectReferences ? '1' : '0'}`;
  const cached = memo.get(memoKey);
  if (cached) return cached;
  if (extendsVisiting.has(abs)) return { baseUrl: null, paths: null, configDir };
  extendsVisiting.add(abs);
  let raw: {
    references?: unknown;
    extends?: unknown;
    files?: unknown;
    include?: unknown;
    exclude?: unknown;
    compilerOptions?: { baseUrl?: unknown; paths?: unknown };
  };
  try {
    const parsed = parseJsonc(host.read(abs));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    raw = parsed as typeof raw;
  } catch (err: unknown) {
    extendsVisiting.delete(abs);
    if (!strict) {
      if (host.exists(abs)) {
        console.warn(`[@pulsec/analyzer] Ignoring unreadable referenced tsconfig ${abs}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { baseUrl: null, paths: null, configDir, failed: true };
    }
    throw new Error(`Cannot read tsconfig ${abs}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  // `${configDir}` stands for the directory of the configuration that was asked for, not of the one it is written in.
  const expand = (value: string): string => value.startsWith('${configDir}') ? rootDir + value.slice('${configDir}'.length) : value;
  let baseUrl: string | null = null;
  let paths: AnalyzerTypes.TsconfigInfo['paths'] = null;
  let files: string[] | null | undefined = undefined;
  let include: string[] | null | undefined = undefined;
  let exclude: string[] | null | undefined = undefined;
  let extendsFailed = false;
  const parents = Array.isArray(raw.extends) ? raw.extends : [raw.extends];
  for (const parent of parents) {
    if (typeof parent !== 'string') continue;
    let parentPath: string;
    try {
      parentPath = resolveExtends(abs, parent, configFiles, host);
    } catch (err: unknown) {
      if (!strict) {
        console.warn(`[@pulsec/analyzer] Ignoring unresolved extends "${parent}" in referenced tsconfig ${abs}: ${err instanceof Error ? err.message : String(err)}`);
        extendsFailed = true;
        continue;
      }
      throw err;
    }
    // TypeScript does not inherit `references` through `extends`.
    const base = loadTsconfigChain(parentPath, rootDir, extendsVisiting, visitingRefs, memo, collectedRefs, configFiles, host, strict, false);
    if (base.failed) extendsFailed = true;
    baseUrl = base.baseUrl ?? baseUrl;
    paths = base.paths ?? paths;
    if (base.files !== undefined) files = base.files;
    if (base.include !== undefined) include = base.include;
    if (base.exclude !== undefined) exclude = base.exclude;
  }
  const co = raw.compilerOptions || {};
  if (typeof co.baseUrl === 'string') baseUrl = path.resolve(configDir, expand(co.baseUrl));
  if (co.paths && typeof co.paths === 'object') {
    // `paths` replaces the inherited map as a whole, like every other compiler option.
    paths = {};
    for (const [pattern, targets] of Object.entries(co.paths as Record<string, unknown>)) {
      if (Array.isArray(targets)) {
        paths[pattern] = targets.map((t) => ({ pattern: expand(String(t)), baseDir: configDir }));
      }
    }
  }
  // Only roots and referenced projects have a final baseUrl. Keep memoized parents unchanged.
  if (collectReferences && paths && baseUrl !== null) {
    const baseDir = baseUrl;
    paths = Object.fromEntries(Object.entries(paths).map(([key, targets]) => [
      key, targets.map(target => ({ pattern: typeof target === 'string' ? target : target.pattern, baseDir })),
    ]));
  }
  if (Array.isArray(raw.files)) {
    files = raw.files
      .filter((f): f is string => typeof f === 'string')
      .map((f) => path.resolve(configDir, expand(f)));
  }
  if (Array.isArray(raw.include)) {
    include = raw.include
      .filter((p): p is string => typeof p === 'string')
      .map((p) => path.resolve(configDir, expand(p)));
  }
  if (Array.isArray(raw.exclude)) {
    exclude = raw.exclude
      .filter((p): p is string => typeof p === 'string')
      .map((p) => path.resolve(configDir, expand(p)));
  }
  const failed = extendsFailed && baseUrl === null && paths === null && files === undefined && include === undefined && exclude === undefined;
  const ownInfo: TsconfigWithRefs = { baseUrl, paths, configDir, files, include, exclude, failed };
  memo.set(memoKey, ownInfo);
  extendsVisiting.delete(abs);
  if (collectReferences && Array.isArray(raw.references)) {
    for (const ref of raw.references) {
      if (typeof ref?.path !== 'string') continue;
      const target = path.resolve(configDir, ref.path);
      // Track both probes so creating a missing file or directory reloads the solution.
      configFiles.add(toPosix(target));
      const file = host.exists(target) ? target : path.join(target, 'tsconfig.json');
      configFiles.add(toPosix(file));
      if (file !== target && !host.exists(file)) continue;
      if (collectedRefs.has(file) || visitingRefs.has(file)) continue;
      visitingRefs.add(file);
      // Use a fresh `extendsVisiting` set so a referenced child extending the root tsconfig still inherits its `${configDir}` paths.
      const child = loadTsconfigChain(file, path.dirname(file), new Set(), visitingRefs, memo, collectedRefs, configFiles, host, false, true);
      visitingRefs.delete(file);
      if (!child.failed) {
        collectedRefs.set(file, {
          baseUrl: child.baseUrl,
          paths: child.paths,
          configDir: child.configDir,
          files: child.files,
          include: child.include,
          exclude: child.exclude,
        });
      }
    }
  }
  return ownInfo;
}

function compileExternalMatcher(external?: AnalyzerTypes.ExternalMatcher): (specifier: string) => boolean {
  if (!external) return () => false;
  if (typeof external === 'function') return external;
  const list = Array.isArray(external) ? external : [external];
  const exact = new Set<string>();
  const prefixes: string[] = [];
  const regexes: RegExp[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item === 'string') {
      exact.add(item);
      prefixes.push(item.endsWith('/') ? item : `${item}/`);
    } else if (item instanceof RegExp) {
      regexes.push(item.global || item.sticky ? new RegExp(item.source, item.flags) : item);
    }
  }
  return (spec: string): boolean => {
    if (exact.has(spec)) return true;
    for (let i = 0; i < prefixes.length; i++) {
      if (spec.startsWith(prefixes[i])) return true;
    }
    for (let i = 0; i < regexes.length; i++) {
      const regex = regexes[i];
      if (regex.global || regex.sticky) regex.lastIndex = 0;
      if (regex.test(spec)) return true;
    }
    return false;
  };
}

function resolveExportCondition(target: unknown, conditionSet: Set<string>): { matched: boolean; target: string | null } {
  if (target === null) return { matched: true, target: null };
  if (typeof target === 'string') return { matched: true, target };
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      const r = resolveExportCondition(target[i], conditionSet);
      if (r.matched && r.target !== null) return r;
    }
    return { matched: true, target: null };
  }
  if (target && typeof target === 'object') {
    /* Evaluate conditions in the manifest's declared key order (Node.js package exports spec). */
    const rec = target as Record<string, unknown>;
    const keys = Object.keys(rec);
    for (let i = 0; i < keys.length; i++) {
      const cond = keys[i];
      if (conditionSet.has(cond)) {
        const r = resolveExportCondition(rec[cond], conditionSet);
        if (r.matched) return r;
      }
    }
  }
  return { matched: false, target: null };
}

function matchPackageExports(
  exportsField: unknown,
  subpath: string,
  conditionSet: Set<string>
): { matched: boolean; target: string | null } {
  if (exportsField === undefined || exportsField === null) return { matched: false, target: null };
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? resolveExportCondition(exportsField, conditionSet) : { matched: true, target: null };
  }
  if (typeof exportsField === 'object') {
    const rec = exportsField as Record<string, unknown>;
    const keys = Object.keys(rec);
    const hasSubpaths = keys.some((k) => k.startsWith('.') || k.startsWith('#'));
    if (!hasSubpaths) {
      return subpath === '.' ? resolveExportCondition(exportsField, conditionSet) : { matched: true, target: null };
    }
    if (Object.prototype.hasOwnProperty.call(rec, subpath)) {
      return resolveExportCondition(rec[subpath], conditionSet);
    }
    // Wildcard pattern match (`./*`, `#*`), longest prefix first then longest suffix (Node.js PATTERN_KEY_COMPARE)
    let bestKey: string | null = null;
    let bestPrefixLen = -1;
    let bestSuffixLen = -1;
    let bestMatched: string | null = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const star = key.indexOf('*');
      if (star < 0) continue;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
        if (prefix.length > bestPrefixLen || (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen)) {
          bestKey = key;
          bestPrefixLen = prefix.length;
          bestSuffixLen = suffix.length;
          bestMatched = subpath.slice(prefix.length, subpath.length - suffix.length);
        }
      }
    }
    if (bestKey !== null) {
      const r = resolveExportCondition(rec[bestKey], conditionSet);
      if (r.matched && typeof r.target === 'string') {
        return { matched: true, target: r.target.replace(/\*/g, bestMatched!) };
      }
      return { matched: true, target: null };
    }
    /* `exports` map exists and subpath is not exported -> strictly blocked. */
    return { matched: true, target: null };
  }
  return { matched: false, target: null };
}

/**
 * Directory-cached ultra-fast module resolver.
 * Minimizes filesystem syscalls to 1 readdir per directory + O(1) Set lookups.
 */
class FastModuleResolver {
  fileMap: Record<string, string | Uint8Array> | null;
  runtimeOnly: boolean;
  extensions: string[];
  tsExtRemap: Map<string, string[]>;
  indexBases: string[];
  importConditions: Set<string>;
  requireConditions: Set<string>;
  resolveNodeModules: boolean;
  isExternal: (specifier: string) => boolean;
  tsconfigPath: string | null;
  configFiles = new Set<string>();
  tsconfig: TsconfigWithRefs | null;
  dirCache: Map<string, DirEntries | null>;
  pkgCache: Map<string, PackageJsonData | null>;
  sideEffectsCache: Map<string, boolean>;
  resolveCache: Map<string, AnalyzerTypes.ResolveResult>;
  virtualDirs: Set<string> | null;
  realDirCache: Map<string, string>;
  /** How the caller spells the directory `real`, when a directory above the project is a symlink (macOS: `/var`). */
  spelledRoot: { spelled: string; real: string } | null | undefined;
  sawSymlink: boolean;
  /** A file that the existence checks take for present: see `resolvesToMissing`. */
  assumedFile: string | null;
  compiledPaths: CompiledPathEntry[];
  compiledRefProjects: CompiledRefProject[];
  preferRootProject = false;
  rootProjectScope: CompiledRefProject | null;
  ownerProjectCache: Map<string, { project: CompiledRefProject | null; isFallback: boolean }>;

  constructor(options: ResolverOptionsExt = {}) {
    this.fileMap = options.fileMap || null;
    this.runtimeOnly = options.runtimeOnly === true;
    this.extensions = options.extensions || (this.runtimeOnly ? RUNTIME_EXTENSIONS : DEFAULT_EXTENSIONS);
    this.tsExtRemap = this.runtimeOnly ? RUNTIME_TS_EXT_REMAP : TS_EXT_REMAP;
    this.indexBases = this.extensions.map((ext) => `index${ext}`);
    this.importConditions = new Set(options.conditions ? [...options.conditions, 'default'] : ['import', 'module', 'node', 'default']);
    this.requireConditions = new Set(options.requireConditions ? [...options.requireConditions, 'default'] : ['require', 'node', 'default']);
    this.resolveNodeModules = options.resolveNodeModules === true;
    this.isExternal = compileExternalMatcher(options.external);
    this.tsconfigPath = typeof options.tsconfig === 'string' ? options.tsconfig : null;

    if (this.tsconfigPath) {
      this.tsconfig = readProjectConfig(this.tsconfigPath, this.configFiles, configHost(this.fileMap));
    } else if (options.tsconfig && typeof options.tsconfig === 'object') {
      this.tsconfig = options.tsconfig;
    } else {
      this.tsconfig = null;
    }

    this.dirCache = new Map();
    this.pkgCache = new Map();
    this.sideEffectsCache = new Map();
    this.resolveCache = new Map();
    this.virtualDirs = null;
    this.realDirCache = new Map();
    this.spelledRoot = undefined;
    this.sawSymlink = false;
    this.assumedFile = null;
    if (this.fileMap) this._rebuildVirtualDirs();
    this.compiledPaths = this._compileTsconfigPaths();
    this.compiledRefProjects = this._compileRefProjects();
    this.rootProjectScope = this._compileRootProjectScope();
    this.ownerProjectCache = new Map();
  }

  _rebuildVirtualDirs(): void {
    const dirs = new Set<string>();
    for (const k of Object.keys(this.fileMap!)) {
      // The root is `.` or `/`, and it is its own parent.
      for (let cur = path.posix.dirname(k); !dirs.has(cur); cur = path.posix.dirname(cur)) dirs.add(cur);
    }
    this.virtualDirs = dirs;
  }

  _compileTsconfigPaths(): CompiledPathEntry[] {
    return compilePathsForTsconfig(this.tsconfig);
  }

  _compileRootProjectScope(root = this.tsconfig, compiledPaths = this.compiledPaths): CompiledRefProject | null {
    if (!root || (!root.paths && !root.baseUrl && !root.references?.length)) return null;
    const files = root.files ? new Set(root.files.map((f) => toMatchPath(f))) : null;
    const include = root.include ? root.include.map((p) => compileTsconfigGlob(p, false)) : null;
    // A solution-style root with `files: []` and no `include` owns no files directly.
    if (files && files.size === 0 && !include) return null;
    return {
      configDir: root.configDir || process.cwd(),
      baseUrl: root.baseUrl,
      compiledPaths,
      files,
      include,
      exclude: root.exclude ? root.exclude.map((p) => compileTsconfigGlob(p, true)) : null,
      explicitScope: Boolean(root.files || root.include),
    };
  }

  _compileRefProjects(config = this.tsconfig): CompiledRefProject[] {
    const refs = config?.references;
    if (!refs || refs.length === 0) return [];
    const list: CompiledRefProject[] = refs.map((ref) => ({
      configDir: ref.configDir || process.cwd(),
      baseUrl: ref.baseUrl,
      compiledPaths: compilePathsForTsconfig(ref),
      files: ref.files ? new Set(ref.files.map((f) => toMatchPath(f))) : null,
      include: ref.include ? ref.include.map((p) => compileTsconfigGlob(p, false)) : null,
      exclude: ref.exclude ? ref.exclude.map((p) => compileTsconfigGlob(p, true)) : null,
      explicitScope: Boolean(ref.files || ref.include),
    }));
    // Most specific directory first so nested referenced projects always win over outer `**/*.ts` configs.
    list.sort((a, b) => b.configDir.length - a.configDir.length);
    return list;
  }

  invalidateDir(dirPath: string): void {
    this.invalidateDirs([dirPath]);
  }

  /**
   * Drops the listings of `dirPaths` and the caches derived from file contents (package manifests,
   * resolutions). The in-memory directory tree is rebuilt once, and only when a listing changed.
   */
  invalidateDirs(dirPaths: Iterable<string>): void {
    let any = false;
    for (const dirPath of dirPaths) {
      this.dirCache.delete(dirPath);
      if (!this.fileMap) this.dirCache.delete(path.resolve(dirPath));
      any = true;
    }
    // A directory reached through a symlink has a second listing under that name.
    if (any && this.sawSymlink) this.dirCache.clear();
    this.realDirCache.clear();
    this.pkgCache.clear();
    this.sideEffectsCache.clear();
    this.resolveCache.clear();
    if (this.fileMap && any) this._rebuildVirtualDirs();
  }

  reloadTsconfig(updates?: Record<string, string | Uint8Array | null> | null): void {
    if (this.tsconfigPath) {
      let files = this.fileMap;
      if (files && updates) {
        files = Object.assign(Object.create(null) as NonNullable<typeof files>, files);
        for (const [key, value] of Object.entries(updates)) {
          if (value === null) delete files[key];
          else files[key] = value;
        }
      }
      const configFiles = new Set<string>();
      const tsconfig = readProjectConfig(this.tsconfigPath, configFiles, configHost(files));
      const compiledPaths = compilePathsForTsconfig(tsconfig);
      const compiledRefProjects = this._compileRefProjects(tsconfig);
      const rootProjectScope = this._compileRootProjectScope(tsconfig, compiledPaths);
      Object.assign(this, { tsconfig, configFiles, compiledPaths, compiledRefProjects, rootProjectScope });
    }
    this.ownerProjectCache.clear();
    this.resolveCache.clear();
  }

  clearCache(): void {
    this.realDirCache.clear();
    this.dirCache.clear();
    this.pkgCache.clear();
    this.sideEffectsCache.clear();
    this.ownerProjectCache.clear();
    this.resolveCache.clear();
  }

  /**
   * Resolve `package.json` `sideEffects` metadata for a module file.
   * Returns `true` if the module may have side effects (default), `false` if marked side-effect-free.
   */
  resolveSideEffects(filePath: string): boolean {
    const key = this.fileMap ? normalizeVirtualPath(filePath) : toPosix(filePath);
    const cached = this.sideEffectsCache.get(key);
    if (cached !== undefined) return cached;

    let cur = this.fileMap ? path.posix.dirname(key) : path.dirname(filePath);
    let packageRoot = '';
    // Keep the innermost dependency root, including its scope if present.
    const parts = key.split('/');
    const nm = parts.lastIndexOf('node_modules');
    if (nm >= 0) {
      const end = nm + (parts[nm + 1]?.startsWith('@') ? 3 : 2);
      if (end >= parts.length) return true;
      packageRoot = parts.slice(0, end).join('/');
    }
    let result = true;
    for (let depth = 0; depth < 32; depth++) {
      const pkgPath = this.fileMap
        ? (cur === '.' ? 'package.json' : path.posix.join(cur, 'package.json'))
        : path.join(cur, 'package.json');
      const pkg = this.readPackageJson(pkgPath);
      if (pkg) {
        if (pkg.sideEffects === false) {
          result = false;
        } else if (pkg.sideEffects === true || pkg.sideEffects === undefined) {
          result = true;
        } else if (Array.isArray(pkg.sideEffects)) {
          const pkgRoot = this.fileMap ? cur : toPosix(cur);
          let rel = key;
          if (pkgRoot && pkgRoot !== '.' && key.startsWith(pkgRoot + '/')) {
            rel = key.slice(pkgRoot.length + 1);
          }
          result = false;
          for (let i = 0; i < pkg.sideEffects.length; i++) {
            const pat = pkg.sideEffects[i];
            if (typeof pat !== 'string') continue;
            const compiled = compileGlobRegex(pat);
            if (matchSideEffectsPattern(rel, compiled)) {
              result = true;
              break;
            }
          }
        }
        break;
      }
      if (packageRoot && toPosix(cur) === packageRoot) break;
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    this.sideEffectsCache.set(key, result);
    return result;
  }

  getDirEntries(dirPath: string): DirEntries | null {
    let entries = this.dirCache.get(dirPath);
    if (entries !== undefined) return entries;
    try {
      const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      const files = new Set<string>();
      const dirs = new Set<string>();
      for (let i = 0; i < dirents.length; i++) {
        const d = dirents[i];
        if (d.isFile()) files.add(d.name);
        else if (d.isDirectory()) dirs.add(d.name);
        else if (d.isSymbolicLink()) {
          files.add(d.name);
          dirs.add(d.name);
          this.sawSymlink = true;
        }
      }
      entries = { files, dirs };
    } catch {
      entries = null;
    }
    this.dirCache.set(dirPath, entries);
    return entries;
  }

  _realDir(dir: string): string {
    const cached = this.realDirCache.get(dir);
    if (cached !== undefined) return cached;
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      // A directory that is gone keeps its name below the nearest one that exists.
      const parent = path.dirname(dir);
      real = parent === dir ? dir : path.join(this._realDir(parent), path.basename(dir));
    }
    this.realDirCache.set(dir, real);
    return real;
  }

  /**
   * The one name of a file on disk, whichever symlinks lead to it. It is the real path, except that a symlink above
   * the project stays as the caller wrote it: the first path that is asked for fixes that spelling.
   */
  canonicalPath(filePath: string): string {
    if (this.fileMap) return virtualKey(filePath, this.fileMap);
    const abs = path.resolve(filePath);
    const dir = path.dirname(abs);
    const base = path.basename(abs);
    if (this.spelledRoot === undefined) {
      let spelled = dir;
      let real = this._realDir(dir);
      while (spelled !== real && path.basename(spelled) === path.basename(real)) {
        const parent = path.dirname(spelled);
        const realParent = path.dirname(real);
        if (parent === spelled || this._realDir(parent) !== realParent || parent === realParent) break;
        spelled = parent;
        real = realParent;
      }
      this.spelledRoot = spelled === real ? null : { spelled, real };
    }
    let real = path.join(this._realDir(dir), base);
    // A directory is not listed for this: `update()` tells from the listings which files are new.
    const entries = this.dirCache.get(dir);
    try {
      const link = entries
        ? entries.files.has(base) && entries.dirs.has(base)
        : fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink() === true;
      if (link) real = fs.realpathSync(abs);
    } catch {
      // A dangling symlink is only known by its own name.
    }
    const root = this.spelledRoot;
    if (root && real.startsWith(root.real + path.sep)) real = root.spelled + real.slice(root.real.length);
    return toPosix(real);
  }

  fileExists(candidate: string): boolean {
    if (this.assumedFile !== null && this._assumedName(candidate) === this._assumedName(this.assumedFile)) return true;
    if (this.fileMap) {
      return Object.prototype.hasOwnProperty.call(this.fileMap, virtualKey(candidate, this.fileMap));
    }
    const dir = path.dirname(candidate);
    const base = path.basename(candidate);
    const entries = this.getDirEntries(dir);
    if (!entries || !entries.files.has(base)) return false;
    if (entries.dirs.has(base)) {
      // Symlink: confirm it's a file
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    }
    return true;
  }

  _assumedName(candidate: string): string {
    return this.fileMap ? toPosix(path.resolve(candidate)) : toPosix(candidate);
  }

  dirExists(candidate: string): boolean {
    if (this.assumedFile !== null && this._assumedName(this.assumedFile).startsWith(`${this._assumedName(candidate)}/`)) return true;
    if (this.fileMap) {
      const dir = path.posix.normalize(toPosix(candidate) || '.');
      const key = dir.length > 1 && dir.endsWith('/') ? dir.slice(0, -1) : dir;
      return this.virtualDirs ? this.virtualDirs.has(virtualKey(key, this.virtualDirs)) : false;
    }
    const dir = path.dirname(candidate);
    if (dir === candidate) return true;
    const base = path.basename(candidate);
    const entries = this.getDirEntries(dir);
    return !!(entries && entries.dirs.has(base));
  }

  readPackageJson(pkgJsonPath: string): PackageJsonData | null {
    if (this.pkgCache.has(pkgJsonPath)) return this.pkgCache.get(pkgJsonPath) ?? null;
    let data: PackageJsonData | null = null;
    try {
      if (this.fileMap) {
        const raw = this.fileMap[virtualKey(pkgJsonPath, this.fileMap)];
        if (raw !== undefined) {
          data = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) as PackageJsonData;
        }
      } else {
        // Read it directly: a missing file throws. Listing the directory first would enumerate every ancestor on
        // the way up to the nearest package.json, and one of them may hold tens of thousands of entries.
        data = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as PackageJsonData;
      }
    } catch {
      data = null;
    }
    this.pkgCache.set(pkgJsonPath, data);
    return data;
  }

  /** With `directoryOnly`, only the index file of the directory `basePath` is an answer. */
  probePath(basePath: string, extRemap: Map<string, string[]> = this.tsExtRemap, directoryOnly = false, exactFirst = false): string | null {
    const accept = (cand: string): string | null => {
      if (this.runtimeOnly && isDeclarationFile(cand)) return null;
      if (!this.fileExists(cand)) return null;
      // An assumed file has the name that the caller asked about.
      if (this.assumedFile !== null && this._assumedName(cand) === this._assumedName(this.assumedFile)) return this.assumedFile;
      return this.canonicalPath(cand);
    };
    if (directoryOnly) return this._probeIndex(basePath, accept);

    // 1. Exact file or TS ESM extension remap (.js -> .ts/.tsx/.js/.d.ts)
    const ext = path.extname(basePath).toLowerCase();
    const remaps = extRemap.get(ext);
    if (remaps) {
      if (exactFirst && extRemap !== DECLARATION_TS_EXT_REMAP) {
        const exact = accept(basePath);
        if (exact) return exact;
      }
      const stem = basePath.slice(0, -ext.length);
      for (let i = 0; i < remaps.length; i++) {
        const hit = accept(stem + remaps[i]);
        if (hit) return hit;
      }
    } else {
      const hit = accept(basePath);
      if (hit) return hit;
    }

    // 2. Append extensions
    for (let i = 0; i < this.extensions.length; i++) {
      const hit = accept(basePath + this.extensions[i]);
      if (hit) return hit;
    }

    // 3. Directory index
    return this._probeIndex(basePath, accept);
  }

  _probeIndex(basePath: string, accept: (cand: string) => string | null): string | null {
    if (this.dirExists(basePath)) {
      for (let i = 0; i < this.indexBases.length; i++) {
        const cand = this.fileMap
          ? path.posix.join(basePath, this.indexBases[i])
          : path.join(basePath, this.indexBases[i]);
        const hit = accept(cand);
        if (hit) return hit;
      }
    }
    return null;
  }

  _matchCompiledPaths(
    entries: CompiledPathEntry[],
    baseUrl: string | null,
    spec: string,
    extRemap: Map<string, string[]>,
  ): { hit: string | null; matchedPattern: boolean } {
    let matchedPattern = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      let starMatch: string;
      if (!entry.wildcard) {
        if (spec !== entry.exact) continue;
        starMatch = '';
      } else {
        if (!spec.startsWith(entry.prefix) || !spec.endsWith(entry.suffix)) continue;
        if (spec.length < entry.prefix.length + entry.suffix.length) continue;
        starMatch = spec.slice(entry.prefix.length, spec.length - entry.suffix.length);
      }
      matchedPattern = true;
      for (let t = 0; t < entry.targets.length; t++) {
        const target = entry.targets[t];
        const rel = entry.wildcard ? target.pattern.replace(/\*/g, starMatch) : target.pattern;
        const cand = this.fileMap
          ? normalizeVirtualPath(path.posix.isAbsolute(rel) ? rel : path.posix.join(target.baseDir || '.', rel))
          : path.resolve(target.baseDir, rel);
        // Only an extension written in the mapping overrides normal TS substitution.
        const exactFirst = !entry.wildcard || target.pattern.lastIndexOf('.') > target.pattern.lastIndexOf('*');
        const found = this.probePath(cand, extRemap, isDirectorySpec(rel), exactFirst);
        if (found) return { hit: found, matchedPattern: true };
      }
      /* TypeScript spec: once the most specific pattern matches, do not fall through to shorter patterns. */
      break;
    }
    if (baseUrl) {
      const cand = this.fileMap
        ? normalizeVirtualPath(path.posix.join(baseUrl, spec))
        : path.resolve(baseUrl, spec);
      const found = this.probePath(cand, extRemap, isDirectorySpec(spec));
      if (found) return { hit: found, matchedPattern };
    }
    return { hit: null, matchedPattern };
  }

  _findOwnerRefProject(absFrom: string, rootDir?: string): { project: CompiledRefProject | null; isFallback: boolean } {
    const cached = this.ownerProjectCache.get(absFrom);
    if (cached !== undefined) return cached;
    // Respect the LSP's selection while allowing an explicit solution config to delegate to its references.
    if (this.preferRootProject && this.rootProjectScope && matchesRefProject(absFrom, this.rootProjectScope, rootDir)) {
      const entry = { project: null, isFallback: false };
      this.ownerProjectCache.set(absFrom, entry);
      return entry;
    }
    let owner: CompiledRefProject | null = null;
    let isFallback = false;
    if (!isNodeModulesFile(absFrom, rootDir)) {
      // Only a deeper project with an explicit `files` entrypoint list blocks outer ancestor `include`s.
      let nearestFilesAncestorLen = -1;
      for (const proj of this.compiledRefProjects) {
        if (proj.files && proj.files.size > 0 && isFileUnderDir(absFrom, proj.configDir)) {
          nearestFilesAncestorLen = proj.configDir.length;
          break;
        }
      }
      // 1. Prefer enclosing ancestor projects that match `fromFile` (deepest `configDir` first).
      for (const proj of this.compiledRefProjects) {
        if (!isFileUnderDir(absFrom, proj.configDir)) continue;
        if (nearestFilesAncestorLen >= 0 && proj.configDir.length < nearestFilesAncestorLen) continue;
        if (matchesRefProject(absFrom, proj, rootDir)) {
          owner = proj;
          break;
        }
      }
      // 2. Try non-ancestor projects with out-of-dir `include` (e.g. Nuxt `.nuxt/tsconfig.app.json`, Cypress `../**/*.cy.ts`).
      if (!owner) {
        for (const proj of this.compiledRefProjects) {
          if (isFileUnderDir(absFrom, proj.configDir)) continue;
          if (matchesRefProject(absFrom, proj, rootDir)) {
            owner = proj;
            break;
          }
        }
      }
      // 3. Before falling back to a non-matching referenced project, check whether the root tsconfig itself owns `fromFile`
      //    (e.g. Vite root with `paths` + `include: ["src"]` referencing `./tsconfig.node.json`), unless a strictly deeper
      //    referenced project with explicit `files` encloses `fromFile`.
      if (!owner && (this.tsconfig?.paths || this.tsconfig?.baseUrl) && this.rootProjectScope && nearestFilesAncestorLen <= this.rootProjectScope.configDir.length &&
          matchesRefProject(absFrom, this.rootProjectScope, rootDir)) {
        const entry = { project: null, isFallback: false };
        this.ownerProjectCache.set(absFrom, entry);
        return entry;
      }
      // 4. Fall back to the nearest non-excluded ancestor project for import-reached files
      //    (e.g. `include: ["src/index.ts"]` or `files: ["src/main.ts"]`), skipping only top-level dot-prefixed dirs.
      if (!owner) {
        const normFrom = toPosixPath(absFrom);
        for (const proj of this.compiledRefProjects) {
          if (!isFileUnderDir(absFrom, proj.configDir)) continue;
          if (proj.exclude && proj.exclude.some((re) => re.test(normFrom))) continue;
          if (hasLeadingDotSegment(path.relative(proj.configDir, absFrom))) continue;
          owner = proj;
          isFallback = true;
          break;
        }
      }
    }
    const entry = { project: owner, isFallback };
    this.ownerProjectCache.set(absFrom, entry);
    return entry;
  }

  resolveTsconfigSpec(spec: string, extRemap: Map<string, string[]> = this.tsExtRemap, fromFile?: string): string | null {
    if (fromFile && /(?:^|\/)node_modules\//.test(toPosix(fromFile))) return null;
    if (this.compiledRefProjects.length > 0 && fromFile) {
      const rootDir = this.tsconfig?.configDir;
      const absFrom = this.fileMap && !this.tsconfigPath && !path.isAbsolute(fromFile) && rootDir
        ? path.resolve(rootDir, fromFile)
        : path.resolve(fromFile);
      const { project: owner, isFallback } = this._findOwnerRefProject(absFrom, rootDir);
      if (owner) {
        const hit = this._matchCompiledPaths(owner.compiledPaths, owner.baseUrl, spec, extRemap).hit;
        if (hit || !isFallback) return hit;
      }
    }
    // Fall back to root tsconfig's own `paths` / `baseUrl`.
    return this._matchCompiledPaths(this.compiledPaths, this.tsconfig?.baseUrl ?? null, spec, extRemap).hit;
  }

  resolvePackageImports(fromDir: string, spec: string, conditionSet: Set<string>, extRemap = this.tsExtRemap): string | null {
    let cur = fromDir;
    for (let depth = 0; depth < 32; depth++) {
      const pkgPath = this.fileMap
        ? path.posix.join(cur, 'package.json')
        : path.join(cur, 'package.json');
      const pkg = this.readPackageJson(pkgPath);
      if (pkg !== null) {
        /* Node.js spec: stop at the nearest enclosing package.json even if it has no `imports`. */
        if (!pkg.imports) return null;
        const matched = matchPackageExports(pkg.imports, spec, conditionSet);
        if (!matched.matched || !matched.target) return null;
        if (matched.target.startsWith('.')) {
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(cur, matched.target))
            : path.resolve(cur, matched.target);
          return this.probePath(cand, extRemap, isDirectorySpec(matched.target));
        }
        /* Bare package target in `#imports` */
        return this.resolveNodeModules ? this.resolveNodeModule(cur, matched.target, conditionSet, extRemap) : null;
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  resolveNodeModule(fromDir: string, spec: string, conditionSet: Set<string>, extRemap = this.tsExtRemap): string | null {
    const parts = spec.split('/');
    const pkgName = spec.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    const subpath = spec.length > pkgName.length + 1 ? `.${spec.slice(pkgName.length)}` : '.';

    let cur = fromDir;
    for (let depth = 0; depth < 32; depth++) {
      const pkgDir = this.fileMap
        ? path.posix.join(cur, 'node_modules', pkgName)
        : path.join(cur, 'node_modules', pkgName);
      if (this.dirExists(pkgDir)) {
        const pkgJson = this.readPackageJson(
          this.fileMap ? path.posix.join(pkgDir, 'package.json') : path.join(pkgDir, 'package.json')
        );
        if (pkgJson && Object.prototype.hasOwnProperty.call(pkgJson, 'exports')) {
          /* When `exports` is present, never fall back to unexported physical files. */
          const matched = matchPackageExports(pkgJson.exports, subpath, conditionSet);
          if (!matched.matched || !matched.target) return null;
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, matched.target))
            : path.resolve(pkgDir, matched.target);
          return this.probePath(cand, extRemap, isDirectorySpec(matched.target));
        }
        if (subpath === '.' && pkgJson) {
          const entryField = conditionSet.has('require') && !conditionSet.has('import')
            ? (pkgJson.main || pkgJson.module || 'index.js')
            : (pkgJson.module || pkgJson.main || 'index.js');
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, entryField))
            : path.resolve(pkgDir, entryField);
          const found = this.probePath(cand, extRemap, isDirectorySpec(entryField));
          if (found) return found;
        } else {
          const cand = this.fileMap
            ? normalizeVirtualPath(path.posix.join(pkgDir, subpath))
            : path.resolve(pkgDir, subpath);
          const found = this.probePath(cand, extRemap, subpath !== '.' && isDirectorySpec(subpath));
          if (found) return found;
        }
      } else if (spec === pkgName) {
        const found = this.probePath(pkgDir, extRemap);
        if (found) return found;
      }
      const parent = this.fileMap ? path.posix.dirname(cur) : path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  resolve(fromFile: string, spec: string, mode: 'import' | 'require' = 'import'): AnalyzerTypes.ResolveResult {
    const key = `${fromFile}\0${mode === 'require' ? 'r' : 'i'}\0${spec}`;
    const cached = this.resolveCache.get(key);
    if (cached !== undefined) return cached;
    if (!this.fileMap && this.spelledRoot === undefined) this.canonicalPath(fromFile);
    const result = this._resolveUncached(fromFile, spec, mode);
    this.resolveCache.set(key, result);
    return result;
  }

  /**
   * Whether `spec` would resolve to `missing`, a file that does not exist, if it did. This is how the importers of a
   * deleted or renamed file are found: their edges have no target any more, or another one.
   */
  resolvesToMissing(fromFile: string, spec: string, mode: 'import' | 'require', missing: string): boolean {
    this.assumedFile = missing;
    try {
      return this._resolveUncached(fromFile, spec, mode).path === missing;
    } finally {
      this.assumedFile = null;
    }
  }

  _resolveUncached(fromFile: string, spec: string, mode: 'import' | 'require'): AnalyzerTypes.ResolveResult {
    const conditionSet = mode === 'require' ? this.requireConditions : this.importConditions;

    // Strip query/hash fragments (Vite/Webpack style `./foo.ts?raw`), preserving leading `#` for package #imports
    const cleanSpec = spec.startsWith('#') ? spec.replace(/\?.*$/, '') : spec.replace(/[?#].*$/, '');
    let result: AnalyzerTypes.ResolveResult;
    // A declaration file reads the declaration beside a JavaScript file, through a relative path and an alias alike.
    const extRemap = !this.runtimeOnly && isDeclarationFile(fromFile) ? DECLARATION_TS_EXT_REMAP : this.tsExtRemap;

    if (!cleanSpec) {
      result = { path: null, external: false, builtin: false };
    } else if (isBuiltinSpec(cleanSpec)) {
      // Only `node:` is reserved for Node.js. A bare `events` or `constants` is the project's own file when `paths`
      // or `baseUrl` leads to one.
      const own = cleanSpec.startsWith('node:') || this.isExternal(cleanSpec) ? null : this.resolveTsconfigSpec(cleanSpec, extRemap, fromFile);
      result = own ? { path: own, external: false, builtin: false } : { path: null, external: true, builtin: true };
    } else if (this.isExternal(cleanSpec)) {
      result = { path: null, external: true, builtin: false };
    } else if (isRelativeSpec(cleanSpec)) {
      const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
      const base = this.fileMap
        ? normalizeVirtualPath(path.posix.join(fromDir, cleanSpec))
        : path.resolve(fromDir, cleanSpec);
      const found = this.probePath(base, extRemap, isDirectorySpec(cleanSpec));
      result = { path: found, external: false, builtin: false };
    } else if (cleanSpec.startsWith('#')) {
      const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
      const found = this.resolveTsconfigSpec(cleanSpec, extRemap, fromFile) ??
        this.resolvePackageImports(fromDir, cleanSpec, conditionSet, extRemap);
      result = { path: found, external: false, builtin: false };
    } else {
      const fromTsconfig = this.resolveTsconfigSpec(cleanSpec, extRemap, fromFile);
      if (fromTsconfig) {
        result = { path: fromTsconfig, external: false, builtin: false };
      } else if (this.resolveNodeModules) {
        const fromDir = this.fileMap ? path.posix.dirname(fromFile) : path.dirname(fromFile);
        const found = this.resolveNodeModule(fromDir, cleanSpec, conditionSet, extRemap);
        result = found
          ? { path: found, external: false, builtin: false }
          : { path: null, external: true, builtin: false };
      } else {
        result = { path: null, external: true, builtin: false };
      }
    }

    return result;
  }
}

function createResolver(options?: AnalyzerTypes.ResolverOptions): FastModuleResolver {
  return new FastModuleResolver(options);
}

module.exports = {
  FastModuleResolver,
  createResolver,
  loadTsconfig,
  parseJsonc,
  toPosix,
  normalizeVirtualPath,
  virtualKey,
  isRelativeSpec,
  isBuiltinSpec,
};
