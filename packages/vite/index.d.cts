import type { CompileOptions, SourceMapV3 } from 'pulsec';

declare function pulsec(options?: pulsec.PulsecViteOptions): pulsec.PulsecVitePlugin;

declare namespace pulsec {
  export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

  export interface PulsecViteOptions {
    /** Enable Solid Fast Refresh in client dev mode (default: true). */
    hot?: boolean;
    mode?: CompileOptions['mode'];
  /** Enable the compiler's persistent local cache. */
  cacheDir?: string;
    target?: CompileOptions['target'];
    module?: CompileOptions['module'];
    jsx?: CompileOptions['jsx'];
    sourceMap?: boolean;
    experimentalDecorators?: boolean;
    emitDecoratorMetadata?: boolean;
    skipPlainJs?: boolean;
    includeNodeModules?: boolean;
    include?: FilterPattern;
    exclude?: FilterPattern;
    disableEsbuild?: boolean;
    disableBuiltinTransform?: boolean;
    /** Minify emitted `.css` assets with `@pulsec/css`, an optional peer dependency (default: `false`). */
    cssMinify?: boolean;
    tsconfig?: boolean | string;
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
  export { pulsec, pulsec as default };
}

export = pulsec;
