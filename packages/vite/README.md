# @pulsec/vite

Ultra-fast Vite TypeScript, TSX, and JSX transform plugin powered by [`pulsec`](../../README.md).

## Features

- **`enforce: 'pre'` + Vite 5-7 `esbuild` / Vite 8+ `oxc` native integration**: Automatically targets `oxc.exclude` / `oxc: false` on Vite 8+ (Rolldown) and `esbuild.exclude` / `esbuild: false` on Vite 5–7 to avoid double transpilation.
- **`tsconfig.json` semantic compatibility**: Automatically resolves `tsconfig.json` (including `extends` chains) for `jsx`, `jsxImportSource`, `jsxFactory`, `jsxFragmentFactory`, `experimentalDecorators`, `emitDecoratorMetadata`, `useDefineForClassFields`, and `target`, delegating incompatible settings (such as Preact/Solid custom JSX runtimes, `useDefineForClassFields: false` classes, or legacy ES5 targets) safely to Vite's built-in pipeline.
- **Framework-friendly**: Supports React, SolidJS (`jsx: 'preserve'` / `solid-js` delegation), Preact, Vue SFC (`?vue&type=script&lang.ts`), Astro, and NestJS decorator metadata.
- **Zero-regex hot-path filtering**: Instantly skips `?raw`/`?url`/`?worker`/`?inline` asset queries, `node_modules`, and plain `.js` files.
- **In-memory LRU cache**: Instant cache hits on repeated HMR / multi-environment transforms.

## Usage

```ts
import { defineConfig } from 'vite';
import pulsec from '@pulsec/vite';

export default defineConfig({
  plugins: [pulsec()],
});
```
