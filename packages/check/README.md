# @pulsec/check

TypeScript diagnostics for Node.js with project reuse and optional persistent caching. The JavaScript API and `pulsec-check` CLI use the TypeScript 5.9.3 or 6.x compiler API, and the package includes an optional native Go + F\*/Pulse C11 runner (`pulsec-native`) for cold project checking and type-aware linting.

## Install

```bash
npm install --save-dev @pulsec/check typescript
```

## Native CLI

Build once with Go 1.26 or newer. The build downloads pinned Go modules and prints the executable path. Run the executable directly to avoid Node startup.

The build stages the pinned compiler sources in a temporary directory and compiles two Pulsec adapters against its private APIs. The module cache stays unmodified by the adapters. Run `node build.mjs --test` from `packages/check/native` to test this build. Plain `go test .` tests the build without adapters. Both builds use separate cache keys.

To run both suites concurrently on a Unix test host, use the following commands from `packages/check/native` in an isolated workspace with the Go dependencies available. The two binaries use separate test directories. Wait for both to finish before measuring performance.

```sh
set -eu
node build.mjs --test-binary
CGO_ENABLED=0 go test -mod=readonly -c -o ../build/plain.test .
printf '%s\n' plain plan | xargs -P2 -n1 sh -ec '../build/"$1".test -test.v' _
```

In a 5-CPU, 4-GiB Linux arm64 VM, running the same two binaries concurrently reduced wall time from 86.32s to 54.62s. Both suites produced identical per-test outcomes across the two runs.

```sh
npm run build:native --workspace @pulsec/check
packages/check/build/pulsec-native check -p tsconfig.json --json
packages/check/build/pulsec-native check -p . --cache-dir ../pulsec-cache
packages/check/build/pulsec-native lint -p . --rule no-floating-promises
```

The native command analyzes a single tsconfig with emit disabled. It uses the parser, binder and compiler services from [TypeScript Go](https://github.com/microsoft/typescript-go/tree/89d5d5b2849a) under Apache-2.0. The local Go module path enables access to that revision's internal APIs. Pulsec maintains the adapters. Compiler behavior can differ from the installed TypeScript package. Use the JavaScript CLI for watch mode, explicit file lists and the JavaScript API output schema.

### Verified type operations

The F\*/Pulse models in `proof/fstar/` (`PulsecTypeSets.fst`, `PulsecTypeFlow.fst`, `PulsecTypeIR.fst`, `PulsecTypeOps.fst`, `PulsecStmtCheck.fst`) formally verify 64-bit type-set operations, branch-reachability flow joins, type IR encoding, type operations, and statement checking, extracted to C11 via KaRaMeL. The C-with-PAL boundaries in `native/check/` (`type-flow.{c,h}`, `type-ir.{c,h}`, `type-ops.{c,h}`, `stmt-check.{c,h}`) enforce buffer capacity guards and non-aliasing before invoking the extracted Pulse loops. Run `scripts/verify-check-core.sh` at the repository root to verify the F\*/Pulse modules, reproduce the KaRaMeL-generated C and synced `packages/check/native/csrc/` copies, check the C-with-PAL contracts, run the model-checking harnesses, and execute the PICT test tables under ASan+UBSan. The native CLI statically links this verified C11 kernel via CGO (`packages/check/native/check_core_cgo.go`).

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

Use strict, noEmit, skipLibCheck, types set to an empty list, ESNext modules, bundler resolution and a target of ES2020 or newer. Additional options can trigger fallback. A second path can report primitive assignment errors using the TypeScript Go parser. If a file is unsupported, Pulsec loads the project through the pinned compiler. An unsupported file encountered late can cost an extra pass over earlier files.

### Mixed projects

The compiler retains project loading, binding, module resolution, global diagnostics and declaration diagnostics. Pulsec can handle eligible closed modules independently and verify direct local re-exports against bound symbols. This includes named exports, type re-exports, a leading namespace import re-exported by name, and star exports with disjoint names. Pulsec also recognizes string literal unions built from private literal sets and the open string pattern `string & {}`. Missing targets, ambiguous exports and affected module augmentations require compiler checking. The forwarding path also accepts selected ES2020 and ES2022 bundler build options. A compiler check of another file can still consult the exports of a skipped file.

Set `PULSEC_NATIVE_STATS=1` to print JSON counters on stderr during analysis. `Independent` counts files handled without a compiler semantic pass by the closed-module paths. `Forwarded` counts verified re-export modules. `Semantic` counts files explicitly submitted to TypeScript Go for semantic diagnostics. `Reused` counts unchanged files whose prior results were retained after a project edit. `TypedLint` counts files for which the linter acquired a checker. The native checker splits `Semantic` into two mutually exclusive counts. `Shared` counts files where Pulsec walks declarations and calls TypeScript Go for type operations and unsupported subtrees. `FullFallback` counts files submitted to the original whole-file diagnostic routine. Both routes depend on TypeScript Go.

`LocalInitializers` counts individual string, number and boolean initializers checked directly in shared files. A later use can still request the inferred type from the compiler. This count measures declarations and is separate from all file counts. Pulsec also verifies selected shorthand object exports and conditional aliases using direct local imports, declining cycles through the importing file, unresolved dependencies and constrained generic signatures.

Pulsec checks documentation links on supported functions and applies `@ts-ignore` and `@ts-expect-error` to combined binding and semantic diagnostics. Unused expectations produce TS2578. Set `PULSEC_NATIVE_SHARED=1` to list files using the shared checker. Set `PULSEC_NATIVE_FALLBACK=1` to trace whole-file delegation on stderr in the adapter build. Use `--reference` to run the original compiler diagnostics. Counts describe actual work, so a syntax error can prevent a semantic pass entirely. Cache hits return saved output without running analysis or printing these counters.

`Ambient` and `Augmentations` are subsets of `Independent`. The former counts embedded declaration files whose signatures can be resolved within a closed global scope. A project script or global augmentation disables this path. The latter counts modules that extend the same empty interface with disjoint property sets or identical bases. The imported declarations themselves are checked separately. An unresolved signature or conflict falls back to the shared checker.

For modules consisting of named imports and generic type aliases, Pulsec can resolve direct dependencies and check type arguments against array, key, boolean, number and object constraints. Conditional branches keep separate scopes for inferred variables and narrowed keys. The checker tracks common facts across returning branches, including selected recursive tuple operations. Unresolved signatures, eager dependency cycles and unsupported constraints go through the compiler. These checks apply to the declarations themselves. Consumers can still instantiate a type through TypeScript Go.

Pulsec checks selected overloaded type guards that dispatch on tuple length and return a predicate or a boolean. It checks overloaded method declarations in separate type parameter scopes, including named tuple rest arguments and recursive return types. It validates computed symbol members, literal union defaults and string-constrained template types. It can resolve string and symbol keys exported through type-only namespace imports and infer literal unions from constrained interface parameters. It tracks interface constraints through conditional branches and constrained `infer` bindings, and follows key sets through `Extract` and `Exclude`. It checks that the indexed object contains every possible key and follows tuple values through mapped records. Mutually recursive aliases can defer a reference through a generic conditional branch. Eager cycles still require compiler diagnostics.

Within a self-contained group of type declarations, Pulsec checks forward references and tracks array constraints across recursive tuple operations. It can also check selected function predicates, key sets derived from conditional types, and property access through constrained intersections.

For generic identity functions, Pulsec resolves the imported type alias, compares each argument against its declared constraint and checks defaults. It can infer the return type from a directly returned parameter and check conditional arguments that replace a void branch with a member of the required union.

For a generic subclass that forwards an options object, Pulsec can resolve the base through named re-exports, validate defaults and compare the public signatures of constructed objects against the target interface. This covers selected nested constructors and nullish coalescing. Implementation bodies are still checked in their own modules. Declaration modules can pair interfaces and tuple aliases with literal constants, regular expressions checked by the scanner for the configured target, and zero-argument DOM constructors. Conflicting ambient declarations disable the relevant constructor check.

For entry points that combine direct imports and re-exports with constant metadata or a default object, Pulsec checks the exported names and verifies each object value against its imported binding. This also covers selected NodeNext ESM modules with explicit .js paths and type-only exports from .d.ts files. Ambiguous imports, const enums and unsupported module formats stay on the semantic path.

In embedded library declarations, Pulsec resolves mapped key constraints, infers callback and constructor parameters, and compares inherited overloads across merged interfaces. It compares members inherited from multiple bases, resolves indexed event types and template literal aliases, checks selected type predicates and literal keys, and narrows generic constraints inside conditional types. In project sources it resolves local function signatures before checking calls, optional object properties, string and array operations, callbacks and selected for-of loops. It checks string-array dictionaries and boolean callbacks with early returns. It can also verify selected arrow functions that access dynamic properties through imported string or symbol keys, and derived error constructors that convert an input to a string on every branch. The table below counts 50 embedded declarations among the 59 independent files in jose.

For typed lint, Pulsec can parse up to four external TypeScript root modules of at most 128 KiB each before loading dependencies. If there are no expression statements or enabled debugger statements anywhere in the roots, `SyntaxOnly` records the number of roots checked this way. This follows the existing lint scope of tsconfig root files. A parse error or a potential rule match requires the normal program.

The standalone CLI uses a 768 MiB soft Go memory limit by default. It delays early garbage collection with a GC percentage of 10000 for this short-lived workload. Set `GOGC` to choose the growth target or `GOMEMLIMIT` to supply a custom memory budget. A custom budget without an explicit growth target retains the previous GC percentage of 500.

For projects with at least 128 root files and at least four available Go processors, the native check command uses six checkers. Reference runs, explicit checker counts and custom `GOMEMLIMIT` settings retain the compiler's configured pool. In 21 alternating runs per binary on Hono in a Linux arm64 VM with `GOMAXPROCS=4`, moving from four to six checkers reduced median cold check time from 155.48 ms to 132.86 ms. Median peak RSS rose from 325.82 MiB to 332.70 MiB and median CPU time rose from 396.12 ms to 404.29 ms. Workloads with different dependency graphs may see different trade-offs.

To isolate the text scan used by the independent checker, run `go test -run TestModuleText -bench BenchmarkModuleText -count 3` from `packages/check/native`. This compares fixed substring searches with the previous rune scan on the same multilingual input. Use the project benchmarks below to measure the effect on total runtime.

### Checking edits

Pass the same `--cache-dir` and command arguments on successive native runs. Use a directory outside the source tree. After a change, Pulsec rebuilds the program and compares file contents, resolved dependencies and filesystem observations with the last clean check. It rechecks changed modules and their transitive importers. Changes to global declarations, affected augmentations, the file set or resolution can require a full check. Project references disable selective reuse. TypeScript Go still loads and binds the program, and a checked importer can request types from a reused file.

To reproduce the edit benchmark, put the Linux arm64 native executable named `pulsec-native` alongside checkouts of [Hono](https://github.com/honojs/hono/tree/f6e5ce1473781ffa1fa245c78c4767a78988515c), [ts-pattern](https://github.com/gvergnaud/ts-pattern/tree/05e20b6698228090ed3d86039db75a81eca2a673) and [jose](https://github.com/panva/jose/tree/58bb92ae61193d83eb6cb7dc4a538b435d9eb822) in directories named `hono`, `ts-pattern` and `jose`. Provide `@types/node@24.13.6` and `undici-types@7.18.2` in Hono's node_modules. Optionally add the previous binary as `baseline`. Run `node /path/to/packages/check/bench/affected.mjs` from that directory. The first check asserts zero reuse and reconciles the file counts against the reference. All five check scenarios require zero whole-file delegations. The script edits temporary copies, compares every diagnostic and exit status with a fresh reference run, and prints work counts and elapsed milliseconds. The pinned projects currently have the following cold check counts. The benchmark also rejects increases in the aggregate `Semantic` column. Zero whole-file delegations on these checkouts does not imply that other projects will follow the same paths.

| Project | `Shared` | `FullFallback` | `check` vs `tsgo` | `lint` vs `tsgo` | `lint` vs `Biome 2.6.11` | `lint` vs `oxlint --type-aware` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ts-pattern` | 0 | 0 | 2.07x | 1.34x | 4.04x | 5.82x |
| `jose` | 0 | 0 | 3.79x | 3.38x | 11.84x | 17.87x |
| `hono` (`tsconfig.build.json`) | 1 | 0 | 1.04x | 1.42x | 1.64x | 2.92x |
| `es-toolkit` | 0 | 0 | 1.91x | 1.27x | 5.34x | 2.06x |
| `valibot` | 0 | 0 | 2.23x | 1.48x | 3.02x | 4.00x |
| `zod` | 0 | 0 | 1.02x | 1.23x | 1.51x | 1.62x |
| `neverthrow` | 0 | 0 | 1.07x | 1.35x | 3.81x | 5.54x |
| `preact` (`.tsx`) | 0 | 0 | 2.76x | 2.52x | 4.30x | 5.87x |
| `kysely` | 0 | 0 | 1.17x | 1.35x | 3.57x | 3.97x |
| `immer` | 0 | 0 | 1.47x | 1.37x | 3.66x | 5.96x |
| `trpc` (`@trpc/server`) | 0 | 0 | 1.92x | 1.22x | 2.72x | 1.68x |
| `radashi` | 0 | 0 | 1.72x | 1.31x | 3.21x | 3.93x |

To reproduce the `tsgo`, `Biome`, `oxlint --type-aware`, and `ESLint + typescript-eslint` comparisons on pinned repositories (also run in `.github/workflows/bench.yml`), use `node packages/check/bench/bench-ci.mjs --competitors-dir <dir> --fixtures-dir <dir> --rounds 5`.

For a correctness run on an 8-CPU, 6-GiB Linux arm64 VM, set `GOMAXPROCS=4` and run the two test binaries and `affected.mjs` concurrently in separate temporary directories. This reduced verification time from about 120 seconds to 72 seconds. Run timing comparisons separately.

The benchmark also runs 338 error injections in real projects and compares them with fresh reference diagnostics. For alternating uncached timings, run `node /path/to/packages/check/bench/modules.mjs baseline pulsec-native 9 hono/tsconfig.build.json ts-pattern/tsconfig.json jose/tsconfig.json` with both binaries present. Each sample runs in a new process.

The shared edit removes an export. The fix restores previously checked content.

Use `--reference` to disable the optimizations and `PULSEC_NATIVE_TRACE=1` to see the route on stderr. The infer route includes both the independent parser and the scalar path.

Use a trusted cache directory outside the source tree. Replays validate observed file contents, directory listings, path resolution and existence probes. Changes during a single invocation can yield inconsistent results. The native CLI returns 0 for success, 1 for errors or lint findings and 2 for invalid arguments. JSON locations use one-based lines and UTF-16 columns.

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
