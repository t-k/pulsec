'use strict';

import type { SourceMapLike } from './source-map.cjs';

const fs = require('node:fs') as typeof import('node:fs');
const moduleApi = require('node:module') as typeof import('node:module') & {
  registerHooks?: (hooks: {
    resolve: ResolveHookSync;
    load: LoadHookSync;
  }) => { deregister?: () => void };
  _resolveFilename: ResolveFilename;
};
const path = require('node:path') as typeof import('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url') as typeof import('node:url');
const vm = require('node:vm') as typeof import('node:vm');
const { composeSourceMaps } = require('./source-map.cjs') as {
  composeSourceMaps(outer: SourceMapLike, inner: SourceMapLike): SourceMapLike;
};

type ResolveFilename = (
  request: string,
  parent?: { filename?: string | null } | null,
  isMain?: boolean,
  options?: { paths?: string[] },
) => string;

type CompileDiagnostic = {
  code?: string;
  message: string;
  start?: number;
  end?: number;
};

type CompileOptions = {
  file: string;
  mode: string;
  target: string;
  module: string;
  jsx?: string;
  sourceMap?: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
};

type CompileResult = {
  code: string | null;
  backend: string;
  sourceMap: SourceMapLike | null;
  diagnostics?: CompileDiagnostic[];
};

type PulsecCompilerModule = {
  compile(code: string | Buffer, options: CompileOptions): CompileResult;
};

type NodeError = Error & {
  code?: string;
  diagnostics?: CompileDiagnostic[];
};

export interface NodeLoaderOptions {
  mode?: string;
  target?: string;
  jsx?: string;
  sourceMap?: boolean;
  experimentalDecorators?: boolean;
  emitDecoratorMetadata?: boolean;
  includeJs?: boolean;
  includeNodeModules?: boolean;
  maxCacheSize?: number;
  cache?: false | LoaderFsCache;
}

export interface TransformFileOptions extends NodeLoaderOptions {
  format?: 'module' | 'commonjs';
}

export interface TransformFileResult {
  code: string;
  format: 'module' | 'commonjs';
  backend: string;
  sourceMap: SourceMapLike | null;
}

export interface ResolveContext {
  conditions: string[];
  importAttributes: Record<string, string>;
  parentURL?: string;
}

export interface ResolveResult {
  url: string;
  format?: string | null;
  shortCircuit?: boolean;
}

export type ResolveHookSync = (
  specifier: string,
  context: ResolveContext,
  nextResolve: (specifier: string, context?: ResolveContext) => ResolveResult,
) => ResolveResult;

export interface LoadContext {
  conditions: string[];
  format?: string | null;
  importAttributes: Record<string, string>;
}

export interface LoadResult {
  format: string;
  source?: string | ArrayBuffer | ArrayBufferView;
  shortCircuit?: boolean;
}

export type LoadHookSync = (
  url: string,
  context: LoadContext,
  nextLoad: (url: string, context?: LoadContext) => LoadResult,
) => LoadResult;

export interface LoaderRegistration {
  unregister(): void;
  clearCache(): void;
  cache: LoaderFsCache | null;
  hooks: {
    resolve: ResolveHookSync;
    load: LoadHookSync;
  };
}

interface DirCacheEntry {
  files: Set<string>;
  dirs: Set<string>;
  mtimeMs: number;
}

interface TransformCacheEntry {
  mtimeMs: number;
  size: number;
  result: TransformFileResult;
}

let pulsecDir: string | null = null;
function loadPulsec(): PulsecCompilerModule {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      const resolved = require.resolve('../../../dist/compiler.cjs');
      pulsecDir = path.dirname(resolved);
      return require(resolved) as PulsecCompilerModule;
    } catch (err) {
      if (!err || (err as NodeError).code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  const resolved = require.resolve('pulsec');
  pulsecDir = path.dirname(resolved);
  return require(resolved) as PulsecCompilerModule;
}

const { compile } = loadPulsec();
const selfDir = __dirname;

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.jsx'];
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.mts', 'index.cts', 'index.jsx'];

function isInternalLoaderOrCompilerPath(filePath: string): boolean {
  if (filePath.startsWith(selfDir + path.sep)) return true;
  if (pulsecDir && filePath.startsWith(pulsecDir + path.sep)) return true;
  return false;
}

function directoryRequest(request: string): boolean {
  return /(?:^|\/)(?:\.{1,2})?$/.test(path.sep === '\\' ? request.replaceAll('\\', '/') : request);
}

function isRelativeOrAbsPath(spec: string): boolean {
  return spec.startsWith('./')
    || spec.startsWith('../')
    || spec === '.'
    || spec === '..'
    || spec.startsWith('/')
    || spec.startsWith('file:');
}

function splitUrlSuffix(spec: string): { base: string; suffix: string } {
  const qIdx = spec.indexOf('?');
  const hIdx = spec.indexOf('#');
  let cut = -1;
  if (qIdx >= 0 && hIdx >= 0) cut = Math.min(qIdx, hIdx);
  else if (qIdx >= 0) cut = qIdx;
  else if (hIdx >= 0) cut = hIdx;
  if (cut < 0) return { base: spec, suffix: '' };
  return { base: spec.slice(0, cut), suffix: spec.slice(cut) };
}

/** TypeScriptのファイルか。ここからの`./b.js`は、TypeScriptの慣習どおり`b.ts`を先に探す。 */
function isTypeScriptPath(filePath: string): boolean {
  return /\.(?:tsx?|[mc]ts)$/i.test(filePath);
}

/** Node.js自身がTypeScriptに頼らずに見つけるファイルがあるか。拡張子とindexを補うのは`require()`と入口だけ。 */
function hasNativeTarget(basePath: string, completes: boolean): boolean {
  if (!completes) return hasFileDirect(basePath);
  // Let Node handle package main and all native index extensions without re-entering our resolver.
  try {
    (originalResolveFilename ?? moduleApi._resolveFilename).call(moduleApi, basePath, null);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    return false;
  }
}

function isInNodeModules(filePath: string): boolean {
  return filePath.includes('/node_modules/') || filePath.includes('\\node_modules\\');
}

function getTransformableExt(filePath: string, includeJs: boolean): string | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return null;
  if (lower.endsWith('.ts')) return '.ts';
  if (lower.endsWith('.tsx')) return '.tsx';
  if (lower.endsWith('.mts')) return '.mts';
  if (lower.endsWith('.cts')) return '.cts';
  if (lower.endsWith('.jsx')) return '.jsx';
  if (includeJs) {
    if (lower.endsWith('.js')) return '.js';
    if (lower.endsWith('.mjs')) return '.mjs';
    if (lower.endsWith('.cjs')) return '.cjs';
  }
  return null;
}

function hasFileDirect(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function resolveCandidateUncached(basePath: string): string | null {
  if (/\.mjs$/i.test(basePath)) {
    const mts = basePath.replace(/\.mjs$/i, '.mts');
    if (hasFileDirect(mts)) return mts;
  } else if (/\.cjs$/i.test(basePath)) {
    const cts = basePath.replace(/\.cjs$/i, '.cts');
    if (hasFileDirect(cts)) return cts;
  } else if (/\.jsx$/i.test(basePath)) {
    const tsx = basePath.replace(/\.jsx$/i, '.tsx');
    if (hasFileDirect(tsx)) return tsx;
  } else if (/\.js$/i.test(basePath)) {
    const ts = basePath.replace(/\.js$/i, '.ts');
    if (hasFileDirect(ts)) return ts;
    const tsx = basePath.replace(/\.js$/i, '.tsx');
    if (hasFileDirect(tsx)) return tsx;
  }

  if (hasFileDirect(basePath)) return basePath;
  for (let i = 0; i < TS_EXTENSIONS.length; i++) {
    const c = basePath + TS_EXTENSIONS[i];
    if (hasFileDirect(c)) return c;
  }

  try {
    if (fs.statSync(basePath).isDirectory()) {
      for (let i = 0; i < INDEX_FILES.length; i++) {
        const full = path.join(basePath, INDEX_FILES[i]);
        if (hasFileDirect(full)) return full;
      }
    }
  } catch {
    // not a directory
  }
  return null;
}

function getPackageTypeUncached(filePath: string): 'module' | 'commonjs' | null {
  let cur = path.dirname(filePath);
  while (true) {
    const pkgPath = path.join(cur, 'package.json');
    if (hasFileDirect(pkgPath)) {
      try {
        const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg && typeof pkg === 'object') {
          const pkgType = (pkg as { type?: unknown }).type;
          if (pkgType === 'module') return 'module';
          if (pkgType === 'commonjs') return 'commonjs';
        }
      } catch {
        // ignore malformed package.json
      }
      // Nearest package.json establishes the package boundary; do not walk past it.
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Exact V8 parser-based ESM syntax detector run on emitted JavaScript (types already stripped).
 * Attempts to parse the code inside a non-async CommonJS wrapper function via `vm.Script`
 * (parse-only, never executed). Any static `import`/`export`, `import.meta` (including inside
 * template interpolations), or top-level `await` causes a SyntaxError in the wrapper, whereas
 * `async () => await x`, `class { async m() { await x; } }`, and `module.exports` parse cleanly
 * as CommonJS.
 */
function detectEsmSyntaxInJs(code: string): boolean {
  try {
    // Strip leading shebang only for syntax detection so `#!` inside the wrapper does not trigger SyntaxError.
    const normalized = code.startsWith('#!') ? code.replace(/^#![^\r\n]*/, '') : code;
    // Parse-only inside a non-async CJS function wrapper.
    new vm.Script(`(function(exports, require, module, __filename, __dirname) {\n${normalized}\n})`);
    return false;
  } catch (err) {
    if (err instanceof SyntaxError) {
      return true;
    }
    return false;
  }
}

type DecoratorOptions = Pick<CompileOptions, 'experimentalDecorators' | 'emitDecoratorMetadata'>;

function readDecoratorOptions(file: string, seen: Set<string>): DecoratorOptions {
  if (seen.has(file)) return {};
  seen.add(file);
  const result: DecoratorOptions = {};
  try {
    // Match quoted strings first so comment markers and commas inside strings survive.
    const quoted = /"(?:[^"\\]|\\.)*"/g;
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      .replace(new RegExp(quoted.source + '|//[^\\r\\n]*|/\\*[\\s\\S]*?\\*/', 'g'), token => token.startsWith('"') ? token : ' ')
      .replace(new RegExp(quoted.source + '|,(?=\\s*[}\\]])', 'g'), token => token === ',' ? '' : token);
    const raw = JSON.parse(text);
    for (const spec of Array.isArray(raw.extends) ? raw.extends : [raw.extends]) {
      if (typeof spec !== 'string') continue;
      let parent: string;
      if (spec.startsWith('.') || path.isAbsolute(spec)) {
        parent = path.resolve(path.dirname(file), spec);
        if (!fs.existsSync(parent)) parent += '.json';
      } else {
        const resolve = moduleApi.createRequire(file).resolve;
        try { parent = resolve(spec + '/tsconfig.json'); }
        catch {
          try { parent = resolve(spec); }
          catch { continue; }
        }
      }
      Object.assign(result, readDecoratorOptions(parent, seen));
    }
    for (const key of ['experimentalDecorators', 'emitDecoratorMetadata'] as const) {
      const value = raw.compilerOptions?.[key];
      if (typeof value === 'boolean') result[key] = value;
    }
  } catch {
    // An unreadable config must not prevent loading an otherwise runnable file.
  }
  seen.delete(file);
  return result;
}

function decoratorOptions(dir: string, cache?: Map<string, DecoratorOptions>): DecoratorOptions {
  const hit = cache?.get(dir);
  if (hit) return hit;
  const file = path.join(dir, 'tsconfig.json');
  const parent = path.dirname(dir);
  const options = fs.existsSync(file) ? readDecoratorOptions(file, new Set())
    : parent === dir || path.basename(dir) === 'node_modules' ? {} : decoratorOptions(parent, cache);
  cache?.set(dir, options);
  return options;
}

/**
 * Per-directory cached resolver + package.json `"type"` lookup with bounded LRU transform cache.
 */
class LoaderFsCache {
  decoratorCache = new Map<string, DecoratorOptions>();
  maxTransformEntries: number;
  dirCache: Map<string, DirCacheEntry | null>;
  pkgTypeCache: Map<string, 'module' | 'commonjs' | null>;
  transformCache: Map<string, TransformCacheEntry>;
  stats: { hits: number; misses: number };

  constructor(options: { maxCacheSize?: number } = {}) {
    this.maxTransformEntries = options.maxCacheSize ?? 1024;
    this.dirCache = new Map();
    this.pkgTypeCache = new Map();
    this.transformCache = new Map();
    this.stats = { hits: 0, misses: 0 };
  }

  getDir(dirPath: string, forceRefresh = false): DirCacheEntry | null {
    let entry = this.dirCache.get(dirPath);
    if (entry !== undefined && !forceRefresh) return entry;
    try {
      const st = fs.statSync(dirPath);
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
        }
      }
      entry = { files, dirs, mtimeMs: st.mtimeMs };
    } catch {
      entry = null;
    }
    this.dirCache.set(dirPath, entry);
    return entry;
  }

  hasFile(candidatePath: string, allowRefresh = true): boolean {
    const dir = path.dirname(candidatePath);
    const base = path.basename(candidatePath);
    const entry = this.getDir(dir, false);
    if (entry && entry.files.has(base)) {
      if (!allowRefresh) {
        if (entry.dirs.has(base)) return hasFileDirect(candidatePath);
        return true;
      }
      // Verify file still exists on disk directly (coarse directory mtime ticks can match across delete+create).
      if (hasFileDirect(candidatePath)) return true;
      this.getDir(dir, true);
      return false;
    }
    if (!allowRefresh) return false;
    // Fast-path negative check without readdirSync unless the file now exists on disk.
    if (!hasFileDirect(candidatePath)) return false;
    this.getDir(dir, true);
    return true;
  }

  resolveCandidate(basePath: string): string | null {
    if (/\.mjs$/i.test(basePath)) {
      const mts = basePath.replace(/\.mjs$/i, '.mts');
      if (this.hasFile(mts)) return mts;
    } else if (/\.cjs$/i.test(basePath)) {
      const cts = basePath.replace(/\.cjs$/i, '.cts');
      if (this.hasFile(cts)) return cts;
    } else if (/\.jsx$/i.test(basePath)) {
      const tsx = basePath.replace(/\.jsx$/i, '.tsx');
      if (this.hasFile(tsx)) return tsx;
    } else if (/\.js$/i.test(basePath)) {
      const ts = basePath.replace(/\.js$/i, '.ts');
      if (this.hasFile(ts)) return ts;
      const tsx = basePath.replace(/\.js$/i, '.tsx');
      if (this.hasFile(tsx)) return tsx;
    }

    if (this.hasFile(basePath)) return basePath;
    for (let i = 0; i < TS_EXTENSIONS.length; i++) {
      const c = basePath + TS_EXTENSIONS[i];
      if (this.hasFile(c)) return c;
    }

    const parent = path.dirname(basePath);
    const base = path.basename(basePath);
    let parentEntry = this.getDir(parent, false);
    if (!parentEntry || !parentEntry.dirs.has(base)) {
      parentEntry = this.getDir(parent, true);
    }
    if (parentEntry && parentEntry.dirs.has(base)) {
      // Check directory mtime before scanning index candidates so higher-priority
      // additions (e.g. index.ts added next to cached index.tsx) take effect immediately.
      const subEntry = this.getDir(basePath, true);
      if (subEntry) {
        for (let i = 0; i < INDEX_FILES.length; i++) {
          if (subEntry.files.has(INDEX_FILES[i])) {
            const full = path.join(basePath, INDEX_FILES[i]);
            if (this.hasFile(full, false)) return full;
          }
        }
      }
    }
    return null;
  }

  getPackageType(filePath: string): 'module' | 'commonjs' | null {
    const startDir = path.dirname(filePath);
    const cached = this.pkgTypeCache.get(startDir);
    if (cached !== undefined) return cached;

    const visited: string[] = [];
    let cur = startDir;
    let found: 'module' | 'commonjs' | null = null;
    while (true) {
      const existing = this.pkgTypeCache.get(cur);
      if (existing !== undefined) {
        found = existing;
        break;
      }
      visited.push(cur);
      const entry = this.getDir(cur);
      if (entry && entry.files.has('package.json')) {
        try {
          const pkg: unknown = JSON.parse(fs.readFileSync(path.join(cur, 'package.json'), 'utf8'));
          if (pkg && typeof pkg === 'object') {
            const pkgType = (pkg as { type?: unknown }).type;
            if (pkgType === 'module') found = 'module';
            else if (pkgType === 'commonjs') found = 'commonjs';
          }
        } catch {
          // ignore malformed package.json
        }
        // Nearest package.json establishes the package boundary.
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    for (let i = 0; i < visited.length; i++) {
      this.pkgTypeCache.set(visited[i], found);
    }
    return found;
  }

  setTransform(key: string, entry: TransformCacheEntry): void {
    if (this.maxTransformEntries <= 0) return;
    if (this.transformCache.has(key)) {
      this.transformCache.delete(key);
    } else if (this.transformCache.size >= this.maxTransformEntries) {
      const oldest = this.transformCache.keys().next().value;
      if (oldest !== undefined) this.transformCache.delete(oldest);
    }
    this.transformCache.set(key, entry);
  }

  clear(): void {
    this.decoratorCache.clear();
    this.dirCache.clear();
    this.pkgTypeCache.clear();
    this.transformCache.clear();
    this.stats.hits = 0;
    this.stats.misses = 0;
  }
}

export type LoaderFsCacheType = LoaderFsCache;

function formatDiagnosticsError(filePath: string, diagnostics: CompileDiagnostic[]): SyntaxError {
  const details = diagnostics
    .map(d => `${d.code || 'COMPILE_ERROR'}: ${d.message}${d.start !== undefined ? ` [${d.start}..${d.end}]` : ''}`)
    .join('\n');
  const err = new SyntaxError(`@pulsec/node failed to compile "${filePath}":\n${details}`) as NodeError;
  err.diagnostics = diagnostics;
  return err;
}

function appendInlineSourceMap(code: string, sourceMap: SourceMapLike | null): string {
  if (!sourceMap) return code;
  const b64 = Buffer.from(JSON.stringify(sourceMap), 'utf8').toString('base64');
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${b64}\n`;
}

function cloneResult(res: TransformFileResult): TransformFileResult {
  const sm = res.sourceMap && typeof res.sourceMap === 'object'
    ? {
        ...res.sourceMap,
        ...(Array.isArray(res.sourceMap.sources) ? { sources: res.sourceMap.sources.slice() } : null),
        ...(Array.isArray(res.sourceMap.sourcesContent) ? { sourcesContent: res.sourceMap.sourcesContent.slice() } : null),
        ...(Array.isArray(res.sourceMap.names) ? { names: res.sourceMap.names.slice() } : null),
      }
    : res.sourceMap;
  return {
    code: res.code,
    format: res.format,
    backend: res.backend,
    sourceMap: sm,
  };
}

/** 対応するTypeScriptのAPIがないことだけを理由に、コンパイルできなかったか。 */
function lacksTypeScript(result: CompileResult): boolean {
  return result.code === null && (result.diagnostics ?? []).some(
    d => d.code === 'TYPESCRIPT_UNSUPPORTED_VERSION' || d.code === 'TYPESCRIPT_REQUIRED',
  );
}

/** 値としての`import()`の候補。文字列やコメントの中も拾うが、置き換えて必ず元に戻すので害はない。 */
const DYNAMIC_IMPORT = /(?<![\w$#]|(?<!\.\.)\.)import(?=\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)\s*)*\()/g;

// ESM emit retains an empty export for erased top-level declarations. Let
// the compiler parse TypeScript and V8 distinguish syntax from literal text.
function lostModuleDeclarations(source: string, erased: string, options: CompileOptions): boolean {
  if (!/\b(?:export|import(?!\s*\())\b/.test(source) || detectEsmSyntaxInJs(erased)) return false;
  const esm = compile(source, { ...options, file: neutralFileName(options.file), module: 'esm', sourceMap: false });
  if (esm.code !== null) return detectEsmSyntaxInJs(esm.code);
  // ESM emit can reject import-equals. Ask the CommonJS emitter whether it marked the module.
  const cjs = compile(source, { ...options, module: 'cjs', sourceMap: false });
  return cjs.code !== null && /^Object\.defineProperty\(exports, ["']__esModule["'],/m.test(cjs.code);
}

function hasDynamicImport(code: string): boolean {
  return code.search(DYNAMIC_IMPORT) >= 0;
}

/** `.cts`と`.cjs`の名前では、コンパイラがモジュールの構文を必ずCommonJSに変える。それを避けるための名前。 */
function neutralFileName(file: string): string {
  return file.replace(/\.c(ts|js)$/i, '.$1');
}

/**
 * CommonJSに変換する。コンパイラは`import()`も`require()`に変えるが、それではESMだけのパッケージやトップレベル`await`を
 * 持つモジュールを読めない。そこで型を消したコードの`import`を同じ長さの識別子に置き換えて変換し、最後に戻す。
 * 型を先に消すのは、`typeof import("x")`のような型の位置と区別するため。
 */
function compileCommonJs(raw: Buffer, options: CompileOptions, preserved?: CompileResult): CompileResult {
  if (!raw.includes('import')) return compile(raw, options);
  const source = raw.toString('utf8');
  if (!hasDynamicImport(source)) return compile(raw, options);
  const erased = preserved ?? compile(raw, { ...options, file: neutralFileName(options.file), module: 'preserve' });
  if (erased.code === null) return lacksTypeScript(erased) ? erased : compile(raw, options);
  const erasedCode = erased.code;
  if (!hasDynamicImport(erasedCode)) return compile(raw, options);
  const placeholder = [...'0123456789abcdefghijklmnopqrstuvwxyz'].map(char => `$imp${char}$`).find(name => !erasedCode.includes(name));
  if (placeholder === undefined) return compile(raw, options);
  const masked = erasedCode.replace(DYNAMIC_IMPORT, () => placeholder);
  const lostModuleSyntax = lostModuleDeclarations(source, erasedCode, options);
  const result = compile(lostModuleSyntax ? `${masked}\nexport {};\n` : masked, {
    file: options.file.replace(/\.[^.\\/]+$/, '.js'),
    mode: 'transform',
    target: 'esnext',
    module: 'cjs',
    ...(options.sourceMap ? { sourceMap: true } : null),
  });
  if (result.code === null) {
    // ESMの構文がなければ、型を消しただけのコードがそのままCommonJSとして動く。
    return lacksTypeScript(result) && !detectEsmSyntaxInJs(erasedCode) ? erased : result;
  }
  return {
    ...result,
    backend: erased.backend,
    code: result.code.replaceAll(placeholder, 'import'),
    sourceMap: result.sourceMap && erased.sourceMap ? composeSourceMaps(result.sourceMap, erased.sourceMap) : null,
  };
}

/** V8の版によって読めない構文。`mark`は、その構文なら必ず壊れ、文字列やコメントなら壊れない置き換えをする。 */
const NEW_SYNTAX = [
  {
    name: 'decorators',
    probe: '(class { @d m() {} })',
    hint: /@(?=[\w$([\\]|[^\0-\x7f])/,
    mark: (code: string) => code.replaceAll('@', '\u00a7'),
  },
  {
    name: '`accessor` fields',
    probe: '(class { accessor x })',
    hint: /\baccessor[ \t]+(?!(?:in|instanceof|of|as|is|satisfies)\b)(?=[\w$#"'[\\]|[^\0-\x7f])/,
    mark: (code: string) => code.replace(/\baccessor(?=[ \t])/g, 'accessor\u00a7'),
  },
  {
    name: '`using` declarations',
    probe: '{ using x = null }',
    hint: /\busing[ \t]+(?!(?:in|instanceof|of|as|satisfies)\b)(?=[\w$\\]|[^\0-\x7f])/,
    mark: (code: string) => code.replace(/\busing(?=[ \t])/g, 'using\u00a7'),
  },
];

let unreadableSyntax: typeof NEW_SYNTAX | undefined;

/** 実行中のV8が読めない構文のうち、ファイルが実際に使っているものの名前。 */
function findUnreadableSyntax(raw: Buffer, options: CompileOptions): string[] {
  unreadableSyntax ??= NEW_SYNTAX.filter(({ probe }) => {
    try {
      new vm.Script(probe);
      return false;
    } catch {
      return true;
    }
  });
  if (!raw.includes('@') && !raw.includes('accessor') && !raw.includes('using')) return [];
  const source = raw.toString('utf8');
  // 行頭からのコメントは先に除き、JSDocだけのファイルで余分にコンパイルしない。`*/`を含む行は残す。
  const lines = source.split(/[\r\n]+/).filter(line => !/^\s*(?:\*|\/\/|\/\*)/.test(line) || line.includes('*/')).join('\n');
  return unreadableSyntax.filter(({ name, hint, mark }) => {
    if (name === 'decorators' && options.experimentalDecorators) return false;
    if (!hint.test(lines)) return false;
    const marked = mark(source);
    const result = compile(marked, options);
    if (result.code !== null) return false;
    if (!lacksTypeScript(result)) return true;
    // TypeScriptがないと、構文に関係なく失敗し得る。型の消去で確かめ、それでも決まらなければ後の経路に任せる。
    const strip = { file: options.file, mode: 'strip', target: 'esnext', module: 'preserve' };
    return compile(source, strip).code !== null && compile(marked, strip).code === null;
  }).map(({ name }) => name);
}

/** V8が読めない構文を変換できないとき、構文の名前と対処を伝える診断。 */
function unreadableSyntaxDiagnostic(names: string[], mode: string): CompileDiagnostic {
  return {
    code: 'UNSUPPORTED_SYNTAX',
    message: `Node.js ${process.versions.node} cannot parse ${names.join(' and ')}. ${mode === 'strip'
      ? 'The strip mode keeps this syntax; use the transform mode, which lowers it.'
      : 'Lowering this syntax requires TypeScript 5.9.3-6.x; install typescript@6.'}`,
  };
}

/**
 * V8が読めるモジュールか。型の消去はデコレーターやaccessorをそのまま残すので、読み込みで壊れる前にここで弾く。
 */
function runsAsModule(code: string): boolean {
  const accepts = (text: string) =>
    compile(text, { file: 'module.mjs', mode: 'transform', target: 'esnext', module: 'preserve' }).code !== null;
  if (!accepts(code)) return false;
  if (!code.includes('@')) return true;
  // `§`はコメント、文字列、正規表現の中にしか書けない。`@`を置き換えても通るなら、`@`はデコレーターではない。
  if (accepts(code.replaceAll('@', '\u00a7'))) return true;
  // コンパイラは、V8がまだ読めないクラスのデコレーターを通す。CommonJSにすればV8自身に構文を確かめさせられる。
  const script = compile(code, { file: 'module.mjs', mode: 'transform', target: 'esnext', module: 'cjs' }).code;
  if (script === null) return false;
  try {
    new vm.Script(`(async function(exports, require, module) {\n${script.replace(/\bimport\s*\.\s*meta\b/g, '({})')}\n})`);
    return true;
  } catch {
    return false;
  }
}

/**
 * TypeScript 5.9〜6.xがない環境で、TypeScriptに頼る経路の代わりを探す。`pulsec`のCLIと同じく、モジュールの形を
 * 変えない変換と、位置を変えない型の消去(node-strip)を順に試す。どれも使えなければ元の失敗を返す。
 */
function compileWithoutTypeScript(
  raw: Buffer,
  failed: CompileResult,
  format: 'module' | 'commonjs' | null,
  options: CompileOptions,
): CompileResult {
  if (options.mode === 'strip' || !lacksTypeScript(failed)) return failed;
  const attempts: CompileOptions[] = [];
  // `import x = require()`と`export =`は、形を変えない変換ではCommonJSの書き方になり、モジュールの中では動かない。
  const interop = /\b(?:import\s+(?:type\s+)?[^\s'"{}*=;]+|export)\s*=(?!=)/.test(raw.toString('utf8'));
  if (options.module !== 'preserve' && !interop) attempts.push({ ...options, file: neutralFileName(options.file), module: 'preserve' });
  // 型の消去は新しい構文を残すので、古いtargetの代わりにはならない。
  if (options.target === 'esnext') attempts.push({ file: options.file, mode: 'strip', target: 'esnext', module: 'preserve' });
  for (const attempt of attempts) {
    const result = compile(raw, attempt);
    if (result.code === null) continue;
    // 型の消去は行と列を変えないのでソースマップが要らない。変換の結果には要る。
    if (options.sourceMap && attempt.mode !== 'strip' && !result.sourceMap) continue;
    const commonjs = !detectEsmSyntaxInJs(result.code);
    if (commonjs ? format !== 'module' || runsAsModule(result.code) : format !== 'commonjs' && runsAsModule(result.code)) return result;
  }
  return failed;
}

/**
 * Synchronously compiles a file on disk using pulsec's native V8 addon.
 */
function transformFile(
  filePath: string,
  options: TransformFileOptions = {},
  cache: LoaderFsCache | null = null,
): TransformFileResult | null {
  const absPath = path.resolve(filePath);
  const ext = getTransformableExt(absPath, Boolean(options.includeJs));
  if (!ext) return null;

  const st = fs.statSync(absPath);
  const mode = options.mode || 'transform';
  const jsx = options.jsx;
  let target = options.target || 'esnext';
  const emitMap = Boolean(options.sourceMap);
  const config = mode === 'strip' || options.experimentalDecorators === false ? {} : decoratorOptions(path.dirname(absPath), cache?.decoratorCache);
  const experimentalDecorators = options.experimentalDecorators ?? config.experimentalDecorators;
  const emitDecoratorMetadata = options.emitDecoratorMetadata ?? (experimentalDecorators && config.emitDecoratorMetadata);

  let format: 'module' | 'commonjs' | null = options.format || null;
  if (!format) {
    if (ext === '.mts' || ext === '.mjs') format = 'module';
    else if (ext === '.cts' || ext === '.cjs') format = 'commonjs';
    else format = cache ? cache.getPackageType(absPath) : getPackageTypeUncached(absPath);
  }

  const cacheKey = cache
    ? `${absPath}\0${format || 'auto'}\0${mode}\0${jsx || ''}\0${target}\0${emitMap ? 1 : 0}\0${experimentalDecorators ? 1 : 0}\0${emitDecoratorMetadata ? 1 : 0}`
    : null;

  if (cache && cacheKey) {
    const hit = cache.transformCache.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      cache.transformCache.delete(cacheKey);
      cache.transformCache.set(cacheKey, hit);
      cache.stats.hits++;
      return cloneResult(hit.result);
    }
    cache.stats.misses++;
  }

  const raw = fs.readFileSync(absPath);
  const buildOpts = (modFormat: string): CompileOptions => (mode === 'strip'
    ? {
        file: absPath,
        mode: 'strip',
        target: 'esnext',
        module: 'preserve',
      }
    : {
        file: absPath,
        mode,
        target,
        module: modFormat,
        ...(jsx !== undefined ? { jsx } : null),
        ...(emitMap ? { sourceMap: true } : null),
        ...(experimentalDecorators ? { experimentalDecorators: true } : null),
        ...(emitDecoratorMetadata ? { emitDecoratorMetadata: true } : null),
      });

  const unreadable = target === 'esnext' ? findUnreadableSyntax(raw, { ...buildOpts('preserve'), sourceMap: false }) : [];
  if (unreadable.length > 0) {
    if (mode === 'strip') throw formatDiagnosticsError(absPath, [unreadableSyntaxDiagnostic(unreadable, mode)]);
    // これらの構文を変換する最も新しいtarget。
    target = 'es2024';
  }
  const fail = (failed: CompileResult): never => {
    const diagnostics = failed.diagnostics || [];
    throw formatDiagnosticsError(absPath, unreadable.length > 0 && lacksTypeScript(failed)
      ? [...diagnostics, unreadableSyntaxDiagnostic(unreadable, mode)]
      : diagnostics);
  };

  let compileResult: CompileResult;
  if (!format) {
    // Package boundary has no explicit "type": compile once with module:'preserve' and
    // inspect the emitted JS with scope-aware ESM syntax detection.
    const preserved = compileWithoutTypeScript(raw, compile(raw, buildOpts('preserve')), null, buildOpts('preserve'));
    if (preserved.code === null) return fail(preserved);
    let esm = detectEsmSyntaxInJs(preserved.code);
    const runnable = !esm;
    if (esm && jsx !== 'classic' && (ext === '.jsx' || ext === '.tsx')) {
      // JSXの自動ランタイムは`import`文を足す。書かれたコード自体の形式は、`import`を足さない出力で判定する。
      const classic = compile(raw, { ...buildOpts('preserve'), jsx: 'classic', sourceMap: false });
      if (classic.code !== null) esm = detectEsmSyntaxInJs(classic.code);
    }
    if (esm) {
      format = 'module';
      compileResult = preserved;
    } else {
      format = 'commonjs';
      compileResult = mode === 'strip' ? preserved : compileCommonJs(raw, buildOpts('cjs'), preserved);
      // ESMの構文を含まないpreservedは、そのままCommonJSとして動く。
      if (runnable && lacksTypeScript(compileResult)) compileResult = preserved;
    }
  } else {
    const buildOptions = buildOpts(format === 'commonjs' ? 'cjs' : 'esm');
    const compiled = format === 'commonjs' && mode !== 'strip' ? compileCommonJs(raw, buildOptions) : compile(raw, buildOptions);
    compileResult = compileWithoutTypeScript(raw, compiled, format, buildOptions);
  }

  if (compileResult.code === null) return fail(compileResult);

  const finalCode = emitMap
    ? appendInlineSourceMap(compileResult.code, compileResult.sourceMap)
    : compileResult.code;

  const result: TransformFileResult = {
    code: finalCode,
    format,
    backend: compileResult.backend,
    sourceMap: compileResult.sourceMap,
  };

  if (cache && cacheKey) {
    cache.setTransform(cacheKey, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      result,
    });
  }
  return cloneResult(result);
}

function parseNodeOptionsArgs(str: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let inToken = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length) {
        cur += str[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        args.push(cur);
        cur = '';
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) args.push(cur);
  return args;
}

function hasPreserveSymlinksFlag(): boolean {
  if (process.execArgv.includes('--preserve-symlinks')) return true;
  const nodeOpts = process.env.NODE_OPTIONS || '';
  if (!nodeOpts) return false;
  return parseNodeOptionsArgs(nodeOpts).includes('--preserve-symlinks');
}

/**
 * Creates synchronous Node.js `module.registerHooks` callbacks backed by pulsec.
 */
function createHooks(options: NodeLoaderOptions = {}): {
  resolve: ResolveHookSync;
  load: LoadHookSync;
  cache: LoaderFsCache | null;
} {
  const { resolve, load, cache } = createLoader(options);
  return { resolve, load, cache };
}

function createLoader(options: NodeLoaderOptions): {
  resolve: ResolveHookSync;
  load: LoadHookSync;
  resolveRequire: RequireResolver;
  cache: LoaderFsCache | null;
} {
  const cache = options.cache === false ? null : (options.cache || new LoaderFsCache(options));
  const includeNodeModules = Boolean(options.includeNodeModules);
  const includeJs = Boolean(options.includeJs);

  /**
   * パスが指す、ローダーが変換するファイル。Node.js自身に任せるならnull。入口とJavaScriptの親は、実在するファイルを
   * そのまま使う。TypeScriptの親は`./b.js`から`b.ts`を先に探すが、それが親自身なら実在するJavaScriptを使う。
   */
  const resolveFile = (basePath: string, parentPath: string | null, viaRequire: boolean, directoryOnly: boolean): string | null => {
    const handles = (filePath: string) =>
      !isInternalLoaderOrCompilerPath(filePath) && (includeNodeModules || !isInNodeModules(filePath));
    if (!handles(basePath)) return null;
    let resolved: string | null;
    if ((parentPath === null || !isTypeScriptPath(parentPath)) && hasNativeTarget(directoryOnly ? basePath + path.sep : basePath, viaRequire)) {
      resolved = !directoryOnly && hasFileDirect(basePath) ? basePath : null;
    } else if (directoryOnly) {
      resolved = null;
      for (const name of INDEX_FILES) {
        const candidate = path.join(basePath, name);
        if (cache ? cache.hasFile(candidate) : hasFileDirect(candidate)) {
          resolved = candidate;
          break;
        }
      }
    } else {
      resolved = cache ? cache.resolveCandidate(basePath) : resolveCandidateUncached(basePath);
      if (resolved !== null && resolved === parentPath && hasFileDirect(basePath)) resolved = basePath;
    }
    if (!resolved || isInternalLoaderOrCompilerPath(resolved) || !getTransformableExt(resolved, includeJs)) return null;
    if (hasPreserveSymlinksFlag()) return resolved;
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };

  const resolveRequire: RequireResolver = (request, parentPath, paths) => {
    let directories: string[];
    if (path.isAbsolute(request)) directories = [''];
    else if (!/^\.\.?(?:\/|$)/.test(request) && !(path.sep === '\\' && /^\.\.?\\/.test(request))) return null;
    else if (Array.isArray(paths)) directories = paths;
    else directories = parentPath === null ? [] : [path.dirname(parentPath)];
    if (parentPath !== null && !includeNodeModules && isInNodeModules(parentPath)) return null;
    const directoryOnly = directoryRequest(request);
    for (const directory of directories) {
      const basePath = path.resolve(directory, request);
      const found = resolveFile(basePath, parentPath, true, directoryOnly);
      if (found) return found;
      // Node.jsが前のフォルダーで見つけるものを、後のフォルダーのTypeScriptで追い越さない。
      if (hasNativeTarget(directoryOnly ? basePath + path.sep : basePath, true)) return null;
    }
    return null;
  };

  const resolve: ResolveHookSync = (specifier, context, nextResolve) => {
    if (isRelativeOrAbsPath(specifier)) {
      const { base: cleanSpec, suffix } = splitUrlSuffix(specifier);
      let candidateBase: string | null = null;
      let parentPath: string | null = null;
      if (context?.parentURL?.startsWith('file:')) {
        parentPath = fileURLToPath(splitUrlSuffix(context.parentURL).base);
      }
      const conds = context?.conditions as unknown;
      const hasRequire = Array.isArray(conds)
        ? conds.includes('require')
        : conds instanceof Set
          ? conds.has('require')
          : false;
      const viaRequire = parentPath === null || hasRequire;
      if (cleanSpec.startsWith('file:')) {
        try {
          candidateBase = fileURLToPath(cleanSpec);
        } catch {
          candidateBase = null;
        }
      } else if (path.isAbsolute(cleanSpec) && viaRequire) {
        candidateBase = cleanSpec;
      } else if (parentPath !== null) {
        if (!path.isAbsolute(cleanSpec) && !includeNodeModules && isInNodeModules(parentPath)) {
          return nextResolve(specifier, context);
        }
        if (viaRequire) {
          candidateBase = path.resolve(path.dirname(parentPath), cleanSpec);
        } else {
          try {
            candidateBase = fileURLToPath(new URL(specifier, context.parentURL));
          } catch {
            return nextResolve(specifier, context);
          }
        }
      }

      if (candidateBase) {
        const found = resolveFile(candidateBase, parentPath, viaRequire, viaRequire && directoryRequest(cleanSpec));
        if (found) {
          return {
            url: `${pathToFileURL(found).href}${suffix}`,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  };

  const load: LoadHookSync = (url, context, nextLoad) => {
    if (!url.startsWith('file:')) {
      return nextLoad(url, context);
    }
    if (context && context.importAttributes && Object.keys(context.importAttributes).length > 0) {
      return nextLoad(url, context);
    }
    const { base: cleanUrl } = splitUrlSuffix(url);
    const filePath = fileURLToPath(cleanUrl);
    if (isInternalLoaderOrCompilerPath(filePath)) {
      return nextLoad(url, context);
    }
    if (!includeNodeModules && isInNodeModules(filePath)) {
      return nextLoad(url, context);
    }
    const ext = getTransformableExt(filePath, includeJs);
    if (!ext) {
      return nextLoad(url, context);
    }

    const transformed = transformForNode(filePath, options, cache);
    if (!transformed) {
      return nextLoad(url, context);
    }
    return {
      format: transformed.format,
      source: transformed.code,
      shortCircuit: true,
    };
  };

  return { resolve, load, resolveRequire, cache };
}

/** Node.jsのソースマップ機能が有効なら、`sourceMap`の指定がなくてもマップを付ける。 */
function transformForNode(
  filePath: string,
  options: NodeLoaderOptions,
  cache: LoaderFsCache | null,
): TransformFileResult | null {
  if (options.sourceMap !== undefined || !process.sourceMapsEnabled) return transformFile(filePath, options, cache);
  try {
    return transformFile(filePath, { ...options, sourceMap: true }, cache);
  } catch (err) {
    // マップを作るためだけにTypeScriptが要るファイルを、頼まれていないマップのために失敗させない。
    if (!lacksTypeScript({ code: null, backend: '', sourceMap: null, diagnostics: (err as NodeError).diagnostics })) throw err;
    return transformFile(filePath, options, cache);
  }
}

type RequireResolver = (request: string, parentPath: string | null, paths?: string[]) => string | null;

const requireResolvers: RequireResolver[] = [];
let originalResolveFilename: ResolveFilename | null = null;

/**
 * 古い版のNode.jsは、フックがソースを返したCommonJSの`require()`をフックに通さず、`Module._resolveFilename`だけを呼ぶ。
 * そこでも同じ解決をする。後から登録したものを先に使う。
 */
const resolveFilename: ResolveFilename = function (this: unknown, request, parent, isMain, options) {
  if (typeof request === 'string') {
    for (let i = requireResolvers.length - 1; i >= 0; i--) {
      const found = requireResolvers[i](request, parent?.filename ?? null, options?.paths);
      if (found) return found;
    }
  }
  return (originalResolveFilename as ResolveFilename).call(this, request, parent, isMain, options);
};

function addRequireResolver(resolver: RequireResolver): () => void {
  requireResolvers.push(resolver);
  // ほかのツールが上から包んだままなら、その中でこの関数はまだ呼ばれるので、二重には包まない。
  if (originalResolveFilename === null) {
    originalResolveFilename = moduleApi._resolveFilename;
    moduleApi._resolveFilename = resolveFilename;
  }
  return () => {
    requireResolvers.splice(requireResolvers.lastIndexOf(resolver), 1);
    if (requireResolvers.length === 0 && moduleApi._resolveFilename === resolveFilename) {
      moduleApi._resolveFilename = originalResolveFilename as ResolveFilename;
      originalResolveFilename = null;
    }
  };
}

let sourceMapUsers = 0;
let enabledSourceMaps = false;

/** Node.jsのソースマップ機能を有効にする。元から有効だったときは、戻すときにも触らない。 */
function useSourceMaps(): () => void {
  if (sourceMapUsers++ === 0 && !process.sourceMapsEnabled) {
    process.setSourceMapsEnabled(true);
    enabledSourceMaps = true;
  }
  return () => {
    if (--sourceMapUsers === 0 && enabledSourceMaps) {
      process.setSourceMapsEnabled(false);
      enabledSourceMaps = false;
    }
  };
}

const activeRegistrations: LoaderRegistration[] = [];

/**
 * Registers pulsec's synchronous module hooks with Node.js (`module.registerHooks`).
 */
function register(options: NodeLoaderOptions = {}): LoaderRegistration {
  if (typeof moduleApi.registerHooks !== 'function') {
    throw new Error('@pulsec/node requires Node.js with module.registerHooks support (^22.18.0 || >=24.11.0)');
  }
  const { resolve, load, resolveRequire, cache } = createLoader(options);
  const handle = moduleApi.registerHooks({ resolve, load });
  const removeRequireResolver = addRequireResolver(resolveRequire);
  const releaseSourceMaps = options.sourceMap ? useSourceMaps() : null;
  let deregistered = false;
  const registration: LoaderRegistration = {
    unregister() {
      if (deregistered) return;
      deregistered = true;
      if (handle && typeof handle.deregister === 'function') {
        handle.deregister();
      }
      removeRequireResolver();
      releaseSourceMaps?.();
      const idx = activeRegistrations.lastIndexOf(registration);
      if (idx >= 0) activeRegistrations.splice(idx, 1);
    },
    clearCache() {
      if (cache) cache.clear();
    },
    cache,
    hooks: { resolve, load },
  };
  activeRegistrations.push(registration);
  return registration;
}

function unregister(): void {
  const latest = activeRegistrations[activeRegistrations.length - 1];
  if (latest) {
    latest.unregister();
  }
}

module.exports = {
  register,
  unregister,
  createHooks,
  transformFile,
  LoaderFsCache,
};
