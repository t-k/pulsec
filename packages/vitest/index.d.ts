import type { CompileOptions, SourceMapV3 } from 'pulsec';

export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

export interface PulsecVitestOptions {
  /** Compilation mode (default: `'transform'`). */
  mode?: CompileOptions['mode'];
  /** Enable the compiler's persistent local cache. */
  cacheDir?: string;
  /** ECMAScript target (default: `'esnext'`, skipping browser downleveling). */
  target?: CompileOptions['target'];
  /** Output module format (default: `'preserve'`). */
  module?: CompileOptions['module'];
  /** JSX emit mode (default: `'automatic'`). */
  jsx?: CompileOptions['jsx'];
  /** Emit source maps for accurate stack traces (default: `true`). */
  sourceMap?: boolean;
  /** Skip plain `.js`/`.mjs`/`.cjs` files (default: `true`). */
  skipPlainJs?: boolean;
  /** Transform files inside `node_modules` (default: `false`). */
  includeNodeModules?: boolean;
  /** Optional include filter. */
  include?: FilterPattern;
  /** Optional exclude filter. */
  exclude?: FilterPattern;
  /** Enable legacy TypeScript experimental decorators. */
  experimentalDecorators?: boolean;
  /** Emit design-time decorator metadata. */
  emitDecoratorMetadata?: boolean;
  /**
   * Controls Vite's built-in transpiler (`esbuild` on Vite 5-7, `oxc` on Vite 8+):
   * - `undefined` (default): excludes TS from the built-in transpiler.
   * - `true`: sets `esbuild: false` (Vite 5-7) or `oxc: false` (Vite 8+).
   * - `false`: leaves `esbuild`/`oxc` untouched.
   */
  disableEsbuild?: boolean;
  /** Alias for `disableEsbuild` covering both Vite 5-7 (`esbuild`) and Vite 8+ (`oxc`). */
  disableBuiltinTransform?: boolean;
  /** Automatically read `tsconfig.json` for semantic compatibility (default: `true`; pass `false` or a path). */
  tsconfig?: boolean | string;
  /** Maximum number of entries in the in-memory LRU transform cache (default: `1024`). */
  maxCacheSize?: number;
}

export interface PulsecVitestPlugin {
  name: string;
  enforce: 'pre';
  config(userConfig?: {
    root?: string;
    esbuild?: { exclude?: string | RegExp | Array<string | RegExp>; jsxImportSource?: string; jsxFactory?: string; jsxFragment?: string } | false;
    oxc?: { exclude?: string | RegExp | Array<string | RegExp>; jsx?: { importSource?: string; pragma?: string; pragmaFrag?: string } } | false;
  }): { esbuild?: false | { exclude: string | RegExp | Array<string | RegExp> }; oxc?: false | { exclude: string | RegExp | Array<string | RegExp> } } | undefined;
  configResolved(config: {
    root?: string;
    esbuild?: { jsxImportSource?: string; jsxFactory?: string; jsxFragment?: string } | false;
    oxc?: { jsx?: { importSource?: string; pragma?: string; pragmaFrag?: string } } | false;
  }): void;
  transform(code: string, id: string, options?: { ssr?: boolean }): { code: string; map: SourceMapV3 | { mappings: '' } } | null | Promise<{ code: string; map: SourceMapV3 | { mappings: '' } } | null>;
}

export function pulsecVitest(options?: PulsecVitestOptions): PulsecVitestPlugin;
export default pulsecVitest;
