import type { CompileOptions, SourceMapV3 } from 'pulsec';

declare function pulsec(options?: pulsec.PulsecViteOptions): pulsec.PulsecVitePlugin;

declare namespace pulsec {
  export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

  export interface PulsecViteOptions {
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
    }): { esbuild?: false | { exclude: string | RegExp | Array<string | RegExp> }; oxc?: false | { exclude: string | RegExp | Array<string | RegExp> } } | undefined;
    configResolved(config: {
      root?: string;
      command?: string;
      build?: { sourcemap?: boolean | string };
      esbuild?: { jsxImportSource?: string; jsxFactory?: string; jsxFragment?: string } | false;
      oxc?: { jsx?: { importSource?: string; pragma?: string; pragmaFrag?: string } } | false;
    }): void;
    transform(code: string, id: string): PulsecTransformResult | null;
  }

  export function createPulsecTransform(options?: PulsecViteOptions): PulsecTransformEngine;
  export { pulsec, pulsec as default };
}

export = pulsec;
