# @pulsec/vite

Ultra-fast Vite TypeScript, TSX, and JSX transform plugin powered by [`pulsec`](../../README.md).

## Features

- **`enforce: 'pre'` + Vite 5-7 `esbuild` / Vite 8+ `oxc` native integration**: Automatically targets `oxc.exclude` / `oxc: false` on Vite 8+ (Rolldown) and `esbuild.exclude` / `esbuild: false` on Vite 5–7 to avoid double transpilation.
- **`tsconfig.json` semantic compatibility**: Automatically resolves `tsconfig.json` (including `extends` chains) for `jsx`, `jsxImportSource`, `jsxFactory`, `jsxFragmentFactory`, `experimentalDecorators`, `emitDecoratorMetadata`, `useDefineForClassFields`, and `target`, delegating incompatible settings (such as Preact/Solid custom JSX runtimes, non-native class field semantics, or legacy ES5 targets) to Vite's built-in pipeline where supported. For `.cts` files, Pulsec applies the class field setting directly. Non-native class field transforms require `typescript`.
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

## CSS minification

`cssMinify: true` minifies the `.css` assets of a build with [`@pulsec/css`](../css/README.md). It is off by default, and `@pulsec/css` is an optional peer dependency that you install yourself.

```sh
npm install -D @pulsec/css
```

```ts
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import pulsec from '@pulsec/vite';

export default defineConfig({
  plugins: [tailwindcss(), pulsec({ cssMinify: true })],
});
```

With `@tailwindcss/vite`, Tailwind generates the utilities and `@pulsec/vite` minifies the stylesheets that the build emits, including CSS that Tailwind did not process. Legal comments (`/*! ... */`) are kept.

- This step runs after Vite's own CSS processing and does not replace `build.cssMinify`. Set `build.cssMinify: false` to use `@pulsec/css` as the only minifier of Vite. `@tailwindcss/vite` has its own `optimize` option.
- CSS inlined into JavaScript (`?inline`, or styles of a JS chunk) is not an emitted `.css` asset and is left as is.
- Vite computes the content hash in a file name before this step. When you turn the option on or off, or upgrade `@pulsec/css`, a file can change its content and keep its name, so purge long-lived caches.
