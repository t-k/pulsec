# @pulsec/dts

Ultra-fast TypeScript `.d.ts` generator, multi-entry bundler, and Vite/Rollup plugin powered by [`pulsec`](../../README.md).

## Features

- **Native multi-threaded `.d.ts` emission**: Directly backed by `pulsec`'s C11+SIMD isolated-declarations emitter and OS thread pool.
- **Directory-cached module resolution**: Replaces repeated `stat` syscalls with per-directory `readdir` caching, supporting TS ESM `.js -> .ts` mapping, `index.ts`, and `tsconfig.json` `paths`/`baseUrl`.
- **Zero-TypeScript-load `tsconfig.json` parser**: Lightweight JSONC + `extends` resolver without paying `typescript` startup cost.
- **Multi-entry shared batching & incremental caching**: Shared dependencies across multiple entry points are emitted only once in a single native parallel batch.
- **Vite / Rollup plugin**: Drop-in `@pulsec/dts/vite` plugin for library builds.

## Usage

```js
import { bundleEntries, createDtsCache, emitProject } from '@pulsec/dts';

const cache = createDtsCache();

const bundled = await bundleEntries({
  entries: { index: 'src/index.ts', client: 'src/client.ts' },
  tsconfig: 'tsconfig.json',
  cache,
});

await emitProject({
  inputs: ['src'],
  outDir: 'dist/types',
  tsconfig: 'tsconfig.json',
  cache,
});
```

### Vite / Rollup Plugin

```js
import { defineConfig } from 'vite';
import pulsecDts from '@pulsec/dts/vite';

export default defineConfig({
  plugins: [pulsecDts({ bundle: true, entry: 'src/index.ts' })],
});
```

### CLI

```bash
npx pulsec-dts --bundle --tsconfig tsconfig.json --out dist/index.d.ts src/index.ts
npx pulsec-dts --out-dir dist/types --tsconfig tsconfig.json src
```

Errors are printed as `file:line:column (CODE) message`, for example `src/foo.ts:12:5 (...)`. Lines and columns are one-based, and columns count UTF-16 units as editors do. An error without a known position, such as an unresolved module, is printed as `file (CODE) message`. The Vite plugin uses the same format. `-V` or `--version` prints the package name and version.

## Notes on Single-File `.d.ts` Bundling

When an internal module is re-exported as a synthesized namespace (`export * as ns from "./dep"`) and `"./dep"` itself has `export * from "ext"`, `@pulsec/dts` resolves `"ext"`'s `.d.ts` entry from `files` or `node_modules` (`package.json` `"exports"` / `"types"` / `"typings"` or `index.d.ts`) so both runtime value properties (`Omit<typeof _star, "default">`) and type members (`ns.SomeType`) are preserved on `ns`. If `"ext"` has no `.d.ts` available in `files` or `node_modules` at bundle time (for example, an unresolvable ambient `declare module "ext"`), TypeScript's single-file declaration grammar (`TS1194` / `TS2440`) only permits forwarding `"ext"`'s value shape via `typeof _star`; provide `"ext"`'s `.d.ts` in `node_modules` or `files` when `ns.SomeType` type-member access is needed.

