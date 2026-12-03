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
