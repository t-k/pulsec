# @pulsec/bundler

[![npm](https://img.shields.io/npm/v/@pulsec/bundler)](https://www.npmjs.com/package/@pulsec/bundler)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Ultra-fast native C11+SIMD JavaScript and TypeScript bundler with **Tree Shaking**, **Scope Hoisting**, **Code Splitting**, **Inline Minification**, **Composed Source Maps v3**, and **HMR**.

## Install

```bash
npm install @pulsec/bundler
```

## Features

- **Native C11 + SIMD Architecture**: Zero full-AST overhead with parallel C11 worker threads and NEON/SSE2 SIMD scanning.
- **Tree Shaking**: Worklist-based dead-code elimination preserving side-effectful classes (`extends <expr>`, computed keys, `static` blocks, decorators), `/*#__PURE__*/` annotations, and `package.json` `sideEffects`. Backed by TLA+ and C with PAL (F\*/Pulse) formal proofs.
- **Scope Hoisting & ESM Semantics**: Preserves DFS post-order evaluation, live bindings, TDZ, circular dependencies, shorthand property expansion, and CJS interop (`__commonJS` / `__toESM`).
- **Code Splitting & Standard Lazy `import()`**: Shared chunk extraction for multi-entry and dynamic imports (`splitting: true`), plus cycle-safe Promise-cached lazy evaluation and null-prototype sealed Module Namespace Objects when `splitting: false`.
- **Composed Source Maps v3**: Composes TypeScript stripping, statement-level bundle mappings, and minifier token mappings into UTF-16 accurate VLQ `mappings` with `sourcesContent`.
- **Native Module Resolution**: Resolves `package.json` `exports` (separating `import` vs `require` conditions, key-order precedence, and `null`-blocked subpaths), `module`, `browser`, and `main`.
- **HMR & Dev Server**: Incremental module graph updates with `baseEpoch` continuity, `dispose`/`data` handoff, atomic rollback, and ESM TypeScript patch compilation.

## Programmatic API

```js
import { bundle, createBundler, createDevServer, createHmrRuntime } from '@pulsec/bundler';

const result = bundle({
  entry: 'src/index.ts',
  cwd: process.cwd(),
  format: 'esm',       // 'esm' | 'cjs' | 'iife'
  treeshake: true,
  splitting: false,
  minify: true,
  sourcemap: true,
  resolveNodeModules: true,
});

for (const chunk of result.chunks) {
  console.log(chunk.fileName, chunk.code.length);
}
```

### HMR & Dev Server

```js
const bundler = createBundler({ entry: 'src/index.ts', cwd: process.cwd() });
const initial = bundler.build();
const patch = bundler.update('src/component.ts');

const server = createDevServer({ entry: 'src/index.ts', cwd: process.cwd(), port: 3000 });
await server.listen();
// ...
await server.close();
```

## CLI

```bash
npx pulsec-bundle src/index.ts --outdir dist --format esm --minify --sourcemap
npx pulsec-bundle src/a.ts src/b.ts --outdir dist --splitting
```

## License

[Apache-2.0](LICENSE)
