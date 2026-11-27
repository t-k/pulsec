# pulsec

Ultra-fast native TypeScript, TSX, and JavaScript compiler for Node.js with certified zero-false-positive emission.

## Features

- **Single-pass native C/C++ architecture**: Direct type stripping, JSX lowering, enum/namespace/parameter-property lowering, and V3 source map emission built as native Node-API addons (`compiler-module.node`, `compiler-js.node`, `compiler.node`).
- **Certified emission (`fpOnTsErr: 0`)**: Combines a formally verified F\*/KaRaMeL core parser with a strict single-pass fast path and V8 syntax validation audit.
- **Full dialect & target support**: `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`, CommonJS/ESM emit, ES2015–ESNext downleveling, legacy & Stage 3 decorators, and `isolatedDeclarations` `.d.ts` emission.
- **Zero-config fallback**: Lazily delegates unsupported edge cases or complex `.d.ts` inference to optional `typescript` when installed.

## Requirements

- Node.js `^22.18.0 || >=24.11.0`
- C11 / C++20 compiler (`clang`/`clang++` on macOS, `cc`/`c++` on Linux)

## Quick Start

```bash
npm install
npm run build
npm test
```

For Profile-Guided Optimization (PGO) builds:

```bash
npm run build:pgo
```

## Usage

```js
import { compile, emitDeclaration } from 'pulsec';

const result = compile('export const add = (a: number, b: number): number => a + b;\n', {
  file: 'math.ts',
  target: 'esnext',
  module: 'preserve',
  sourceMap: true,
});

console.log(result.code);
console.log(result.backend); // 'pulse'

const dts = emitDeclaration('export const version: string = "0.1.0";\n', {
  file: 'version.ts',
});
console.log(dts.code);
```

## Architecture

- `native/compiler/` — Native C/C++ implementation (`fast-strip.c`, `lowering.c`, `addon.c`, `validate-js.cc`, `source-map.h`) and KaRaMeL-extracted parser (`generated/`).
- `native/runtime/` — Runtime headers and SIMD scan helpers (`tmt_simd_scan.h`, `tmt_krml_runtime.h`).
- `proof/fstar/` — F\* specifications and proofs for the core parser.
- `src/` — JS/CJS/ESM entrypoints, routing, CommonJS/downlevel/decorator lowering, and `.d.ts` emission.
- `test/` — Conformance, PICT combinatorial, V8 audit, and reference tests.

## License

[Apache-2.0](LICENSE)
