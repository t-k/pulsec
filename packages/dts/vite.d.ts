import type { BuildDeclarationsOptions, DtsCache } from './index.d.ts';

export interface PulsecDtsPluginOptions extends Omit<BuildDeclarationsOptions, 'cache'> {
  /** Pass `false` to disable incremental in-memory caching across rebuilds. */
  cache?: DtsCache | false;
  /** Fail the build when declaration diagnostics occur (default: `true`). */
  strict?: boolean;
}

export interface PulsecDtsVitePlugin {
  name: string;
  apply: 'build';
  configResolved(config: {
    root?: string;
    build?: {
      outDir?: string;
      lib?: false | { entry?: string | string[] | Record<string, string> };
    };
  }): void;
  closeBundle(): Promise<void>;
}

export function pulsecDts(options?: PulsecDtsPluginOptions): PulsecDtsVitePlugin;
export default pulsecDts;
