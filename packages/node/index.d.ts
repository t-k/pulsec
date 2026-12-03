import type { CompileDiagnostic, CompileOptions, SourceMapV3 } from 'pulsec';

export interface NodeLoaderOptions {
  /** Compilation mode (`'transform'` lowers JSX/enum/namespace/decorators; `'strip'` erases types in place). */
  mode?: CompileOptions['mode'];
  /** ECMAScript target (default: `'esnext'`). */
  target?: CompileOptions['target'];
  /** JSX emit mode (default: `'automatic'`). */
  jsx?: CompileOptions['jsx'];
  /** Append inline source maps for stack traces (default: `false`). */
  sourceMap?: boolean;
  /** Enable legacy TypeScript experimental decorators. */
  experimentalDecorators?: boolean;
  /** Emit design-time decorator metadata. */
  emitDecoratorMetadata?: boolean;
  /** Also transform `.js`/`.mjs`/`.cjs` files (default: `false`). */
  includeJs?: boolean;
  /** Transform files inside `node_modules` (default: `false`). */
  includeNodeModules?: boolean;
  /** Maximum number of cached transform entries (default: `1024`). */
  maxCacheSize?: number;
  /** Pass `false` to disable in-memory mtime/size caching. */
  cache?: false | LoaderFsCache;
}

export interface TransformFileResult {
  code: string;
  format: 'module' | 'commonjs';
  backend: string;
  sourceMap: SourceMapV3 | null;
}

export interface LoaderRegistration {
  unregister(): void;
  clearCache(): void;
  cache: LoaderFsCache | null;
  hooks: {
    resolve: (specifier: string, context: Record<string, unknown>, nextResolve: Function) => unknown;
    load: (url: string, context: Record<string, unknown>, nextLoad: Function) => unknown;
  };
}

export declare class LoaderFsCache {
  readonly stats: { hits: number; misses: number };
  clear(): void;
}

export function register(options?: NodeLoaderOptions): LoaderRegistration;
export function unregister(): void;
export function createHooks(options?: NodeLoaderOptions): {
  resolve: (specifier: string, context: Record<string, unknown>, nextResolve: Function) => unknown;
  load: (url: string, context: Record<string, unknown>, nextLoad: Function) => unknown;
  cache: LoaderFsCache | null;
};
export function transformFile(
  filePath: string,
  options?: NodeLoaderOptions & { format?: 'module' | 'commonjs' },
  cache?: LoaderFsCache | null,
): TransformFileResult | null;

export type { CompileDiagnostic, SourceMapV3 };
