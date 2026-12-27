'use strict';

import type * as BundlerTypes from '../index.js';
const fs = require('node:fs') as typeof import('node:fs');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');

interface NativeBundleConfig {
  entries: string[];
  cwd: string;
  format: number;
  flags: number;
  concurrency: number;
  jsxMode?: number;
  jsxImportSource?: string;
  jsxError?: string;
  globalName?: string;
  external?: string[];
  /** Export conditions besides those of the platform: see `callNative`. */
  conditions?: string[];
  /** tsconfig `paths` and `baseUrl` as pattern, absolute target, pattern, ... in the order they are tried. */
  pathPairs?: string[];
  defineKeys?: string[];
  defineVals?: string[];
  vfilePaths?: string[];
  vfileContents?: Array<string | Uint8Array>;
}

interface NativeBundleResult {
  chunks: BundlerTypes.BundleChunk[];
  totalModules: number;
  liveModules: number;
}

interface NativeBundler {
  FORMAT: typeof BundlerTypes.FORMAT;
  FLAG: typeof BundlerTypes.FLAG;
  bundleNative(cfg: NativeBundleConfig): NativeBundleResult;
}

function loadNativeBundler(): NativeBundler {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/bundler.cjs') as NativeBundler;
    } catch (err: unknown) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/bundler') as NativeBundler;
}

const native = loadNativeBundler();
const { packageResolution, createPackageResolver } = require('./resolution.cjs') as {
  packageResolution(options: Partial<BundlerTypes.BundleOptions>): { platform: BundlerTypes.BundlePlatform; conditions: string[] };
  createPackageResolver(
    analyzer: typeof import('../../analyzer/index.js'),
    options: Partial<BundlerTypes.BundleOptions>,
    resolverOptions: import('../../analyzer/index.js').ResolverOptions
  ): import('../../analyzer/index.js').FastModuleResolver;
};
const { writeOutputs } = require('./output.cjs') as {
  writeOutputs(outDir: string, bases: string[], files: Array<{ name: string; text: string }>): void;
};
const { FORMAT, FLAG } = native;

const JSX_MODE = {
  AUTOMATIC: 0,
  CLASSIC: 1,
  SOLID: 3,
} as const;

/** TMT_BND_OPT_PLATFORM_* of native/compiler/bundler.h. */
const PLATFORM_FLAG: Record<BundlerTypes.BundlePlatform, number> = { node: 0, browser: 1 << 9, neutral: 1 << 10 };

/** TMT_BND_CONDITION_PREFIX of native/compiler/bundler.h. */
const CONDITION_PREFIX = '\x01condition:';

const DISK_OVERLAY = 1 << 8; // TMT_BND_OPT_DISK_OVERLAY

// The native binding has no property for conditions. They travel in `external`, behind a prefix no specifier has.
function callNative(cfg: NativeBundleConfig): NativeBundleResult {
  if (cfg.conditions?.length) {
    cfg = { ...cfg, external: [...(cfg.external ?? []), ...cfg.conditions.map((name) => CONDITION_PREFIX + name)] };
  }
  const compiled = new Set<string>();
  for (;;) {
    try {
      return native.bundleNative(cfg);
    } catch (err) {
      const file = err instanceof Error && /^(.*\.(?:tsx?|mts|cts)):\d+:\d+: Unsupported (?:TypeScript syntax in bundler native compiler|TSX\/JSX syntax)$/.exec(err.message)?.[1];
      if (!file || compiled.has(file)) throw err;

      // Prefer the current overlay, which may already have CSS imports removed.
      const index = cfg.vfilePaths?.indexOf(file) ?? -1;
      const disk = !cfg.vfilePaths || (cfg.flags & DISK_OVERLAY) !== 0;
      const source = index >= 0 ? cfg.vfileContents![index] : disk ? readVirtualOrDisk(file, null) : null;
      if (source == null) throw err;

      const pulsec = (__dirname.includes(`${path.sep}node_modules${path.sep}`) ? require('pulsec') : require('../../../dist/compiler.cjs')) as typeof import('../../../index.js');
      // compile() has no jsxImportSource option. Leave custom runtimes to the native JSX pass.
      const jsx = cfg.jsxImportSource || cfg.jsxError ? 'preserve' :
        cfg.jsxMode === JSX_MODE.CLASSIC ? 'classic' : cfg.jsxMode === JSX_MODE.SOLID ? 'solid' : 'automatic';
      const result = pulsec.compile(Buffer.from(source), { file, module: 'preserve', jsx, sourceMap: false });
      if (result.diagnostics.length || typeof result.code !== 'string') throw err;

      // With any virtual files the native resolver stops joining entries to cwd.
      if (!cfg.vfilePaths) {
        cfg = { ...cfg, flags: cfg.flags | DISK_OVERLAY, entries: cfg.entries.map(entry => path.resolve(cfg.cwd, entry)) };
      }
      const paths = cfg.vfilePaths?.slice() ?? [];
      const contents = cfg.vfileContents?.slice() ?? [];
      if (index < 0) paths.push(file);
      contents[index < 0 ? paths.length - 1 : index] = result.code;
      cfg = { ...cfg, vfilePaths: paths, vfileContents: contents };
      compiled.add(file);
    }
  }
}

function stripJsonc(raw: string): string {
  let out = '';
  let i = 0;
  const n = raw.length;
  let inStr = false;
  while (i < n) {
    const ch = raw[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += raw[++i];
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < n && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inStr = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inStr) {
      cleaned += ch;
      if (ch === '\\' && j + 1 < out.length) cleaned += out[++j];
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function readVirtualOrDisk(filePath: string, vfiles: Record<string, string | Uint8Array> | null): string | null {
  if (vfiles) {
    const posix = filePath.split(path.sep).join('/');
    if (Object.prototype.hasOwnProperty.call(vfiles, posix)) {
      const val = vfiles[posix];
      return typeof val === 'string' ? val : Buffer.from(val).toString('utf8');
    }
    if (Object.prototype.hasOwnProperty.call(vfiles, filePath)) {
      const val = vfiles[filePath];
      return typeof val === 'string' ? val : Buffer.from(val).toString('utf8');
    }
    return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function existsVirtualOrDisk(filePath: string, vfiles: Record<string, string | Uint8Array> | null): boolean {
  if (vfiles) {
    const posix = filePath.split(path.sep).join('/');
    return Object.prototype.hasOwnProperty.call(vfiles, posix) || Object.prototype.hasOwnProperty.call(vfiles, filePath);
  }
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const CONFIG_DIR = '${configDir}';

// A virtual project may name its files relative to nothing (`src/main.ts`) or POSIX root (`/app/src/main.ts`).
function joinConfigDir(dir: string, value: string, virtual = false): string {
  if (virtual) {
    return dir.startsWith('/') || value.startsWith('/') ? path.posix.resolve(dir, value) : path.posix.join(dir, value);
  }
  return path.isAbsolute(dir) || path.isAbsolute(value) ? path.resolve(dir, value) : path.posix.join(dir, value);
}

function resolveTsconfigExtends(
  fromDir: string,
  spec: unknown,
  vfiles: Record<string, string | Uint8Array> | null
): string | null {
  if (typeof spec !== 'string' || !spec) return null;
  if (spec.startsWith('.') || spec.startsWith('/') || path.isAbsolute(spec)) {
    const base = vfiles
      ? (spec.startsWith('/') ? spec : joinConfigDir(fromDir, spec, true))
      : (path.isAbsolute(spec) ? spec : path.resolve(fromDir, spec));
    const joinFn = vfiles ? path.posix.join : path.join;
    const candidates = base.endsWith('.json') ? [base] : [base, `${base}.json`, joinFn(base, 'tsconfig.json')];
    for (const c of candidates) {
      if (existsVirtualOrDisk(c, vfiles)) return c;
    }
    return null;
  }
  if (vfiles) return null;
  const pkgs = spec.endsWith('.json') ? [spec] : [spec, `${spec}.json`, `${spec}/tsconfig.json`];
  let cur = fromDir;
  for (;;) {
    for (const p of pkgs) {
      const cand = path.join(cur, 'node_modules', p);
      if (existsVirtualOrDisk(cand, null)) return cand;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

// `baseUrl` and `paths` are relative to the config that declares them: `baseUrl` is returned joined with that directory,
// and `pathsDir` names it for `paths`. `${configDir}` stands for the directory of the config the build started from.
function readTsconfigCompilerOptions(
  configPath: string,
  ancestors: Set<string>,
  vfiles: Record<string, string | Uint8Array> | null
): Record<string, unknown> {
  const key = vfiles ? configPath : (() => { try { return fs.realpathSync(configPath); } catch { return configPath; } })();
  if (ancestors.has(key)) return {};
  ancestors.add(key);
  try {
    const raw = readVirtualOrDisk(key, vfiles);
    if (raw === null) return {};
    const parsed = JSON.parse(stripJsonc(raw)) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const rec = parsed as { extends?: unknown; compilerOptions?: unknown };
    const merged: Record<string, unknown> = {};
    const dirOf = vfiles ? path.posix.dirname : path.dirname;
    if (rec.extends) {
      const specs = Array.isArray(rec.extends) ? rec.extends : [rec.extends];
      for (const s of specs) {
        // The directory as given comes first, so that a file has one name whether an alias or a relative import finds it.
        const nextPath = resolveTsconfigExtends(dirOf(configPath), s, vfiles) ??
          resolveTsconfigExtends(dirOf(key), s, vfiles);
        if (nextPath) Object.assign(merged, readTsconfigCompilerOptions(nextPath, ancestors, vfiles));
      }
    }
    if (rec.compilerOptions && typeof rec.compilerOptions === 'object') {
      Object.assign(merged, rec.compilerOptions);
      const own = rec.compilerOptions as { baseUrl?: unknown; paths?: unknown };
      const dir = dirOf(configPath);
      if (typeof own.baseUrl === 'string' && !own.baseUrl.startsWith(CONFIG_DIR)) merged.baseUrl = joinConfigDir(dir, own.baseUrl, Boolean(vfiles));
      if (own.paths) merged.pathsDir = dir;
    }
    return merged;
  } catch {
    return {};
  } finally {
    ancestors.delete(key);
  }
}

function findNearestTsconfig(startDir: string, vfiles: Record<string, string | Uint8Array> | null): string | null {
  const joinFn = vfiles ? path.posix.join : path.join;
  const dirFn = vfiles ? path.posix.dirname : path.dirname;
  let cur = startDir;
  for (;;) {
    const cand = joinFn(cur, 'tsconfig.json');
    if (existsVirtualOrDisk(cand, vfiles)) return cand;
    const parent = dirFn(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// The path mapping of the project, as pattern and absolute target in the order TypeScript tries them: an exact name, then
// the pattern with the longest text before its `*`, then `baseUrl`, which maps every name.
function tsconfigPathPairs(tsconfigPath: string | null, tc: Record<string, unknown>, virtual = false): string[] | undefined {
  if (!tsconfigPath) return undefined;
  const configDir = virtual ? path.posix.dirname(tsconfigPath) : path.dirname(tsconfigPath);
  const absolute = (dir: string, value: string) => (value.startsWith(CONFIG_DIR)
    ? (virtual ? path.posix.join(configDir, value.slice(CONFIG_DIR.length)) : path.join(configDir, value.slice(CONFIG_DIR.length)))
    : joinConfigDir(dir, value, virtual)).split(path.sep).join('/');
  // The loader already joined ordinary base URLs to the declaring config directory.
  const baseUrl = typeof tc.baseUrl === 'string' ? absolute('.', tc.baseUrl) : undefined;
  const patterns: Array<{ key: string; rank: number; targets: string[] }> = [];
  if (tc.paths && typeof tc.paths === 'object') {
    const dir = baseUrl ?? (tc.pathsDir as string);
    for (const [key, targets] of Object.entries(tc.paths)) {
      const star = key.indexOf('*');
      if (!Array.isArray(targets) || (star >= 0 && key.includes('*', star + 1))) continue;
      patterns.push({
        key,
        rank: star < 0 ? Infinity : star,
        targets: targets.filter((t): t is string => typeof t === 'string' && t !== '').map((t) => absolute(dir, t)),
      });
    }
  }
  patterns.sort((a, b) => (a.rank === b.rank ? 0 : b.rank - a.rank));
  const pairs = patterns.flatMap(({ key, targets }) => targets.flatMap((target) => [key, target]));
  if (baseUrl !== undefined) pairs.push('*', path.posix.join(baseUrl, '*'));
  return pairs.length > 0 ? pairs : undefined;
}

// The files that the path mapping offers for a specifier, in order.
function mappedPaths(pairs: string[] | undefined, spec: string): string[] {
  const found: string[] = [];
  let matched: string | undefined;
  for (let i = 0; pairs && i < pairs.length; i += 2) {
    const [key, target] = [pairs[i], pairs[i + 1]];
    if (matched !== undefined && matched !== key) break;
    const star = key.indexOf('*');
    const [head, tail] = star < 0 ? [key, ''] : [key.slice(0, star), key.slice(star + 1)];
    if (star < 0 ? spec !== key : spec.length < head.length + tail.length || !spec.startsWith(head) || !spec.endsWith(tail)) continue;
    matched = key;
    found.push(path.posix.normalize(target.replace('*', () => (star < 0 ? '' : spec.slice(head.length, spec.length - tail.length)))));
  }
  return found;
}

// The path mapping in the form that the resolver of the analyzer reads.
function analyzerTsconfig(pairs: string[] | undefined): import('../../analyzer/index.js').TsconfigInfo | undefined {
  if (!pairs) return undefined;
  const paths: Record<string, Array<{ pattern: string; baseDir: string }>> = {};
  for (let i = 0; i < pairs.length; i += 2) (paths[pairs[i]] ??= []).push({ pattern: pairs[i + 1], baseDir: path.isAbsolute(pairs[i + 1]) ? '/' : '' });
  return { baseUrl: null, paths };
}

// The config that applies to a build, which is the one nearest to its first entry unless `tsconfig` names one.
function locateTsconfig(options: BundlerTypes.BundleOptions, cwd: string, firstEntry: string): string | null {
  const vfiles = options.files && typeof options.files === 'object' ? options.files : null;
  if (typeof options.tsconfig === 'string') {
    if (vfiles && existsVirtualOrDisk(options.tsconfig, vfiles)) return options.tsconfig;
    return path.isAbsolute(options.tsconfig) ? options.tsconfig : path.resolve(cwd, options.tsconfig);
  }
  if (options.tsconfig === false) return null;
  firstEntry = firstEntry.replaceAll('\\', '/');
  if (/(?:^|\/)\.{0,2}$/.test(firstEntry)) firstEntry += '/index';
  else {
    const base = vfiles ? path.posix.normalize(firstEntry) : path.resolve(cwd, firstEntry);
    const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
    if (!existsVirtualOrDisk(base, vfiles) && !extensions.some(ext => existsVirtualOrDisk(base + ext, vfiles))) {
      const index = extensions.map(ext => base + '/index' + ext).find(file => existsVirtualOrDisk(file, vfiles));
      if (index) firstEntry = index;
    }
  }
  if (vfiles) {
    firstEntry = path.posix.normalize(firstEntry);
    const virtualFound = findNearestTsconfig(path.posix.dirname(firstEntry.split(path.sep).join('/')), vfiles);
    if (virtualFound) return virtualFound;
  }
  const resolvedEntry = path.isAbsolute(firstEntry) ? firstEntry : path.resolve(cwd, firstEntry);
  return findNearestTsconfig(path.dirname(resolvedEntry), vfiles);
}

function isUnsupportedJsxImportSource(src: string): boolean {
  const norm = src.trim().toLowerCase();
  return norm === 'solid-js' || norm.startsWith('solid-js/') || norm === 'vue' || norm.startsWith('@vue/');
}

function resolveTsconfig(
  options: BundlerTypes.BundleOptions,
  cwd: string,
  entries: string[]
): { jsxMode: number; jsxImportSource: string | undefined; jsxError: string | null; pathPairs: string[] | undefined } {
  const vfiles = options.files && typeof options.files === 'object' ? options.files : null;
  const tsconfigPath = locateTsconfig(options, cwd, entries[0]);
  const tc = tsconfigPath ? readTsconfigCompilerOptions(tsconfigPath, new Set(), vfiles) : {};

  const pathPairs = tsconfigPathPairs(tsconfigPath, tc, Boolean(vfiles));

  const explicitJsx = options.jsx !== undefined;
  const explicitImportSource = options.jsxImportSource !== undefined;
  const rawJsx = explicitJsx ? options.jsx : tc.jsx;
  const rawImportSource = explicitImportSource ? options.jsxImportSource : tc.jsxImportSource;
  const sourceNote = !explicitJsx && !explicitImportSource && tsconfigPath ? ` (from ${tsconfigPath})` : '';

  let jsxMode: number = JSX_MODE.AUTOMATIC;
  let jsxImportSource: string | undefined;
  let jsxError: string | null = null;

  if (typeof rawImportSource === 'string' && rawImportSource.trim().length > 0) {
    jsxImportSource = rawImportSource.trim();
    if (isUnsupportedJsxImportSource(jsxImportSource)) {
      jsxError = `Unsupported jsxImportSource "${jsxImportSource}"${sourceNote}; pulsec-bundle does not support custom compiler JSX runtimes (e.g. Solid/Vue)`;
    }
  }

  if (rawJsx !== undefined && rawJsx !== null && rawJsx !== '') {
    if (typeof rawJsx !== 'string') {
      throw new Error(`Unsupported jsx option: ${String(rawJsx)}`);
    }
    const norm = rawJsx.trim().toLowerCase();
    if (norm === 'solid' && explicitJsx) {
      jsxMode = JSX_MODE.SOLID;
      if (jsxImportSource && jsxImportSource.toLowerCase() === 'solid-js') jsxError = null;
      else if (jsxImportSource) jsxError = 'Solid JSX requires jsxImportSource "solid-js"';
    } else if (norm === 'automatic' || norm === 'react-jsx') {
      jsxMode = JSX_MODE.AUTOMATIC;
    } else if (norm === 'classic' || norm === 'react') {
      jsxMode = JSX_MODE.CLASSIC;
    } else if (norm === 'preserve' || norm === 'react-native' || norm === 'react-jsxdev') {
      if (!jsxError) {
        const extra = jsxImportSource ? ` with jsxImportSource "${jsxImportSource}"` : '';
        jsxError = `Unsupported jsx mode "${rawJsx}"${extra}${sourceNote}; configure jsx: "automatic" or pre-compile JSX before bundling`;
      }
    } else {
      throw new Error(`Unsupported jsx option: ${rawJsx}`);
    }
  }

  if (jsxError && (explicitJsx || explicitImportSource)) {
    throw new Error(jsxError);
  }

  return { jsxMode, jsxImportSource, jsxError, pathPairs };
}

function defaultConcurrency(override?: number): number {
  if (typeof override === 'number' && override >= 1) return Math.floor(override);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(16, cpus));
}

function normalizeFormat(fmt?: string): number {
  if (fmt === 'cjs' || fmt === 'commonjs') return FORMAT.CJS;
  if (fmt === 'iife') return FORMAT.IIFE;
  if (fmt === undefined || fmt === 'esm' || fmt === 'es') return FORMAT.ESM;
  throw new Error(`Unsupported bundle format: ${fmt}`);
}

function buildNativeConfig(options: Partial<BundlerTypes.BundleOptions> = {}): NativeBundleConfig {
  const entries = Array.isArray(options.entries)
    ? options.entries
    : (options.entry ? [options.entry] : []);
  if (entries.length === 0) {
    throw new Error('bundle() requires `entry` or non-empty `entries`');
  }

  let flags = 0;
  if (options.treeshake !== false) flags |= FLAG.TREESHAKE;
  if (options.minify === true) flags |= FLAG.MINIFY;
  if (options.splitting === true) flags |= FLAG.SPLITTING;
  if (options.sourceMap === true || options.sourcemap === true) flags |= FLAG.SOURCEMAP;
  if (options.keepNames === true) flags |= FLAG.KEEP_NAMES;
  if (options.legalComments === 'inline' || options.keepLegalComments === true) flags |= FLAG.KEEP_LEGAL;
  if (options.resolveNodeModules !== false) flags |= FLAG.RESOLVE_NM;
  if (options.hmr === true) flags |= FLAG.HMR_RUNTIME;

  const { platform, conditions } = packageResolution(options);
  flags |= PLATFORM_FLAG[platform];

  const cfg: NativeBundleConfig = {
    entries: entries.map(String),
    cwd: options.cwd ? path.resolve(options.cwd) : process.cwd(),
    format: normalizeFormat(options.format),
    flags,
    concurrency: defaultConcurrency(options.concurrency),
  };

  const jsxCfg = resolveTsconfig(options, cfg.cwd, cfg.entries);
  if (jsxCfg.jsxMode !== JSX_MODE.AUTOMATIC) cfg.jsxMode = jsxCfg.jsxMode;
  if (jsxCfg.jsxImportSource) cfg.jsxImportSource = jsxCfg.jsxImportSource;
  if (jsxCfg.jsxError) cfg.jsxError = jsxCfg.jsxError;
  if (jsxCfg.pathPairs) cfg.pathPairs = jsxCfg.pathPairs;

  if (typeof options.globalName === 'string' && options.globalName.length > 0) {
    cfg.globalName = options.globalName;
  }

  if (Array.isArray(options.external) && options.external.length > 0) {
    cfg.external = options.external.map(String);
  }

  if (conditions.length > 0) cfg.conditions = conditions;

  if (options.define && typeof options.define === 'object') {
    const keys = Object.keys(options.define);
    if (keys.length > 0) {
      cfg.defineKeys = keys;
      cfg.defineVals = keys.map((k) => String(options.define![k]));
    }
  }

  if (options.files && typeof options.files === 'object') {
    const paths = Object.keys(options.files);
    if (!paths.length) throw new Error('Unresolved entry in empty virtual file map');
    cfg.vfilePaths = paths;
    cfg.vfileContents = paths.map((p) => options.files![p]);
  }

  return cfg;
}

// The source map names the file it describes, and the code may name its map.
function renameChunk(chunk: BundlerTypes.BundleChunk, fileName: string): BundlerTypes.BundleChunk {
  const renamed: BundlerTypes.BundleChunk = { ...chunk, fileName };
  if (typeof chunk.map === 'string') {
    const map = JSON.parse(chunk.map) as { file?: unknown };
    if (map.file === chunk.fileName) {
      map.file = fileName;
      renamed.map = JSON.stringify(map);
    }
  }
  const url = `//# sourceMappingURL=${chunk.fileName}.map`;
  if (typeof chunk.code === 'string' && chunk.code.trimEnd().endsWith(url)) {
    const at = chunk.code.lastIndexOf(url);
    renamed.code = `${chunk.code.slice(0, at)}//# sourceMappingURL=${fileName}.map${chunk.code.slice(at + url.length)}`;
  }
  return renamed;
}

// The native bundler names the sources of a map by the path it read them from. On disk that is an absolute path, which
// a map must not carry to another machine: it is written relative to the directory of the map. Both sides are taken
// through symbolic links, because `..` leaves the real directory. A virtual file keeps the name it was given.
function relativeMapSources(chunks: BundlerTypes.BundleChunk[], outDir: string): void {
  const realDirs = new Map<string, string>();
  const realDir = (dir: string): string => {
    let real = realDirs.get(dir);
    if (real === undefined) {
      try {
        real = fs.realpathSync(dir);
      } catch {
        // The output directory may not exist yet.
        const parent = path.dirname(dir);
        real = parent === dir ? dir : path.join(realDir(parent), path.basename(dir));
      }
      realDirs.set(dir, real);
    }
    return real;
  };
  const open = '"sources":[';
  const close = '],"sourcesContent":[';
  for (const chunk of chunks) {
    if (typeof chunk.map !== 'string') continue;
    // Only the list of sources is parsed: a quote inside a JSON string is escaped, so neither marker occurs in one.
    const from = chunk.map.indexOf(open) + open.length;
    const to = chunk.map.indexOf(close, from);
    if (from < open.length || to < 0) continue;
    const mapDir = realDir(path.dirname(path.join(outDir, chunk.fileName)));
    const sources = (JSON.parse(`[${chunk.map.slice(from, to)}]`) as string[]).map((source) => {
      if (!path.isAbsolute(source)) return source;
      const file = path.join(realDir(path.dirname(source)), path.basename(source));
      return path.relative(mapDir, file).replaceAll(path.sep, '/');
    });
    chunk.map = chunk.map.slice(0, from) + JSON.stringify(sources).slice(1, -1) + chunk.map.slice(to);
  }
}

// Without splitting no chunk can import another, so each entry gets a bundle of its own that holds every module it
// reaches. A module that two entries share is in both, and runs once in each.
function bundleEachEntry(cfg: NativeBundleConfig): NativeBundleResult {
  const merged: NativeBundleResult = { chunks: [], totalModules: 0, liveModules: 0 };
  const taken = new Set<string>();
  const done = new Set<string>();
  for (const entry of cfg.entries) {
    const res = callNative({ ...cfg, entries: [entry] });
    // The same module named twice (`e.mjs`, `./e.mjs`, `e`) is one entry. The native resolver decides what is
    // the same: it knows the extensions it completes and which virtual files are distinct.
    const resolved = res.chunks.find((chunk) => chunk.isEntry)?.entryPoint ?? undefined;
    if (resolved !== undefined) {
      if (done.has(resolved)) continue;
      done.add(resolved);
    }
    for (const chunk of res.chunks) {
      // Two entries with the same base name: the later one takes a numbered name, as with splitting.
      let fileName = chunk.fileName;
      for (let n = 1; taken.has(fileName); n++) fileName = chunk.fileName.replace(/(\.[^.]*)?$/, `-${n}$1`);
      taken.add(fileName);
      merged.chunks.push(fileName === chunk.fileName ? chunk : renameChunk(chunk, fileName));
    }
    merged.totalModules += res.totalModules;
    merged.liveModules += res.liveModules;
  }
  // Shared dependencies across distinct entries must be counted once in graph-wide module totals, matching splitting: true.
  if (done.size > 1) {
    const whole = callNative(cfg);
    merged.totalModules = whole.totalModules;
    merged.liveModules = whole.liveModules;
  }
  return merged;
}

// Use the analyzer's ordered edges so comments, strings and type imports never
// become assets. Keep CSS out of the JS parser by blanking only the corresponding imports.
function collectStyles(cfg: NativeBundleConfig, options: Partial<BundlerTypes.BundleOptions>): Map<string, string[]> {
  const virtual = Boolean(cfg.vfilePaths?.length);
  if (virtual && !cfg.vfilePaths!.some(file => file.endsWith('.css'))) return new Map();
  const local = !__dirname.includes(`${path.sep}node_modules${path.sep}`);
  const analyzer = (local ? require('../../analyzer/dist/index.cjs') : require('@pulsec/analyzer')) as typeof import('../../analyzer/index.js');
  const files = virtual ? options.files : undefined;
  const packageStyles = createPackageResolver(analyzer, options, {
    fileMap: files, resolveNodeModules: options.resolveNodeModules !== false, runtimeOnly: true,
  });
  const mappedStyle = (spec: string, importer: string) => /(?:^|[\\/])node_modules[\\/]/.test(importer)
    ? packageStyles.resolve(importer, spec).path ?? undefined
    : mappedPaths(cfg.pathPairs, spec)
    .find((file) => existsVirtualOrDisk(file, virtual ? options.files! : null));
  const isStyle = (spec: string, importer: string) => spec.endsWith('.css') &&
    (spec.startsWith('.') || path.isAbsolute(spec) || mappedStyle(spec, importer) !== undefined);
  const external = (spec: string) => cfg.external?.some(prefix => spec === prefix || spec.startsWith(prefix + '/')) ?? false;
  const resolver = createPackageResolver(analyzer, options, {
    fileMap: files,
    external: spec => spec.endsWith('.css') || external(spec),
    resolveNodeModules: options.resolveNodeModules !== false,
    runtimeOnly: true,
    tsconfig: analyzerTsconfig(cfg.pathPairs),
  });
  const entries = cfg.entries.map(entry => {
    const file = virtual ? path.posix.normalize(entry) : path.resolve(cfg.cwd, entry);
    if (/(?:^|\/)\.{0,2}$/.test(entry)) {
      return resolver.resolve(path.join(file, 'index'), './').path ?? file;
    }
    return resolver.resolve(file, './' + path.basename(file)).path ?? file;
  });
  const graph = analyzer.buildDependencyGraph({ entries, files, resolver, concurrency: cfg.concurrency });

  const styles = new Set<string>();
  const seen = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const edge of graph.nodes.get(file)?.edges ?? []) {
      if (edge.isTypeOnly || edge.isResolve) continue;
      if (edge.kind === 'import' && isStyle(edge.specifier, file) && !external(edge.specifier)) {
        if (edge.bindings?.length) throw new Error('CSS imports must be side-effect only: ' + edge.specifier);
        const stylePath = !edge.specifier.startsWith('.') && !path.isAbsolute(edge.specifier)
          ? mappedStyle(edge.specifier, file)!
          : virtual
          ? (path.posix.isAbsolute(edge.specifier) ? path.posix.normalize(edge.specifier) : path.posix.join(path.posix.dirname(file), edge.specifier))
          : (path.isAbsolute(edge.specifier) ? edge.specifier : path.join(path.dirname(file), edge.specifier));
        styles.add(stylePath);
      } else if (edge.to) visit(edge.to);
    }
  }
  const byEntry = new Map<string, string[]>();
  const modules = new Set<string>();
  for (const entry of graph.entries) {
    seen.clear();
    styles.clear();
    visit(entry);
    if (styles.size) byEntry.set(entry, [...styles]);
    for (const file of seen) modules.add(file);
  }
  if (!byEntry.size) return byEntry;

  // Overlay only edited modules so native disk resolution retains package metadata.
  const sources = new Map<string, string | Uint8Array>();
  if (virtual) {
    for (const [name, source] of Object.entries(options.files!)) sources.set(path.posix.normalize(name.replaceAll('\\', '/')), source);
  } else {
    cfg.entries = graph.entries;
    cfg.flags |= DISK_OVERLAY
  }
  for (const file of modules) {
    const imports = graph.nodes.get(file)?.analysis?.imports ?? [];
    const source = virtual ? sources.get(file) : fs.readFileSync(file);
    if (!source) continue;
    let text: string | undefined;
    let bytes: Buffer | undefined;
    for (const imp of imports) {
      if (imp.kind === 'type' || !isStyle(imp.specifier, file) || external(imp.specifier)) continue;
      if (typeof source !== 'string') {
        bytes ??= Buffer.from(source);
        for (let i = imp.start; i < imp.end; i++) {
          if (bytes[i] !== 10 && bytes[i] !== 13) bytes[i] = 32;
        }
        continue;
      }
      text ??= source;
      const blank = text.slice(imp.start, imp.end).replace(/[^\r\n]/g, ' ');
      text = text.slice(0, imp.start) + blank + text.slice(imp.end);
    }
    if (bytes || text !== undefined) sources.set(file, bytes ?? text!);
  }
  cfg.vfilePaths = [...sources.keys()];
  cfg.vfileContents = [...sources.values()];
  return byEntry;
}

// The style sheets and every file that they import by a relative path.
function styleInputs(styles: Iterable<string>): Set<string> {
  const files = new Set(styles);
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const [, spec] of text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)) {
      if (!/^[a-z][a-z\d+.-]*:|^\/\//i.test(spec)) files.add(path.resolve(path.dirname(file), spec));
    }
  }
  return files;
}

// Refuse to write a bundle over a file that it was built from. Files are compared by identity, not by name: a symbolic
// link, a hard link or a different letter case may lead to the same file. Only an output that exists can be an input.
function assertInputsKept(cfg: NativeBundleConfig, outputs: string[], styles: Iterable<string>): void {
  const identity = (file: string): string | undefined => {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  const existing = new Map<string, string>();
  for (const output of outputs) {
    const id = identity(output);
    if (id !== undefined) existing.set(id, output);
  }
  if (existing.size === 0) return;
  // The source maps name every module of the graph, also one of which nothing is left in the output.
  const graph = callNative({ ...cfg, format: FORMAT.ESM, flags: cfg.flags | FLAG.SOURCEMAP });
  const modules = graph.chunks.flatMap((chunk) => typeof chunk.map === 'string' ? (JSON.parse(chunk.map) as { sources: string[] }).sources : []);
  for (const input of [...modules, ...styleInputs(styles)]) {
    const id = identity(path.resolve(cfg.cwd, input));
    const output = id === undefined ? undefined : existing.get(id);
    if (output !== undefined) {
      throw new Error(`Refusing to overwrite input file ${input} with output ${output}; choose a different output directory`);
    }
  }
}

/**
 * Bundle one or more JS/TS/TSX entry points in a single native C11+SIMD pass.
 */
function bundle(options: Partial<BundlerTypes.BundleOptions> = {}): BundlerTypes.BundleResult {
  if (options.files) {
    const normalize = (name: string) => path.posix.normalize(name.replaceAll('\\', '/'));
    options = {
      ...options,
      files: Object.fromEntries(Object.entries(options.files).map(([name, source]) => [normalize(name), source])),
      // Keep final dot components until the resolver has classified the entry.
      entry: options.entry?.replaceAll('\\', '/'),
      entries: options.entries?.map(name => name.replaceAll('\\', '/')),
    };
  }
  const cfg = buildNativeConfig(options);
  const run = () => cfg.entries.length > 1 && options.splitting !== true ? bundleEachEntry(cfg) : callNative(cfg);
  let res: NativeBundleResult;
  let cssAssets: BundlerTypes.BundleChunk[] | undefined;
  let styleFiles: string[] = [];
  try {
    res = run();
  } catch (err) {
    // Keep JS-only builds on the native fast path.
    if (!(err instanceof Error) || !/^Unsupported asset import '.*\.css' /.test(err.message)) throw err;
    const styles = collectStyles(cfg, options);
    if (!styles.size) throw err;
    styleFiles = [...styles.values()].flat();
    res = run();
    const css = (__dirname.includes(`${path.sep}node_modules${path.sep}`) ? require('@pulsec/css') : require('../../css/dist/index.cjs')) as typeof import('../../css/index.js');
    cssAssets = [];
    for (const entry of res.chunks) {
      if (!entry.isEntry || !entry.entryPoint) continue;
      const entries = styles.get(entry.entryPoint) ?? styles.get(path.posix.normalize(entry.entryPoint.replaceAll('\\', '/')));
      if (!entries) continue;
      const fileName = entry.fileName.replace(/\.[^.]+$/, '.css');
      const { code } = css.bundleCss({
        entries,
        cwd: cfg.cwd,
        vfiles: options.files,
        minify: options.minify,
        legalComments: cfg.flags & FLAG.KEEP_LEGAL ? 'inline' : 'none',
        outdir: options.outDir ? path.resolve(options.outDir) : cfg.cwd,
      });
      cssAssets.push({ fileName, code, entryPoint: entry.entryPoint, isEntry: false, isDynamicEntry: false, map: null });
    }
    res.chunks.push(...cssAssets);
  }

  if (cfg.flags & FLAG.SOURCEMAP && !options.files) {
    relativeMapSources(res.chunks, options.outDir ? path.resolve(options.outDir) : cfg.cwd);
  }

  if (options.write === true && options.outDir) {
    const outDir = path.resolve(options.outDir);
    if (!options.files) {
      const outputs = res.chunks.flatMap((ch) => {
        const outPath = path.join(outDir, ch.fileName);
        return ch.map ? [outPath, `${outPath}.map`] : [outPath];
      });
      assertInputsKept(cfg, outputs, styleFiles);
    }
    writeOutputs(outDir, [process.cwd(), cfg.cwd], res.chunks.flatMap((ch) => {
      const code = { name: ch.fileName, text: ch.code };
      return ch.map ? [code, { name: `${ch.fileName}.map`, text: ch.map }] : [code];
    }));
  }

  const code = res.chunks.length > 0 ? res.chunks[0].code : '';
  const map = res.chunks.length > 0 ? res.chunks[0].map : null;
  return {
    code,
    map,
    chunks: res.chunks,
    ...(cssAssets && { cssAssets }),
    totalModules: res.totalModules,
    liveModules: res.liveModules,
  };
}

const {
  createBundler: _createBundler,
  createHmrRuntime,
  createDevServer: _createDevServer,
} = require('./hmr.cjs') as {
  createBundler: (options: BundlerTypes.BundleOptions, bundleFn: typeof bundle, graphTsconfig: typeof hmrTsconfig) => BundlerTypes.BundlerContext;
  createHmrRuntime: typeof BundlerTypes.createHmrRuntime;
  createDevServer: (options: BundlerTypes.DevServerOptions, bundleFn: typeof bundle, graphTsconfig: typeof hmrTsconfig) => BundlerTypes.DevServer;
};

// The tsconfig whose path mapping the module graph of a dev build follows. On disk it is a path, because the graph reads
// the file again when it changes.
function hmrTsconfig(options: BundlerTypes.BundleOptions) {
  const entries = Array.isArray(options.entries) ? options.entries : (options.entry ? [options.entry] : []);
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const cfg = resolveTsconfig(options, cwd, entries);
  const jsx: 'classic' | 'solid' | 'automatic' = cfg.jsxMode === JSX_MODE.CLASSIC ? 'classic' :
    cfg.jsxMode === JSX_MODE.SOLID ? 'solid' : 'automatic';
  return {
    tsconfig: options.files ? analyzerTsconfig(cfg.pathPairs) : locateTsconfig(options, cwd, entries[0]) ?? undefined,
    jsx, jsxImportSource: cfg.jsxImportSource, pathPairs: cfg.pathPairs,
  };
}

function createBundler(options: BundlerTypes.BundleOptions = {}): BundlerTypes.BundlerContext {
  return _createBundler(options, bundle, hmrTsconfig);
}

function createDevServer(options: BundlerTypes.DevServerOptions = {}): BundlerTypes.DevServer {
  return _createDevServer(options, bundle, hmrTsconfig);
}

module.exports = {
  bundle,
  createBundler,
  createHmrRuntime,
  createDevServer,
  FORMAT,
  FLAG,
};
