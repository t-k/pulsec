export type BundleFormat = 'esm' | 'cjs' | 'iife';
export type BundlePlatform = 'node' | 'browser' | 'neutral';

export interface BundleOptions {
  entry?: string;
  entries?: string[];
  cwd?: string;
  files?: Record<string, string | Uint8Array>;
  format?: BundleFormat;
  /** iife only: the variable, or a dotted property path such as `a.b.Lib`, that receives the exports. */
  globalName?: string;
  external?: string[];
  /**
   * Where the bundle runs, which decides the entry that a package offers. `node` (the default) reads the `node` branch of
   * `exports`, else `module` before `main`. `browser` reads the `browser` branch, else the main fields `browser`,
   * `module` and `main` in that order. `neutral` takes no platform branch, else `module` before `main`. A `require()`
   * prefers `main` to `module`. `format` does not change the platform.
   */
  platform?: BundlePlatform;
  /** Conditions of `exports` and `imports` to take besides `import` or `require`, `default` and those of `platform`. */
  conditions?: string[];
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
  jsx?: 'automatic' | 'classic' | 'solid' | 'preserve' | 'react-jsx' | 'react' | 'react-jsxdev' | 'react-native';
  jsxImportSource?: string;
  /**
   * The tsconfig.json that supplies `jsx`, `jsxImportSource`, `baseUrl` and `paths`, `extends` included: the one nearest
   * to the first entry by default, another one by path, none with `false`. `external` goes before `paths`, and an alias
   * whose files do not exist fails the build.
   */
  tsconfig?: boolean | string;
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
  /** Combined side-effect stylesheets, also included in chunks for writing. */
  cssAssets?: BundleChunk[];
  totalModules: number;
  liveModules: number;
}

export interface HmrModuleUpdate {
  id: string;
  code: string;
  hotParam?: string;
  factory?: (exports: Record<string, unknown>, require: (id: string) => unknown, hot: unknown) => void;
}

export interface HmrPatch {
  type: 'update' | 'full-reload';
  baseEpoch: number;
  epoch: number;
  boundaries: Array<{ file: string; acceptedTargets: string[] }>;
  affectedModules: string[];
  /** Instances to evict before evaluating the acceptance boundaries. */
  invalidatedModules?: string[];
  unacceptedPaths: string[][];
  updates: HmrModuleUpdate[];
  reason?: string;
  diagnostics?: unknown[];
}

export interface BundlerContext {
  readonly epoch: number;
  readonly graph: unknown;
  build(): BundleResult & { epoch: number };
  update(changedFiles: string | string[], opts?: { files?: Record<string, string | Uint8Array | null> }): HmrPatch;
  rebuild(changedFiles?: string | string[], opts?: { files?: Record<string, string | Uint8Array | null> }): BundleResult & { epoch: number };
  dispose(): void;
}

export interface HmrRuntime {
  readonly epoch: number;
  register(id: string, factory: (exports: Record<string, unknown>, require: (id: string) => unknown, hot: unknown) => void): void;
  require(id: string): Record<string, unknown>;
  applyPatch(patch: HmrPatch): { applied: boolean; action: 'updated' | 'full-reload'; epoch: number; reason?: string; reEvaluated?: string[] };
  getExports(id: string): Record<string, unknown> | undefined;
}

export interface DevServerOptions extends BundleOptions {
  host?: string;
  port?: number;
}

export interface DevServer {
  readonly bundler: BundlerContext;
  readonly server: unknown;
  notifyChange(changedFiles: string | string[], opts?: { files?: Record<string, string | Uint8Array | null> }): HmrPatch;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export declare function bundle(options: BundleOptions): BundleResult;
export declare function createBundler(options: BundleOptions): BundlerContext;
export declare function createHmrRuntime(initialEpoch?: number): HmrRuntime;
export declare function createDevServer(options: DevServerOptions): DevServer;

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

declare const _default: {
  bundle: typeof bundle;
  createBundler: typeof createBundler;
  createHmrRuntime: typeof createHmrRuntime;
  createDevServer: typeof createDevServer;
  FORMAT: typeof FORMAT;
  FLAG: typeof FLAG;
};
export default _default;
