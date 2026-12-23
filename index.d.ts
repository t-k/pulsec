export type CompileMode = 'transform' | 'strip';

export type CompileTarget =
  | 'es6'
  | 'es2015'
  | 'es2016'
  | 'es2017'
  | 'es2018'
  | 'es2019'
  | 'es2020'
  | 'es2021'
  | 'es2022'
  | 'es2023'
  | 'es2024'
  | 'es2025'
  | 'esnext';

export type CompileModule = 'preserve' | 'esm' | 'cjs';

export type CompileJsx = 'automatic' | 'classic' | 'preserve' | 'solid';

/**
 * Compilation route identifier.
 * Note: `'pulse'` covers both the default handwritten C fast path (`fast-strip.c`) and the
 * KaRaMeL-extracted F*\/Pulse fallback parser; pass `{ details: true }` and inspect
 * `result.details.engine` (`'native-fast-strip'` vs `'native-pulse'`) to distinguish them.
 */
export type CompileBackend =
  | 'pulse'
  | 'javascript'
  | 'node-strip'
  | 'node-transform'
  | 'pulse+node-strip'
  | 'typescript'
  | 'input';

export type CompileFallback = 'auto' | 'none';

export type CompileCertificationMode = 'none' | 'optional' | 'required';

export type CompileEngine =
  | 'native-fast-strip'
  | 'native-pulse'
  | 'native-javascript'
  | 'node-strip'
  | 'node-transform'
  | 'pulse+node-strip'
  | 'typescript'
  | 'input';

export interface CompileDetails {
  engine: CompileEngine;
  validator: 'fstar-pulse' | 'none';
  fallback: boolean;
  stripTypeScriptTypes: boolean;
  /** Present only when a disk cache lookup was attempted. */
  cache?: 'hit' | 'miss';
}

export interface CompileOptions {
  /** Enable a trusted local cache. Certified requests always bypass it. */
  cacheDir?: string;
  /** Require F* / Pulse certification of the emitted code. */
  validation?: 'strict';
  /** Virtual file path used for dialect detection (.ts, .mts, .cts, .tsx, .js, .mjs, .cjs, .jsx) and source maps. Defaults to `'input.ts'`. */
  file?: string;
  /** Compilation mode. Defaults to `'transform'`. */
  mode?: CompileMode;
  /** ECMAScript target level. Defaults to `'esnext'`. */
  target?: CompileTarget;
  /** Module output format. Defaults to `'preserve'`. */
  module?: CompileModule;
  /** JSX emit mode. Defaults to `'automatic'`. */
  jsx?: CompileJsx;
  /** Emit a V3 source map object when `true`. Defaults to `false`. */
  sourceMap?: boolean;
  /** Enable legacy TypeScript experimental decorators. */
  experimentalDecorators?: boolean;
  /** Emit decorator design-time metadata (requires `experimentalDecorators`). */
  emitDecoratorMetadata?: boolean;
  /** Control ECMAScript class field semantics (`[[Define]]` vs `[[Set]]`). */
  useDefineForClassFields?: boolean;
  /**
   * Keep every import that is not marked `type` when `true`. `false` drops the imported names that only types read, as
   * TypeScript does with `verbatimModuleSyntax: false`, and requires the `'transform'` mode. Defaults to `true`.
   */
  verbatimModuleSyntax?: boolean;
  /** Run the unpatched F* / Pulse translation validator on the final emitted code when `true`. Defaults to `false`. */
  certify?: boolean;
  /** Control fallback to non-native backends (`'auto'` allows fallback, `'none'` rejects non-native fallback). Defaults to `'auto'`. */
  fallback?: CompileFallback;
  /** Control F* / Pulse erasure certification (`'none'`, `'optional'`, or `'required'` which fails unless `'certified'`). Defaults to `'none'` (or `'optional'` when `certify: true`). */
  certification?: CompileCertificationMode;
  /** Attach execution engine and validator details to the result when `true`. Defaults to `false`. */
  details?: boolean;
}

export type ErasureCertification = 'certified' | 'unsupported' | 'rejected';

export interface CompileDiagnostic {
  file: string;
  code: string | number;
  severity: 'error' | 'warning';
  message: string;
  start: number;
  end: number;
}

export interface SourceMapV3 {
  version: 3;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  sourcesContent?: (string | null)[];
  names: string[];
  mappings: string;
}

export interface CompileResult {
  backend: CompileBackend;
  code: string | null;
  sourceMap: SourceMapV3 | null;
  diagnostics: CompileDiagnostic[];
  /** Present when `options.certify` is `true` or `options.certification` is `'optional'` / `'required'`. */
  certification?: ErasureCertification;
  /** Present when `options.details` is `true`. */
  details?: CompileDetails;
}

export interface EmitDeclarationOptions {
  /** Virtual file path used for dialect detection and diagnostics. Defaults to `'input.ts'`. */
  file?: string;
}

export interface EmitDeclarationResult {
  backend: 'native' | 'typescript' | 'input';
  code: string | null;
  diagnostics: CompileDiagnostic[];
}

export interface CompileBatchEntry {
  /** Virtual file path used for dialect detection and source maps. Defaults to `'input.ts'`. */
  file?: string;
  /** TypeScript, TSX, JSX, or JavaScript source text or UTF-8 bytes. */
  source: string | Uint8Array;
  /** Optional per-file compile option overrides. */
  options?: CompileOptions;
}

export interface CompileBatchOptions extends CompileOptions {
  /** Use recent worker timings to balance repeated batches. Defaults to 'bytes'. */
  scheduling?: 'bytes' | 'history';
  /** Maximum number of worker threads (1..32). Defaults to available CPU parallelism. */
  concurrency?: number;
  /** Optional idle timeout in milliseconds after which unused worker threads are terminated (`0` disables auto-termination). */
  idleTimeout?: number;
}

/**
 * Compile TypeScript, TSX, JSX, or JavaScript source into JavaScript.
 */
export function compile(input: string | Uint8Array, options?: CompileOptions): CompileResult;

/**
 * Compile a batch of TypeScript, TSX, JSX, or JavaScript files in parallel across worker threads.
 */
export function compileBatch(
  entries: CompileBatchEntry[],
  options?: CompileBatchOptions,
): Promise<CompileResult[]>;

/**
 * Terminate any idle worker threads created by `compileBatch` and release their V8 isolates.
 */
export function disposeCompilePool(): Promise<void>;

/**
 * Emit `.d.ts` declaration output for isolated-declarations-compatible TypeScript modules,
 * falling back to TypeScript's `transpileDeclaration` (`isolatedDeclarations: true`) when needed.
 */
export function emitDeclaration(
  input: string | Uint8Array,
  options?: EmitDeclarationOptions,
): EmitDeclarationResult;

/**
 * Run the unpatched F* / Pulse translation validator on a `(source, output)` pair.
 */
export function verifyErasure(
  source: string | Uint8Array,
  output: string | Uint8Array,
): ErasureCertification;

export interface ProjectOptions {
  cwd?: string;
  tsconfig?: string;
  files?: readonly string[];
  compilerOptions?: Omit<CompileOptions, 'file'>;
  cacheDir?: string;
}

export interface CompileProject {
  readonly unsupportedOptions: string[];
  readonly stats: { compiled: number; reused: number };
  build(): Promise<Array<CompileResult & { file: string }>>;
  update(file: string, source: string | Uint8Array): Promise<CompileResult & { file: string }>;
  remove(file: string): Promise<void>;
  dispose(): Promise<void>;
}

export function createProject(options?: ProjectOptions): Promise<CompileProject>;
