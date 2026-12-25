# @pulsec/wasm

Run pulsec's TypeScript fast paths and JavaScript minifier in a browser, an edge worker, or Node.js. The WebAssembly module has no imports and needs no WASI runtime.

```js
import { init } from '@pulsec/wasm'

const compiler = await init()
const source = 'export const count: number = 42;'
console.log(compiler.strip(source).code)
console.log(compiler.dts(source).code)
console.log(compiler.analyze(source).exports)
console.log(compiler.minify(source, { typescript: true }).code)
```

CommonJS applications can use `const { init } = require('@pulsec/wasm')`.

## Loading

Node reads the bundled binary by default. Browsers fetch `pulsec.wasm` next to the ESM file. If your bundler moves assets, pass a URL, a successful fetch Response, an ArrayBuffer, or a Uint8Array to `init`. The package exports the binary at `@pulsec/wasm/pulsec.wasm`.

On Cloudflare Workers or another runtime that restricts dynamic compilation, import the asset as a precompiled WebAssembly.Module using your bundler's WebAssembly module rule.

```js
import binary from '@pulsec/wasm/pulsec.wasm'
import { init } from '@pulsec/wasm'

const compiler = await init(binary)
```

Only file URLs load Node's filesystem module. Each initialization creates an independent instance. Reuse it across synchronous calls. The arena resets before each transform and retains its high-water memory allocation, up to 512 MiB.

## API and limits

- `strip(code, { tsx })` erases types and lowers supported TypeScript constructs. The JavaScript wrapper parses the output with Acorn before returning it and throws a SyntaxError for invalid JavaScript. Enable `tsx` for JSX and TSX with the automatic React runtime.
- `dts(code, { tsx })` emits declarations for supported module forms. Explicit annotations help avoid unsupported inference.
- `analyze(code, { tsx, cjs })` returns arrays of module specifiers and exported names in encounter order. CommonJS detection defaults to true. Dynamic expressions and names behind wildcard exports are unresolved. Specifier text preserves source escapes.
- `minify(code, { typescript, tsx, identifiers })` minifies JavaScript. Enable `typescript` or `tsx` to strip first. Identifier mangling is opt-in.

All options are optional. Transform results contain a `code` string. Unsupported syntax or a rejected transform can throw SyntaxError. These fast paths do not validate every syntax error, perform semantic type checking, or fall back to the TypeScript compiler. The v2 parser requires setjmp/longjmp, which this freestanding runtime does not provide.

## Building from the repository

Run `npm --prefix packages/wasm run build` and `node --test packages/wasm/test/wasm.test.mts`. Use Node 22.18+ or 24.11+ and a matching clang and wasm-ld with wasm32 and LTO support. Set CLANG and WASM_LD to absolute paths to override discovery. Run `sh scripts/verify-pal.sh --shard wasm` with PAL, F*, and CBMC installed to check arena arithmetic and run the package tests.
