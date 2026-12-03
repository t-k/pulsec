# @pulsec/vite

Ultra-fast Vite TypeScript, TSX, and JSX transform plugin powered by [`pulsec`](../../README.md).

## Features

- **`enforce: 'pre'` + `esbuild: false`**: Eliminates double transpilation in Vite pipelines.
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
