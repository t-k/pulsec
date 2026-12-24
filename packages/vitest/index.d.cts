import type { CompileOptions, SourceMapV3 } from 'pulsec';

declare function pulsecVitest(options?: pulsecVitest.PulsecVitestOptions): pulsecVitest.PulsecVitestPlugin;

declare namespace pulsecVitest {
  export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

  export interface PulsecVitestOptions {
    mode?: CompileOptions['mode'];
  /** Enable the compiler's persistent local cache. */
  cacheDir?: string;
    target?: CompileOptions['target'];
    module?: CompileOptions['module'];
    jsx?: CompileOptions['jsx'];
    sourceMap?: boolean;
    skipPlainJs?: boolean;
    includeNodeModules?: boolean;
    include?: FilterPattern;
    exclude?: FilterPattern;
    experimentalDecorators?: boolean;
    emitDecoratorMetadata?: boolean;
    disableEsbuild?: boolean;
    disableBuiltinTransform?: boolean;
    tsconfig?: boolean | string;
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

  export { pulsecVitest, pulsecVitest as default };
}

export = pulsecVitest;
