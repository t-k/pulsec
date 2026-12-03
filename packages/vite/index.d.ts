import type { CompileOptions, SourceMapV3 } from 'pulsec';

export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

export interface PulsecViteOptions {
  /** Compilation mode (default: `'transform'`). */
  mode?: CompileOptions['mode'];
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
   * Controls how Vite's built-in `esbuild` transform is configured:
   * - `undefined` (default): excludes TS/TSX/JSX from esbuild while preserving chunk `build.target`/minify.
   * - `true`: sets `esbuild: false`.
   * - `false`: leaves `esbuild` untouched.
   */
  disableEsbuild?: boolean;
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
  readonly stats: { hits: number; misses: number; skipped: number };
  clearCache(): void;
}

export interface PulsecVitePlugin {
  name: string;
  enforce: 'pre';
  config(): { esbuild: false | { exclude: RegExp } } | undefined;
  configResolved(config: {
    command?: string;
    build?: { sourcemap?: boolean | string };
    esbuild?: { jsxImportSource?: string } | false;
    oxc?: { jsx?: { importSource?: string } } | false;
  }): void;
  transform(code: string, id: string): PulsecTransformResult | null;
}

export function createPulsecTransform(options?: PulsecViteOptions): PulsecTransformEngine;
export function pulsec(options?: PulsecViteOptions): PulsecVitePlugin;
export default pulsec;
