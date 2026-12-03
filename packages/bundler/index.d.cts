export type BundleFormat = 'esm' | 'cjs' | 'iife';

export interface BundleOptions {
  entry?: string;
  entries?: string[];
  cwd?: string;
  files?: Record<string, string | Uint8Array>;
  format?: BundleFormat;
  globalName?: string;
  external?: string[];
  define?: Record<string, string>;
  treeshake?: boolean;
  minify?: boolean;
  splitting?: boolean;
  sourceMap?: boolean;
  sourcemap?: boolean;
  keepNames?: boolean;
  keepLegalComments?: boolean;
  legalComments?: 'none' | 'inline';
  resolveNodeModules?: boolean;
  hmr?: boolean;
  concurrency?: number;
  write?: boolean;
  outDir?: string;
}

export interface BundleChunk {
  fileName: string;
  entryPoint: string | null;
  code: string;
  map: string | null;
  isEntry: boolean;
  isDynamicEntry: boolean;
}

export interface BundleResult {
  code: string;
  map: string | null;
  chunks: BundleChunk[];
  totalModules: number;
  liveModules: number;
}

export declare function bundle(options: BundleOptions): BundleResult;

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
