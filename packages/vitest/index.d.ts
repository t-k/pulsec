import type { CompileOptions, SourceMapV3 } from 'pulsec';

export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

export interface PulsecVitestOptions {
  /** Compilation mode (default: `'transform'`). */
  mode?: CompileOptions['mode'];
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
   * Controls Vite's built-in `esbuild` transform:
   * - `undefined` (default): excludes TS/TSX/JSX from esbuild.
   * - `true`: sets `esbuild: false`.
   * - `false`: leaves `esbuild` untouched.
   */
  disableEsbuild?: boolean;
  /** Maximum number of entries in the in-memory LRU transform cache (default: `1024`). */
  maxCacheSize?: number;
}

export interface PulsecVitestPlugin {
  name: string;
  enforce: 'pre';
  config(): { esbuild: false | { exclude: RegExp } } | undefined;
  transform(code: string, id: string): { code: string; map: SourceMapV3 | { mappings: '' } } | null;
}

export function pulsecVitest(options?: PulsecVitestOptions): PulsecVitestPlugin;
export default pulsecVitest;
