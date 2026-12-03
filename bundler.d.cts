export declare const FORMAT: {
  readonly ESM: number;
  readonly CJS: number;
  readonly IIFE: number;
};

export declare const FLAG: {
  readonly TREESHAKE: number;
  readonly MINIFY: number;
  readonly SPLITTING: number;
  readonly SOURCEMAP: number;
  readonly KEEP_NAMES: number;
  readonly KEEP_LEGAL: number;
  readonly RESOLVE_NM: number;
  readonly HMR_RUNTIME: number;
};

export interface NativeBundleChunk {
  fileName: string;
  entryPoint: string | null;
  isEntry: boolean;
  code: string;
  map: string | null;
  imports: string[];
  exports: string[];
}

export interface NativeBundleResult {
  chunks: NativeBundleChunk[];
  error?: string | null;
}

export interface NativeBundleConfig {
  entries: readonly string[];
  rootDir?: string;
  format?: number;
  flags?: number;
  globalName?: string;
  externals?: readonly string[];
  defineKeys?: readonly string[];
  defineVals?: readonly string[];
  vfilePaths?: readonly string[];
  vfileContents?: ReadonlyArray<string | Uint8Array>;
  concurrency?: number;
}

export declare function bundleNative(config: NativeBundleConfig): NativeBundleResult;
