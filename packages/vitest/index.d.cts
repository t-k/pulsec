import type { CompileOptions, SourceMapV3 } from 'pulsec';

declare function pulsecVitest(options?: pulsecVitest.PulsecVitestOptions): pulsecVitest.PulsecVitestPlugin;

declare namespace pulsecVitest {
  export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

  export interface PulsecVitestOptions {
    mode?: CompileOptions['mode'];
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
    maxCacheSize?: number;
  }

  export interface PulsecVitestPlugin {
    name: string;
    enforce: 'pre';
    config(): { esbuild: false | { exclude: RegExp } } | undefined;
    configResolved(config: {
      esbuild?: { jsxImportSource?: string } | false;
      oxc?: { jsx?: { importSource?: string } } | false;
    }): void;
    transform(code: string, id: string): { code: string; map: SourceMapV3 | { mappings: '' } } | null;
  }

  export { pulsecVitest, pulsecVitest as default };
}

export = pulsecVitest;
