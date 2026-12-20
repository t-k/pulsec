# Experimental C checker

Build from this directory with `node build.mjs`. The output is `../build/pulsec-check-c`. Set `CC` to select a C11 compiler and `PULSEC_C_OUT` to override the executable path. Node drives the build and tests. The executable itself needs POSIX filesystem APIs and pthreads. It links the checked-in compiler parser, dependency analyzer, and the C and F*-extracted checker sources directly. It has no Go fallback.

```sh
../build/pulsec-check-c check -p path/to/tsconfig.json --json
PULSEC_NATIVE_STATS=1 ../build/pulsec-check-c lint -p path/to/project --rule no-floating-promises --json
```

An exit code of 2 means that the invocation failed or some checking was incomplete. Partial diagnostics can still appear on stdout. Never accept an empty array without checking the exit code. A completed invocation returns 1 for diagnostics and 0 otherwise. Stats are emitted as one JSON object on stderr. Independent counts files processed without a known unsupported condition for the selected operation. Unsupported counts incomplete files and Diagnostics counts emitted reports. Lint counts project roots only. The C executable does not implement reference execution or cache replay.

## Scope

Project loading handles JSONC, basic inheritance, explicit files, directory and common recursive globs, relative imports, exact path mappings and simple package type entries. Parsing uses the compiler's syntax recognizer plus an arena-owned tree of grouped tokens with interned spelling and UTF-16 locations. The worker pool reads root sources and discovers dependency edges in module-local arenas. After joining, the loader resolves edges and adds dependencies in source order. The parsing phase publishes immutable token trees and export indexes. The checking phase lowers supported declarations, expressions and statement checks into scratch storage with a shared immutable builtin prefix. Results are collected in file and source order after joining.

This is an incomplete frontend. Its independent count is not a soundness proof. The verified core checks the supplied IR. The new C parser adapter and lowering have not been formally verified. Semantic coverage includes primitive assignments, some structural records, tuples, unions, arrays, function calls, constrained generic identity, primitive and property guards, finite string transforms, numeric templates, simple overload sets, selected library operations and direct named imports. Lint inspects debugger statements and discarded promises including some thenables, collections and rejection handlers. Unsupported detection is conservative in many cases and may still miss errors. In particular, do not use this executable as a production gate for arbitrary TypeScript.

The engine includes private helpers for library calls in `builtins.h`, numeric and finite string templates in `templates.h`, branch and signature checks in `flow.h`, and typed lint in `lint.h` and `members.h`. Typed lint resolves selected fields lazily, retaining the module and type environment of their declarations. The project loader indexes canonical paths and queues imported modules once for re-export expansion. Typed lint visits expressions embedded in TSX attributes, elements and fragments. It retains declaration context for selected inherited methods, getters and callback parameters, including Web API promise results. The debugger-only rule skips dependency edges. Check follows imports and re-exports.

Check uses `type_eval.h` for declaration instantiation. It lowers explicit arguments in the caller and binds parameters in the declaring module. Constraints may refer to other slots, while defaults see only earlier bindings. A per-file hash table uses the declaring module, declaration token and ordered argument IDs. A hit with all arguments supplied skips binding and body evaluation. Computing the key still requires lowering the arguments. Active entries can acquire a placeholder under a record, array or function. Indexed access and utility projections reject cycles that cross the projection boundary. The checker caches indexed and mapped results by operand IDs within each file. Long string literal unions are balanced to reduce recursion depth. Type annotation depth remains bounded at 64 and each file has a 32,768-visit budget.

The evaluator handles structural interfaces with compatible field refinements, transparent aliases, method-only generic classes with implicit constructors, generic signatures and selected conditional and utility types. Function calls support direct and array inference, explicit arguments, simple expression callbacks and overloads distinguishable by arity. Value parameter lists remain limited to 32 entries. The checker indexes top-level function signatures before checking bodies and resolves annotated signatures on demand. It checks input and output positions for selected variance annotations and preserves simple literal arguments for const parameters. Open mapped utilities are evaluated again after substitution. Unsupported cases include general conditional inference, arbitrary key remapping, conflicting inherited fields and overloads that require ranking generic candidates.

Check supports a bounded subset of conditional and mapped aliases in `generics.h`. Array inference and tuple head/rest inference allow recursive calls on a smaller argument. Homomorphic record mappings preserve optionality and can change readonly flags. Named imports can carry these aliases and explicitly typed instance methods across module boundaries. Two-parameter aliases support nested array inference, distribution and writable projections of common keys in closed records. Direct named re-exports must resolve to top-level declarations. The unused binding checks cover simple local declarations, parameters and named import groups. Generic parameters and overloads with unused checking remain incomplete. Primitive PromiseLike payloads support one-way assignment from Promise and recursive await. Overloads can omit optional trailing implementation parameters. Constructor parameters, general conditional branches and recursive merges of arbitrary object types remain incomplete.

For open record types, `bounded.h` checks a restricted declaration grammar without instantiating it. It checks both conditional branches, shared mapped keys, tuple head and tail scope, and the bounds on recursive arguments. Concrete applications of these declaration-only aliases remain incomplete. Contextual callbacks support dependent indexed access, guarded calls and variadic reduction with a dynamic seed. Check also handles direct unary predicates on two-member primitive unions and selected typed parameter defaults.

Typed lint tracks contextual stream controllers, selected DOM collections, async iteration, symbol-based disposal with an explicit ESNext.Disposable library, and per-slot results of Promise.all. It can also infer a batch from one indexed assignment in a loop immediately between an empty array declaration and its only consumption by Promise.all. A discarded call through an ambiguous overload remains incomplete even if the implementation has a known return type.

Remaining work includes a full positioned AST, complete automatic semicolon insertion, class and JSX semantics, general generic instantiation, conditional and mapped types, complete control flow, ambient library definitions, project references, package exports, compiler option semantics and full diagnostic parity. Current bounds include 1 MiB per parsed source, 32,768 type entries, 32,768 element and property slots each, and a traversal budget of 131,072 visits per module. The IR resides in the scratch arena and passes live counts to the extracted core. The legacy Go runner remains the reference.

## Verification

For a fresh worktree, seed the local PAL proof cache from a trusted checkout of the same project. Run these commands at the worktree root after the source verification job finishes. Copy only the success stamps. The verifier recomputes each digest from the toolchain, verification flags, kernel selection, preprocessed input, raw source and local headers. A changed contract triggers a fresh proof. Use `--no-cache` for an independent run.

```sh
main_root="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"
mkdir -p build/pal-proof
if [ "$main_root" != "$PWD" ] && [ -d "$main_root/build/pal-proof" ]; then
  find "$main_root/build/pal-proof" -maxdepth 1 -name '*.ok' -type f -exec cp -n {} build/pal-proof/ \;
fi
sh scripts/verify-pal.sh --shard c-native-v2
```

Run the checker tests from `packages/check/c-native`.

```sh
node build.mjs
node build.mjs --unit && build/core-test
node test/run.mjs ../build/pulsec-check-c
PULSEC_C_OUT=build/core-san node build.mjs --unit --sanitize && build/core-san
PULSEC_C_OUT=build/check-san node build.mjs --sanitize && node test/run.mjs build/check-san
(cd test && pict cli.pict /e:cli.seed.tsv > cli.tsv && pict-check cli.pict cli.seed.tsv cli.tsv)
(cd test && pict calls.pict /e:calls.seed.tsv > calls.tsv && pict-check calls.pict calls.seed.tsv calls.tsv)
(cd test && pict jsx.pict /e:jsx.seed.tsv > jsx.tsv && pict-check jsx.pict jsx.seed.tsv jsx.tsv)
(cd test && pict streams.pict /e:streams.seed.tsv > streams.tsv && pict-check streams.pict streams.seed.tsv streams.tsv)
(cd test && pict pick.pict /e:pick.seed.tsv > pick.tsv && pict-check pick.pict pick.seed.tsv pick.tsv)
(cd test && tla2tools -dfid 6 -metadir ../build/guard Guard.tla)
(cd test && tla2tools -dfid 10 -metadir ../build/fresh Fresh.tla)
(cd test && tla2tools -dfid 12 -metadir ../build/jsx JSX.tla)
(cd test && tla2tools -dfid 10 -metadir ../build/imports Imports.tla)
(cd test && tla2tools -dfid 10 -metadir ../build/pool Pool.tla)
(cd test && tla2tools -dfid 10 -metadir ../build/flow Flow.tla)
(cd test && pict variants.pict /e:variants.seed.tsv > variants.tsv && pict-check variants.pict variants.seed.tsv variants.tsv)
(cd test && tla2tools -dfid 10 -metadir ../build/variants Variants.tla)
LEAN_BENCH=1 BENCH_RUNS=9 node test/fixtures.mjs ../build/pulsec-check-c /path/to/pulsec-native /tmp/pulsec-fixtures-ro defu ms cookie jose neverthrow immer radashi ts-pattern es-toolkit zod kysely hono valibot preact trpc
```

The fixture runner copies sources and configuration into temporary directories under build, appends a type mismatch and a floating promise in separate runs, and checks the reference actually reports each probe. It compares stdout bytes and process status, prints JSON lines, and exits 1 on any mismatch. Sanitizer reports or signals abort the run. Optional project names after the fixture root select a subset. Timings cover fresh processes with warm filesystem caches in rotating order. Both modes run on every selected project. Timings require zero unsupported files and identical status and stdout on both inputs. With no explicit project list, LEAN_BENCH=1 selects all fifteen projects. Each C run must reproduce its clean preflight, and both competitors must match the clean reference. Parity failures still exit 1.

The default fixture list is `defu ms cookie jose neverthrow immer radashi ts-pattern`. To include the stretch projects, append the full list of fifteen names to the command, adding `es-toolkit zod kysely hono valibot preact trpc` after the first eight. The runner selects the fixture-specific configuration and entry point, including the TSX test project for Preact. Reported counts apply to those fixture snapshots.

## C11 v2

The normal and unit builds compile a host generator that parses TypeScript's standard declarations and embeds a read-only binary image in the executable. The generator reads the root TypeScript installation, falling back to the main checkout for linked worktrees. Set `PULSEC_TS_LIB` to the TypeScript package's lib directory to override it. The generator only freezes syntax and declarations. It does not run the checker. The lint-only build omits both the generator and the image.

Use `check --v2` to select the experimental checker, `check --v2-dump-symbols` to inspect declarations, and `PULSEC_V2_TRACE=1` for unsupported syntax traces. The checker currently handles a subset of strict TypeScript. Cyclic imports, declaration-file checking and many generic instantiations can still return exit code 2. The fixture runner's `--v2` option selects v2 only for check, leaving lint on the lint engine.

```sh
node test/fixtures.mjs ../build/pulsec-check-c /path/to/pulsec-native /tmp/pulsec-fixtures-ro defu ms cookie --v2
node test/v2-bench.mjs ../build/pulsec-check-c /path/to/tsgo /tmp/pulsec-fixtures-ro
```

The macOS benchmark warms each executable once, alternates the order for seven fresh processes per engine, and measures peak resident memory in a separate seven-round pass. It requires a successful clean check on every run. The image validator checks all section boundaries, references and the checksum on each launch. Its four-word checksum loop preserves the original byte order and handles a partial final word.
