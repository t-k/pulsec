# Changelog

All notable changes to `pulsec` and the `@pulsec/*` package family are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.13.11] - 2026-12-29

### Performance

- **`@pulsec/vite@0.3.31` & `@pulsec/vitest@0.3.31` Transform Hot Path**:
  - Eliminated duplicate `findTsconfigPathForDir()` calls in `resolveEffectiveTsconfig()` and added a per-microtask tsconfig validation memo, cutting redundant `stat()` syscalls on 200-file transform rounds and speeding up cold/warm transforms by 2.4x–7.8x (`TS Enum+ParamProp 200f`: `1.87ms -> 0.76ms`, `TS Type-Strip 200f`: `1.44ms -> 0.50ms`, faster than `swc-next` and `oxc`).

### Fixed

- **`@pulsec/check@0.8.10` Soundness & TypeScript 7 Cache Parity (`pulsec@0.13.11`)**:
  - Completed a comprehensive fail-closed soundness audit across the native v2 type-checker (`packages/check/c-native/v2/`) covering overload compatibility, generic tuple heads, conditional/mapped/deferred type aliases, private/protected member ownership, `readonly` mutability, callable/constructable records, and `ProxyHandler<T>` trap method bivariance under `strictFunctionTypes`.
  - Hardened the TypeScript 7 native cache (`ts7-native.mts`, `tsconfig-extends.mts`, `runtime.mts`) to fail closed on symlinked packages, `typesVersions`, `moduleSuffixes`, subpath `exports`/manifests, `typeRoots`/`types`/`/// <reference types>` probes, and case-insensitive manifests, bumping the snapshot format to `check-ts7-37`.
- **Compiler, `@pulsec/dts@0.2.31`, `@pulsec/bundler@0.6.10`, `@pulsec/lint@0.7.10` & Shared Infrastructure**:
  - Shared PAL-proved C lexer helpers across native modules, unified `tsconfig.json`/`exports` resolution across TypeScript packages, hardened the `dts-assemble` scope collector, replaced the hand-written native lint scanner with an AST-based scanner, and delegated instantiated value `namespace` declarations to TypeScript for full runtime semantics.

## [0.13.10] - 2026-12-27

### Performance

- **`@pulsec/check@0.8.9` Native v2 Type-Checker Throughput (`pulsec@0.13.10`)**:
  - Expanded the v2 relation cache from 4,096 to 32,768 slots (`types.h`, `relate.c`) with a dedicated `maybe_epoch`-guarded `REL_MAYBE` cache and an open-addressed stack hash index for large-record structural comparisons.
  - Shared `constraint_memo` and `argument_memo` across the `TypeGraph` for non-JSX modules (`annotation_depth < 8`) with upper-bit hash mixing and union-to-union constraint simplification, and added early returns in `v2_instantiate` before copying the mapper chain.
  - Added hash-indexed `V2Exports.entry_buckets` for `publish()` and `link_module()`, single-pass `KTypeQuery` pre-scanning in `declarations()`, dirty-module skipping in `forward_exports()`, O(1) first-character keyword dispatch in `lexer.c`, input-proportional AST pre-sizing in `parser.c`, O(1) mounting of the build-time-validated embedded `libs.bin` snapshot, and removal of Linux `MADV_HUGEPAGE` arena hints that caused 2 MiB THP CoW split faults across `fork()`.
  - Parallelized `v2_prepare_module` pure-syntax validation in `V2_PARSE` worker threads, deferred top-level function overload checks (`PendingOverload`) into CoW `fork()` Pass-2 workers, lowered `v2_should_isolate` to `weight >= 80000` (with synchronized PAL contracts), and added upward-closed disjoint dependency-group deferral (`DeferredGroups.tla` verified by TLC) so independent subgraphs check in parallel.
  - Improved macOS 15 check latency on `valibot` (`316.4ms -> 185.4ms`), `zod` (`272.2ms -> 191.8ms`), and `hono` (`117.6ms -> 79.9ms`), while maintaining 29/29 wins over `tsc 7` (`tsgo`) and `oxlint --type-aware` (`tsrs-lint`).

### Added

- **CI Benchmark Coverage**: Added `oxc-project/tsrs` (`tsrs@7.1.0`) and `oxlint --type-aware` with `tsrs-lint` (`oxlint-tsrs`) to `packages/check/bench/bench-ci.mts` and `.github/workflows/bench.yml`.

## [0.13.9] - 2026-12-26

### Fixed

- **Release Workflow (`@pulsec/wasm@0.1.6` & Family Sync)**: Installed locked dependencies (`npm ci --ignore-scripts`) in the `publish` job of `.github/workflows/release.yml` so `@pulsec/wasm` `prepack` can resolve and bundle `acorn`, ensuring all 14 packages in the `pulsec` / `@pulsec/*` family publish cleanly in sync.

## [0.13.8] - 2026-12-26

### Security

- **`@pulsec/lint@0.7.7` Untrusted Repository Guard**: Rejected `--changed` and `--affected` when combined with `--no-config` so `git` is never invoked inside an untrusted directory, and passed `-c core.fsmonitor=false` to `git` invocations.
- **CI & Fuzzing Hardening**: Moved security regression tests after the `pulsec-check-c` native build in CI so native boundary tests always run on non-Windows runners, and expanded the ASan/UBSan libFuzzer smoke target to cover `@pulsec/bundler`.

### Performance

- **Compiler, `@pulsec/vite`, `@pulsec/vitest` & `isolatedDeclarations` Batch Throughput (`pulsec@0.13.8`, `@pulsec/vite@0.3.28`, `@pulsec/vitest@0.3.28`, `@pulsec/dts@0.2.28`)**:
  - Lowered the `.ts` fast-strip threshold from 8 KiB to 2 KiB and skipped wasted native fast-strip crossings on smaller files, boosting real-world compile throughput on `uuid` (2.27x–2.48x faster) and `valibot` (1.46x faster).
  - Eliminated per-call closure, lowercased-path, regex, and cache-hit array allocations on the `@pulsec/vite` and `@pulsec/vitest` transform hot path (`TS Type-Strip 200f` 1.27x faster on Linux).
  - Raised the `compileBatch()` parallelization byte threshold on low-core macOS hosts (`<= 4` vCPUs) to 192 KiB to avoid worker IPC overhead on 80–160 KiB suites.
  - Lowered `dts-batch.c` `prefer_fast_strip` to 16 KiB, improving `vuejs-core` `isolatedDeclarations` batch emission (1.49x faster on Linux).
- **`@pulsec/minifier@0.2.24` Compression**: Reserved short 1-character identifiers for locals in large root scopes to improve gzip/brotli output size.

### Fixed

- **`@pulsec/check@0.8.7` Soundness & Native Coverage**:
  - Hardened `typeof` 8-tag literal union and no-substitution template literal checking, per-member const literal widening (including signed numeric/BigInt literals and short-circuit boolean/string literals), and `broad_switch` narrowing (out-of-domain case labels, subject writes, conditional break fallthrough, and non-final `default:` clauses on non-finite subjects).
- **`@pulsec/bundler@0.6.7`**:
  - Fixed top-level block `var` redeclaration hoisting, TLA hoisted destructuring diagnostics and ASI semicolon insertion, object methods named `catch`/`if`/`var`, nested `catch (e)` scope stacks, `in`/`of` scoping to `for (...)` headers, and comment/U+2028/regex ASI handling.
- **`@pulsec/analyzer@0.4.24`**:
  - Fixed 3-stage `tsconfig.json` project-reference owner lookup, `rootProjectScope` containment, out-of-dir `include` handling (Cypress/Nuxt), broken reference exclusion, `exclude` glob matching, and `extends`/cycle memoization.
- **`@pulsec/dts@0.2.28`**:
  - Fixed comment skipping after contextual keywords in `dts.c` and tightened PAL `_requires(size <= 0x7fffffffU)` contract verification.
- **`@pulsec/wasm@0.1.5`**:
  - Bundled `acorn` for standalone browser use, fixed `AggregateError` and CJS isolated execution, and added MIT license attribution.

## [0.13.7] - 2026-12-26

### Security

- **`@pulsec/bundler` Output Symlink Protection**: `pulsec-bundle -o <dir>` and `bundle()` now reject symbolic links anywhere along the output directory or target file paths and write outputs using `O_NOFOLLOW` to prevent overwriting files outside the output directory.
- **`@pulsec/bundler` Safe JSON Bundling**: Bundled `.json` modules are now strictly validated against RFC 8259 and emitted via `JSON.parse("...")` instead of raw JavaScript expressions, preventing code execution and `__proto__` prototype pollution in both bundle and HMR outputs.
- **`@pulsec/lint --no-config` & `@pulsec/check` Untrusted CWD Boundary**: `--no-config` now sets `PULSEC_TS_UNTRUSTED_CWD=1`, preventing `compilerInfo()`, `detectTs7Native()`, and `resolveNativeCheckCBin()` from loading or executing `node_modules/typescript` or prebuilt binaries from the untrusted target repository.
- **CI Supply-Chain Hardening**: Pinned SHA-256 checksum verification for F\* (`v2026.11.15`) and `tla2tools.jar` (`v1.8.0`) downloads and cache keys in `formal.yml`; enforced `v*` tag format and `origin/main` ancestry in `release.yml`; restricted the GitHub `npm` environment to `v*` tags.

### Fixed

- **`@pulsec/bundler@0.6.6`**:
  - Fixed `ReferenceError` on re-exported namespaces (e.g. `import { z } from "zod"` / `export * as`) by resolving `origin_mod` for namespace imports during reference patching.
  - Fixed semicolon-less ASI statement splitting and purity analysis so statements following concise arrows (`const main = () => console.log("hi")\nmain()`) are preserved instead of dropped.
  - Added `platform` (`'node' | 'browser' | 'neutral'`, default `'node'`) and `conditions` options to `BundleOptions` and `pulsec-bundle` CLI (`--platform`, `--conditions`), preventing unconditional `browser` field preference that broke `axios` and `pino` (`redact`).
  - Fixed worker-thread stack overflow crashes on 8-way parallel bundles of 40-deep nested JSX by setting an 8 MiB pthread stack size in `par_for`, moving large `jsx_attributes` arrays off the C stack, and raising the safe JSX nesting limit to 128.
  - Fixed CommonJS `require` evaluation ordering, `module["exports"]` detection, `var` redeclaration hoisting/emission (with a fast guard avoiding $O(N^2)$ scans on modules without redeclarations), and multi-file `.jsx` bundling.
- **`@pulsec/check@0.8.6`**:
  - Fixed missed `typeof x === "strng"` invalid-literal diagnostics (TS2367) and fail-closed `REL_MAYBE` handling on partial return paths so uncertain return checks decline to `tsc` instead of silently passing.
  - Fixed false positive on 1-argument `new Error(r.message)` where `message` is `string | undefined`.
  - Added default stderr notice when `pulsec-check` declines and falls back to `tsc` (suppressible via `--quiet`).
- **`@pulsec/wasm@0.1.4`**:
  - Validated `strip()` output with Acorn so unstripped TypeScript or invalid JavaScript is never silently returned as success, while accepting CommonJS top-level `return`, top-level `await`, and `import.meta`.
- **`@pulsec/analyzer@0.4.23`**:
  - Added recursive, memoized `tsconfig.json` `references` resolution (handling Vite-style references-only configs, Nuxt-style out-of-dir includes, and per-project `paths` isolation without root `baseUrl` shadowing).
- **`@pulsec/dts@0.2.27`**:
  - Fixed semicolon-less class member ASI so members named `from` or `as()` are preserved in emitted `.d.ts` output.
- **`@pulsec/node@0.1.30`**:
  - Added cached `tsconfig.json` (`extends`-aware, JSONC-tolerant) loading of `experimentalDecorators` and `emitDecoratorMetadata`.
- **`@pulsec/vite@0.3.27`**:
  - Eliminated Vite 8 (Rolldown) production build slowdowns by delegating standard TS/TSX production builds to Rolldown's native multi-threaded OXC transform and omitting `resolveId`/`load` hooks when `jsx !== 'solid'`.
  - Added a runtime warning when `jsx: 'solid'` is used with `solid-js` 2.x (documenting Solid 1.x compatibility).
- **CI & Verification Alignment**:
  - Fixed `test/test-quality-gates.test.mts` (`39` pinned corpus projects), enabled quality-gate and security tests on `main` pushes and releases, built `pulsec-check-c` and `@pulsec/wasm` in CI and release verification, added a 15-second libFuzzer ASan/UBSan smoke test to CI and release workflows, expanded three-way bundler fuzzing with `export * as`, semicolon-less code, and `var` redeclarations, and aligned `VERIFICATION.md` and `README.md` with measured proof coverage and bundle gzip size.

## [0.13.6] - 2026-12-24

### Fixed

- **Solid JSX SVG Namespace**: With `jsx: 'solid'`, SVG elements written outside `<svg>` (`<><circle/><path/></>`, `() => <path/>`, a branch of a condition, a component's children) were created in the HTML namespace and drew nothing. They are now recognized by name with the `SVGElements` set of `babel-preset-solid`. The namespace now follows the preset everywhere: an element written directly between the tags of a DOM element takes the namespace of its parent's content, and an element in an expression, a fragment, an attribute or a component's children is decided by its name alone.
- **Solid JSX HTML Inside SVG**: `<svg><Portal><div/></Portal></svg>` and `<svg>{on() && <div/>}</svg>` asked for an SVG `div` and threw while rendering; the `div` is now an HTML element. The direct children of `<desc>` and `<title>` in SVG are HTML elements, as those of `<foreignObject>` are.

### Changed

- **Solid JSX Names Shared With HTML**: `a`, `script`, `style`, `title` and custom elements are SVG elements only when written directly in an SVG element, such as `<svg><a/></svg>` or `<g><a/></g>`. In an expression or a component's children inside `<svg>`, such as `<svg>{on() && <a/>}</svg>`, they were SVG elements and are now HTML elements, as with `babel-preset-solid`. Put the condition inside an SVG element, for example `<g>`, together with the `<a>` to keep it in SVG: `<svg>{on() && <g><a/></g>}</svg>`.
- **Solid JSX HTML Breakout Tags Inside Standalone SVG Elements**: Because standalone SVG elements such as `<g>` and `<font>` are now created in the SVG namespace, direct HTML children that break out of SVG in an HTML parser (such as `<g><span/></g>` or `<font><b/></font>`) now throw while rendering instead of silently creating HTML elements. Wrap HTML content inside SVG in `<foreignObject>`, or replace legacy `<font>` with `<span style={...}>`.

## [0.13.5] - 2026-12-24

### Added

- **Expanded Real-World OSS Benchmark Suite (39 Pinned Projects, 100% Native `pulse`)**:
  - Added 20 real-world TypeScript/TSX suites (Wave 2 & Wave 3: `marked`, `tinybench`, `wouter`, `superstruct`, `minisearch`, `smol-toml`, `tailwind-merge`, `floating-ui`, `croner`, `colord`, `pathe`, `ohash`, `rou3`, `ofetch`, `consola`, `citty`, `tempo`, `embla-carousel`, `jotai`, `uuid`) to `verification/benchmarks/realworld.json` (SHA-256 pinned, 100% native `backend === 'pulse'`) and 10 new real-world bundle targets to `scripts/bench-realworld.mts`.
  - Added `colord` (48 files, 100% native `Unsupported: 0`) to `packages/check/bench/wave1.mts` (now 39 `corpus-smoke` projects and 29 `check-lint` CI benchmark projects).

### Fixed

- **Compiler, Bundler & DTS Hardening (`pulsec@0.13.5`, `@pulsec/bundler@0.6.4`, `@pulsec/dts@0.2.25`)**:
  - Fixed `sideEffects: false` tree-shaking, eliminated $O(N^2)$ destructuring scans (`bnd_is_destructuring_target_from`, boosting `tailwind-merge` bundle performance), added `tsconfig` `paths`/`baseUrl`/`extends` resolution (including POSIX virtual files on Windows), fixed `x as T < 6` / `- 1` assertion follow-sets and `@jsxImportSource` pragma handling, and reduced `dts.c` fallbacks from 118 to 3.
  - Fixed `fast-strip.c` class field `;` and newline type arguments; hardened `dts.c` (`export {};`, 128 recursion depth cap, 8MB worker stack, enum precedence, `f.a = 1`, synced `src/dts-assemble.cts`); hardened `bundler` (`exports` `null` & `..` traversal rejection, top-level `sideEffects`, overwrite guard, IIFE external error).
  - Added fast-path `indexOf` guard in `src/compiler-import-elision.cts` for `verbatimModuleSyntax: false` so `@pulsec/vite` & `@pulsec/vitest` beat all competitors on both Ubuntu and macOS.
- **Type Checker & Type-Aware Lint (`@pulsec/check@0.8.4`, `@pulsec/lint@0.7.4`)**:
  - Resolved Wave 2 P0 false positives, M1 glob `match()`, M2 narrowing invalidation (277 `tsc` combinations), M6 $O(2^N)$ method-chaining memoization (with `ChainMemo` rollback guard for lint mode), comment trivia in destructuring bindings (`binder.c`), `TYPE_PROMISE` in `switch (typeof x)`, and optional-chain call narrowing in lint mode (`kysely` `Unsupported: 0`).
  - Hardened `@pulsec/lint` for TS 7 fail-closed outside-tsconfig handling, `!m[k]`/`||`/`??` unchecked index checks, `--syntax --fix` boundaries, and `Promise.prototype.finally`.
- **Comprehensive 13-Package Hardening**:
  - **`@pulsec/minifier@0.2.21`**: Fixed 1-byte OOB block comment read (SIGSEGV), `{import: name}`, `for-try/catch` scope, ASI, `define`, object literals, `using`, and destructuring defaults.
  - **`@pulsec/css@0.1.7`**: Fixed file boundary closing, invalid `@import`, `@charset`/`@layer` ordering, duplicate `@import` DoS cache/dedup/limits, comment merging, and stray `;`/`}` (9/9 PAL-proved, 420k ASan/UBSan fuzz runs).
  - **`@pulsec/analyzer@0.4.21`**: Fixed TSX symbols, `an_ast_skip_balanced` depth limit + 8MB worker stack, deleted-file `affected`, tsconfig errors, `import().Foo`, `require()` args, built-in priority, and directory resolution.
  - **`@pulsec/node@0.1.28`**: Fixed CJS `Module._resolveFilename`, `setSourceMapsEnabled`, `execve`/signal relay, CJS `import()`, decorators/`accessor`, CJS JSX detection, JS priority, and Node 22 `Set` conditions compatibility.
  - **`@pulsec/vite@0.3.25` & `@pulsec/vitest@0.3.25`**: Hardened `verbatimModuleSyntax`, `references` tsconfig, builtin delegation, Solid Fast Refresh, `target`/classFields, and CJS helper module exports.
  - **`@pulsec/lsp@0.2.4`**: Fixed Vite `references` tsconfig, `paths` unused-export, Neovim 0.11 push fallback, desync `fixAll` guard, `relatedInformation` position, `--clientProcessId`, and lint config validation.
  - **`@pulsec/test@0.1.7`**: Fixed `Headers`/`URLSearchParams` `toEqual`, `spyOn` reassignment, type checks, child process cleanup, and `AssertionError` details.
  - **`@pulsec/wasm@0.1.2`**: Synchronized version bump with updated native compiler sources.
- **Formal Verification**: Verified **753 PAL-proved handwritten C functions (27.2%)** and **1,394 / 3,405 total proved C functions (40.9%)** with `0` legacy functions; all 13 PAL shards, F*/Pulse/KaRaMeL extraction, CBMC, Z3 SMT, and TLA+ specs pass on CI.
- **Synchronized Workspace Package Bumps**: Updated `@pulsec/analyzer@0.4.21`, `@pulsec/bundler@0.6.4`, `@pulsec/check@0.8.4`, `@pulsec/css@0.1.7`, `@pulsec/dts@0.2.25`, `@pulsec/lint@0.7.4`, `@pulsec/lsp@0.2.4`, `@pulsec/minifier@0.2.21`, `@pulsec/node@0.1.28`, `@pulsec/test@0.1.7`, `@pulsec/vite@0.3.25`, `@pulsec/vitest@0.3.25`, and `@pulsec/wasm@0.1.2`.

## [0.13.4] - 2026-12-23

### Fixed

- **Compiler, Bundler & Minifier Real-World OSS Dogfooding Fixes (`pulsec@0.13.4`, `@pulsec/bundler@0.6.3`, `@pulsec/minifier@0.2.20`)**:
  - Fixed `fast-strip.c` (`fs_inst_follow`, PAL-proved) to strip TypeScript 4.7+ instantiation expressions (`expr<T, U>`) before `:`, `??`, `||`, `&&`, `===`, `!==`, `==`, `!=`, `as`, `satisfies`, `?`, `?.` (fixing `markedjs/marked` bundling), while preserving valid JavaScript comparisons inside expressions and in plain `.jsx` files.
  - Added opt-in unused type-only import elision via `compile(code, { verbatimModuleSyntax: false })` and `pulsec --no-verbatim-module-syntax` (preserving `extends Mixin(A)`, `{ class() {} }` methods, ASI boundaries, and CR/U+2028/U+2029 line terminators).
  - Added `--define` constant-condition folding and dead-branch elimination for `if` and ternary expressions in `minifier.c` / `bundler.c`, fixed `o[k] = 1` computed member keys so they no longer emit unnecessary `__esmW` wrappers, emitted relative `sources` in `--sourcemap`, and fixed `pulsec-minify --help` / unknown option handling.
- **Type-Aware Lint & Type Checker Fixes (`@pulsec/lint@0.7.3`, `@pulsec/check@0.8.3`)**:
  - `pulsec-lint` now auto-detects `./tsconfig.json` (with `--no-tsconfig` opt-out), fails closed with exit code 2 and actionable native decline reasons on TypeScript 7 instead of silently degrading to `no-debugger`, supports `--stats` / `--verbose`, caches all 6 built-in rules under `--preset strict --cache-dir`, summarizes skipped outside-tsconfig files to one line, reports chained `?.` at each `QuestionDotToken` without duplicates, and fixes `no-unnecessary-condition` false positives under `exactOptionalPropertyTypes: true` as well as `--fix` position matching on `no-debugger`.
  - `pulsec-check-c` now accepts redundant explicit `strict` flags, default-value `noStrictGenericChecks: false` / `noPropertyAccessFromIndexSignature: false`, `allowSyntheticDefaultImports: true` (when implied), `allowImportingTsExtensions: true` with `NodeNext`, and `moduleDetection: "force"`, resolves `@types/<pkg>` for typeless JS packages, and exits early before parsing source files when `compilerOptions` declines (cutting 400-file decline time from ~104ms to 5.0ms).
- **Analyzer, DTS, Node Loader & Test Runner Improvements (`@pulsec/analyzer@0.4.20`, `@pulsec/dts@0.2.24`, `@pulsec/node@0.1.27`, `@pulsec/test@0.1.6`)**:
  - `@pulsec/analyzer` prioritizes sibling `.js`/`.jsx`/`.mjs`/`.cjs` over `.d.ts` (except when imported from `.d.ts`, including `paths` aliases), supports combining `--unused`, `--cycles`, and `--affected`, accepts directory inputs, and warns when an `--affected` target is outside the graph.
  - `@pulsec/dts` formats diagnostic spans as `file:line:col` (omitting coordinates when unknown); `@pulsec/node` supports TypeScript 7 environments via `node-strip` fallback; `@pulsec/test` adds `test.each` / `it.each` / `describe.each` (including `.skip.each` / `.only.each`), `expect().toBeTypeOf()`, and `expect.unreachable()`.
  - Added `--version` / `-V` across all `pulsec` family CLIs.
- **Formal Verification**: Expanded C-with-PAL proof coverage to **753 PAL-proved handwritten C functions (27.2%)** and **1,394 / 3,405 total proved C functions (40.9%)** with `0` legacy functions.
- **Synchronized Workspace Package Bumps**: Updated `@pulsec/analyzer@0.4.20`, `@pulsec/bundler@0.6.3`, `@pulsec/check@0.8.3`, `@pulsec/css@0.1.6`, `@pulsec/dts@0.2.24`, `@pulsec/lint@0.7.3`, `@pulsec/lsp@0.2.3`, `@pulsec/minifier@0.2.20`, `@pulsec/node@0.1.27`, `@pulsec/test@0.1.6`, `@pulsec/vite@0.3.24`, and `@pulsec/vitest@0.3.24`.

## [0.13.3] - 2026-12-23

### Performance

- **Resolved-Signature Fast Path, Intra-Block Demand-Driven Lint & Indexing (`@pulsec/check@0.8.2`, `@pulsec/lint@0.7.2`)**:
  - Added single-pass post-order `lint_site_mask` pre-aggregation, `Binding.name_hash` fast rejection, per-root interface declaration/property hash indices, shared module constraint memoization, indexed `export * as ns` resolution, lazy `@ts-ignore` scanning in lint mode, and pre-sized type arrays for large projects.
  - Added a conservative resolved-signature fast path (`v2_lint_call_sig_is_safe_skip`, PAL-proved) that skips full generic instantiation/argument checking on expression-statement calls when every overload returns a strictly safe primitive/void type (never `any`, `unknown`, `object`, `never`, arrays of Promises, type parameters, or `asserts` signatures) and no argument subtree contains nested lint sites.
  - Added intra-block demand-driven lint slicing with full lexical-scope verification, unconditional outer `Binding` save/restore on rollback/replan, bounded closure recursion (depth 256), and global declaration-merging guards, cutting `zod` lint time by **1.52–1.57x** (`77.4 → 49.3ms` local idle) and `kysely` lint time by **2.05–2.31x** (`64.6 → 31.5ms` local idle) with 100% identical diagnostics across all 38 real-world corpus projects.

### Verification & Benchmarks

- **Fair Lint Benchmark Harness (`packages/check/bench/bench-ci.mts`)**:
  - Stages an isolated normalized `tsconfig.json` and identical file set for every linter (`pulsec`, `Biome`, `oxlint --type-aware`, `ESLint`), sets `OXLINT_TSGOLINT_PATH`, enforces strict per-round JSON/file-set/exit-code/diagnostic-count validation, runs positive control checks, rotates tool order, and removes the obsolete `kysely` 11-file exclusion.
- **Expanded Formal Verification**:
  - Expanded C-with-PAL proof coverage to **727 PAL-proved handwritten C functions (26.7%)** and **1,368 / 3,364 total proved C functions (40.7%)** with `0` legacy functions.
  - Added `verification/tla/V2LintFastPath.tla` plus **7 negative fault-injection configs** (`Nested`, `Array`, `Generic`, `Never`, `Assert`, `Replan`, `Restore`), bringing CI TLA+ coverage to **47 verified specs**.
- **Synchronized Workspace Package Bumps**: Updated `@pulsec/analyzer@0.4.19`, `@pulsec/bundler@0.6.2`, `@pulsec/check@0.8.2`, `@pulsec/css@0.1.5`, `@pulsec/dts@0.2.23`, `@pulsec/lint@0.7.2`, `@pulsec/lsp@0.2.2`, `@pulsec/minifier@0.2.19`, `@pulsec/node@0.1.26`, `@pulsec/test@0.1.5`, `@pulsec/vite@0.3.23`, and `@pulsec/vitest@0.3.23`.

## [0.13.1] - 2026-12-23

### Performance

- **Demand-Driven Type-Aware Lint & Zero v1 Fallback Double-Execution (`@pulsec/check@0.8.1`, `@pulsec/lint@0.7.1`)**:
  - Scan `@ts-ignore` / `@ts-expect-error` directives during `v2` lint type inference (while keeping `finish_diagnostics()` guarded by `!c->project->lint` so TS directives never suppress lint rules) and resolved false `ambiguous thenable` declines on `void`/`any` calls so `es-toolkit`, `hono`, `valibot`, and `zod` complete 100% natively in `v2` without falling back to `v1` double-execution.
  - Added demand-driven lint body skipping (when only `no-debugger` / `no-floating-promises` / `await-thenable` are enabled) for functions, methods, constructors, fields, top-level statements, and leaf modules whose AST subtrees contain zero lint-relevant sites.
  - Real-world CI type-aware lint speedups (`no-debugger` + `no-floating-promises`): `es-toolkit` **2.19x faster** (`48.3 → 22.1ms`, beating `oxlint --type-aware` 1.70x and `Biome` 7.50x), `hono` **1.91x faster** (`115.7 → 60.6ms`, beating `Biome` 1.93x and matching `oxlint-TA` on macOS), `valibot` **1.59x faster** (`118.7 → 74.6ms`, beating `Biome` 1.76x), `zod` **1.65x faster** (`278.1 → 169.0ms`), and `kysely` **1.60x faster** (`254.8 → 159.4ms`).

### Fixed

- **Type-Aware Lint Soundness Fixes (`@pulsec/check@0.8.1`, `@pulsec/lint@0.7.1`)**:
  - Fixed forward async method calls (`this.w()`), awaited Promise arrays from forward async calls, `async function*` / `async *m()` generator classification in `no-floating-promises` and `no-misused-promises`, `await-thenable` on unconstrained type parameters / `T[K]` / unexpanded generic aliases, `yield*` and non-enumerated generator return annotations, nested/whitespace destructuring shadowing, exact first-parameter `this` matching, `switch (typeof x)` alias chains, recursive async arrow return types, and `@types/node` lint cache-key invalidation.
  - Expanded formal C-with-PAL proof coverage to **702 PAL-proved handwritten C functions (26.7%)** and **1,343 / 3,274 total proved C functions (41.0%)** with `0` legacy functions.
- **Synchronized Workspace Package Bumps**: Updated `@pulsec/analyzer@0.4.18`, `@pulsec/bundler@0.6.1`, `@pulsec/check@0.8.1`, `@pulsec/css@0.1.4`, `@pulsec/dts@0.2.22`, `@pulsec/lint@0.7.1`, `@pulsec/lsp@0.2.1`, `@pulsec/minifier@0.2.18`, `@pulsec/node@0.1.25`, `@pulsec/test@0.1.4`, `@pulsec/vite@0.3.22`, and `@pulsec/vitest@0.3.22`.

## [0.13.0] - 2026-12-23

### Added

- **CoW `fork()` Parallel Checking & Statement-Level Body Suspension (`@pulsec/check@0.8.0`, `@pulsec/lint@0.7.0`)**:
  - Large projects (≥4 modules and ≥120,000 syntax nodes) resolve exported signatures and types in the parent, suspend heavy bodies (annotated-return functions, resolved classes, annotated `const` initializers), and check deferred leaf modules and suspended bodies across up to 8 CoW-forked child processes with deterministic LPT batch scheduling and canonical diagnostic ordering.
  - Formally modeled in TLA+ (`V2ParallelCheck.tla` positive + 3 fault-injection negative configs, `ForkPool.tla` positive + `ForkPoolUnsafe.cfg` negative; 39/39 TLA+ specs verified by TLC) and proved with 11 new PAL-verified scheduling/suspension kernels.
  - Hardened signal/process lifecycle: parent `SIGTERM`/`SIGINT` forwards `SIGKILL` to active children (plus `PR_SET_PDEATHSIG` on Linux), `EINTR`-safe pipe I/O and `waitpid`, strict exit/signal validation, and deterministic fallback if `fork()` fails mid-way.
- **371-Case TypeScript Conformance Soundness CI Gate (`@pulsec/check@0.8.0`)**:
  - Added `scripts/conformance-gate.mts` and `packages/check/test/conformance-soundness.test.mts` to enforce zero false negatives, zero crashes, zero clean regressions, and zero oracle mismatches against `tsc` on every PR and push.
- **Native Fast Path for Saved Documents (`@pulsec/lsp@0.2.0`)**:
  - Opened and saved documents without unsaved changes get their type and lint diagnostics from `pulsec-check-c` in separate detached process groups (cleanly terminated on cancel/timeout), without a `ts.Program`. Unsaved changes, declined projects, files under `outDir`, and platforms without the binary fall back to TypeScript. `--no-native` turns it off, and `SourceResult.backend` and `ServerOptions.onSource` report which backend was used.
  - Added `--preset <recommended|strict>` to `pulsec-language-server`.
- **VS Code Extension (`editors/vscode`)**: Starts `pulsec-language-server` instead of the lint-only server, with settings for the server path, lint and its preset, workspace trust enforcement, and a restart command.

### Fixed

- **15+ Type Checker Soundness Bugs (`@pulsec/check@0.8.0`)**: Fixed false-negative soundness edge cases uncovered by the 371-case conformance gate and 3-model review, including `TemplateStringsArray` mutating the interned `string[]` type in place, implicit-else disjunction narrowing in `branch()`, TS2367 write-scan scoping for local/parameter bindings, TS2684 non-null assertion (`f!()`) `this`-receiver checks, and TS2774 property-name collisions and duplicate receiver diagnostics.
- **`@pulsec/lsp@0.2.0` Robustness**: Coalesced native-run completion flushes to prevent exponential callback registration across multi-project workspaces, stripped UTF-8 BOMs in `relatedLocations`, aligned `rootsOf` / `inspect` via `canonicalKey`, and excluded `outDir` files from native vouching.
- **Bundler Pointer Comparison UB (`@pulsec/bundler@0.6.0`)**: Fixed NULL pointer ordering comparison in `bnd_has_unsupported_ext`.

### Changed

- **Modularization & Expanded PAL Proofs (`@pulsec/bundler@0.6.0`, `@pulsec/check@0.8.0`)**:
  - Decomposed `native/compiler/bundler.c` `tmt_bundle_run` (`5,537 → 68` lines) and `packages/check/c-native/v2/check.c` `synth()` (`4,815 → 51` lines) into focused phase/expression helpers, expanding formal C-with-PAL proof coverage to **693 PAL-proved handwritten C functions (26.7%)** and **1,334 / 3,237 total proved C functions (41.2%)** with `0` legacy functions.
- **Synchronized Workspace Package Bumps**: Updated `@pulsec/analyzer@0.4.17`, `@pulsec/bundler@0.6.0`, `@pulsec/check@0.8.0`, `@pulsec/css@0.1.3`, `@pulsec/dts@0.2.21`, `@pulsec/lint@0.7.0`, `@pulsec/lsp@0.2.0`, `@pulsec/minifier@0.2.17`, `@pulsec/node@0.1.24`, `@pulsec/test@0.1.3`, `@pulsec/vite@0.3.21`, and `@pulsec/vitest@0.3.21`.

## [0.12.4] - 2026-12-22

### Fixed

- **Synchronized `@pulsec/*` Patch Bumps**: Bumped patch versions of all workspace packages whose `pulsec` / `@pulsec/check` / `@pulsec/lint` dependency ranges updated for `0.12.4` (`@pulsec/analyzer@0.4.16`, `@pulsec/bundler@0.5.2`, `@pulsec/check@0.7.2`, `@pulsec/css@0.1.2`, `@pulsec/dts@0.2.20`, `@pulsec/lint@0.6.3`, `@pulsec/lsp@0.1.2`, `@pulsec/minifier@0.2.16`, `@pulsec/node@0.1.23`, `@pulsec/vite@0.3.20`, `@pulsec/vitest@0.3.20`) so `scripts/publish-packages.mts` publishes every updated package cleanly with OIDC provenance. Includes all fixes and optimizations from `0.12.3`.

## [0.12.3] - 2026-12-22

### Fixed

- **pnpm Symlinked `@types/node` Resolution (`@pulsec/check@0.7.2`)**: Resolve `realpath` on `@types/node/index.d.ts` before locating sibling `undici-types`, accept both `"node:<mod>"` and `"<mod>"` primary module declarations (supporting `@types/node@26.x`), preserve `async_hooks.d.ts` source in `node_async_source`, and include Node capability flags in the `pulsec-check-c` cache key. Unblocks `types: ["node"]` in pnpm strict layouts (such as `fireemu/ui`).
- **Native `kysely` Type-Aware Lint Coverage (`@pulsec/check@0.7.2`, `@pulsec/lint@0.6.3`)**: Fixed `@ts-ignore` conditional callback decline in `v2/check.c` so `kysely` (305 files) runs 100% natively in `pulsec-check-c lint` without falling back (Ubuntu CI median `283.8ms` → `228.8ms`).

### Performance

- **Type-Aware Lint Hot-Path Optimizations (`@pulsec/check@0.7.2`, `@pulsec/lint@0.6.3`)**: Skip unused `lint_expected` / `seen` allocations when `no-misused-promises` is disabled, skip checker-only predicate/overload/`in`-variance pending validations and assignment error formatting in `lint` mode, skip type-annotation and childless subtrees during `v2_lint_walk`, add length pre-checks before identifier comparisons, and replace linear module lookup in `link_module` with O(1) `v2_index`.

## [0.12.2] - 2026-12-22

### Fixed

- **Release Workflow Native Build**: Run `npm run build` (native compiler + TypeScript) in `.github/workflows/release.yml` `verify` job after removing the root `install` lifecycle script. Includes all changes from `0.12.1` (whose npm publish was skipped when `verify` failed) and publishes all 14 packages (`pulsec` 0.12.2 and all `@pulsec/*` packages) via OIDC Trusted Publisher provenance.

## [0.12.1] - 2026-12-22

### Added

- **`pulsec-lint` CLI DX (`@pulsec/lint@0.6.2`)**:
  - Automatically discovers `pulsec-lint.config.{mjs,js,cjs,mts,ts}` in the current working directory (with `--no-config` to opt out).
  - Added `--preset <recommended|strict>` and repeatable/comma-separated `--rule <name>` CLI flags so simple projects can run typed lint without a config file.
- **`pulsec-check` Backend Observability (`@pulsec/check@0.7.1`)**:
  - Added `--stats` and `--verbose` CLI flags that print the active backend (native `pulsec-check-c` vs fallback), elapsed time, and decline reasons to stderr without requiring environment variables.
- **Vite CSS Minification via `@pulsec/css` (`@pulsec/vite@0.3.19`)**:
  - Added `cssMinify?: boolean` (default `false`) option to `@pulsec/vite` to minify emitted CSS assets using `@pulsec/css` (optional peerDependency).
- **Vitest Compatibility Matchers (`@pulsec/test@0.1.1`)**:
  - Added `toMatchObject`, `toBeCloseTo`, `toHaveBeenLastCalledWith`, and asymmetric matchers (`expect.any`, `expect.anything`, `expect.objectContaining`, `expect.arrayContaining`, `expect.stringContaining`, `expect.stringMatching`), and aligned `toEqual` with Vitest semantics (`{ a: 1, b: undefined }` equals `{ a: 1 }`, while `toStrictEqual` distinguishes them).
- **Distinct `@import` Diagnostics (`@pulsec/css@0.1.1`)**:
  - Separated CSS bundling errors into distinct causes (circular `@import` chain, missing/unreadable file, unsupported `layer()`/`supports()` conditions, syntax, and late external `@import`).
- **Security Policy (`SECURITY.md`)**:
  - Added `SECURITY.md` with private vulnerability reporting instructions via GitHub Security Advisories, supported versions, and scope.

### Fixed

- **`pulsec-check-c` v2 Soundness Fixes (`@pulsec/check@0.7.1`)**:
  - Closed false-negative misses in `pulsec-check-c` v2 across `TS2564` (uninitialized class properties under `strictPropertyInitialization`), `TS2454` (use before definite assignment), `TS2449` (class used before declaration), `TS2729` (property used before initialization), `TS18013` (private `#name` outside enclosing class), `TS2542` (readonly index signatures across dot/bracket/union/intersection/generic/`delete`), `TS2310` (recursive base types including `Partial<I>`), `TS2511` (`new` on abstract classes), and guarded conditional array element projections (`T extends readonly any[] ? T[number] : never`).
  - Added `packages/check/test/v2-soundness.test.mts` (100 tests including a 36×5 error-injection matrix against `tsc`) and enabled default-v2 rejection checks across legacy error tests in `packages/check/c-native/test/run.mts`.
- **Named JSON Imports in `@pulsec/bundler` (`@pulsec/bundler@0.5.1`)**:
  - Emit named exports for top-level JSON object keys alongside `export default` across ESM, CJS, and IIFE, and report a build error when importing a missing JSON export instead of emitting an undefined identifier. Added undefined-identifier output verification in `packages/bundler/test/json-named-exports.test.mts`.
- **Pure-JS Source Build Scripts (`@pulsec/check@0.7.1`, `@pulsec/lint@0.6.2`)**:
  - Shipped pure-JS `packages/check/c-native/build.mjs` and `packages/lint/native/build.mjs` so source-build fallback commands work inside `node_modules/` without Node.js rejecting `.mts` type-stripping.
- **`no-unnecessary-condition` Across `await` Boundaries (`@pulsec/lint@0.6.2`, `@pulsec/check@0.7.1`)**:
  - Fixed false positives in both the TypeScript lint engine and native C11 `pulsec-check-c` v2 engine when a mutable `let` variable is reassigned inside a closure that may execute across an `await` boundary (e.g. `let active = true; ... await fetch(); if (!active) return;`), backed by 3 new PAL-proved C kernels (`0 legacy`).

### Changed

- **Clean `pnpm v10+` Installs (`pulsec@0.12.1`)**:
  - Removed the root `package.json` `"install"` lifecycle script (previously only a fallback for platforms without prebuilt `@pulsec/<platform>` binaries) so `pnpm install` produces zero `Ignored build scripts: pulsec` warnings. Non-prebuilt platforms can build from source explicitly via `npm run build:native`.
- **Faster CI & Release Pipelines**:
  - Parallelized `verify`, `prebuilt`, and `formal` jobs in `.github/workflows/release.yml`, parallelized Alpine musl container builds in `.github/workflows/prebuilt.yml`, scoped PAL cache keys per shard in `.github/workflows/formal.yml`, and cached benchmark corpora in `.github/workflows/bench.yml`.
  - Installed `clang` and `lld` (`wasm-ld`) in the `Release` publish job so `@pulsec/wasm` builds and publishes via npm Trusted Publisher (OIDC) provenance.
- **Type-Checker, Lint, LSP, and DTS Performance (`@pulsec/check@0.7.1`, `@pulsec/lint@0.6.2`, `@pulsec/lsp@0.1.1`, `@pulsec/dts@0.2.19`)**:
  - Skipped redundant pending constraint validation during `pulsec-check-c lint`, cached per-module line tables (`Module.lines_cache`), and indexed modules in O(1) (`Module.v2_index`) to eliminate quadratic scans at multi-thousand-file scale.
  - Coalesced check/lint disk validation, cached directory stats, and reused `ts.Program` across open project documents in `@pulsec/lsp`.
  - Expanded native `.d.ts` emission in `native/compiler/dts.c` to handle `private constructor`, private getters/setters, object-returning private methods, and `static {}` blocks without falling back to TypeScript.
- Patch release across `pulsec` 0.12.1 and all `@pulsec/*` packages (`@pulsec/css` 0.1.1, `@pulsec/wasm` 0.1.1, `@pulsec/test` 0.1.1, `@pulsec/lsp` 0.1.1, `@pulsec/check` 0.7.1, `@pulsec/lint` 0.6.2, `@pulsec/bundler` 0.5.1, `@pulsec/analyzer` 0.4.15, `@pulsec/minifier` 0.2.15, `@pulsec/dts` 0.2.19, `@pulsec/vite` 0.3.19, `@pulsec/vitest` 0.3.19, `@pulsec/node` 0.1.22) to validate OIDC Trusted Publisher configuration for the four newly added packages.

## [0.12.0] - 2026-12-22

### Added

- **Four New `@pulsec/*` Packages**:
  - **`@pulsec/css@0.1.0`**: Native C11 CSS parser, minifier, and bundler (9 PAL-proved scanning kernels, `0 legacy`) with full `@pulsec/bundler` CSS extraction/asset integration — `6.77x` faster than `lightningcss` on `minifyCss` (`0.100 ms` / `261.2 MB/s`) and `3.83x` faster on `bundleCss` (`0.234 ms`) on Ubuntu 24.04 CI.
  - **`@pulsec/wasm@0.1.0`**: Zero-dependency freestanding `wasm32-unknown-unknown` compiler binary (**349.1 KiB raw / 126.8 KiB gzip / 107.9 KiB brotli**, 0 WASI / 0 external imports) covering `strip`, `dts`, `analyze`, and `minify` for browsers and Edge runtimes, with PAL+CBMC-verified arena allocator and zero-copy `TextEncoder.encodeInto` JS↔WASM bridge (`14.11x` faster than native `esbuild` on `strip`, `8.92x` on `minify`).
  - **`@pulsec/test@0.1.0`**: Zero-config TypeScript/TSX test runner (`pulsec-test`) with `expect()` matchers, WeakMap-scoped `vi.fn`/`vi.spyOn`, and in-process native `@pulsec/node` hook execution — `1.21x–1.30x` faster than `node --test` on cold CLI runs.
  - **`@pulsec/lsp@0.1.0`**: Unified LSP 3.17 language server (`pulsec-language-server`) combining `@pulsec/check` type diagnostics, `@pulsec/lint` type-aware lint + quickfix/fixAll, and `@pulsec/analyzer` circular dependency and unused import/export detection for VS Code, Neovim, and Zed, with incremental `ts.Program` reuse (`4.61 ms` `didChange` → `publishDiagnostics`, `0.101 ms` `codeAction`).
- **Full App Support in `pulsec-check-c` (`@pulsec/check@0.7.0`)**:
  - Native `.tsx` / JSX type checking (`react-jsx` / `react-jsxdev` runtime resolution, JSX spreads, generic components, namespaced attributes, `JSX.ElementType` / `IntrinsicAttributes`, TS2322/TS2741/TS2375).
  - `noUncheckedIndexedAccess: true` and `exactOptionalPropertyTypes: true` parity (with PAL-proved `v2_check_is_canonical_safe_uint_str`).
  - Wildcard and exact ambient modules (`*.css`, `*.svg`, `*?raw`, `vite/modulepreload-polyfill`) with 3 PAL-proved matcher kernels (`v2_wildcard_star`, `v2_wildcard_pattern_valid`, `v2_wildcard_match`), `ImportMeta`/`ImportMetaEnv` merging, and emit-only `compilerOptions` validation.
  - Expanded pinned real-world corpus in `scripts/corpus-smoke.mts` from 28 to **38 OSS repositories** (adding `preact-devtools` TSX, `remeda`, `option-t`, `type-fest`, `typebox`, `ts-toolbelt`, `decode-formdata`, `fxts`, `react-resizable-panels`, `tldts-core`).
- **Formal Verification Expansion**:
  - **PulseEquiv**: Proved equivalence of all 13 post-extraction Custard rewrites (`scripts/native-simd-source.mts`, 47/47 checks including 19B `U+2028` NEON public entry and newline mutant).
  - **CBMC & PAL**: Expanded CBMC/TMC proofs for `v2` type checker invariants (40 proofs), `bundler` tree-shaking/hoisting (3 new PAL-proved hoist predicates), and `minifier` binding/mangling/reserved-word invariants (47 proofs).
- **CI Benchmarks**: Added `scripts/bench-new-packages.mts` to `.github/workflows/bench.yml` recording `@pulsec/css`, `@pulsec/wasm` (including raw/gzip/brotli binary sizes), `@pulsec/test`, and `@pulsec/lsp` metrics on every push.

### Fixed

- **Soundness Fixes Found by Formal Verification (`@pulsec/check@0.7.0`)**:
  - Re-check `TYPE_POISON` after `v2_relate_normalize_primitive` in `v2/relate.c` and guard poisoned forward-reference slots in `v2_union` (`v2/types.c`).
  - Clear relation and union caches on `epoch == 0` wrap-around and always return `UnionScratch` in `v2/relate.c`.
  - Reject snapshots where multiple symbols share the same declaration index in `v2/snapshot.c`.
- **Windows Virtual CSS Paths (`@pulsec/bundler@0.5.0`)**: Use POSIX path normalization for virtual CSS imports so Windows bundles resolve virtual stylesheets identically to Linux/macOS.

### Changed

- Upgrade companion packages together with `pulsec` 0.12.0 (`@pulsec/check` 0.7.0, `@pulsec/lint` 0.6.1, `@pulsec/bundler` 0.5.0, `@pulsec/analyzer` 0.4.14, `@pulsec/minifier` 0.2.14, `@pulsec/dts` 0.2.18, `@pulsec/vite` 0.3.18, `@pulsec/vitest` 0.3.18, `@pulsec/node` 0.1.21) and publish initial `0.1.0` releases of `@pulsec/css`, `@pulsec/wasm`, `@pulsec/test`, and `@pulsec/lsp`.

## [0.11.0] - 2026-12-21

### Added

- **Type-Aware Lint Rule Suite & `strict` Preset (`@pulsec/lint@0.6.0`, `@pulsec/check@0.6.0`)**:
  - Added `await-thenable`, `no-misused-promises` (conditionals, `checksVoidReturn` across calls/`new`/variables/assignments/returns/concise arrows/object properties/methods/shorthand/JSX attributes, and `checksSpreads`), `switch-exhaustiveness-check` (unions, `boolean`, enums, generic constraints, `bigint`, `unique symbol`, `null`/`undefined`), and `no-unnecessary-condition` (truthiness, `??`, `?.`, constant loops, unchecked index access, `strictNullChecks: false` handling).
  - Exported the new `strict` preset (`no-debugger`, `no-floating-promises`, `await-thenable`, `no-misused-promises`, `switch-exhaustiveness-check`, `no-unnecessary-condition`) while keeping `recommended` unchanged (`no-debugger`, `no-floating-promises`).
  - Extended `pulsec-check-c lint --rule` to accept repeated and comma-separated rule names across all 6 built-in rules.
- **Native Type-Aware Lint on `pulsec-check-c` v2 Type Checker (`@pulsec/check@0.6.0`, `@pulsec/lint@0.6.0`)**:
  - Integrated all 6 built-in lint rules onto the `pulsec-check-c` v2 `V2Ast` + `TypeGraph` engine (`packages/check/c-native/v2/lint.h`) with 12 new PAL-proved verdict/classification kernels (`v2/check.c#lint`), O(k) shared undo-log rollback across SCC and speculative checks, and soundness-first decline semantics.
  - Typed lint now runs v2 by default (with automatic legacy fallback when v2 declines and isolated cache keys for explicit `--v2` / `PULSEC_C_V2=1`), while syntax-only `no-debugger` remains on the sub-millisecond token-scan fast path.

### Fixed

- **CBMC Formal Verification Performance**:
  - Projected `v2_relate` cache model in `verification/cbmc/verify_v2_engine.c` to 16 slots so all 30 CBMC/TMC harnesses complete without SAT explosion.

### Changed

- Upgrade the companion packages together with `pulsec` 0.11.0 (`@pulsec/check` 0.6.0, `@pulsec/lint` 0.6.0, `@pulsec/bundler` 0.4.11, `@pulsec/analyzer` 0.4.13, `@pulsec/minifier` 0.2.13, `@pulsec/dts` 0.2.17, `@pulsec/vite` 0.3.17, `@pulsec/vitest` 0.3.17, `@pulsec/node` 0.1.20).

## [0.10.10] - 2026-12-21

### Performance

- **28/28 Real-World Sweep vs `tsc 7.1.2` & Biome on Both Linux and macOS (`@pulsec/check@0.5.10`, `@pulsec/lint@0.5.10`)**:
  - Added `xstate`, `drizzle-orm`, and `effect` to the pinned real-world corpus (25 → 28 projects across CI Corpus Smoke, 7-engine matrix, and Check & Lint Benchmark).
  - Unified line-number indexing with 256-byte `memchr` scanning, reduced O(n²) union deduplication in `v2/types.c`, shrunk memoization footprints, and overlapped embedded lib snapshot validation with file discovery using C11 acquire/release atomic publication (`v2/snapshot.c`, `project.c`).
  - CI Benchmark vs `tsc 7.1.2`: **28/28 WIN on both Linux and macOS** (`hono` `1.26x` Linux / `1.28x` macOS, `kysely` `1.44x` / `1.26x`, `valibot` `1.59x` / `1.53x`, `zod` `2.09x` / `2.11x`, up to `11.81x` on `date-fns`) and **28/28 WIN vs Biome on Type-Aware Lint**.
- **Compiler & Minifier Full Sweep (`pulsec@0.10.10`, `@pulsec/minifier@0.2.12`)**:
  - Eliminated the last 2 non-native fallbacks in `VS Code (src/vs/base)` (cross-enum constant folding and namespace property-key disambiguation with direct `read_references()` position verification in `native/compiler/lowering.c`), lifting `VS Code` to **315/315 100% native** and `1.58x` Linux / `1.45x` macOS (`3.38x` / `3.10x` batch).
  - Converted `scan_punct_len()` in `native/compiler/minifier.c` to a switch dispatch (preserving its PAL proof), achieving **16/16 sweep** vs `oxc-minify` and `esbuild` on both Linux and macOS.

### Added

- **Native Compiler & DTS Coverage (`pulsec@0.10.10`, `@pulsec/dts@0.2.16`)**:
  - `fast-strip.c`: support all-type inline import/export specifiers (`import { type A, type B } from ...`) and Latin extended identifiers (U+00C0–U+02AF excluding `×`/`÷`), bringing `bundler` to 24/24 TS projects 100% pass and `compile` to 0 TypeScript fallbacks across the 25-project matrix.
  - `dts.c`: native support for `export default function`, `export function*`, class generator methods (`*f()` / `async *f()`), `override` modifiers, export-less files, regex/division defaults, object literal types in type predicates, arrow function properties in exported object literals, and `export declare class` / `export declare namespace`.
- **Real-World Matrix & Local Repro Pipeline**:
  - Added `scripts/realworld-matrix.mts` (7-engine cross-package scanner) and `scripts/reduce-repro.mts` (`ddmin` + `--valid-ts` + on-demand `llama.cpp` repro reducer).
  - Added Vite + Solid + Tailwind strict-`tsconfig` app E2E regression test (`packages/vite/test/solid-tailwind-app.test.mts`).

### Fixed

- **Solid Fast Refresh HMR (`@pulsec/vite@0.3.16`)**:
  - Fixed `packages/vite/src/solid-refresh.cts` to recognize top-level `_pSolid*` helpers (e.g. `_pSolidDom`) emitted by native Solid JSX lowering so pure-DOM Solid components are properly wrapped for HMR.
- **Null Safety & Concurrency (`@pulsec/check@0.5.10`)**:
  - Added NULL guard and C11 acquire/release atomic synchronization for `v2_embedded()` snapshot caching.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.10 (`@pulsec/check` 0.5.10, `@pulsec/lint` 0.5.10, `@pulsec/bundler` 0.4.10, `@pulsec/analyzer` 0.4.12, `@pulsec/minifier` 0.2.12, `@pulsec/dts` 0.2.16, `@pulsec/vite` 0.3.16, `@pulsec/vitest` 0.3.16, `@pulsec/node` 0.1.19).

## [0.10.9] - 2026-12-21

### Performance

- **25/25 Real-World Sweep vs `tsc 7.1.2` & Biome on Both Linux and macOS (`@pulsec/check@0.5.9`, `@pulsec/lint@0.5.9`)**:
  - Added O(1) `ground`-type short-circuit, copy-on-write `Property`/`Signature` lists, shared `TypeMapper` chains, tail-slot reclamation, and rollback index truncation without 512KB `UnionIndex` reallocation in `v2/types.c`.
  - Compacted `V2Type` layout (216B → 176B), added exponential arena chunk growth (256KiB → 4MiB) with Linux `MADV_HUGEPAGE`, skipped normal-exit arena `free()` outside sanitizers, enabled `-O3` + LTO in `packages/check/c-native/build.mts`, added pointer/first-byte `eq()` short-circuiting, precomputed lexer keyword lengths + ASCII fast paths, `Property` name hashing, partial `UnionProof` initialization, and safe `ConstraintMemo` reuse.
  - CI Benchmark vs `tsc 7.1.2`: **25/25 WIN on both Linux and macOS** (`kysely` `1.20x` Linux / `1.07x` macOS, `hono` `1.08x` Linux / `1.15x` macOS, `valibot` `1.39x` / `1.51x`, `zod` `1.80x` / `1.93x`, up to `8.10x` on `date-fns`) and **25/25 WIN vs Biome on Type-Aware Lint**.

### Fixed

- **Soundness & Memory Safety in `pulsec-check-c` (`@pulsec/check@0.5.9`)**:
  - Fixed heap-buffer-overflow in `v2/check.c` `alias_reference()` where a `TypeId` was passed as an AST node index to `deferred()`.
  - Made `relations_epoch` a shared monotonic pointer and added `from_uid`/`to_uid` validation to `RelationEntry` and `UnionEntry` caches so speculative rollbacks can never return stale relation results when a `TypeId` slot is reused.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.9 (`@pulsec/check` 0.5.9, `@pulsec/lint` 0.5.9, `@pulsec/bundler` 0.4.9, `@pulsec/analyzer` 0.4.11, `@pulsec/minifier` 0.2.11, `@pulsec/dts` 0.2.15, `@pulsec/vite` 0.3.15, `@pulsec/vitest` 0.3.15, `@pulsec/node` 0.1.18).

## [0.10.8] - 2026-12-21

### Added

- **Solid Fast Refresh (State-Preserving HMR) in `@pulsec/vite@0.3.14`**:
  - Enabled zero-dependency state-preserving Solid HMR during `vite dev` (`command === 'serve'`, non-SSR, non-test, `hot?: boolean` defaulting to `true` when `jsx: 'solid'`) via virtual runtime `virtual:pulsec-solid-refresh`.
  - Wraps only real Solid components (PascalCase functions/arrows with `<= 1` parameter referencing `"solid-js/web"` imports), preserves parent component reactive state when only sibling/child components change, cleans up registry links on invalidation, and shifts VLQ source map generated columns accurately across inline insertions.
- **Synchronized Workspace Dependency Gate (`scripts/check-workspace-deps.mts`)**:
  - Synchronized all `@pulsec/*` internal `pulsec` and sibling `@pulsec/*` dependency ranges to the current release versions so `pnpm` lockfiles always upgrade transitive `pulsec` cleanly.
  - Added automated `npm run check:workspace-deps` validation and unit tests in CI and Release workflows (including detection of stale ranges and unknown `@pulsec/*` package typos).

### Fixed

- **`pulsec-check-c` `compilerOptions.types` Resolution (`@pulsec/check@0.5.8`)**:
  - Added `package.json` `"exports"` subpath & root conditional/string resolution (prioritized ahead of legacy file probing, with `realpath` containment checks blocking traversal) and DefinitelyTyped scoped mangling (`@scope/pkg` → `@types/scope__pkg`) for real-world app `tsconfig.json` `types` entries such as `"vite/client"` and `"@testing-library/jest-dom"`.

### Changed

- **100% TypeScript Repository Migration**:
  - Migrated all remaining `.mjs`/`.cjs` scripts, tests, benchmarks, and VS Code extension files (217+ files) to `.mts`/`.cts` (0 tracked JavaScript files remaining across the repository).
- Upgrade the companion packages together with `pulsec` 0.10.8 (`@pulsec/check` 0.5.8, `@pulsec/lint` 0.5.8, `@pulsec/bundler` 0.4.8, `@pulsec/analyzer` 0.4.10, `@pulsec/minifier` 0.2.10, `@pulsec/dts` 0.2.14, `@pulsec/vite` 0.3.14, `@pulsec/vitest` 0.3.14, `@pulsec/node` 0.1.17).

## [0.10.7] - 2026-12-21

### Fixed

- **Solid JSX Per-Slot Dynamic Child Insertion (`pulsec@0.10.7`)**:
  - Updated `native/compiler/lowering.c` so DOM elements never wrap dynamic children (`{props.children}`, `<AsyncChild />`, fragments) in an array passed to `_pSolid.insert(e, array)`, preventing `solid-js/web`'s `normalizeIncomingArray` from collapsing tracking scopes and infinitely remounting child components containing `<Show>` / async signals. Single dynamic children pass directly to `_pSolid.insert(e, c)`; multi-child elements emit individual `_pSolid.insert(e, v, m)` calls with comment markers on non-trailing dynamic slots and preserve `arguments.length > 3` for `_pSolid.spread(..., skipChildren)`.
- **Solid `node_modules` `.jsx`/`.tsx` Package Support in `@pulsec/vite@0.3.13` and `@pulsec/vitest@0.3.13`**:
  - Detected `node_modules` packages whose `package.json` `exports` `"solid"` condition or top-level `"solid"` field targets `.jsx`/`.tsx` (e.g., `@solidjs/router`, including pnpm layouts, while excluding `solid-js` and nested non-Solid `node_modules` packages).
  - Automatically transforms those Solid JSX packages in `transform()`, excludes them from Vite's built-in `oxc`/`esbuild` and `optimizeDeps.exclude`, and adds them to `ssr.noExternal` / `test.server.deps.inline` so `vite build` and `vitest run` no longer fail with `react/jsx-runtime` or `ERR_UNKNOWN_FILE_EXTENSION`.

### Performance

- **`pulsec-check-c` Check & Type-Aware Lint Speedup (`@pulsec/check@0.5.7`, `@pulsec/lint@0.5.7`)**:
  - Eliminated Wave 2 type-check regressions via sound epoch-validated `satisfies_constraint` / `accepts_argument` / `overload_related` memoization, 4096-slot O(1) `relations_epoch` table, acyclic union proof reuse, expanded `g->instances` (`1024x1024`) with hoisted `mapper_hash`, parallel `V2_PARSE`, and worker-reused lint IR buffers — speeding up `zod` by ~48x (`7.3s → ~150ms`), `valibot` ~6x, `hono` ~4x, `kysely` ~2.4x, `corpus-smoke --all` ~11x, and beating Biome on `kysely`/`valibot` lint.
- **Compiler / Minifier / DTS Micro-Optimizations (`pulsec@0.10.7`, `@pulsec/minifier@0.2.9`, `@pulsec/dts@0.2.13`)**:
  - Compacted `minifier.c` symbol table slots (24B → 16B) with negative-filter name lookup elision and 64-byte SIMD/SWAR ASCII pre-scans in `dts.c` and `validate-js.cc`.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.7 (`@pulsec/check` 0.5.7, `@pulsec/lint` 0.5.7, `@pulsec/bundler` 0.4.7, `@pulsec/analyzer` 0.4.9, `@pulsec/minifier` 0.2.9, `@pulsec/dts` 0.2.13, `@pulsec/vite` 0.3.13, `@pulsec/vitest` 0.3.13, `@pulsec/node` 0.1.16).

## [0.10.6] - 2026-12-21

### Added

- **Wave 2 Full Real-World Project Support in `pulsec-check-c` (`@pulsec/check@0.5.6`, `@pulsec/lint@0.5.6`)**:
  - Achieved **0 unsupported** across full **RxJS 7** (all 251 files, exact 1:1 `tsc 7.0.2` parity on `WebSocketSubject.ts:304:28 TS2345`), full **YAML** (all 80 files including CLI, 0 diagnostics), and full **date-fns 4** (all 1,228 files, 0 diagnostics), while preserving **25/25** corpus-smoke projects (`mitt`, `ufo`, `ts-pattern`, `neverthrow`, `jose`, `immer`, `es-toolkit`, `defu`, `radashi`, `ms`, `cookie`, `preact`, `hono`, `valibot`, `trpc`, `superjson`, `zustand`, `p-queue`, `solid`, `ky`, `kysely`, `yaml`, `date-fns`, `rxjs`, `zod`) and 1,924/1,924 `c-native` unit tests.
  - Added automatic `corpus-smoke --all` pre-commit check in `.githooks/pre-commit` when `packages/check/c-native/` files are modified.
  - Supersedes unpublished `v0.10.4` and `v0.10.5` with all TypeScript 7.1 migration, app-strict `tsconfig` (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `compilerOptions.types`, Solid `.tsx` `jsx: "preserve"`), Solid JSX `ref={constIdent}`, and Vite/Vitest `configEnvironment` improvements included.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.6 (`@pulsec/check` 0.5.6, `@pulsec/lint` 0.5.6, `@pulsec/bundler` 0.4.6, `@pulsec/analyzer` 0.4.8, `@pulsec/minifier` 0.2.8, `@pulsec/dts` 0.2.12, `@pulsec/vite` 0.3.12, `@pulsec/vitest` 0.3.12, `@pulsec/node` 0.1.15).

## [0.10.5] - 2026-12-20 (unpublished; superseded by 0.10.6)

### Fixed

- **Release Workflow Declaration Typecheck (`.github/workflows/release.yml`)**:
  - Updated the release verification job to run `npm run typecheck:ts7` and `tsc -p tsconfig.declarations.json --noEmit` (fixing `TS5112` when `tsconfig.json` is present at the repository root). Supersedes unpublished `v0.10.4` with all `v0.10.4` features and fixes included.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.5 (`@pulsec/check` 0.5.5, `@pulsec/lint` 0.5.5, `@pulsec/bundler` 0.4.5, `@pulsec/analyzer` 0.4.7, `@pulsec/minifier` 0.2.7, `@pulsec/dts` 0.2.11, `@pulsec/vite` 0.3.11, `@pulsec/vitest` 0.3.11, `@pulsec/node` 0.1.14).

## [0.10.4] - 2026-12-20 (unpublished; superseded by 0.10.5)

### Added

- **Full TypeScript 7.1 Migration of JS Implementation Layer (`pulsec@0.10.4` and all `@pulsec/*` packages)**:
  - Migrated all 86 plain JavaScript implementation files across `src/`, `bin/`, and `packages/*/src/` / `packages/*/bin/` to strict TypeScript 7.1 (`strict: true`, `erasableSyntaxOnly: true`, `module: "nodenext"`), compiling cleanly to `dist/` via `scripts/build-ts.mjs` (dogfooding `pulsec` with `node:stripTypeScriptTypes` bootstrap fallback and atomic staging swap).
  - Native C11, F\*, Pulse, and PAL implementations are unchanged.
- **App-Strict `tsconfig.json` & Solid `.tsx` Support in `pulsec-check-c` (`@pulsec/check@0.5.4`, `@pulsec/lint@0.5.4`)**:
  - Implemented `noUncheckedIndexedAccess: true` (including array/index-signature reads, tuple/object-pattern destructuring, dot access on index signatures, `NodeListOf`, compound assignment, and `++`/`--` guards).
  - Implemented `exactOptionalPropertyTypes: true` (`TS2375`/`TS2412` on object literals, dot & bracket writes, spreads, intersections, generic substitution, mapped types, class properties, and `Required<T>`).
  - Implemented `compilerOptions.types` ambient declaration resolution (with strict package-name validation, `realpath()` containment checks, DEL/control-byte rejection, and `@types/node` cache-key hashing).
  - Implemented sound `.tsx` checking under `jsx: "preserve"` + `jsxImportSource: "solid-js"` (resolving `JSX.IntrinsicElements`, component props/children/return types, member-expression tags, and `@jsxImportSource` pragma checks).

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.4 (`@pulsec/check` 0.5.4, `@pulsec/lint` 0.5.4, `@pulsec/bundler` 0.4.4, `@pulsec/analyzer` 0.4.6, `@pulsec/minifier` 0.2.6, `@pulsec/dts` 0.2.10, `@pulsec/vite` 0.3.10, `@pulsec/vitest` 0.3.10, `@pulsec/node` 0.1.13).

### Fixed

- **Solid JSX `ref={constIdent}` Reassignment (`pulsec@0.10.4`)**:
  - Updated `native/compiler/lowering.c` to emit a callback-only ref handler (`_pSolidRef => typeof x === "function" ? x(_pSolidRef) : void 0`) for non-reassignable bindings (`const`, `import`, `function`, `class`), avoiding Rolldown `[ILLEGAL_REASSIGNMENT]` errors on `const [field, setField] = createSignal(); <input ref={setField} />` while preserving reassignment for `let`/`var`/parameter bindings and failing closed on deep nesting.
- **Vite 6–8 / Vitest 4 `configEnvironment` Solid Conditions & Dedupe (`@pulsec/vite@0.3.10`, `@pulsec/vitest@0.3.10`)**:
  - Implemented `configEnvironment(name, config, opts)` and `resolve.dedupe` for `solid-js` packages when `jsx: 'solid'` is enabled so Vitest 4 / Vite Environment API resolves `solid-js/web` to its client bundle (`dist/web.js`) instead of `dist/server.js`, while skipping SSR builds and server environments.

## [0.10.3] - 2026-12-20

### Added

- **Solid Browser Conditions & Default `target: 'esnext'` in `@pulsec/vite@0.3.9` and `@pulsec/vitest@0.3.9`**:
  - When `jsx: 'solid'` is configured, `@pulsec/vite` and `@pulsec/vitest` automatically contribute `'browser'` (and `'development'` in serve/test modes, preserving Vite's default `'module'` / `'production'` conditions when `resolve.conditions` is omitted, and skipping SSR builds) so `solid-js/web` resolves to its client bundle without needing `vite-plugin-solid`.
  - Defaulted `target` to `'esnext'` in `@pulsec/vite` / `@pulsec/vitest` when `jsx: 'solid'` is enabled and `target` is not explicitly specified, and improved `SOLID_JSX_UNSUPPORTED` in `src/compiler-routes.cjs` to state `jsx: "solid" requires target: "esnext"` when another target is passed.
- **Sound `noFallthroughCasesInSwitch: true` (`TS7029`) & `DeclineReasons` in `pulsec-check-c` (`@pulsec/check@0.5.3`, `@pulsec/lint@0.5.3`)**:
  - Implemented `noFallthroughCasesInSwitch: true` (`TS7029: Fallthrough case in switch.`) with proper nested loop-break isolation (`break_targets_switch`) and cache-key tracking.
  - Added `"DeclineReasons"` to `PULSEC_NATIVE_STATS=1` JSON stats output on `stderr` (even with `--json`) and populated decline reasons for `types`, `rootDir`, and `module`/`moduleResolution` incompatibilities.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.3 (`@pulsec/check` 0.5.3, `@pulsec/lint` 0.5.3, `@pulsec/bundler` 0.4.3, `@pulsec/analyzer` 0.4.5, `@pulsec/minifier` 0.2.5, `@pulsec/dts` 0.2.9, `@pulsec/vite` 0.3.9, `@pulsec/vitest` 0.3.9, `@pulsec/node` 0.1.12).

### Fixed

- **Solid JSX `await`/`yield` Lexical & Function-Boundary Scan (`pulsec@0.10.3`)**:
  - Replaced the raw-byte `await`/`yield` scan in `native/compiler/lowering.c` with a lexical + function-boundary-aware scanner that allows nested `async` event handlers (`onClick={async () => { await f(); }}`), strings, template literal raw text, comments (including U+2028/U+2029 line terminators), regexes vs postfix `++`/`--` & `of` division, and property names (`obj.await`, `{ await: 1 }`), while still rejecting direct suspension (`{await x}`, `{yield x}`, ``{`${await x}`}``).
- **TypeScript 7.x `--cache-dir` Probe Walk Performance (`@pulsec/check@0.5.3`)**:
  - Updated `collectTs7Probes()` in `packages/check/src/ts7-native.mjs` to respect `tsconfig.json` `include`, `exclude`, `files`, `compilerOptions.outDir`, `extends` chains, and ignore `.worktree`/`.claude` directories — cutting cold `--cache-dir` checks on a 74-file / 30k-LoC project from **45.1s → 0.19s** and warm checks from **12.9s → 0.08s**.
- **JSON Line-Separator Bounds Guard (`packages/check/c-native/json.h`)**:
  - Guarded `json_is_line_sep_bytes` with `s[1] != '\0'` to prevent a 1-byte over-read on strings ending with a lone `0xE2` byte.

## [0.10.2] - 2026-12-20

### Added

- **Prebuilt `pulsec-check-c` Binaries in POSIX `@pulsec/<platform>` Packages (`pulsec@0.10.2`, `@pulsec/check@0.5.2`, `@pulsec/lint@0.5.2`)**:
  - Packaged prebuilt `pulsec-check-c` executables inside all 6 POSIX platform packages (`@pulsec/darwin-arm64`, `@pulsec/darwin-x64`, `@pulsec/linux-arm64-gnu`, `@pulsec/linux-x64-gnu`, `@pulsec/linux-arm64-musl`, `@pulsec/linux-x64-musl`) and injected them into `@pulsec/check`'s published `optionalDependencies` (`scripts/publish-packages.mjs`) so standalone external installs work immediately even with `--ignore-scripts` while keeping `npm sbom --package-lock-only` clean.
  - Added `resolveNativeCheckCBin()` (used by both `@pulsec/check` and `@pulsec/lint`) with strict semver, expected-version, and realpath containment checks, plus CI tarball smoke verification (`scripts/smoke-installed.mjs`) and release-sync / SBOM enforcement (`test/prebuilt-packaging.test.mjs`).
  - Documented prebuilt binary usage and external-project local build instructions in `packages/check/README.md`.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.2 (`@pulsec/check` 0.5.2, `@pulsec/lint` 0.5.2, `@pulsec/bundler` 0.4.2, `@pulsec/analyzer` 0.4.4, `@pulsec/minifier` 0.2.4, `@pulsec/dts` 0.2.8, `@pulsec/vite` 0.3.8, `@pulsec/vitest` 0.3.8, `@pulsec/node` 0.1.11).

### Fixed

- **TypeScript 7.x Alias Fallback in `@pulsec/check@0.5.2`**:
  - Fixed `PULSEC_TS_PATH` (e.g. `PULSEC_TS_PATH=typescript-7` or a path to a TS 7.x directory) and dual-alias projects (`typescript@6.x` + `typescript-7` / `typescript-native`) to delegate to the TypeScript 7.x native `tsc` binary with incremental caching instead of failing with `TypeScript 5.9.3-6.x is required`.
  - Hardened `spawnTsc` (removed `shell: true`, resolved npm `.cmd`/`.bat` shims safely), `pkg.bin` / `PULSEC_TS_PATH` containment, and trust boundaries.
- **Large-File Minification & Bundling Size (`@pulsec/minifier@0.2.4`, `@pulsec/bundler@0.4.2`)**:
  - Fixed `native/compiler/minifier.c` where destructured default parameters (`MTF_DESTRUCT_OBJ`) deopted the enclosing top-level scope and disabled top-level identifier mangling across large files (reducing a 1.04 MB extracted TypeScript syntax parser from 1,038 KB to 661 KB, `-36.3%`, within +3.4% of esbuild), removed overly broad `complex_param` deopts, and enabled redundant semicolon stripping and adjacent declaration merging inside IIFEs and callbacks.
  - Fixed computed-key destructuring binding isolation (`const { [k]: v } = obj`), default-parameter direct `eval` deopt propagation to body scopes, and sloppy-mode `let` declaration merging before reserved keywords.

## [0.10.0] - 2026-12-20

### Added

- **Native C11 Solid JSX Browser DOM Transform (`pulsec@0.10.0`, `@pulsec/bundler@0.4.0`)**:
  - Added explicit `jsx: 'solid'` mode in `compile()`, CLI (`--jsx solid`), and `@pulsec/bundler` (`jsx: 'solid'`), lowering JSX/TSX directly in C11 to `solid-js/web` reactive DOM helpers (`template`, `spread`, `insert`, `createComponent`, `dynamicProperty`, `mergeProps`, `memo`).
  - Supports static & dynamic elements, nested components, fragments, dotted component names, spread ordering, SVG namespace inheritance (isolated from attribute expressions), writable bare-identifier and member-expression `ref` bindings (`ref={el}`, `ref={holder.el}`), `<select value=...>` insert-before-spread ordering, source maps, and fail-closed diagnostics for unsupported directives (`use:*`, `class:*`) or suspension inside synchronous DOM accessors.
  - Verified against real `solid-js/web` browser exports in jsdom (`scripts/solid-dom/smoke.mjs`, `test/compiler-solid.test.mjs`).
- **Wave 1 Real-World TypeScript Projects in `pulsec-check-c` (`@pulsec/check@0.5.0`, `@pulsec/lint@0.5.0`)**:
  - Added `p-queue` (5 files), `ky` (all 28 files including `Ky.ts`), `solid` v1.9.16, and scoped `yaml` / `date-fns` / `rxjs` fixtures to the shared pinned corpus (`packages/check/bench/wave1.mjs`, `packages/check/bench/bench-ci.mjs`, `scripts/corpus-smoke.mjs` — 25 pinned projects total) with `Unsupported: 0` and 100% diagnostic parity.
  - Added support for mapped `-readonly` on callable records, `for (;;)` break narrowing joins, terminating `catch` binding restoration, optional-chain truthiness narrowing, generic 1-param predicate defaults, `Object.freeze`, `Object.fromEntries(Map)`, `URLSearchParams`, `Request`/`Response`, `AbortSignal`/`AbortController`, `MessageChannel`/`MessagePort`, `Date` components, and numeric index signatures.

### Changed

- Upgrade the companion packages together with `pulsec` 0.10.0 (`@pulsec/check` 0.5.0, `@pulsec/lint` 0.5.0, `@pulsec/bundler` 0.4.0, `@pulsec/analyzer` 0.4.2, `@pulsec/minifier` 0.2.2, `@pulsec/dts` 0.2.6, `@pulsec/vite` 0.3.6, `@pulsec/vitest` 0.3.6, `@pulsec/node` 0.1.9).

### Fixed

- Hardened Solid JSX lowering and `pulsec-check-c` soundness from 3-model review (`gpt-6.1-terra`, `gpt-6.2-sol`, `Gemini 4 Neon`):
  - Fixed `<select>` initial `value` being applied before `<option>` insertion, writable member-expression `ref={holder.el}`, non-writable bare `ref` identifiers (`undefined`/`NaN`/`Infinity`), SVG namespace leak into attribute expressions, `<div / >` whitespace, 4096-attribute guard across `{...spread}`, and case-insensitive `jsxImportSource: 'solid-js'` in `@pulsec/bundler`.
  - Fixed `Base & { x?: number }` optional-intersection conflict checking, weak-type `TS2559` rejection for `TYPE_FUNCTION -> all-optional TYPE_RECORD`, shadowed local `undefined` in optional-chain guards, `URLSearchParams`/`FormData` intersection member resolution in lint, `Date.prototype.setUTCFullYear` argument checking, `TYPE_CLASS` static property optionality, and non-integer `Parameters<Fn>[1.5]` index parsing.

## [0.9.1] - 2026-12-19

### Added

- **TypeScript 7.x Support in `@pulsec/lint@0.4.1`**: `pulsec-lint` now automatically runs `pulsec-check-c lint` first for built-in rules (`no-debugger`, `no-floating-promises`) when available, and runs syntax-only `no-debugger` via a pure-JS lexer scanner without requiring TypeScript 6 JS API.
- **`jsx: "preserve"` & `jsxImportSource` in `pulsec-check-c` (`@pulsec/check@0.4.1`)**: Accepted `jsx: "preserve"` and `jsxImportSource` for type checking, consolidated multiple unsupported `compilerOptions` into a single project-level decline summary (instead of repeating per file), and added per-file decline reasons/locations to `pulsec-check-c lint`.
- **CI Test Quality Gates & Embedded NUL-Byte Regression Suite**: Added `scripts/check-test-companion.mjs`, `scripts/check-diff-coverage.mjs`, 1-pass 19-project `Check Corpus Smoke` CI job (`scripts/corpus-smoke.mjs`), fast `.githooks/pre-commit`, and `test/nul-byte-safety.test.mjs` covering all native C engines.

### Changed

- Updated `peerDependencies.typescript` in `pulsec` and `@pulsec/lint` from `">=5.9.3 <7"` to `">=5.9.3 <8"` so TypeScript 7.x installs cleanly without unmet-peer warnings (matching `@pulsec/check`).
- Upgrade the companion packages together with `pulsec` 0.9.1 (`@pulsec/minifier` 0.2.1, `@pulsec/check` 0.4.1, `@pulsec/lint` 0.4.1, `@pulsec/bundler` 0.3.1, `@pulsec/analyzer` 0.4.1, `@pulsec/dts` 0.2.5, `@pulsec/vite` 0.3.5, `@pulsec/vitest` 0.3.5, `@pulsec/node` 0.1.8).

### Fixed

- **Critical (`@pulsec/minifier@0.2.1`)**: Fixed identifier mangling collision in `native/compiler/minifier.c` where unused parameters in functions/arrows/methods with default parameters (e.g. Solid 1.9's `createComputation(fn, init, pure, state = STALE, options)`) or unused `catch` parameters could share a mangled name with top-level `let`/`const`/`class`/`var` declarations in the immediate body, emitting `SyntaxError: Identifier '...' has already been declared` or aliasing uninitialized `var` bindings. Added a 1,500-case randomized syntax & runtime equivalence property test (`packages/minifier/test/default-param-scope-collision.test.mjs`).

## [0.9.0] - 2026-12-18

### Added

- **TypeScript 7.x Native `tsc` Fallback & Automatic `pulsec-check-c` Acceleration (`@pulsec/check@0.4.0`)**:
  - `pulsec-check` CLI now automatically tries the pure C11 `pulsec-check-c` engine first when built (disabled via `PULSEC_CHECK_NO_NATIVE=1` or explicit `PULSEC_TS_PATH`), falling through cleanly on exit code 2 (declined).
  - When `pulsec-check-c` is absent or declines and TypeScript 7.x is installed (`node_modules/typescript`), `@pulsec/check` delegates uncached checks directly to the native `tsc 7 --noEmit --pretty false --listFiles` binary while layering `@pulsec/check`'s SHA-256 incremental disk & memory cache (`--cache-dir`, tracking transitive imports, `node_modules` `.d.ts`, `extends` chains, and the `tsc` binary itself with TOCTOU protection) on top.
  - Updated `@pulsec/check` `peerDependencies` to `"typescript": ">=5.9.3 <8"`.
- **TypeScript 7.x Compatibility & Clear Diagnostics Across the Family (`pulsec`, `@pulsec/dts`, `@pulsec/lint`)**: Added `PULSEC_TS_PATH` override, automatic `typescript-6` npm alias discovery, and structured `TYPESCRIPT_UNSUPPORTED_VERSION` errors whenever a TS 5.9.3–6.x JS compiler API is required while TypeScript 7.x is installed.
- **Explicit Decline Diagnostics & `resolveJsonModule` in `pulsec-check-c`**: Reports exact unsupported `tsconfig` option name/value, offending filename and byte offset on raw NUL bytes, and v2 decline locations; added `resolveJsonModule` support.
- **Expanded Formal Verification (`pulse-equiv` v0.10.0 + 30 CBMC/TMC Proofs)**: Added `verification/pequiv.json` (**33/33** F\*-verified LRAT LLVM IR equivalence proofs covering SIMD vs scalar scanners and Custard patches) and expanded `scripts/verify-cbmc.sh` from 24 to **30** CBMC/TMC proofs (including `verify_custard_patches.c` and `verify_v2_soundness.c`), plus function-level TCB vs reducible-debt accounting in `scripts/check-proved-c.py` and `VERIFICATION.md`.

### Changed

- **30% Faster Generic Instantiation & Finite Projection in `pulsec-check-c` (`kysely` `1.48x–1.58x` faster than TypeScript 7.1.2)**: Replaced per-miss 4KB `InstancePage` CoW copies with in-place pages + transactional undo log + `V2Type.uid` validation, added stack buffers + insertion sort in `v2_union`, and batched quadratic `pair()` loops + eliminated `vsnprintf` in `finite_projection`.
- **Smaller & Faster `@pulsec/minifier@0.2.0`**: Added scope-based 1-character local identifier reuse, `var`/`let`/`const` declaration merging, and unnecessary newline removal (`-16.3%` raw bundle size, `1.38x` faster on real Solid/Vite bundles).
- **Strict CLI & Missing-Entry Error Semantics (`@pulsec/analyzer@0.4.0`, `@pulsec/bundler@0.3.0`)**:
  - `pulsec-analyze` now exits with code `2` when an explicit entry point is missing or `--affected` matches no files, and reports module counts.
  - `pulsec-bundle` now rejects unknown CLI options with exit code `2` and supports `--help`.
  - `@pulsec/bundler` now honors `tsconfig.json` `jsx` / `jsxImportSource` settings and rejects unsupported `.css` / asset imports with clear errors instead of emitting broken JS.
- Upgrade the companion packages together with `pulsec` 0.9.0 (`@pulsec/check` 0.4.0, `@pulsec/lint` 0.4.0, `@pulsec/analyzer` 0.4.0, `@pulsec/bundler` 0.3.0, `@pulsec/minifier` 0.2.0, `@pulsec/dts` 0.2.4, `@pulsec/vite` 0.3.4, `@pulsec/vitest` 0.3.4, `@pulsec/node` 0.1.7).

### Fixed

- Fixed literal equality narrowing (`v === "a" ? v : null`, disjunctions, type predicates, nullable object literals), `for (let i = ...)` lexical scoping, `let x = undefined` evolving-`any` false positives, and `a->incomplete || b->incomplete` soundness in `pulsec-check-c`.
- Fixed `pulsec-lint` aborting when a target file is outside `--tsconfig` (now falls back cleanly to syntax-only rules).
- Fixed `jsx: 'preserve'` with `@` characters unnecessarily falling back to TypeScript, suppressed `node:module` `stripTypeScriptTypes` `ExperimentalWarning` (reported via `details.stripTypeScriptTypes`), and fixed TSX `&` entity decoding and empty/type-only `.tsx` handling in `@pulsec/bundler`.
- Fixed `package.json` `bin` paths via `npm pkg fix` and ensured `src/ts-loader.cjs` and `src/strip-ts-types.cjs` are included in published tarballs.

## [0.8.0] - 2026-12-18

### Added

- **100% Proved-C Accounting & Zero-Admit Formal Verification Gate (`scripts/check-proved-c.py`, `verification/unproved-c.tsv`)**: Expanded C-with-PAL formal verification to **588 PAL-proved C functions** (0 admits) alongside **641 F\*/Pulse/KaRaMeL-extracted functions**, **24 CBMC/TMC bounded model-checking proofs**, and **33 TLA+ models** (0 legacy unproved functions across all 2,326 handwritten C functions), enforced by CI in `.github/workflows/formal.yml`.
- **19 Real-World TypeScript Projects in Pure C11 Check v2 & Lint (`@pulsec/check@0.3.0`, `@pulsec/lint@0.3.0`)**: Added `mitt`, `ufo`, `superjson`, and `zustand` to the pinned real-world CI benchmark suite (19 projects total), achieving `Unsupported: 0` and 100% diagnostic parity on all 19 projects (`6.40x–85.10x` faster than `tsc 6.0.3`, `1.24x–20.61x` faster than `Biome 2.6.11` 19/19 wins, `1.64x–43.61x` faster than `oxlint 1.98.0 --type-aware` 19/19 wins, and `43.76x–399.40x` faster than `ESLint 10.17.0 + typescript-eslint 8.76.0` on `ubuntu-24.04`).
- **Expanded TypeScript Typing & Lint Coverage in `pulsec-check-c`**: Added support for `Date.UTC` overloads and UTC getters, `TypedArrayConstructor` unions and `InstanceType`, `declare module` interface augmentations propagating into exported `keyof` aliases, curried generic arrows, overloaded callable `as`-assertions (`TS2352`), `PromiseLike` type-predicate narrowing, `window.localStorage` (`Storage`), `JSON.parse` revivers, `Get<T, K, F>` / `Mutate<S, []>` conditional evaluation, and object spread / `keyof` lint patterns.

### Changed

- Hardened external benchmark fixture cloning (`packages/check/bench/bench-ci.mjs`) to disable git hooks/fsmonitor and strip agent harness directories (`.git/hooks`, `.claude`, `.codex`, `.cursor`, `.husky`, `AGENTS.md`, `CLAUDE.md`) automatically.
- Upgrade the companion packages together with `pulsec` 0.8.0 (`@pulsec/check` 0.3.0, `@pulsec/lint` 0.3.0, and the rest of the `@pulsec/*` workspace).

### Fixed

- Resolved 20+ soundness and edge-case findings in `pulsec-check-c` identified by cross-model reviews (including index signature assignability, overloaded rest-parameter and `Parameters<T>` selection, conditional `infer` result checking, `let`-before-`const` TDZ handling, tuple switch fallthrough, readonly array `Array.isArray` narrowing, `c->expected` leakage across constructors/functions/async property arrows, and distributed conditional union bounds).
- Fixed stale documentation in `README.md` that still referenced the removed Go/CGO runner.

## [0.7.0] - 2026-12-17

### Added

- **Pure C11 TypeScript Check v2 (`packages/check/c-native/v2/`)**: Standalone pure C11 type checker with zero Go dependencies (`pulsec-check-c`), achieving `Unsupported: 0` and 100% byte-for-byte diagnostic parity against `tsgo` across 15 pinned real-world TypeScript projects (`defu`, `ms`, `cookie`, `neverthrow`, `jose`, `immer`, `ts-pattern`, `preact` `.tsx`, `radashi`, `es-toolkit`, `valibot`, `zod`, `hono`, `trpc`, `kysely` — 1,909 files total) with `750/750` type-aware mutation parity and `1.18x–12.47x` faster cold checking than standalone `tsgo` (`@typescript/native-preview`) on all 15 projects.
- **Formally Verified Stdlib Snapshot Validator (`PulsecV2Snapshot.fst`, `native/check/v2-snapshot.c`)**: F\*/KaRaMeL + C-with-PAL + TMC/CBMC verified layout and bounds validator for precompiled stdlib snapshots (`scripts/verify-check-core.sh`), alongside TLA+ models (`AstRollback.tla`, `CoinductiveCache.tla`, `Heritage.tla`).
- **Pure C11 Type-Aware Lint (`pulsec-check-c lint`)**: Standalone pure C11 `no-debugger` and `no-floating-promises` engine achieving `1,828/0` on the real-world corpus and sweeping `Biome` 8/8 on Ubuntu and macOS.

### Changed

- **BREAKING (`@pulsec/check`)**: Removed the Go/CGO `pulsec-native` runner (`packages/check/native/`, `-49,693` LOC of Go) completely and promoted pure C11 Check v2 (`packages/check/build/pulsec-check-c`) to the default native `check` engine. Build with `npm run build:native --workspace @pulsec/check` using a C11 compiler (Go is no longer required). `pulsec-check-c` requires `"strict": true` in `tsconfig.json` and declines non-strict or unsupported configs with exit code 2 (use the JavaScript `pulsec-check` CLI for non-strict projects).
- Updated `.github/workflows/bench.yml` and `packages/check/bench/bench-ci.mjs` to benchmark `pulsec-check-c` directly against standalone `@typescript/native-preview` (`tsgo`), `Biome`, `oxlint --type-aware`, and `ESLint + typescript-eslint`.
- Upgrade the companion packages together with `pulsec` 0.7.0 (`@pulsec/check` 0.2.0, `@pulsec/lint` 0.2.0, and the rest of the `@pulsec/*` workspace).

### Fixed

- Isolated transient single-job V8/Node batch crashes in `scripts/lib/three-way/exec.mjs` so nightly three-way differential runs do not misattribute host crashes to compiler/minifier regressions.

## [0.6.0] - 2026-12-15

### Added

- **Initial public release of `@pulsec/check@0.1.0` and `@pulsec/lint@0.1.0`**:
  - `@pulsec/check`: Project-level TypeScript diagnostics (`pulsec-check` CLI and programmatic API) with shared project snapshots, persistent disk caching, and an optional Go/CGO native runner (`pulsec-native`) built on `typescript-go` with an F\*/Pulse/C11-with-PAL verified type-checker core (`PulsecTypeSets`, `PulsecTypeFlow`, `PulsecTypeIR`, `PulsecTypeOps`, `PulsecStmtCheck`).
  - `@pulsec/lint`: Type-aware TypeScript linter (`pulsec-lint`, `pulsec-lsp`, ESLint adapter, and programmatic API) with built-in `no-debugger` and `no-floating-promises` rules, custom rule visitors and pattern matching, and shared type-checking via `@pulsec/check`.
- **Real-world zero-fallback type checking across 12 TypeScript projects**: Achieved `Shared: 0, FullFallback: 0` and 100% byte-for-byte diagnostic parity against `tsgo` across `ts-pattern`, `jose`, `hono`, `es-toolkit`, `valibot`, `zod`, `neverthrow`, `preact` (`.tsx`), `kysely`, `immer`, `trpc` (`@trpc/server`), and `radashi`, beating `tsgo` across all 24 `check` and `lint` cells (`1.02x–3.79x` on `check`, `1.22x–3.38x` on `lint`) and beating `Biome 2.6.11` (`1.51x–11.84x`), `oxlint 1.98.0 --type-aware` (`1.62x–17.87x`), and `ESLint v10 + typescript-eslint` (`30.5x–128.9x`) on identical type-aware rules.
- **Automated check & type-aware lint CI benchmarks (`packages/check/bench/bench-ci.mjs`, `.github/workflows/bench.yml`)**: Runs reproducible interleaved benchmarks on Ubuntu and macOS comparing `pulsec-native` against `tsgo`, `Biome`, `oxlint --type-aware`, and `ESLint + typescript-eslint` on pinned real-world TypeScript repositories with automatic diagnostic parity assertions.

### Changed

- Upgrade the companion packages together with `pulsec` 0.6.0. This release publishes `@pulsec/check` 0.1.0 and `@pulsec/lint` 0.1.0 alongside `@pulsec/analyzer` 0.3.1, `@pulsec/bundler` 0.2.1, `@pulsec/dts` 0.2.1, `@pulsec/minifier` 0.1.5, `@pulsec/node` 0.1.4, `@pulsec/vite` 0.3.1, and `@pulsec/vitest` 0.3.1.
- Updated `.github/workflows/release.yml`, `scripts/publish-packages.mjs`, and `scripts/smoke-packages.mjs` to test, typecheck, tarball-smoke-test, and publish `@pulsec/check` and `@pulsec/lint`.

### Fixed

- Resolved 21 soundness and boundary-panic findings in `@pulsec/check/native` identified by cross-model (`codex`) and clean-context correctness reviews, including constructor-to-instance return handling, optional/index signature narrowing, recursive type expansion guards, and conditional array export inference.

## [0.5.1] - 2026-12-12

### Fixed

- The release workflow verifies registry signatures without looking up the unpublished local workspace root. Version 0.5.0 was tagged on GitHub but did not reach npm. Use 0.5.1 for the features and companion packages listed below.

## [0.5.0] - 2026-12-12

### Added

- Use `createProject()` for incremental JavaScript emission and `cacheDir` for optional persistent compilation results in the compiler, Vite and Vitest.
- Inspect project compatibility with `pulsec doctor`, explain individual compilation routes with `--explain`, and require certified erasure with `--validation strict`.
- Opt into recent per-file timings with `compileBatch(entries, { scheduling: 'history' })`. Real-world reports now include latency tails, process metrics, cold CLI timings, incremental rebuilds and compressed output sizes.

### Changed

- Upgrade the companion packages together with pulsec 0.5.1. This release includes @pulsec/analyzer 0.3.0, @pulsec/bundler 0.2.0, @pulsec/dts 0.2.0, @pulsec/minifier 0.1.4, @pulsec/node 0.1.3, @pulsec/vite 0.3.0 and @pulsec/vitest 0.3.0.
- Unsupported internal import queries in declaration bundles now produce diagnostics instead of silently emitting a broken relative reference.

- The translation validator accepts boolean literal annotations and horizontal tabs. Strip mode preserves the tab positions used by Node.js.
- HMR journals changed factory and instance entries for rollback. Release verification checks dependency signatures and retains a CycloneDX build inventory.

### Fixed

- The compiler preserves the equals sign following nested TypeScript type arguments and declines malformed UTF-8 during type erasure.

- The minifier preserves operator precedence and statement boundaries for compound define replacements.
- Declaration rollups handle comments in import types and semicolon-free export lists.
- HMR invalidates intermediate dependencies before re-evaluation and resolves extensionless accept targets in the same order as runtime imports.

## [0.4.8] - 2026-12-09

### Changed

- The compiler speeds up plain star re-export modules, long line comments, and string input containing literal U+FFFD. It also avoids retrying the same fast-strip route when its size check would give the same result.
- The analyzer reuses the decoded name when two fields refer to the same byte range. The minifier uses Node.js Buffer encoding for long string inputs.
- Unsplit ESM bundles omit unused namespace helpers and shorten safe namespace property reads while preserving live bindings and method receivers.
- Released `@pulsec/analyzer@0.2.4`, `@pulsec/bundler@0.1.3`, and `@pulsec/minifier@0.1.3`. These versions require `pulsec ^0.4.8`.

## [0.4.7] - 2026-12-08

### Added
- **Automated Differential Verification & Delta-Minimizer (`scripts/verify-differential.mjs`)**: Added a seeded structured fuzzer and differential oracle comparing `@pulsec/bundler` (unminified & minified, executed in timeout-protected subprocesses with optional `--isolate-bundle` native crash/hang isolation) and `@pulsec/minifier` directly against Node.js native ESM/VM execution with strict value comparison (`NaN`, `-0` vs `+0`, `undefined`, `Infinity`, `BigInt`), complete with bug-preserving ddmin delta-minimization (`isSameFailure` preserving reference status, minify mode, and failure category) for both single-file minifier and multi-file bundler cases (`packages/bundler/test/differential.test.mjs`).
- **TLA+ Formal Models for Mixed Sync/Async & Cyclic Async SCC ESM Evaluation (`verification/tla/BundlerModuleEval.tla`, `BundlerAsyncSccEval.tla`)**: Deadlock-checked TLC models verifying `TypeOK`, `AtMostOnce`, `DependencyOrder`, `ExactResumeOrder`, immediate root rejection with hanging sibling, and `EventualCompletion` for mixed sync + Top-Level Await module graphs (`scripts/verify-tla.sh`).
- **Real-World Benchmark Corpus Expansion (19 Suites, SHA-256-Pinned, 100% Native Hit on Accepted Files + Bundle Size Comparison)**: Added 14 new real-world benchmark suites to `verification/benchmarks/realworld.json` and `scripts/bench-realworld.mjs` (`Hono`, `Valibot`, `SolidJS core`, `React CJS/ESM`, `date-fns`, `RxJS`, `Effect`, `noble-curves`, `Firebase JS SDK`, `AWS SDK v3 (client-s3)`, `VS Code (src/vs/base)`, `TanStack Query (query-core)`, `Ajv`, `Monaco Editor`) with separate corpus-acceptance vs native-hit reporting, Raw/Gzip/Brotli bundle output size comparisons (`@pulsec/bundler` vs `rolldown`, `esbuild`), and full runtime compatibility suites in `scripts/verify-realworld-compat.mjs` for 9 bundled libraries (unminified & minified ESM).
- **Real-World Runtime Compatibility Harness (`scripts/verify-realworld-compat.mjs`)**: Bundles Zod with `@pulsec/bundler` (unminified & minified ESM) and executes a runtime behavioral suite (primitives, coercion, transforms, discriminated unions, refinements, `parseAsync`) comparing directly against unbundled Zod.
- **Automated README Example Verification (`packages/bundler/test/readme-examples.test.mjs`)**: Executes `@pulsec/bundler` and `@pulsec/minifier` README programmatic API, HMR dev server, and CLI examples in CI to prevent documentation drift.

### Changed
- **C11 + SIMD Performance Sprint (`minifier.c`, `addon.c`, `dts.c`, `bundler-parse.c`, `bundler.c`)**:
  - `@pulsec/minifier`: Compacted `min_tok_t` from 24 bytes to 16 bytes with cached `first_ch` and out-of-line `define_hits`; added `tmt_ident_run`/`tmt_space_run` NEON+SSE2 scanning and single-branch ASCII whitespace fast-reject; tagged `MTF_ARROW_PAREN` and `MTF_DESTRUCT_OBJ` in O(1) during tokenization to eliminate quadratic `find_matching_delim` scans; replaced inner mangling loops with a compile-time `static const` 64-entry candidate table and 64-bit ancestor bitmask (`__builtin_ctzll`); reused `addon_state->utf8_buf` for single-pass string input and Latin-1 ASCII output (`Buffer`: `3.48 ms -> 2.39 ms`, `1.67x` vs `oxc-minify`).
  - `@pulsec/dts` / `isolatedDeclarations`: Added single-pass `dts_is_plain_flat_obj_semi` (NEON/SSE2 string scan) and `dts_scan_and_validate_flat_interface_body` to eliminate double-scanning of private object initializers and flat interfaces (`DTS Large 50f` up to `2.38x` vs `oxc-transform`).
  - `@pulsec/bundler`: Zero-copy TS/TSX strip buffer transfer and `want_sm` gating of `fs_run_t` recording; O(1) open-addressing hash indices (`decl_ht`, `imp_ht`) and generation-number edge deduplication with exponential growth and OOM propagation; NEON/SSE2 `tmt_ident_run`/`tmt_space_run` + U+2028/U+2029 comment termination; and atomic dynamic work-stealing in `run_parallel_range` (Zod v4 94/95 modules: `19.13 ms -> 9.56–10.62 ms`, **~2x faster**).
- **Unified Chunk-Wide ECMA-262 §16.2.1.5.3 Lazy ESM State Machine (`native/compiler/bundler.c`)**:
  - Replaced per-SCC lazy wrappers with a unified chunk-wide `__esmR` state machine emitted before eager module bodies (supporting entry-level top-level `await import()`), implementing `InnerModuleLinking` (`_link`, single-environment `function*` / `async function*` + `yield;` with `_lnkP` settlement so cyclic TLA saved hoisted functions share the exact lexical environment and `this === undefined` strict semantics), `InnerModuleEvaluation` (Tarjan DFS + `[[CycleRoot]]`), `ExecuteAsyncModule`, `GatherAvailableAncestors` + cross-SCC `[[AsyncEvaluationOrder]]` sort, `AsyncModuleExecutionFulfilled` (cycle-root-gated capability settlement + FIFO duplicate `import()` ordering), and `AsyncModuleExecutionRejected` (immediate root rejection even with permanently-pending independent siblings, sync DFS throw cleanup, and zero `unhandledRejection`).
  - Fixed nested `export * as` transitive tree shaking (`ns_wq`), `treeshake: false` / `splitting: true` shared MNO identity (including entry-chunk self-import 3-way identity, direct `export { __ns_ext_m<id> as <name> }` zero-TDZ cyclic split re-exports, dedicated shared chunks preventing `__get_ns_m*` export leaks, mutual multi-entry chunk isolation, long chunk filenames, full helper name reservation, and `slist.oom` propagation).
  - Fixed multi-line and nested JSX `key={...}` SourceMap run transfer in `native/compiler/fast-strip.c` (`local_key_buf` isolation), defined `TMT_HAS_NEON_SCAN` / `TMT_HAS_SSE2_SCAN` in `native/runtime/tmt_simd_scan.h`, and upgraded `scripts/bench-realworld.mjs` Zod v4 verification to full `deepStrictEqual`.
- **3-Stage Source Map v3 Composition (`TS/TSX Lowering -> Bundler -> Minifier`)**: Captured `tmt_run_log` / `fs_run_t` byte-offset runs from `tmt_fast_strip_tsx`, `tmt_fast_strip_module_ex`, and `tmt_emit_annotated_module_ws`, composing them with patch-delta column anchors and minifier token mappings so lowered TypeScript `enum`, parameter properties, and TSX/JSX preserve exact original lines.
- **Cached Per-Module Resolved Export Tables (`native/compiler/bundler.c`)**: Memoized sorted transitive `resolved_exports` per module (`ensure_resolved_exports`) and deduplicated namespace propagation (`ns_visited`) across Tree Shaking, Module Namespace Objects, cross-chunk linking, and entry exports.
- **ECMA-262 §10.4.6 Module Namespace Exotic Objects**: Unified static `import * as ns` and dynamic `import()` onto a shared `__esmNS` Proxy helper with null prototype, non-extensible seal, lexicographically sorted own keys (including transitive `export *` re-exports), spec-compliant `getOwnPropertyDescriptor` (`value`, `writable: true`) and `defineProperty` (including `Symbol.toStringTag` and `{ get: undefined }`), computed string keys (`__proto__`, escaped string export names), shared object identity (`ns1 === ns2 === await import(...)`), and Scope Hoisting built-in name reservation (`Object`, `Symbol`, `Promise`, `Reflect`, `Proxy`, `globalThis`).
- **Patch-Delta Source Map v3 Composition**: Added per-patch UTF-16 column anchors (`bnd_sm_anchor_t`) and per-span multi-line tracking in `emit_module_worker` / `build_sourcemap_v3` so Scope Hoisting identifier renames, shorthand expansions, `export default` prefixes, and multi-line `import()` rewrites preserve exact original line and column coordinates.
- **Workspace releases**: Updated `@pulsec/analyzer` to 0.2.3, `@pulsec/vite` to 0.2.2, and `@pulsec/bundler`, `@pulsec/dts`, `@pulsec/minifier`, and `@pulsec/node` to 0.1.2. These packages require `pulsec ^0.4.7`. The bundler also requires `@pulsec/analyzer ^0.2.3` and `@pulsec/minifier ^0.1.2`.

- **Declaration bundling and analysis**: The root and workspace declaration bundlers share a symbol-graph assembler. The analyzer handles lexical CommonJS bindings and supports incremental dependency graph updates.

### Fixed
- **TypeScript class fields in Vite**: Preserve `useDefineForClassFields` in `.cts` transforms, including inherited initializers when the option is disabled.
- **Real-World Compiler, Bundler, Minifier & DTS Hardening**:
  - `native/compiler/bundler.c`: Fixed eager TLA barrier ordering, link-time eager namespace bindings, 3-way cyclic split `export * as` re-exports, external import local-name reservation in Scope Hoisting, and added parallel `sideEffects` directory checking, parallel read-only relative-import disk probing, O(V+E) DAG `ensure_resolved_exports_dag`, and Stage 2 `(target_mod, imported_name)` memoization.
  - `native/compiler/bundler-parse.c`: Fixed top-level destructuring `const { isArray } = Array` Scope Hoisting shorthand expansion, contextual `of` (`for...of`) and `async` keywords, `=>\nclass extends ...` ASI split + `extends` class-name guard, nested `(...)`/`[...]` non-shorthand tracking + computed/named method parameter shadowing, ASI class `get`/`set`/`async`/`static` modifiers, class field property key preservation (`class C { match = match }`), and inner `function`/`class` name shadowing in local frames.
  - `native/compiler/minifier.c`: Fixed object shorthand non-expansion inside nested call arguments (`{ res: fn(a, b, c) }`) and semicolon-less concise arrow ASI scope boundary (`is_concise_arrow_asi_end`).
  - `native/compiler/fast-strip.c`: Fixed unary `!` after expression-prefix keywords (`return !((!x))`), destructuring defaults with postfix `!` and generic `new`, valid `\0`/`\xHH`/`\uHHHH`/`\u{H+}` string escapes, multiline generic call signatures inside object types, `declare namespace`, computed class & object methods, `extends Expr({...})`, `{ class: value }`, multiline arrow return types, nested block `paren_stmt_hdr_mask` save/restore, ASI `stmt_start` after `export { ... }` / `++` / `--` / postfix `!` / template literal tails / `as Type` in class bodies, TS 4.7+ instantiation expressions (`expr<T>,`), `for (let a = 0, b: T; ...)` multi-declarators, derived-class constructor parameter properties with `super(...)`, default parameter `as Type`, non-JSX angle-bracket assertions `<T>expr`, namespace-nested class parameter properties, and `class`/`function` + `namespace` declaration merging.
  - `native/compiler/dts.c`: Expanded native `isolatedDeclarations` coverage to 100.0% across Vue 3, Hono, Valibot, and date-fns (`////` banners, URL strings in type spans, `private`/`#private`/`x!:` class members, `abstract` method ASI, arrow/`as const`/generator/`export namespace` declarations, destructured param defaults, side-effect import preservation even for primitive-only exports, and unshadowed local type-parameter tracking).
- **Minifier Top-Down Scope Mangling (`native/compiler/minifier.c`)**: Fixed a scope-order mangling bug (caught by our new differential fuzzer) where an inner local binding could shadow a later-declared hoisted outer sibling function, causing a TDZ `ReferenceError`. Mangled names are now assigned in O(S + scopes) top-down scope order.
- **Transitive `export *`, String Export Escapes & Code-Splitting Namespace Linking**: Added transitive `collect_all_exports_rec` across Tree Shaking, MNOs, entry exports, and cross-chunk splitting imports; decoded string escape sequences (`\uXXXX`, `\u{...}`, `\xXX`) in `unquote_str()`; emitted ES2022 string export names (`export { x as "x-y" }`); and propagated OOM errors cleanly from `reserved`, cross-chunk linkers, and `sm_lines`.
- **README & CLI Fixes**: Fixed `packages/bundler/README.md` (`server.listen()`, `--outdir`), added `--out-dir` alias in `pulsec-bundle`, and added `--module` / `--define K=V` support in `pulsec-minify`.

## [0.4.6] - 2026-12-04

### Added
- **Source Map v3 Full Composition (`Bundle + Minify`)**: Added `tmt_minify_js_mapped` (`native/compiler/minifier.c`) and composed minifier token mappings with statement-level bundle mappings in `native/compiler/bundler.c`, supporting UTF-16 code-unit columns, LF/CRLF/standalone-CR newlines, `export` prefix column offsets, and ECMA-426 1-field unmapped segments for synthetic wrappers (`export{...}`).
- **Bundler SIMD Scanner Integration**: Integrated shared NEON/SSE2 `tmt_simd_scan.h` (`tmt_id_lut`, `tmt_simd_scan`, `tmt_comment_run`) into `native/compiler/bundler-parse.c` with overflow-safe remaining-length checks.
- **C with PAL Tree-Shaking Helper Proofs**: Added `bnd_ts_next_wq_cap` and `bnd_ts_mark_live_bit` F\*/Pulse proofs in `native/compiler/bundler-internal.h`, exercised directly inside `run_tree_shaking()`.
- **Compatibility & Browser E2E Tests**: Added `packages/bundler/test/esm-semantics.test.mjs`, `packages/bundler/test/esbuild-rollup-compat.test.mjs`, and real headless Chrome CDP HMR E2E test (`packages/bundler/test/hmr-browser.test.mjs`).
- **Documentation**: Added root `CHANGELOG.md`, expanded `@pulsec/bundler` and `@pulsec/minifier` READMEs, and documented the `@pulsec/*` package ecosystem in `README.md`.

### Changed
- **Standard ESM Dynamic Import Semantics (`splitting: false`)**:
  - Replaced completion-flag lazy wrappers with Promise-cached wrappers (`__lazy_p_mK`) that deduplicate concurrent `Promise.all([import(), import()])` calls and memoize evaluation rejections per ECMA-262.
  - Added Tarjan SCC analysis (`compute_lazy_scc`) over lazy module subgraphs: cross-SCC (acyclic DAG) edges unconditionally `await __load_mDep()` so concurrent importers wait for shared async/TLA dependencies and propagate rejections, while intra-SCC cyclic edges use cycle-safe guards (`__lazy_started_mDep`) with pre-bound live-getter namespaces to prevent stack overflows and deadlocks.
  - Upgraded Module Namespace Objects to null-prototype sealed objects (`Object.seal(Object.defineProperties(Object.create(null), ...))`).
  - Explicitly reject external static `import` statements inside lazily loaded modules when `splitting: false` (requiring `splitting: true` to preserve lazy evaluation).
- **Conditional Exports Separation**: `resolver_resolve` now separates `import` (`import`/`module`/`default`/`node`/`browser`) and `require` (`require`/`node`/`default`) condition sets and `main`/`module` precedence for dual packages.
- **O(N) Monotonic Source Map Cursor**: Replaced repeated prefix scans in `bundler.c` with a monotonic O(N) line/UTF-16 column cursor.
- **Parallel Native Build & Faster CI**: Parallelized C/C++ object compilation and native `.node` linking in `scripts/build-compiler.mjs`, deduplicated CI/Formal workflows, enabled npm caching, and added `apt` timeouts and PAL/TLA+ cache optimizations.

### Fixed
- **Executable CLI Binaries**: Added executable permissions (`chmod +x`) to `packages/analyzer/bin/pulsec-analyze.mjs`, `packages/minifier/bin/pulsec-minify.mjs`, and `packages/bundler/bin/pulsec-bundle.mjs` so npm preserves all `bin` entries (`pulsec-analyze`, `pulsec-minify`, `pulsec-bundle`).
- **Workspace Package Releases**: Bumped `@pulsec/analyzer` (`0.2.2`), `@pulsec/minifier` (`0.1.1`), and `@pulsec/bundler` (`0.1.1`) with full OIDC Trusted Publisher automation in `scripts/publish-packages.mjs`.

## [0.4.5] - 2026-12-04

### Added
- **Initial Release of `@pulsec/bundler@0.1.0`** (`pulsec/bundler`): Native C11+SIMD JavaScript/TypeScript bundler with Tree Shaking, Scope Hoisting, Code Splitting, Inline Minification, Source Maps v3, `package.json` `exports`/`module`/`main` resolution, and HMR (`createBundler`, `createDevServer`, `createHmrRuntime`).
- **Initial Release of `@pulsec/minifier@0.1.0`** (`pulsec/minifier`): Native C11+SIMD JavaScript minifier with whitespace/comment stripping, syntax shortening, constant/dead-branch folding, scope-aware `define` replacement, scope-aware identifier mangling, and raw/gzip/Brotli size benchmarking.
- **Updated `@pulsec/vite@0.2.1` and `@pulsec/analyzer@0.2.1`**: Single `resolveEffectiveTsconfig` lookup per transform, TypeScript declaration subpath exports (`pulsec/analyzer`, `pulsec/minifier`, `pulsec/bundler`), and updated `"pulsec": "^0.4.5"` minimum dependency.
- **Formal Verification & Benchmarks**: Added TLA+ `BundlerTreeShaking`, `BundlerHmrProtocol`, `BundlerWorkerPool`, CBMC bundler/minifier proofs, C with PAL `minifier.c`/`bundler-internal.h` kernels, and Three.js r179 (708 ES modules, 3.85 MB) real-world benchmark.

### Changed
- **Compiler & `.d.ts` Performance**: Stack-buffered source map emission, ASCII line table fast-path, single-pass `tmt_dts_prescan_utf8`, `dts.c` keyword fast-path + SIMD line scan, and 64KB `dts-batch.c` thread threshold — leading every benchmark case (`>= 1.00x`) across both Ubuntu 24.04 and macOS-15.
- **Minifier Output Size**: Added `undefined -> void 0`, numeric normalization, consecutive declaration merging, bounded single-statement brace stripping, `else if (false)` removal, single-use `const x = expr; return x` inlining, and local compound assignment folding (matching esbuild/oxc-minify gzip & Brotli sizes).

### Fixed
- **Bundler P0/P1 Hardening**: Preserved side-effectful unused classes (`extends <expr>`, computed keys, `static` blocks/fields, decorators), checked all OOM paths in `run_tree_shaking()`, fixed Windows drive-letter absolute entry paths, fixed HMR ESM-to-CJS compilation and lexer-aware `import.meta.hot` rewriting, and added native TS lowering fallback.

## [0.4.4] - 2026-12-03

### Added
- Native C11+SIMD `@pulsec/analyzer` (`pulsec/analyzer`) import/export/dependency graph analyzer and `pulsec/dts` batch declaration emitter.
- Vite 8 / OXC compatibility and `tsconfig.json` semantic support in `@pulsec/vite`.
- C with PAL (unbounded F\*/Pulse) verification for core C kernels.

## [0.4.3] - 2026-12-02

### Added
- Native `isolatedDeclarations` `.d.ts` emitter (`emitDeclaration`, `emitDeclarations`, `bundleDeclarations`) and `@pulsec/dts` package.
- `@pulsec/node`, `@pulsec/vite`, and `@pulsec/vitest` companion packages.

## [0.4.2] - 2026-12-01

### Added
- Prebuilt native addons for 8 platforms (`darwin-arm64`, `darwin-x64`, `linux-arm64-gnu`, `linux-x64-gnu`, `linux-arm64-musl`, `linux-x64-musl`, `win32-arm64-msvc`, `win32-x64-msvc`) across Node.js 22, 24, and 26, plus ABI-independent Node-API fallback.
