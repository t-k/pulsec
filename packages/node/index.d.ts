import type { CompileDiagnostic, CompileOptions, SourceMapV3 } from 'pulsec';

export interface NodeLoaderOptions {
  /** Compilation mode (`'transform'` lowers JSX/enum/namespace/decorators; `'strip'` erases types in place). */
  mode?: CompileOptions['mode'];
  /** ECMAScript target (default: `'esnext'`, which still lowers syntax that the running Node.js cannot parse). */
  target?: CompileOptions['target'];
  /** JSX emit mode (default: `'automatic'`). */
  jsx?: CompileOptions['jsx'];
  /**
   * Append inline source maps. `register()` also turns on Node.js source map support while it is registered.
   * By default the module hooks follow `process.sourceMapsEnabled` (`--enable-source-maps`), and `transformFile()` appends none.
   */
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

export type ResolveHookSync = (
  specifier: string,
  context: { conditions: string[]; importAttributes: Record<string, string>; parentURL?: string },
  nextResolve: (specifier: string, context?: Record<string, unknown>) => { url: string; format?: string | null; shortCircuit?: boolean },
) => { url: string; format?: string | null; shortCircuit?: boolean };

export type LoadHookSync = (
  url: string,
  context: { conditions: string[]; format?: string | null; importAttributes: Record<string, string> },
  nextLoad: (url: string, context?: Record<string, unknown>) => { format: string; source?: string | ArrayBuffer | ArrayBufferView; shortCircuit?: boolean },
) => { format: string; source?: string | ArrayBuffer | ArrayBufferView; shortCircuit?: boolean };

export interface LoaderRegistration {
  unregister(): void;
  clearCache(): void;
  cache: LoaderFsCache | null;
  hooks: {
    resolve: ResolveHookSync;
    load: LoadHookSync;
  };
}

export declare class LoaderFsCache {
  constructor(options?: { maxCacheSize?: number });
  readonly stats: { hits: number; misses: number };
  clear(): void;
}

export function register(options?: NodeLoaderOptions): LoaderRegistration;
export function unregister(): void;
export function createHooks(options?: NodeLoaderOptions): {
  resolve: ResolveHookSync;
  load: LoadHookSync;
  cache: LoaderFsCache | null;
};
export function transformFile(
  filePath: string,
  options?: NodeLoaderOptions & { format?: 'module' | 'commonjs' },
  cache?: LoaderFsCache | null,
): TransformFileResult | null;

declare const pulsecNodeDefault: {
  register: typeof register;
  unregister: typeof unregister;
  createHooks: typeof createHooks;
  transformFile: typeof transformFile;
  LoaderFsCache: typeof LoaderFsCache;
};

export default pulsecNodeDefault;
export type { CompileDiagnostic, SourceMapV3 };
