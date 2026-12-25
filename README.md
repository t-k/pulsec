# pulsec

[![CI](https://github.com/t-k/pulsec/actions/workflows/ci.yml/badge.svg)](https://github.com/t-k/pulsec/actions/workflows/ci.yml)
[![Formal Verification](https://github.com/t-k/pulsec/actions/workflows/formal.yml/badge.svg)](https://github.com/t-k/pulsec/actions/workflows/formal.yml)
[![Benchmark](https://github.com/t-k/pulsec/actions/workflows/bench.yml/badge.svg)](https://github.com/t-k/pulsec/actions/workflows/bench.yml)
[![npm](https://img.shields.io/npm/v/pulsec)](https://www.npmjs.com/package/pulsec)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Fast native TypeScript, TSX, JavaScript, and CSS toolchain for Node.js, browsers, and Edge runtimes — built on handwritten C11/SIMD fast paths, C-with-PAL formal proofs, and an F\*/Pulse core parser (proved memory-safe and terminating, extracted to C11 via KaRaMeL).

## The `pulsec` Package Family

| Package | Description | Key Performance (CI) |
| --- | --- | --- |
| [`pulsec`](README.md) | Native C11/SIMD + F\*/Pulse TS/TSX/JS compiler, source maps, and `.d.ts` emitter (`pulsec`) | `1.91x–6.98x` vs `oxc-transform` / `@swc-next/core` |
| [`@pulsec/check`](packages/check/README.md) | Fast native C11 pre-check TypeScript type checker (`pulsec-check`, `pulsec-check-c`) with automatic `tsc` fallback for unsupported constructs (use alongside `tsc` for full coverage) | `1.13x–6.06x` vs `tsc 7.1.2` on supported projects (falls back to `tsc` on unsupported syntax) |
| [`@pulsec/lint`](packages/lint/README.md) | Native C11 type-aware TypeScript linter (`recommended` + `strict` 6-rule suite, `pulsec-lint`) | `2.5x–8.8x` vs Biome, `6x–44x` vs `oxlint --type-aware`, `26x–71x` vs ESLint |
| [`@pulsec/lsp`](packages/lsp/README.md) | Unified LSP 3.17 server (`pulsec-language-server`) combining `@pulsec/check` + `@pulsec/lint` + `@pulsec/analyzer` for VS Code, Neovim, and Zed | `4.61 ms` incremental `didChange`, `0.101 ms` `codeAction` |
| [`@pulsec/bundler`](packages/bundler/README.md) | Native C11+SIMD JS/TS/CSS bundler (Tree Shaking, Scope Hoisting, Code Splitting, Source Maps v3, HMR, `pulsec-bundle`) | `2.99x–8.85x` vs `rolldown`, `2.41x–3.17x` vs `esbuild`, `11.6x–21.0x` vs `@rspack/core` (note: gzipped output is currently ~8% larger on average than esbuild/rolldown) |
| [`@pulsec/css`](packages/css/README.md) | Native C11 CSS parser, minifier, and `@import` bundler (`pulsec-css`, 9 PAL-proved kernels) | `6.77x` vs `lightningcss` (`minifyCss`), `3.83x` (`bundleCss`) |
| [`@pulsec/minifier`](packages/minifier/README.md) | Native C11+SIMD JavaScript minifier with scope-aware identifier mangling and `define` replacement | `1.16x` vs `oxc-minify`, `5.27x` vs `esbuild` |
| [`@pulsec/analyzer`](packages/analyzer/README.md) | Native C11+SIMD import/export, symbol usage, and dependency graph analyzer | `2.0x–2.6x` vs `es-module-lexer`, `8x–31x` vs `rs-module-lexer`, `18x–33x` vs `oxc-parser` |
| [`@pulsec/dts`](packages/dts/README.md) | Parallel `isolatedDeclarations` `.d.ts` emitter and bundler (`pulsec-dts`) | `1.25x–2.05x` vs `oxc-transform`, `4.56x` vs `ts.transpileDeclaration` |
| [`@pulsec/wasm`](packages/wasm/README.md) | Freestanding `wasm32` compiler (`strip`, `dts`, `analyze`, `minify`) for browsers & Edge (validates `strip` JS output with Acorn) | **107.9 KiB brotli** (126.8 KiB gzip / 349.1 KiB raw), `14.1x` vs `esbuild` (`strip`) |
| [`@pulsec/test`](packages/test/README.md) | Zero-config TypeScript/TSX test runner (`pulsec-test`) with `expect()` and `vi.fn`/`vi.spyOn` | `1.21x–1.30x` faster than `node --test` (cold CLI) |
| [`@pulsec/vite`](packages/vite/README.md) | Vite 5–8 plugin (esbuild & OXC/Rolldown compatible; `jsx: 'solid'` targets Solid 1.x) | `1.41x` vs fastest competitor (`sourceMap: true`); delegates Vite 8 production builds to Rolldown OXC |
| [`@pulsec/vitest`](packages/vitest/README.md) | Vitest plugin optimized for Node/SSR test runners | Drop-in native TS/TSX transform |
| [`@pulsec/node`](packages/node/README.md) | Node.js TypeScript/TSX loader and CLI (`pulsec-node`) | `3.46x` vs `tsx` |

See [CHANGELOG.md](CHANGELOG.md) for release notes across all packages and [VERIFICATION.md](VERIFICATION.md) for formal proof guarantees (F\*/Pulse, C-with-PAL, PulseEquiv, CBMC, Z3 SMT, TLA+).

## Install

```bash
npm install pulsec
```

`pulsec` installs prebuilt native addons for these systems via `optionalDependencies` with **zero install/postinstall lifecycle scripts** (so `pnpm` v10+ installs cleanly without `Ignored build scripts` warnings and no C/C++ compiler is needed):

| System | Package |
| --- | --- |
| macOS 11+, Apple silicon / Intel | `@pulsec/darwin-arm64`, `@pulsec/darwin-x64` |
| Linux, glibc 2.28+, arm64 / x64 | `@pulsec/linux-arm64-gnu`, `@pulsec/linux-x64-gnu` |
| Linux, musl (Alpine), arm64 / x64 | `@pulsec/linux-arm64-musl`, `@pulsec/linux-x64-musl` |
| Windows, arm64 / x64 | `@pulsec/win32-arm64-msvc`, `@pulsec/win32-x64-msvc` |

The matching package is an optional dependency that your package manager selects. Each one carries V8-accelerated binaries for Node.js 22, 24 and 26 alongside ABI-independent Node-API binaries (`compiler.node` and `compiler-napi.node`). On newer Node.js releases whose ABI is not yet prebuilt, `pulsec` automatically runs natively through the ABI-independent Node-API binaries without requiring a local C/C++ compiler. On any other system without a matching platform package (or to force a local source build), run `PULSEC_BUILD_FROM_SOURCE=1 node node_modules/pulsec/dist/scripts/install.mjs` with your local C11/C++20 toolchain; a build from source takes precedence over a prebuilt package.

`typescript` is an optional peer dependency (`>=5.9.3 <8`). `pulsec` compiles standard TypeScript, TSX, JSX, and JavaScript natively without loading TypeScript, and lazily falls back to `typescript` when installed for unsupported syntax edge cases or complex `isolatedDeclarations` `.d.ts` emission. If a fallback is required and `typescript` is not installed (or resolves to TypeScript 7.x without the JS compiler API), `pulsec` returns a structured `TYPESCRIPT_REQUIRED` / `TYPESCRIPT_UNSUPPORTED_VERSION` diagnostic instead of throwing an internal error.

### Using pulsec alongside TypeScript 7

`pulsec`, `@pulsec/check`, and `@pulsec/lint` all accept `typescript` `>=5.9.3 <8` in `peerDependencies` and run natively on TypeScript 7.x projects without requiring TypeScript 6 for common workflows:

- **`pulsec` (compile / emit):** Compiles standard TypeScript, TSX, JSX, and `isolatedDeclarations` `.d.ts` natively without loading TypeScript.
- **`@pulsec/check`:** Automatically delegates to `pulsec-check-c` when built, and falls back to TypeScript 7's native `tsc` binary.
- **`@pulsec/lint`:** Automatically uses `pulsec-check-c` for built-in rules (`no-debugger`, `no-floating-promises`) with `--tsconfig`, and runs syntax-only rules without needing the TypeScript 6 JS API.

For features that still require the TypeScript 5.9.3–6.x JavaScript compiler API (custom type-aware lint rules, `pulsec doctor`, or TypeScript fallback paths when `pulsec-check-c` declines or is absent):

1. **Recommended — add a `typescript-6` alias (zero config):** Keep `"typescript": "^7.0.0"` as your primary dependency and add `"typescript-6": "npm:typescript@6.0.3"` to `devDependencies`. When `typescript` resolves to 7.x, `pulsec`, `@pulsec/check`, `@pulsec/lint`, `@pulsec/dts`, and `@pulsec/vite` automatically detect and load `typescript-6` from `node_modules`.
2. **Environment variable (`PULSEC_TS_PATH`):** Point `PULSEC_TS_PATH` to any TypeScript 5.9.3–6.x package name, package directory, or `lib/typescript.js` file (for example `PULSEC_TS_PATH=typescript-6` or `PULSEC_TS_PATH=/path/to/typescript/lib/typescript.js`).
3. **Dual alias pattern (especially for pnpm):** If you prefer `typescript` itself to stay on 6.x for JS API tools while running TypeScript 7 for type checking, install `"typescript": "6.0.3"` alongside `"typescript-native": "npm:typescript@7.0.2"` and invoke the native binary in your type-check script.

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
npx pulsec --dts src/index.ts
npx pulsec --no-verbatim-module-syntax src/index.ts  # drop the imported names that only types read
npx pulsec --version
cat src/index.ts | npx pulsec --file src/index.ts -

# Parallel batch `.d.ts` emission and single-file `.d.ts` rollup (built into `pulsec`)
npx pulsec dts --out-dir dist --root-dir src src
npx pulsec dts --bundle --out dist/index.d.ts src/index.ts
# Migration note: the standalone `pulsec-dts` bin was removed from root `pulsec` to avoid
# CLI name collisions with `@pulsec/dts`. Use `npx pulsec dts ...` with root `pulsec`, or
# install `@pulsec/dts` for the dedicated `pulsec-dts` CLI (with tsconfig paths & multi-entry bundling).
```

### Parallel Batch & Single-File `.d.ts` Rollup (`pulsec/dts`)

```js
import { emitDeclarations, bundleDeclarations } from 'pulsec/dts';

const batch = await emitDeclarations([
  { file: 'src/a.ts', source: 'export const a: number = 1;\n' },
  { file: 'src/b.ts', source: 'export const b: string = "ok";\n' },
], { concurrency: 4 });

const bundled = await bundleDeclarations({ entry: 'src/index.ts' });
console.log(bundled.code);
```

## API

### Incremental compilation

`createProject()` keeps a per-file cache in memory. Pass a fixed list of `files` or use the optional TypeScript peer to read a tsconfig, including its `extends` and file selection. File names in results are absolute. The project reads disk files on each build and recompiles changed contents. An update supplies an in-memory override until removal or disposal. Removing a file changes project membership without modifying the file on disk.

```js
import { createProject } from 'pulsec';

const project = await createProject({ tsconfig: 'tsconfig.json', cacheDir: '.cache/pulsec' });
try {
  const initial = await project.build();
  const changed = await project.update('src/index.ts', 'export const n: number = 2;');
  console.log(changed.code, project.stats);
  await project.remove('src/index.ts');
} finally {
  await project.dispose();
}
```

The asynchronous API runs synchronous per-file transforms. It does not type-check dependencies, write output files, or watch for changes to project membership. Recreate the project when the tsconfig changes. Explicit `compilerOptions` override mapped target, module, JSX, source map, decorator and class field settings. Check `project.unsupportedOptions` for ignored settings. Use `compileBatch(entries, { scheduling: 'history' })` for parallel builds with varied per-file costs. It retains up to 4,096 timing hints until pool disposal. The default byte-based scheduler has lower overhead on small inputs.

### Diagnostics and caching

```bash
npx pulsec doctor --json --tsconfig tsconfig.json
npx pulsec doctor src/a.ts src/b.ts
npx pulsec --explain --cache-dir .cache/pulsec src/a.ts
npx pulsec --validation strict src/a.ts
```

The doctor reports the native module status, selected engines, fallback rate and files, ignored compiler settings, diagnostics and a concurrency estimate. It compiles inputs without executing their output. With no arguments it uses a local tsconfig when available. The CLI writes explanations to stderr and emitted JavaScript to stdout. Elapsed time includes source map generation when enabled.

Use `cacheDir` with `compile`, `compileBatch`, `createProject`, Vite or Vitest to persist successful outputs across processes. The cache key includes the input, file name, options, pulsec and Node.js versions, TypeScript peer version, platform and architecture. Use a trusted local directory. Entries can include original source text in maps. Delete the directory to reclaim space or after rebuilding a compiler from source without changing its version. Small files may compile faster with caching disabled. Requests for erasure certification bypass the disk cache.

### `compile(input, options?)`

Accepts a `string` or `Uint8Array` (including `Buffer`) and returns `{ backend, code, sourceMap, diagnostics }`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `file` | `string` | `'input.ts'` | Virtual filename for dialect detection (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`) and source maps. |
| `mode` | `'transform' \| 'strip'` | `'transform'` | `'transform'` lowers TypeScript syntax (JSX, enums, namespaces, parameter properties) and diagnoses unbound runtime exports; `'strip'` erases types in place following Node.js `stripTypeScriptTypes` semantics without binding resolution (re-export types explicitly with `export type { T }`). Where `'strip'` uses Node's own erasure (backend `node-strip`), the padding written over multi-byte characters and the `ERR_*` diagnostic codes are those of the running Node.js release. |
| `target` | `'es6' \| 'es2015' \| ... \| 'es2025' \| 'esnext'` | `'esnext'` | ECMAScript output target. |
| `module` | `'preserve' \| 'esm' \| 'cjs'` | `'preserve'` | Output module format. |
| `jsx` | `'automatic' \| 'classic' \| 'preserve' \| 'solid'` | `'automatic'` | JSX emit mode. |
| `sourceMap` | `boolean` | `false` | Emit a V3 source map object when `true`. |
| `experimentalDecorators` | `boolean` | `false` | Enable legacy TypeScript experimental decorators. |
| `emitDecoratorMetadata` | `boolean` | `false` | Emit design-time decorator metadata. |
| `cacheDir` | `string` | Disabled | Persist clean outputs to a trusted local directory. |
| `details` | `boolean` | `false` | Report the engine, fallback and validator, plus disk cache hits or misses when enabled. |
| `fallback` | `'auto'\| 'none'` | `'auto'` | Allow or reject non-native backends. |
| `certification` | `'none'\| 'optional'\| 'required'` | `'none'` | Check final output against the erasure validator. The shorthand `certify: true` selects optional checks. |
| `validation` | `'strict'` | Disabled | Equivalent to `certification: 'required'`. Returns no code if the validator cannot certify the result. |
| `useDefineForClassFields` | `boolean` | Target-dependent | Override TypeScript class field semantics in transform mode. Class transforms that differ from native ES2022 field semantics require the optional `typescript` peer. |
| `verbatimModuleSyntax` | `boolean` | `true` | Keep every import that is not marked `type`. `false` drops the imported names that only types read, as TypeScript does with `verbatimModuleSyntax: false`, and requires the transform mode. The CLI flags are `--verbatim-module-syntax` and `--no-verbatim-module-syntax`. |

### Solid DOM JSX

Use `jsx: 'solid'` for client-side JSX or TSX targeting ESNext modules. The C11 lowerer emits calls to `solid-js/web`. Install `solid-js` in the application and resolve its browser exports. The [DOM smoke test](scripts/solid-dom/README.md) exercises a counter with a reactive label and an SVG subtree.

```js
import { compile } from 'pulsec';

const result = compile(
  'export const Counter = (p: { count: () => number }) => <button>{p.count()}</button>',
  { file: 'Counter.tsx', jsx: 'solid', sourceMap: true },
);
```

The CLI accepts `--jsx solid`. The Vite plugin and bundler accept the same explicit `jsx` option. A tsconfig with `jsxImportSource: "solid-js"` alone continues to delegate JSX in Vite.

The transform supports HTML and SVG elements, fragments, components, reactive props and children, spreads, event handlers, callback and identifier refs. It caches template factories per module. An SVG element such as `<path>` keeps its namespace when it is written outside `<svg>`, in a fragment, a branch or a component's children. It targets browser rendering only. Keep using your Solid compiler for SSR, hydration, custom directives or `class:` bindings. The compiler reports `SOLID_JSX_UNSUPPORTED` for unsupported input, including reserved `_pSolid` helper names, Unicode escape sequences and suspension tokens in JSX expressions.

### `emitDeclaration(input, options?)`

Emits `.d.ts` declarations for `isolatedDeclarations`-compatible TypeScript modules natively (including classes, enums, interfaces, type aliases, functions, and variables), falling back to TypeScript's `transpileDeclaration` (`isolatedDeclarations: true`) for declarations outside the native fast path (such as namespaces).

## Benchmarks

Continuously verified on every push and weekly schedule via [`.github/workflows/bench.yml`](.github/workflows/bench.yml) (7 interleaved rounds, median time, lower is better). Results below are from GitHub Actions (`ubuntu-24.04` x64, Node.js 26):

### Compile (`compile()`)

| Case | `pulsec` (ms) | `oxc-transform` (ms) | `@swc-next/core` (ms) | Speedup vs Fastest |
| --- | ---: | ---: | ---: | ---: |
| TS synthetic x256 | **0.141** | 0.707 | 0.914 | **5.00x** |
| TS declarations 256 | **0.031** | 0.059 | 0.096 | **1.89x** |
| TSX jsx x256 | **0.267** | 0.935 | 1.348 | **3.50x** |
| TS enum x256 | **0.124** | 0.867 | 0.929 | **6.98x** |

### `isolatedDeclarations` `.d.ts` Emission (`emitDeclaration` / `emitDeclarations`)

| Case | `pulsec` (ms) | `oxc-transform` (ms) | Speedup vs OXC |
| --- | ---: | ---: | ---: |
| DTS Tiny x1000 | **1.10** | 2.17 | **1.97x** |
| DTS Small 200f (~120KB) | **0.27** | 0.51 | **1.85x** |
| DTS Medium 200f (~1.4MB) | **3.16** | 4.90 | **1.55x** |
| DTS Large 50f (~2.5MB) | **7.41** | 9.52 | **1.28x** |
| DTS HeavyPrivate 20f | **1.12** | 1.88 | **1.67x** |
| DTS ClassHeavy 200f | **0.37** | 0.70 | **1.92x** |

On `macos-15` (ARM64, Node.js 26), `pulsec` likewise leads every case (`2.57x–5.81x` on `compile()`, `1.05x–4.96x` on `.d.ts`).

To reproduce locally:

```bash
tmp=$(mktemp -d)
(cd "$tmp" && npm init -y && npm install oxc-transform @swc-next/core)
node scripts/bench-ci.mts --competitors-dir "$tmp" --rounds 7
rm -rf "$tmp"
```

The real-world report includes fresh-process CLI timings, incremental rebuilds, accepted inputs, gzip and Brotli sizes, CPU time and nearest-rank p95/p99. RSS is the shared process high-water mark and CPU excludes subprocesses. Use at least 100 rounds for tail analysis. The minifier checks module syntax and compares string and byte outputs. Runtime compatibility checks are separate.

For real-world comparisons, prepare the SHA-256-pinned corpus once, then pass the same cache and competitor installation to each build. This keeps corpus downloads out of the comparison and lets the benchmark run in a sandbox without access to the source archives.

```bash
competitors_dir=$(mktemp -d)
(cd "$competitors_dir" && npm init -y && npm install oxc-transform @swc-next/core oxc-minify esbuild rolldown)
node scripts/fetch-realworld-benchmarks.mts --cache-dir build/benchmarks/realworld
node scripts/bench-realworld.mts --cache-dir build/benchmarks/realworld --competitors-dir "$competitors_dir" --rounds 7
node scripts/bench-batch-schedule.mts --cache-dir build/benchmarks/realworld --rounds 45
node scripts/bench-project.mts build/benchmarks/realworld/vscode-base/files
```

Pass `--suite <id>` more than once to investigate individual workloads. Omit it for the full real-world comparison.

### Native Type Check & Type-Aware Lint (`@pulsec/check`, `@pulsec/lint`)

Across **38 pinned real-world TypeScript/TSX projects** (`scripts/corpus-smoke.mts`, including `zod`, `kysely`, `hono`, `valibot`, `drizzle-orm`, `effect`, `rxjs`, `xstate`, `trpc`, `preact`, `preact-devtools` [5 `.tsx` files], `remeda`, `typebox`, `ts-toolbelt`, `type-fest`, etc. — note that a few large repos check curated file subsets and `corpus-smoke` verifies zero false-positive errors on error-free code, while false-negative soundness is tested separately in `packages/check/test/`), the pure C11 `pulsec-check-c` runner (zero Go, zero Node.js startup) achieves 100% pass on the corpus:

- **Type check vs `tsc 7.1.2`**: **1.13x–6.06x** faster across 28 benchmarked OSS projects on both Linux and macOS.
- **Type-aware lint (`no-debugger` + `no-floating-promises`)**: up to **8.8x** faster than `Biome`, up to **44.4x** faster than `oxlint --type-aware` (`oxlint-tsgolint`), and **26x–71x** faster than `ESLint + typescript-eslint`.

These comparisons — along with `@pulsec/css`, `@pulsec/wasm` (raw/gzip/brotli size & throughput), `@pulsec/test`, and `@pulsec/lsp` — run continuously in [`.github/workflows/bench.yml`](.github/workflows/bench.yml). See [`packages/check/README.md`](packages/check/README.md) for full tables and reproduction commands.

## Highlights

- **Single-pass native C/C++ architecture**: Direct type stripping, JSX lowering, enum/namespace/parameter-property lowering, and V3 source map emission as Node-API native addons.
- **Layered formal verification & explicit TCB**: Fallback parser memory safety, bounds-safe scanning, and termination (not functional parsing correctness) are proved in F\*/Pulse (`proof/fstar/`) and extracted to C via KaRaMeL; production builds patch 13 functions of the extracted parser with handwritten SIMD/memcmp fast paths outside the proof. An unpatched F\*/Pulse **Translation Validator** (`verifyErasure` / `compile(..., { certify: true })`) can certify, on request, emitted outputs for a small subset (ASCII `export const` declarations with primitive or boolean literal type annotations); everything else reports `unsupported`. A few buffer-growth, UTF-8, VLQ, and enum-arithmetic helper functions inside `fast-strip.c`, `lowering.c`, `dts.c`, and `source-map.h` are bounded-model-checked with CBMC on 4–64 byte inputs (the transformation logic itself is not); seven of the SIMD kernels in `tmt_simd_scan.h` are equivalence-proved against scalar specs on a hand-transcribed bit-vector model in Z3; batch concurrency and release ordering protocols are model-checked in TLA+. See [VERIFICATION.md](VERIFICATION.md) for exact guarantees and trust boundaries.
- **Broad dialect and target coverage**: `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`, CommonJS/ESM emit, ES2015–ESNext downleveling, legacy & Stage 3 decorators, and `isolatedDeclarations` `.d.ts` emission.

## Requirements

- Node.js `^22.18.0 || >=24.11.0`
- macOS, Linux or Windows. A C11 / C++20 compiler (`clang`/`clang++` on macOS and Windows, `cc`/`c++` on Linux) is needed only where no prebuilt package applies

## Development

```bash
npm install
npm run build       # or: npm run build:pgo
npm test
```

`npm run build:prebuilt` builds the platform package for the machine it runs on into `build/prebuilt/`. A release publishes every platform package and then the main package (`scripts/publish-prebuilt.mts`); the version in `package.json`, `src/compiler.cjs` and `src/compiler-addon.cjs` must agree. The root development dependency `pulsec: file:.` lets workspace dependencies use the checkout during `npm ci` before the release reaches npm.

- `native/compiler/` — Native C/C++ implementation (`fast-strip.c`, `lowering.c`, `addon.c`, `validate-js.cc`, `source-map.h`) and KaRaMeL-extracted parser (`generated/`).
- `native/runtime/` — Runtime headers and SIMD scan helpers (`tmt_simd_scan.h`, `tmt_krml_runtime.h`).
- `proof/fstar/` — F\* specifications and proofs for the core parser.
- `src/` — ESM/CJS entrypoints, native addon lookup, routing, CommonJS/downlevel/decorator lowering, and `.d.ts` emission.
- `test/` — Conformance, PICT combinatorial, V8 audit, and reference tests.
- `verification/` — CBMC harnesses (`cbmc/`), Z3 SIMD equivalence proofs (`smt/`), TLA+ models (`tla/`), and PICT combinatorial models (`pict/`). See [VERIFICATION.md](VERIFICATION.md).

## License

[Apache-2.0](LICENSE)
