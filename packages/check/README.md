# @pulsec/check

TypeScript diagnostics for Node.js with project reuse and optional persistent caching. The JavaScript API and `pulsec-check` CLI use the TypeScript 5.9.3 or 6.x compiler API, and the package includes a pure C11 + F\*/Pulse native runner (`pulsec-check-c`, zero Go dependencies) for cold project checking and type-aware linting.

## Install

```bash
npm install --save-dev @pulsec/check typescript
```

## Native CLI

Build once with a C11 compiler (`cc`/`clang`). The build compiles the standalone pure C11 executable (`packages/check/build/pulsec-check-c`) with zero Go dependencies and no Node.js startup overhead.

```sh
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

Across 15 pinned real-world TypeScript projects (1,909 files total), pure C11 Check v2 achieves `Unsupported: 0`, 100% byte-for-byte diagnostic parity against `tsgo`, `750/750` type-aware mutation parity, and beats standalone `tsgo` (`@typescript/native-preview`) on all 15 projects (fresh process, warm FS, no result cache, 7-round median):

| Project | Files | Pure C11 Check v2 | Standalone `tsgo` | Speedup |
| --- | ---: | ---: | ---: | ---: |
| `defu` | 3 | 6.99 ms | 80.66 ms | 11.54x |
| `ms` | 1 | 7.86 ms | 98.03 ms | 12.47x |
| `cookie` | 1 | 7.18 ms | 81.56 ms | 11.36x |
| `neverthrow` | 5 | 11.06 ms | 94.70 ms | 8.57x |
| `jose` | 47 | 26.35 ms | 271.23 ms | 10.29x |
| `immer` | 18 | 14.96 ms | 93.15 ms | 6.23x |
| `ts-pattern` | 20 | 14.38 ms | 160.30 ms | 11.14x |
| `preact` (`.tsx`) | 10 | 58.62 ms | 174.61 ms | 2.98x |
| `radashi` | 167 | 21.27 ms | 108.60 ms | 5.11x |
| `es-toolkit` | 410 | 33.97 ms | 133.19 ms | 3.92x |
| `valibot` | 577 | 126.68 ms | 330.07 ms | 2.61x |
| `zod` | 125 | 271.67 ms | 584.16 ms | 2.15x |
| `hono` | 157 | 76.52 ms | 109.35 ms | 1.43x |
| `trpc` (`@trpc/server`) | 63 | 25.22 ms | 112.78 ms | 4.47x |
| `kysely` | 305 | 253.12 ms | 299.63 ms | 1.18x |

To reproduce the `tsgo`, `Biome`, `oxlint --type-aware`, and `ESLint + typescript-eslint` comparisons on pinned repositories (also run in `.github/workflows/bench.yml`), use `node packages/check/bench/bench-ci.mjs --binary packages/check/build/pulsec-check-c --lint-binary packages/check/build/pulsec-check-c --tsgo <tsgo-bin> --competitors-dir <dir> --fixtures-dir <dir> --rounds 5`.

Set `PULSEC_NATIVE_STATS=1` to print JSON counters (`Reused`, `Independent`, `Unsupported`, `Diagnostics`) on stderr. Use a trusted `--cache-dir` outside the source tree. The native CLI returns 0 for success, 1 for errors or lint findings, and 2 for unsupported configs/files or invalid arguments. JSON locations use one-based lines and UTF-16 columns.

## CLI

```sh
npx pulsec-check -p tsconfig.json
npx pulsec-check --project . --cache-dir .check-cache --json
npx pulsec-check -p tsconfig.json --watch
```

With no project or files, the CLI checks tsconfig.json in the working directory. A project can be a config path or its directory. Explicit files are added to the configured root set. With only file paths, the defaults include strict checking, ESNext target, NodeNext resolution, JS support, preserved JSX and no automatic ambient type packages. Checking never emits JS, declarations or build info. It checks one program and consumes referenced projects through their declarations. Build referenced projects separately if needed.

JSON diagnostics have numeric TypeScript codes, categories and flattened messages. When present, paths are absolute, lines and columns are one-based and start offsets are zero-based UTF-16 positions in TypeScript's BOM-free view. The CLI exits with 0 on success, 1 on compiler errors or 2 on invocation or runtime failure. Watch polls every 300ms and prints changed diagnostic sets.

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
