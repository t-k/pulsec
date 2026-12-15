# Experimental C checker

Build from this directory with `node build.mjs`. The output is `../build/pulsec-check-c`. Set `CC` to select a C11 compiler and `PULSEC_C_OUT` to override the executable path. Node drives the build and tests. The executable itself needs POSIX filesystem APIs and pthreads. It links the checked-in compiler parser, dependency analyzer, and the C and F*-extracted checker sources directly. It has no Go fallback.

```sh
../build/pulsec-check-c check -p path/to/tsconfig.json --json
PULSEC_NATIVE_STATS=1 ../build/pulsec-check-c lint -p path/to/project --rule no-floating-promises --json
```

An exit code of 2 means that the invocation failed or some checking was incomplete. Partial diagnostics can still appear on stdout. Never accept an empty array without checking the exit code. A completed invocation returns 1 for diagnostics and 0 otherwise. Stats are emitted as one JSON object on stderr. Independent counts files processed without a known unsupported condition for the selected operation. Unsupported counts incomplete files and Diagnostics counts emitted reports. Lint counts project roots only. The C executable does not implement reference execution or cache replay.

## Scope

Project loading handles JSONC, basic inheritance, explicit files, directory and common recursive globs, relative imports, exact path mappings and simple package type entries. Parsing uses the compiler's syntax recognizer plus an arena-owned tree of grouped tokens with interned spelling and UTF-16 locations. The first worker phase publishes immutable trees. In the second phase each worker lowers supported declarations, expressions and statement checks into scratch storage with a shared immutable builtin prefix. Results are collected in file and source order after joining.

This is an incomplete frontend. Its independent count is not a soundness proof. The verified core checks the supplied IR. The new C parser adapter and lowering have not been formally verified. Semantic coverage includes primitive assignments, some structural records, tuples, unions, arrays, function calls, constrained generic identity, primitive and property guards, finite string transforms, numeric templates, simple overload sets, selected library operations and direct named imports. Lint inspects debugger statements and discarded promises including some thenables, collections and rejection handlers. Unsupported detection is conservative in many cases and may still miss errors. In particular, do not use this executable as a production gate for arbitrary TypeScript.

The engine includes private helpers for library calls in `builtins.h`, numeric templates in `templates.h`, branch and signature checks in `flow.h`, and typed lint in `lint.h` and `members.h`. Typed lint resolves selected fields lazily, retaining the module and type environment of their declarations. It expands re-export edges for imported barrels. The debugger-only rule skips dependency edges. Check follows imports and re-exports.

Remaining work includes a full positioned AST, complete automatic semicolon insertion, class and JSX semantics, general generic instantiation, conditional and mapped types, complete control flow, ambient library definitions, project references, package exports, compiler option semantics and full diagnostic parity. Current bounds include 1 MiB per parsed source, 2,048 type entries, 2,048 element and property slots each, and depth and visit limits. The legacy Go runner remains the reference.

## Verification

```sh
node build.mjs
node build.mjs --unit && build/core-test
node test/run.mjs ../build/pulsec-check-c
PULSEC_C_OUT=build/core-san node build.mjs --unit --sanitize && build/core-san
PULSEC_C_OUT=build/check-san node build.mjs --sanitize && node test/run.mjs build/check-san
(cd test && pict cli.pict /e:cli.seed.tsv > cli.tsv && pict-check cli.pict cli.seed.tsv cli.tsv)
(cd test && pict calls.pict /e:calls.seed.tsv > calls.tsv && pict-check calls.pict calls.seed.tsv calls.tsv)
(cd test && tla2tools -dfid 10 -metadir ../build/pool Pool.tla)
(cd test && tla2tools -dfid 10 -metadir ../build/flow Flow.tla)
BENCH_RUNS=9 node test/fixtures.mjs ../build/pulsec-check-c /path/to/pulsec-native /tmp/pulsec-fixtures-ro
```

The fixture runner copies sources and configuration into temporary directories under build, appends a type mismatch and a floating promise in separate runs, and checks the reference actually reports each probe. It compares stdout bytes and process status, prints JSON lines, and exits 1 on any mismatch. Sanitizer reports or signals abort the run. Optional project names after the fixture root select a subset. Timings cover fresh processes with warm filesystem caches in rotating order. Timings are recorded only for a mode with zero unsupported files and identical status and stdout on both inputs. Each timed run must match the clean reference, including projects with existing diagnostics.

The default fixture list is `defu ms cookie jose neverthrow immer radashi ts-pattern`. To include the stretch projects, append the full list of fifteen names to the command, adding `es-toolkit zod kysely hono valibot preact trpc` after the first eight. The runner selects the fixture-specific configuration and entry point, including the TSX test project for Preact. Reported counts apply to those fixture snapshots.
