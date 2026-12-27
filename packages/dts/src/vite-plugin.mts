import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  BuildDeclarationsOptions,
  BundleEntriesResult,
  DtsCacheInternal,
  EmitProjectResult,
} from './bundler.cjs';
import { createDiagnosticFormatter } from './diagnostics.mjs';

interface DtsIndexLike {
  loadTsconfig(file: string): import('./tsconfig.cjs').ResolvedTsconfig;
  buildDeclarations(options: BuildDeclarationsOptions): Promise<(BundleEntriesResult & { written: string[] }) | EmitProjectResult>;
  createDtsCache(): DtsCacheInternal;
}

const require = createRequire(import.meta.url);
const dts = require('./index.cjs') as DtsIndexLike;
const { buildDeclarations, createDtsCache } = dts;

export interface PulsecDtsPluginOptions extends Omit<BuildDeclarationsOptions, 'cache'> {
  cache?: DtsCacheInternal | false;
  strict?: boolean;
}

interface ViteDtsConfig {
  root?: string;
  build?: {
    outDir?: string;
    lib?: false | { entry?: string | string[] | Record<string, string> };
  };
}

interface RollupPluginContext {
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface PulsecDtsVitePlugin {
  name: string;
  apply: 'build';
  configResolved(config: ViteDtsConfig): void;
  closeBundle(this: RollupPluginContext | void): Promise<void>;
}

/**
 * Vite / Rollup plugin for ultra-fast `.d.ts` generation and rollup bundling
 * powered by pulsec's native multi-threaded emitter.
 */
export function pulsecDts(options: PulsecDtsPluginOptions = {}): PulsecDtsVitePlugin {
  const cache = options.cache === false ? null : (options.cache || createDtsCache());
  let root = process.cwd();
  let resolvedOutDir = options.outDir || null;
  let libEntries: string | string[] | Record<string, string> | null = null;

  return {
    name: 'pulsec:dts',
    apply: 'build',

    configResolved(config: ViteDtsConfig): void {
      root = config.root || process.cwd();
      if (options.outDir) {
        resolvedOutDir = path.resolve(root, options.outDir);
      } else if (config.build && config.build.outDir) {
        resolvedOutDir = path.resolve(root, config.build.outDir);
      }
      if (!options.entry && !options.entries && !options.inputs && config.build && config.build.lib && config.build.lib.entry) {
        libEntries = config.build.lib.entry;
      }
    },

    async closeBundle(this: RollupPluginContext | void): Promise<void> {
      const resolveRel = (p: string | undefined): string | undefined => (typeof p === 'string' ? path.resolve(root, p) : p);
      const outDir = resolvedOutDir || path.resolve(root, 'dist');
      const bundle = options.bundle ?? Boolean(options.entry || options.entries || libEntries);

      const resolveEntryMapOrList = (
        val: string | string[] | Record<string, string> | null | undefined,
      ): string[] | Record<string, string> | undefined => {
        if (typeof val === 'string') return [path.resolve(root, val)];
        if (Array.isArray(val)) return val.map(p => path.resolve(root, p));
        if (val && typeof val === 'object') {
          const mapped: Record<string, string> = {};
          for (const [k, v] of Object.entries(val)) mapped[k] = path.resolve(root, v);
          return mapped;
        }
        return undefined;
      };
      const resolvedEntries = options.entries
        ? resolveEntryMapOrList(options.entries)
        : (bundle && !options.entry ? resolveEntryMapOrList(libEntries) : undefined);

      const files = options.files && Object.fromEntries(
        Object.entries(options.files).map(([file, source]) => [path.resolve(root, file), source]),
      );
      const inputs = options.inputs
        ? (Array.isArray(options.inputs) ? options.inputs : [options.inputs]).map(p => path.resolve(root, p))
        : (!bundle ? [resolveRel(options.rootDir) || path.resolve(root, 'src')] : undefined);
      // Single directories infer their own root. File lists need Vite's root instead of process.cwd().
      const virtualFileList = files && inputs && (inputs.length > 1 || Object.hasOwn(files, inputs[0]));
      const tsconfig = typeof options.tsconfig === 'string' ? dts.loadTsconfig(path.resolve(root, options.tsconfig)) : options.tsconfig;
      const result = await buildDeclarations({
        bundle,
        entry: resolveRel(options.entry),
        entries: resolvedEntries,
        files,
        inputs,
        rootDir: resolveRel(options.rootDir) ?? (virtualFileList && !tsconfig?.rootDir ? root : undefined),
        out: resolveRel(options.out),
        outDir,
        tsconfig,
        external: options.external,
        concurrency: options.concurrency,
        banner: options.banner,
        footer: options.footer,
        skipUnchanged: options.skipUnchanged,
        cache: cache ?? undefined,
      });

      if (result.diagnostics && result.diagnostics.length > 0) {
        const msg = result.diagnostics
          .map(createDiagnosticFormatter())
          .join('\n');
        if (options.strict === false) {
          if (this && typeof this.warn === 'function') {
            this.warn(`@pulsec/dts reported ${result.diagnostics.length} diagnostic(s):\n${msg}`);
          }
          return;
        }
        if (this && typeof this.error === 'function') {
          this.error(`@pulsec/dts failed with ${result.diagnostics.length} diagnostic(s):\n${msg}`);
        } else {
          throw new Error(`@pulsec/dts failed with ${result.diagnostics.length} diagnostic(s):\n${msg}`);
        }
      }
    },
  };
}

export default pulsecDts;
