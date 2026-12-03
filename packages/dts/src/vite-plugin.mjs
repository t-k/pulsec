import path from 'node:path';
import dts from './index.cjs';

const { buildDeclarations, createDtsCache } = dts;

/**
 * Vite / Rollup plugin for ultra-fast `.d.ts` generation and rollup bundling
 * powered by pulsec's native multi-threaded emitter.
 */
export function pulsecDts(options = {}) {
  const cache = options.cache === false ? null : (options.cache || createDtsCache());
  let root = process.cwd();
  let resolvedOutDir = options.outDir || null;
  let libEntries = null;

  return {
    name: 'pulsec:dts',
    apply: 'build',

    configResolved(config) {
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

    async closeBundle() {
      const resolveRel = p => (typeof p === 'string' ? path.resolve(root, p) : p);
      const outDir = resolvedOutDir || path.resolve(root, 'dist');
      const bundle = options.bundle ?? Boolean(options.entry || options.entries || libEntries);

      let resolvedEntries = options.entries;
      const resolveEntryMapOrList = val => {
        if (typeof val === 'string') return [resolveRel(val)];
        if (Array.isArray(val)) return val.map(resolveRel);
        if (val && typeof val === 'object') {
          const mapped = {};
          for (const [k, v] of Object.entries(val)) mapped[k] = resolveRel(v);
          return mapped;
        }
        return undefined;
      };
      if (resolvedEntries) {
        resolvedEntries = resolveEntryMapOrList(resolvedEntries);
      }

      const result = await buildDeclarations({
        bundle,
        entry: resolveRel(options.entry),
        entries: resolvedEntries || (bundle && !options.entry ? resolveEntryMapOrList(libEntries) : undefined),
        inputs: options.inputs
          ? (Array.isArray(options.inputs) ? options.inputs.map(resolveRel) : resolveRel(options.inputs))
          : (!bundle ? [resolveRel(options.rootDir) || path.resolve(root, 'src')] : undefined),
        rootDir: resolveRel(options.rootDir),
        out: resolveRel(options.out),
        outDir,
        tsconfig: typeof options.tsconfig === 'string' ? resolveRel(options.tsconfig) : options.tsconfig,
        external: options.external,
        concurrency: options.concurrency,
        banner: options.banner,
        footer: options.footer,
        skipUnchanged: options.skipUnchanged,
        cache,
      });

      if (result.diagnostics && result.diagnostics.length > 0) {
        const msg = result.diagnostics
          .map(d => `${d.file} [${d.start}..${d.end}] (${d.code}) ${d.message}`)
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
