import type { CompileOptions, SourceMapV3 } from 'pulsec';

export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

export interface PulsecViteOptions {
  /** Enable Solid Fast Refresh in client dev mode (default: true). */
  hot?: boolean;
  /** Compilation mode (default: `'transform'`). */
  mode?: CompileOptions['mode'];
  /** Enable the compiler's persistent local cache. */
  cacheDir?: string;
  /** ECMAScript target (default: `'esnext'`). */
  target?: CompileOptions['target'];
  /** Output module format (default: `'preserve'`). */
  module?: CompileOptions['module'];
  /** JSX emit mode (default: `'automatic'`). */
  jsx?: CompileOptions['jsx'];
  /** Emit source maps (defaults to `true` in dev and `Boolean(config.build.sourcemap)` in build). */
  sourceMap?: boolean;
  /** Enable legacy TypeScript experimental decorators. */
  experimentalDecorators?: boolean;
  /** Emit design-time decorator metadata. */
  emitDecoratorMetadata?: boolean;
  /** Skip plain `.js`/`.mjs`/`.cjs` files (default: `true`). */
  skipPlainJs?: boolean;
  /** Transform files inside `node_modules` (default: `false`). */
  includeNodeModules?: boolean;
  /** Optional include filter. */
  include?: FilterPattern;
  /** Optional exclude filter. */
  exclude?: FilterPattern;
  /**
   * Controls how Vite's built-in transpiler (`esbuild` on Vite 5-7, `oxc` on Vite 8+) is configured:
   * - `undefined` (default): excludes TS (and TSX/JSX when `jsx` is pinned) from the built-in transpiler.
   * - `true`: sets `esbuild: false` (Vite 5-7) or `oxc: false` (Vite 8+).
   * - `false`: leaves `esbuild`/`oxc` untouched.
   */
  disableEsbuild?: boolean;
  /** Alias for `disableEsbuild` covering both Vite 5-7 (`esbuild`) and Vite 8+ (`oxc`). */
  disableBuiltinTransform?: boolean;
  /**
   * Minify emitted `.css` assets with `@pulsec/css`, an optional peer dependency (default: `false`).
   */
  cssMinify?: boolean;
  /**
   * Automatically read `tsconfig.json` (`extends` chain and `references` included) to align `jsx`, `jsxImportSource`,
   * `jsxFactory`, `jsxFragmentFactory`, `experimentalDecorators`, `emitDecoratorMetadata`,
   * `useDefineForClassFields`, and `verbatimModuleSyntax`. Its `target` only decides the default of
   * `useDefineForClassFields` (default: `true`; pass `false` to disable or a file path).
   */
  tsconfig?: boolean | string;
  /** Maximum number of entries in the in-memory LRU transform cache (default: `512`, `0` disables). */
  maxCacheSize?: number;
}

export interface PulsecTransformResult {
  code: string;
  map: SourceMapV3 | { mappings: '' };
}

export interface PulsecTransformEngine {
  transform(code: string, id: string): PulsecTransformResult | null;
  shouldTransform(id: string): string | null;
  setSourceMap(enabled: boolean): void;
  setDelegateJsx(enabled: boolean): void;
  setProjectRoot(rootDir: string): void;
  readonly stats: { hits: number; misses: number; skipped: number };
  clearCache(): void;
}

export interface PulsecVitePlugin {
  name: string;
  enforce: 'pre';
  config(userConfig?: {
    root?: string;
    esbuild?: { exclude?: string | RegExp | Array<string | RegExp>; jsxImportSource?: string; jsxFactory?: string; jsxFragment?: string } | false;
    oxc?: { exclude?: string | RegExp | Array<string | RegExp>; jsx?: { importSource?: string; pragma?: string; pragmaFrag?: string } } | false;
  }, env?: { command?: string; mode?: string; isSsrBuild?: boolean }): { esbuild?: false | { exclude: string | RegExp | Array<string | RegExp> }; oxc?: false | { exclude: string | RegExp | Array<string | RegExp> } } | undefined;
  configResolved(config: {
    root?: string;
    command?: string;
    mode?: string;
    build?: { sourcemap?: boolean | string };
    esbuild?: { jsxImportSource?: string; jsxFactory?: string; jsxFragment?: string } | false;
    oxc?: { jsx?: { importSource?: string; pragma?: string; pragmaFrag?: string } } | false;
  }): void;
  resolveId(id: string): string | null;
  load(id: string): string | null;
  transform(code: string, id: string, options?: { ssr?: boolean }): PulsecTransformResult | null | Promise<PulsecTransformResult | null>;
  generateBundle?: {
    order: 'post';
    handler(outputOptions: unknown, bundle: Record<string, { type: 'asset' | 'chunk'; fileName: string; source?: string | Uint8Array }>): void;
  };
}

export function createPulsecTransform(options?: PulsecViteOptions): PulsecTransformEngine;
export function pulsec(options?: PulsecViteOptions): PulsecVitePlugin;
export default pulsec;
