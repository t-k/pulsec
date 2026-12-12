# @pulsec/check

TypeScript diagnostics for Node.js with project reuse and optional persistent caching. The JavaScript API and pulsec-check CLI use the TypeScript 5.9.3 or 6.x compiler API.

## Experimental native CLI

Build once with Go 1.26 or newer. The build downloads pinned Go modules and prints the executable path. Run the executable directly to avoid Node startup.

```sh
npm run build:native --workspace @pulsec/check
packages/check/build/pulsec-native check -p tsconfig.json --json
packages/check/build/pulsec-native check -p . --cache-dir ../pulsec-cache
packages/check/build/pulsec-native lint -p . --rule no-floating-promises
```

The native command analyzes a single tsconfig with emit disabled. Its fallback uses the parser and compiler from [TypeScript Go](https://github.com/microsoft/typescript-go/tree/89d5d5b2849a) under Apache-2.0. The local Go module path enables access to that revision's internal APIs. It is maintained by Pulsec. Compiler behavior can differ from the installed TypeScript package. Use the JavaScript CLI for watch mode, explicit file lists and the JavaScript API output schema.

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

This path accepts a bounded grammar of semicolon-terminated declarations in .ts modules. It supports primitive unions, intersections of disjoint record fields, exact record keys, homogeneous primitive arrays with index zero, single-argument functions with a return expression, generic identity functions and one-parameter aliases instantiated with primitive masks. Narrowing handles a typeof equality test in a conditional expression. Conditional aliases can distribute over unions with constant primitive branches. A separate literal-data grammar accepts comments, omitted final semicolons, nested literal records and arrays, matching primitive assertions on nested values, and top-level `as const`. Generated dictionaries can export a value union such as `export type Mode = (typeof Mode)[keyof typeof Mode]`. Directives and unsupported syntax fall back to the compiler. The parser limits input to 64 KiB per file and nesting to 64 levels.

Use strict, noEmit, skipLibCheck, types set to an empty list, ESNext modules, bundler resolution and a target of ES2020 or newer. Additional options can trigger fallback. A second path can report primitive assignment errors using the TypeScript Go parser. If a file is unsupported, Pulsec loads the project through the pinned compiler. An unsupported file encountered late can cost an extra pass over earlier files.

### Mixed projects

The compiler retains project loading, binding, module resolution, global diagnostics and declaration diagnostics. Pulsec can handle eligible closed modules independently and verify direct local re-exports against bound symbols. This includes named exports, type re-exports and star exports with disjoint names. Missing targets, ambiguous exports and affected module augmentations require compiler checking. The forwarding path also accepts selected ES2020 and ES2022 bundler build options. A compiler check of another file can still consult the exports of a skipped file.

Set `PULSEC_NATIVE_STATS=1` to print JSON counters on stderr during analysis. `Independent` counts files handled without a compiler semantic pass by the closed-module paths. `Forwarded` counts verified re-export modules. `Semantic` counts files explicitly submitted to TypeScript Go for semantic diagnostics. `TypedLint` counts files for which the linter acquired a checker. Counts describe actual work, so a syntax error can prevent a semantic pass entirely. Cache hits return saved output without running analysis or printing these counters.

Use `--reference` to disable the optimizations and `PULSEC_NATIVE_TRACE=1` to see the route on stderr. The infer route includes both the independent parser and the scalar path.

Use a trusted cache directory outside the source tree. Replays validate observed file contents, directory listings, path resolution and existence probes. Changes during a single invocation can yield inconsistent results. The native CLI returns 0 for success, 1 for errors or lint findings and 2 for invalid arguments. JSON locations use one-based lines and UTF-16 columns.

## CLI

```sh
node packages/check/bin/pulsec-check.mjs -p tsconfig.json
node packages/check/bin/pulsec-check.mjs --project . --cache-dir .check-cache --json
node packages/check/bin/pulsec-check.mjs -p tsconfig.json --watch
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
