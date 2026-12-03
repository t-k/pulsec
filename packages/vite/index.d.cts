import type { CompileOptions, SourceMapV3 } from 'pulsec';

declare function pulsec(options?: pulsec.PulsecViteOptions): pulsec.PulsecVitePlugin;

declare namespace pulsec {
  export type FilterPattern = string | RegExp | Array<string | RegExp> | ((id: string) => boolean);

  export interface PulsecViteOptions {
    mode?: CompileOptions['mode'];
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
  export { pulsec, pulsec as default };
}

export = pulsec;
