# @pulsec/vitest

Vitest-optimized TypeScript, TSX, and JSX transform plugin powered by [`pulsec`](../../README.md).

## Why a dedicated `@pulsec/vitest` package?

- **Zero browser downleveling**: Defaults to `target: 'esnext'` and `module: 'preserve'` for Vitest's Node/SSR runner.
- **Zero-overhead plain JS passthrough**: Skips `.js`/`.mjs`/`.cjs` files so Node executes them directly.
- **Double-transpile elimination**: Automatically excludes TypeScript from the built-in transform (`esbuild.exclude`, or `oxc.exclude` on Vite 8+) with `enforce: 'pre'`. Modules that need Vite's own transform, such as those with assigned class fields or standard decorators, still go through it.
- **Watch-mode LRU cache**: Larger 1024-entry in-memory cache tuned for rapid test reruns, with source maps enabled by default for accurate stack traces.

## Usage

```ts
import { defineConfig } from 'vitest/config';
import pulsecVitest from '@pulsec/vitest';

export default defineConfig({
  plugins: [pulsecVitest()],
});
```
