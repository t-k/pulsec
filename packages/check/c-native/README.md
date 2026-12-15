# Experimental C checker

Build from this directory with `node build.mjs`. The output is `../build/pulsec-check-c`. Set `CC` to select a C11 compiler and `PULSEC_C_OUT` to override the executable path. Node drives the build and tests. The executable itself needs POSIX filesystem APIs and pthreads. It links the checked-in compiler parser, dependency analyzer, and the C and F*-extracted checker sources directly. It has no Go fallback.

```sh
../build/pulsec-check-c check -p path/to/tsconfig.json --json
PULSEC_NATIVE_STATS=1 ../build/pulsec-check-c lint -p path/to/project --rule no-floating-promises --json
```

An exit code of 2 means that the invocation failed or some checking was incomplete. Partial diagnostics can still appear on stdout. Never accept an empty array without checking the exit code. A completed invocation returns 1 for diagnostics and 0 otherwise. Stats are emitted as one JSON object on stderr. Independent counts files processed without a known unsupported condition for the selected operation. Unsupported counts incomplete files and Diagnostics counts emitted reports. Lint counts project roots only. The C executable does not implement reference execution or cache replay.

## Scope

Project loading handles JSONC, basic inheritance, explicit files, directory and common recursive globs, relative imports, exact path mappings and simple package type entries. Parsing uses the compiler's syntax recognizer plus an arena-owned tree of grouped tokens with interned spelling and UTF-16 locations. The first worker phase publishes immutable trees. In the second phase each worker lowers supported declarations, expressions and statement checks into scratch storage with a shared immutable builtin prefix. Results are collected in file and source order after joining.

This is an incomplete frontend. Its independent count is not a soundness proof. The verified core checks the supplied IR. The new C parser adapter and lowering have not been formally verified. Semantic coverage includes primitive assignments, some structural records, tuples, unions, arrays, function calls, simple generic identity, typeof guards, selected library operations and direct named imports. Lint inspects debugger statements and discarded promises including some thenables, collections and rejection handlers. Unsupported detection is conservative in many cases and may still miss errors. In particular, do not use this executable as a production gate for arbitrary TypeScript.

Remaining work includes a full positioned AST, automatic semicolon insertion, template interpolations, class and JSX semantics, generic constraints, overloads, conditional and mapped types, complete control flow, ambient library definitions, project references, package exports, compiler option semantics and full diagnostic parity. Current bounds include 1 MiB per parsed source, 2,048 type entries, 2,048 element and property slots each, and depth and visit limits. The legacy Go runner remains the reference.

## Verification

```sh
node build.mjs --unit && build/core-test
node test/run.mjs ../build/pulsec-check-c
PULSEC_C_OUT=build/core-san node build.mjs --unit --sanitize && build/core-san
PULSEC_C_OUT=build/check-san node build.mjs --sanitize && node test/run.mjs build/check-san
(cd test && pict cli.pict /e:cli.seed.tsv > cli.tsv && pict-check cli.pict cli.seed.tsv cli.tsv)
(cd test && tla2tools -dfid 10 -metadir ../build/tlc Pool.tla)
BENCH_RUNS=9 node test/fixtures.mjs ../build/pulsec-check-c /path/to/pulsec-native /tmp/pulsec-fixtures-ro
```

The fixture runner copies sources and configuration into temporary directories under build, appends a type mismatch and a floating promise in separate runs, and checks the reference actually reports each probe. It compares stdout bytes and process status, prints JSON lines, and exits 1 on any mismatch. Sanitizer reports or signals abort the run. Optional project names after the fixture root select a subset. Timings cover fresh processes with warm filesystem caches in rotating order. With `BENCH_PARTIAL=1`, incomplete operations with matching clean stdout are timed separately under keys ending in IncompleteMs. Such measurements do not represent equivalent work.

Lint skips dependencies reachable only by re-export because they create no local bindings. The syntax-only debugger rule skips all dependency edges. Check still follows those edges. To measure this optimization, use the fixture command above with `jose` after the fixture root and compare the median of the nine lint samples on the same host. On the development machine it decreased from 16.304 ms to 5.056 ms. A comparison across eight projects, three inputs, and four command selections produced identical stdout, stderr with stats, and exit status in all 96 runs before and after this change.
