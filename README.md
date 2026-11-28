# pulsec

[![CI](https://github.com/t-k/pulsec/actions/workflows/ci.yml/badge.svg)](https://github.com/t-k/pulsec/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pulsec)](https://www.npmjs.com/package/pulsec)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Fast native TypeScript, TSX, and JavaScript compiler for Node.js, built around a **formally verified F\* / Pulse core parser** extracted to zero-dependency C11 via KaRaMeL.

## Install

```bash
npm install pulsec
```

Installing `pulsec` compiles the native Node-API addons from source using your local C11/C++20 toolchain (macOS and Linux).

`typescript` is an optional peer dependency (`>=5.9.3 <7`). `pulsec` compiles standard TypeScript, TSX, JSX, and JavaScript natively without loading TypeScript, and lazily falls back to `typescript` when installed for unsupported syntax edge cases or complex `isolatedDeclarations` `.d.ts` emission. If a fallback is required and `typescript` is not installed, `pulsec` returns a structured `TYPESCRIPT_REQUIRED` diagnostic instead of throwing.

## Usage

### Programmatic API

```js
import { compile, emitDeclaration } from 'pulsec';

const result = compile('export const add = (a: number, b: number): number => a + b;\n', {
  file: 'math.ts',
  target: 'esnext',
  module: 'preserve',
  sourceMap: true,
});

if (result.code === null) {
  console.error(result.diagnostics);
} else {
  console.log(result.code);
  console.log(result.sourceMap);
}

const dts = emitDeclaration('export const version: string = "0.1.0";\n', {
  file: 'version.ts',
});
console.log(dts.code);
```

CommonJS is also supported:

```js
const { compile, emitDeclaration } = require('pulsec');
```

### CLI

```bash
npx pulsec src/index.ts
npx pulsec --target es2020 --module cjs --source-map src/index.ts
cat src/index.ts | npx pulsec --file src/index.ts -
```

## API

### `compile(input, options?)`

Accepts a `string` or `Uint8Array` (including `Buffer`) and returns `{ backend, code, sourceMap, diagnostics }`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `file` | `string` | `'input.ts'` | Virtual filename for dialect detection (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`) and source maps. |
| `mode` | `'transform' \| 'strip'` | `'transform'` | `'transform'` lowers TypeScript syntax (JSX, enums, namespaces, parameter properties); `'strip'` erases types in place. |
| `target` | `'es6' \| 'es2015' \| ... \| 'es2025' \| 'esnext'` | `'esnext'` | ECMAScript output target. |
| `module` | `'preserve' \| 'esm' \| 'cjs'` | `'preserve'` | Output module format. |
| `jsx` | `'automatic' \| 'classic' \| 'preserve'` | `'automatic'` | JSX emit mode. |
| `sourceMap` | `boolean` | `false` | Emit a V3 source map object when `true`. |
| `experimentalDecorators` | `boolean` | `false` | Enable legacy TypeScript experimental decorators. |
| `emitDecoratorMetadata` | `boolean` | `false` | Emit design-time decorator metadata. |

### `emitDeclaration(input, options?)`

Emits `.d.ts` declarations for `isolatedDeclarations`-compatible TypeScript modules natively, falling back to TypeScript's `transpileDeclaration` (`isolatedDeclarations: true`) for declarations outside the native fast path (such as classes or namespaces).

## Highlights

- **Single-pass native C/C++ architecture**: Direct type stripping, JSX lowering, enum/namespace/parameter-property lowering, and V3 source map emission as Node-API native addons.
- **Verified core parser & V8 audit**: Core byte classification, bounds-safe scanning, memory invariants, and termination are verified in F\*/Pulse (`proof/fstar/`) and extracted to C via KaRaMeL; handwritten fast-strip and lowering routes are audited against V8 syntax validation and the TypeScript conformance test suite.
- **Broad dialect and target coverage**: `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`, CommonJS/ESM emit, ES2015–ESNext downleveling, legacy & Stage 3 decorators, and `isolatedDeclarations` `.d.ts` emission.

## Requirements

- Node.js `^22.18.0 || >=24.11.0`
- macOS or Linux with a C11 / C++20 compiler (`clang`/`clang++` on macOS, `cc`/`c++` on Linux)

## Development

```bash
npm install
npm run build       # or: npm run build:pgo
npm test
```

- `native/compiler/` — Native C/C++ implementation (`fast-strip.c`, `lowering.c`, `addon.c`, `validate-js.cc`, `source-map.h`) and KaRaMeL-extracted parser (`generated/`).
- `native/runtime/` — Runtime headers and SIMD scan helpers (`tmt_simd_scan.h`, `tmt_krml_runtime.h`).
- `proof/fstar/` — F\* specifications and proofs for the core parser.
- `src/` — ESM/CJS entrypoints, routing, CommonJS/downlevel/decorator lowering, and `.d.ts` emission.
- `test/` — Conformance, PICT combinatorial, V8 audit, and reference tests.

## License

[Apache-2.0](LICENSE)
