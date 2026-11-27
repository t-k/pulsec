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

export type CompileJsx = 'automatic' | 'classic' | 'preserve';

export type CompileBackend =
  | 'pulse'
  | 'javascript'
  | 'node'
  | 'typescript'
  | 'input';

export interface CompileOptions {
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
  /** Emit a V3 source map JSON string when `true`. Defaults to `false`. */
  sourceMap?: boolean;
  /** Enable legacy TypeScript experimental decorators. */
  experimentalDecorators?: boolean;
  /** Emit decorator design-time metadata (requires `experimentalDecorators`). */
  emitDecoratorMetadata?: boolean;
  /** Import helper functions from `tslib` instead of inlining them. */
  importHelpers?: boolean;
}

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

/**
 * Compile TypeScript, TSX, JSX, or JavaScript source into JavaScript.
 */
export function compile(input: string | Uint8Array, options?: CompileOptions): CompileResult;

/**
 * Emit `.d.ts` declaration output for isolated-declarations-compatible TypeScript modules,
 * falling back to TypeScript's `transpileDeclaration` when full inference is required.
 */
export function emitDeclaration(
  input: string | Uint8Array,
  options?: EmitDeclarationOptions,
): EmitDeclarationResult;
