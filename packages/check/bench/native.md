# Comparing the native command

Run the harness under Node.js 22 or newer in a clean directory. Supply executable paths for the native Pulsec binary, TypeScript 7, the tsgo preview and Oxlint. Install a compatible typed backend for Oxlint and make it discoverable on PATH. Record its version separately.

```sh
node packages/check/bench/native.mjs \
  --native /path/to/pulsec-native --tsc7 /path/to/tsc --tsgo /path/to/tsgo \
  --oxlint /path/to/oxlint --rounds 5 --corpus synthetic \
  --corpus build/benchmarks/realworld/hono/files \
  --corpus build/benchmarks/realworld/noble-curves/files \
  --corpus build/benchmarks/realworld/vscode-base/files
```

The default modes are `check`, `no-floating-promises` and `no-debugger`. Repeat `--mode` to select a subset. The synthetic fixture has 32 files, one finding per file for each lint rule and no type errors. Use `--mode check --corpus clean --corpus errors` to exercise isolated type annotations with known results. Real corpora use TypeScript files copied to a temporary directory with a common strict configuration and no installed project dependencies.

Each JSON line records tool versions, the native executable hash, fixture hash, diagnostic count, raw wall-clock milliseconds, median and nearest-rank p95. Every process includes startup and output generation. Cold runs omit persistent cache flags. Unchanged restarts follow a separate priming process with a cache directory or TypeScript incremental build info. Oxlint runs only in cold mode. The harness rotates process order and does not flush the OS file cache. Use enough samples for tail estimates.

The harness compares sorted multisets of relative paths, one-based lines, UTF-16 columns and TypeScript codes or rule identifiers, including priming runs. It also checks exit status, synthetic expectations, cache artifacts and Oxlint file and rule counts. It does not compare diagnostic wording, span ends or edits. Cases with mismatched results print a failure to stderr instead of reporting timings. Any failed case sets a nonzero final exit status.

The check harness also runs the same executable with `--reference` to measure the pinned compiler without Pulsec's scalar inference. It enables `PULSEC_NATIVE_TRACE=1` on every invocation, records the observed route, verifies scalar inference on clean and errors, and requires a replay hit for every measured native restart.

For self-contained TypeScript libraries with all source files under src, use `--mode check --corpus project:/path/to/library`. This copies the original package.json and tsconfig.json along with TypeScript files under src. The library must resolve without external packages, extended configs or other assets. A script that generates files or installs dependencies is never run.

## Local comparison on 2026-12-12

Linux ARM64 VM with four CPUs and 4 GiB of RAM, Node 24.23.0, Go 1.27.4, TypeScript 7.0.2, tsgo 7.0.0-dev.20260707.2, Oxlint 1.80.0 and oxlint-tsgolint 7.0.2009. Values are median milliseconds for seven process invocations. The native executable was built with native/build.mjs. Its default GC settings and output format differ from the other CLIs. Results apply to these commands and inputs.

The two projects with their original configs were [ts-pattern](https://github.com/gvergnaud/ts-pattern/tree/05e20b6698228090ed3d86039db75a81eca2a673) and [jose](https://github.com/panva/jose/tree/58bb92ae61193d83eb6cb7dc4a538b435d9eb822). Both completed with zero diagnostics. Hono, noble-curves and VS Code are source extracts using the common configuration described above. They include missing dependency diagnostics.

| Check input | Diagnostics | Native cold | Native reference cold | TS 7 cold | tsgo cold | Native replay | TS 7 incremental | tsgo incremental |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| clean | 0 | 6.0 | 21.7 | 30.4 | 30.2 | 5.3 | 30.8 | 31.4 |
| errors | 32 | 6.8 | 24.5 | 34.5 | 34.1 | 6.1 | 34.7 | 34.3 |
| synthetic | 0 | 25.7 | 24.6 | 35.0 | 34.3 | 6.5 | 34.4 | 34.4 |
| hono | 17 | 184.8 | 180.3 | 277.1 | 279.1 | 7.2 | 49.2 | 48.2 |
| noble-curves | 99 | 118.6 | 116.1 | 152.4 | 156.4 | 6.6 | 41.8 | 42.4 |
| vscode-base | 471 | 196.8 | 198.6 | 276.1 | 273.2 | 7.4 | 68.4 | 64.9 |
| project:ts-pattern | 0 | 53.6 | 54.1 | 76.1 | 78.4 | 5.4 | 31.5 | 30.1 |
| project:jose | 0 | 106.2 | 108.9 | 148.0 | 151.5 | 6.1 | 32.8 | 31.6 |

Only clean and errors used scalar inference. The other checks used TypeScript Go, where a preliminary eligibility check can add overhead.

| Lint input | Floating promises | Native cold | Oxlint cold | Debugger statements | Native cold | Oxlint cold |
|---|---:|---:|---:|---:|---:|---:|
| clean | 0 | 19.0 | 67.5 | 0 | 5.5 | 45.9 |
| errors | 0 | 19.2 | 64.3 | 0 | 5.4 | 36.5 |
| synthetic | 32 | 20.9 | 66.9 | 32 | 5.4 | 42.2 |
| hono | 16 | 115.9 | 142.8 | 0 | 8.8 | 39.9 |
| noble-curves | 0 | 46.9 | 97.4 | 0 | 7.9 | 38.6 |
| vscode-base | 51 | 127.4 | 173.0 | 0 | 17.7 | 48.5 |

Each lint column measures a single rule. The typed Oxlint run on the original ts-pattern configuration reported a rootDir configuration error, so it has no comparable timing. JavaScript custom rules, editor workloads, incremental edits and peak memory are outside this comparison.

## Structural inference comparison

Add `--corpus shapes` to compare 32 modules with generic records and inferred array elements. The benchmark requires zero diagnostics, the infer route for cold checks, the compiler route with `--reference`, and actual replay hits on restarts. See [the extended comparison](extended.md) for results and limitations.
