# @pulsec/check

TypeScript diagnostics for Node.js with project reuse and optional persistent caching. The `pulsec-check` CLI automatically tries the pure C11 + F\*/Pulse native runner (`pulsec-check-c`, zero Go dependencies) first when built and eligible, then falls back to native TypeScript 7.x `tsc` (with `@pulsec/check`'s persistent incremental cache on top) when `typescript@7.x` is installed, or to the TypeScript 5.9.3–6.x JavaScript compiler API.

## Install

```bash
npm install --save-dev @pulsec/check typescript
```

## Native CLI

Prebuilt `pulsec-check-c` binaries (standalone pure C11 + F\*/Pulse executables with zero Go dependencies and no Node.js startup overhead) are bundled in the `@pulsec/<platform>` platform packages (`@pulsec/darwin-arm64`, `@pulsec/darwin-x64`, `@pulsec/linux-arm64-gnu`, `@pulsec/linux-x64-gnu`, `@pulsec/linux-arm64-musl`, `@pulsec/linux-x64-musl`). When the matching platform package is installed, `@pulsec/check` and `@pulsec/lint` discover and use it automatically (including under `--ignore-scripts`). You can also override the binary path with `PULSEC_CHECK_C_BIN`.

When a prebuilt binary is unavailable (for example on Windows or custom platforms), build locally once with a C11 compiler (`cc`/`clang`):

```sh
# From an external project where @pulsec/check is installed:
node node_modules/@pulsec/check/c-native/build.mjs

# Inside the Pulsec monorepo:
npm run build:native --workspace @pulsec/check
packages/check/build/pulsec-check-c check -p tsconfig.json --json
packages/check/build/pulsec-check-c check -p . --cache-dir ../pulsec-cache
packages/check/build/pulsec-check-c lint -p . --rule no-floating-promises
```

The native command analyzes a single tsconfig with emit disabled. Unsupported syntax or unverified type constructs decline safely with exit code 2 rather than silently widening to `any`. Use the JavaScript CLI for watch mode, explicit file lists and the JavaScript API output schema.

### Verified type operations

The F\*/Pulse models in `proof/fstar/` (`PulsecTypeSets.fst`, `PulsecTypeFlow.fst`, `PulsecTypeIR.fst`, `PulsecTypeOps.fst`, `PulsecStmtCheck.fst`, `PulsecV2Snapshot.fst`) formally verify 64-bit type-set operations, branch-reachability flow joins, type IR encoding, type operations, statement checking, and stdlib snapshot layout validation, extracted to C11 via KaRaMeL. The C-with-PAL boundaries in `native/check/` (`type-flow.{c,h}`, `type-ir.{c,h}`, `type-ops.{c,h}`, `stmt-check.{c,h}`, `v2-snapshot.{c,h}`) enforce buffer capacity guards and non-aliasing before invoking the extracted Pulse loops. Run `scripts/verify-check-core.sh` at the repository root to verify the F\*/Pulse modules, reproduce the KaRaMeL-generated C, check the C-with-PAL contracts, run the model-checking harnesses, and execute the PICT test tables under ASan+UBSan. `pulsec-check-c` statically links this verified C11 kernel directly.

### Independent type inference

Under strict checking, Pulsec can parse and check a closed module directly. The following example exercises object and array inference, a generic alias, an intersection, a conditional type and narrowing.

```ts
type Box<T> = { value: T };
type Kind<T> = T extends string ? number : boolean;
export const box: Box<number> = { value: 1 };
export const items = [box.value, 2];
export const pair: { left: number } & { right: boolean } = { left: items[0], right: true };
export function value(x: string | number) { return typeof x === "string" ? 0 : x; }
export function id<T>(x: T): T { return x; }
export const n: Kind<string> = id(value(pair.left));
```

This path accepts a bounded grammar of semicolon-terminated declarations in .ts modules. It supports primitive unions, intersections of disjoint record fields, exact record keys and homogeneous arrays with nonnegative literal indices. Function declarations use a single return expression. Arrow functions use expression bodies. Both support multiple typed parameters and inferred return types. Narrowing handles a `typeof` equality test in a conditional expression.

Generic aliases and functions support multiple parameters, nested records and arrays, and primitive union constraints. Calls can supply explicit type arguments or infer them from argument shapes. Inference falls back when multiple candidates compete for one variable. Conditional aliases can distribute over primitive unions, nest tests, keep the input constituent or discard it with `never`. Array element extraction supports the form `T extends (infer U)[] ? U : T`.

### Type operators and overloads

Pulsec can check the following declarations together in a strict module.

```ts
export type Flatten<T> = T extends (infer U)[] ? Flatten<U> : T;
export type Fields<T> = { [K in keyof T]: boolean };
export type Read<T, K extends keyof T> = T[K];
export type Row = { id: number, label: string };
export const flags: Fields<Row> = { id: true, label: false };
export const column: keyof Row = 'label';
export const pair: [Flatten<number[][]>, Read<Row, 'label'>] = [1, 'one'];
export function value(x: number): number;
export function value(x: string): string;
export function value(x: number | string) { return x; }
export const label: string = value(pair[1]);
export function get<T, K extends keyof T>(obj: T, key: K): T[K] { return obj[key]; }
export const visible: boolean = get(flags, 'label');
```

Recursive array extraction peels up to 64 array layers. Mapped types can copy record fields or assign a fixed primitive type to each key. Finite string key sets can also map each key to itself. The checker handles `keyof typeof` on supported records, literal field access, `T[keyof T]` with primitive field types, and tuple access by position or `number`. The generic getter above accepts inferred or explicit keys and works across named imports. Tuple literals require a tuple context. Optional and rest elements, arbitrary recursive aliases and key remapping use the compiler.

Overloads require adjacent exported declarations, equal arity and a compatible implementation. Supported signatures use primitive parameters and returns. Direct string literal parameters take priority over general signatures. Calls with ambiguous widened arguments or unsupported signatures use the compiler. The implementation signature stays private to the overload set.

### Local imports

For local named imports, the native checker uses the compiler's resolved file and the signature of a previously verified module. For example, these three files can be checked without requesting per-file semantic diagnostics.

`types.ts`

```ts
export type Box<T> = { value: T };
export type ElementOf<T> = T extends (infer U)[] ? U : T;
```

`lib.ts`

```ts
import type { Box } from './types.js';
export function pack<T>(value: T): Box<T>[] { return [{ value: value }]; }
```

`app.ts`

```ts
import type { Box, ElementOf } from './types';
import { pack as make } from './lib';
export const item: ElementOf<Box<number>[]> = make<number>(1)[0];
```

Cycles, unsupported declarations and unresolved names go through the compiler. An explicit re-export can follow one intermediate named alias. Star exports require direct declarations.

A separate literal-data grammar accepts comments, omitted final semicolons, nested literal records and arrays, matching primitive assertions on nested values, and top-level `as const`. Generated dictionaries can export a value union such as `export type Mode = (typeof Mode)[keyof typeof Mode]`. Directives and unsupported syntax fall back to the compiler. The parser limits input to 64 KiB per file and nesting to 64 levels.

### Benchmarks & Real-World Coverage

`pulsec-check-c check` requires `"strict": true` in `tsconfig.json` (projects without `strict: true` or using unsupported compiler options decline safely with exit code 2; use the JavaScript `pulsec-check` CLI for non-strict projects, while `pulsec-check-c lint` runs on its own lint path).

Options that only repeat a value already in effect are accepted: `true` for the members of `strict`, `false` for `noStrictGenericChecks` and `noPropertyAccessFromIndexSignature`, and `allowSyntheticDefaultImports: true` with `esModuleInterop`, `moduleResolution: "bundler"` or an `ESNext`, `Preserve`, `Node16` or `NodeNext` module. Turning off a member of `strict` declines, except for `strictPropertyInitialization` and `useUnknownInCatchVariables`, which are supported. A package without its own type declarations is resolved through `node_modules/@types`, and its JavaScript is never read for types.

`moduleDetection: "force"` is supported and makes every file except declaration files a module. With `allowImportingTsExtensions: true` together with `noEmit` or `emitDeclarationOnly`, relative `NodeNext` imports may end in `.ts`, `.mts` or `.cts`, and in `.tsx` when `jsx` is set. An unsupported option declines the project before any source file is read.

Across 19 pinned real-world TypeScript projects, pure C11 Check v2 achieves `Unsupported: 0` with 100% diagnostic parity and beats `tsc 6.0.3` on all 19 projects (fresh process, warm FS, no result cache, 5-round median on GitHub Actions `ubuntu-24.04` x64):

| Project | Pure C11 Check v2 (ms) | `tsc 6.0.3` (ms) | Speedup |
| --- | ---: | ---: | ---: |
| `mitt` | **4.5** | 354.6 | **79.42x** |
| `ufo` | **8.0** | 469.4 | **58.50x** |
| `ts-pattern` | **15.8** | 1058.5 | **67.15x** |
| `jose` | **24.1** | 1333.1 | **55.37x** |
| `es-toolkit` | **34.1** | 1153.4 | **33.78x** |
| `zod` | **333.6** | 3655.3 | **10.96x** |
| `neverthrow` | **9.2** | 544.8 | **59.29x** |
| `kysely` | **370.8** | 2372.6 | **6.40x** |
| `immer` | **12.8** | 675.5 | **52.72x** |
| `radashi` | **22.0** | 901.8 | **40.99x** |
| `defu` | **4.7** | 399.4 | **85.10x** |
| `ms` | **6.5** | 483.7 | **73.89x** |
| `cookie` | **4.9** | 230.2 | **46.70x** |
| `preact` (`.tsx`) | **54.2** | 775.6 | **14.31x** |
| `valibot` | **137.6** | 2683.0 | **19.50x** |
| `hono` | **98.3** | 809.6 | **8.23x** |
| `trpc` (`@trpc/server`) | **29.2** | 1045.1 | **35.81x** |
| `superjson` | **9.7** | 636.9 | **65.53x** |
| `zustand` | **7.9** | 471.9 | **59.82x** |

On type-aware lint (`no-debugger` + `no-floating-promises`), `pulsec-check-c lint` sweeps `Biome 2.6.11` 19/19 (`1.24x–20.61x`), `oxlint 1.98.0 --type-aware` (`oxlint-tsgolint@7.1.2000`) 19/19 (`1.64x–43.61x`), and `ESLint 10.17.0 + typescript-eslint 8.76.0` 4/4 (`43.76x–399.40x`) on `ubuntu-24.04`.

To reproduce the `tsc`, `Biome`, `oxlint --type-aware`, and `ESLint + typescript-eslint` comparisons on pinned repositories (also run in `.github/workflows/bench.yml`), use `node packages/check/bench/bench-ci.mjs --binary packages/check/build/pulsec-check-c --lint-binary packages/check/build/pulsec-check-c --tsc <tsc-bin> --competitors-dir <dir> --fixtures-dir <dir> --rounds 5`.

Set `PULSEC_NATIVE_STATS=1` to print JSON counters (`Reused`, `Independent`, `Unsupported`, `Diagnostics`) on stderr. Set `PULSEC_SINGLE_THREAD` to any value to use one worker at a time. The v2 checker reads and parses files on worker threads. For larger projects (at least 4 modules and 120,000 syntax nodes), one process resolves the exported types of every imported module. Up to 8 forked processes then check the remaining function bodies, class bodies, annotated `const` initializers, and type-aware lint rules, along with modules that nothing imports. Bodies that determine an exported type, such as functions without a return annotation, stay in the first step. The output does not depend on the number of workers. `PULSEC_V2_TYPE_STATS=1` prints how many modules were deferred and into how many batches. Use a trusted `--cache-dir` outside the source tree. The native CLI returns 0 for success, 1 for errors or lint findings, and 2 for unsupported configs/files or invalid arguments. JSON locations use one-based lines and UTF-16 columns.

## CLI

```sh
npx pulsec-check -p tsconfig.json
npx pulsec-check --project . --cache-dir .check-cache --json
npx pulsec-check -p tsconfig.json --watch
npx pulsec-check -p tsconfig.json --stats
```

With no project or files, the CLI checks tsconfig.json in the working directory. A project can be a config path or its directory. Explicit files are added to the configured root set. With only file paths, the defaults include strict checking, ESNext target, NodeNext resolution, JS support, preserved JSX and no automatic ambient type packages. Checking never emits JS, declarations or build info. It checks one program and consumes referenced projects through their declarations. Build referenced projects separately if needed.

JSON diagnostics have numeric TypeScript codes, categories and flattened messages. When present, paths are absolute, lines and columns are one-based and start offsets are zero-based UTF-16 positions in TypeScript's BOM-free view. The CLI exits with 0 on success, 1 on compiler errors or 2 on invocation or runtime failure. Watch polls every 300ms and prints changed diagnostic sets.

For single-project invocations without `--watch` or positional files, `pulsec-check` tries `pulsec-check-c` first when present (local build or `@pulsec/<platform>` prebuilt binary) and cleanly falls through on exit code 2. When the project has `typescript@7.x` installed, uses a TypeScript 7.x alias (`typescript-native` or `typescript-7`), or sets `PULSEC_TS_PATH` to a TypeScript 7.x package or directory (with a `tsc` binary and without in-memory overlays or `getProgram()`), uncached checks delegate to native `tsc --noEmit --pretty false` while preserving `--cache-dir` / `cacheDir` incremental replay so warm runs avoid spawning `tsc`.

Pass `--stats` to see on stderr which backend ran, how long the check took and, after a fallback, why the native checker declined. Diagnostics on stdout and the exit code stay the same.

```text
pulsec-check: backend: tsc 6.0.3 (JavaScript API), elapsed: 412.7 ms
pulsec-check: native declined: /app/src/view.tsx:1:21 unsupported jsx
```

`--verbose` adds the path of the binary or compiler, every reported decline reason and the native counters. With `--watch`, the lines appear whenever the diagnostics change. `-V` or `--version` prints the package name and version.

## API

```ts
import { checkFiles, checkText, createProject } from '@pulsec/check'

const project = createProject({ tsconfig: 'tsconfig.json', cacheDir: '.check-cache' })
const diagnostics = project.check()
const program = project.getProgram()
const checker = program.getTypeChecker()
const stats = project.stats
const inMemory = checkText('const x: number = "bad"', { fileName: 'input.ts' })
const oneShot = checkFiles(['src/index.ts'])
```

Use the returned Program as read-only. An in-memory overlay is confined to that call. A one-shot check without caching skips snapshot recording. Repeated project checks track file contents, absent module candidates, directory listings and resolution queries. A change causes the program to be rebuilt, with unchanged syntax trees reused when compatible. Unchanged results can be replayed in a fresh process without loading the TypeScript compiler. The first call to getProgram after disk replay materializes a program.

Use a trusted local directory outside your source inputs for cacheDir. Cache records contain diagnostics, paths and fingerprints. They assume stable files during a call and a consistent TypeScript installation. Remove that directory to discard cached data. Changes to the TypeScript version, root files, project, or working directory select separate entries.

To share type information with lint rules, use the lint package's createProject and call check(files) and lint(files) with the same paths. See the [benchmark protocol](bench/README.md) and [replay model](../../verification/lean/README.md) in the repository.
