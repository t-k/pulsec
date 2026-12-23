# @pulsec/minifier

[![npm](https://img.shields.io/npm/v/@pulsec/minifier)](https://www.npmjs.com/package/@pulsec/minifier)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Ultra-fast native C11+SIMD JavaScript minifier with scope-aware identifier mangling, constant/dead-branch folding, and `define` replacement.

## Install

```bash
npm install @pulsec/minifier
```

## Features

- **Native C11 + SIMD Speed**: Zero-copy `Buffer` / `Uint8Array` and `string` input, leading `oxc-minify` and `esbuild` in CI benchmarks on both Linux x64 and macOS ARM64.
- **Competitive Compressed Size**: Whitespace/comment stripping, `true`/`false`/`undefined` shortening, numeric normalization, consecutive declaration merging, single-statement brace stripping, dead branch elimination (`if (false)` / `else if (false)`), single-use `const x = expr; return x` inlining, and compound assignment folding — matching esbuild and oxc-minify gzip/Brotli sizes.
- **Scope-Aware Safety**: Respects lexical scopes, `eval`/`with` deoptimization, hoisted `var` declarations, ASI boundaries, shorthand property expansion, and `delete undefined`.
- **Formal Verification**: Output buffer capacity calculation (`min_next_buf_cap`) is proved overflow-free in C with PAL, and `tmt_min_buf_reserve`/`tmt_min_buf_append` are bounded-model-checked with CBMC on 4-byte inputs (the minification passes themselves are tested differentially rather than formally proved).

## Programmatic API

```js
import { minify } from '@pulsec/minifier';

const result = minify(`
  export function add(firstValue, secondValue) {
    if (false) { console.log("dead"); }
    const total = firstValue + secondValue;
    return total;
  }
`, {
  module: true,
  whitespace: true,
  syntax: true,
  identifiers: true,
  keepNames: false,
  keepLegalComments: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});

console.log(result.code);
```

With `identifiers: true`, renaming changes what `fn.name` and `Class.name` return. Set `keepNames: true` if the program reads `.name`.

## CLI

```bash
npx pulsec-minify src/app.js --out dist/app.min.js --module
cat src/app.js | npx pulsec-minify --define process.env.NODE_ENV='"production"'
```

`pulsec-minify --help` lists the options, and `pulsec-minify --version` shows the version. An unknown option is an error (exit status 2).

A comparison that a `define` decides, such as `process.env.NODE_ENV === "production"`, is evaluated, and the branch of an `if` statement or a conditional expression that can never run is removed. A branch without braces, and one that declares a `var` or a function, stays.

## License

[Apache-2.0](LICENSE)
