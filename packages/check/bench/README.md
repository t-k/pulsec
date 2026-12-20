# Type-checking benchmarks

Run from the repository root with the workspace TypeScript peer installed. The default synthetic cases contain 32 clean files and 32 files with a known TS2322 diagnostic each.

```sh
node packages/check/bench/run.mjs --rounds 5
node packages/check/bench/run.mjs --rounds 5 --corpus build/benchmarks/realworld/hono/files --corpus build/benchmarks/realworld/noble-curves/files --tsc7 /absolute/path/to/tsc --tsgo /absolute/path/to/tsgo
```

Use trusted native executables for the optional TypeScript 7 stable and preview comparisons. Supply source directories via repeated `--corpus` options. Include `--corpus clean` and `--corpus errors` to add the synthetic cases. The harness copies TypeScript and TSX files into an isolated temporary project. It excludes node_modules, sets an explicit root file list, and uses the same strict configuration for every engine. Library declaration checking is disabled for every engine. The source snapshots omit the repository's installed dependencies and original build settings, so unresolved imports can contribute diagnostics. The fixture hash covers relative paths, source bytes and generated configuration.

The reference is an independent execution of the installed TypeScript CLI. Every measured command runs in a fresh process. Cold runs have no compiler result cache. Unchanged runs use an independently primed `--cache-dir` or `--incremental --tsBuildInfoFile` for each engine. Priming time is excluded. The harness rotates command order across rounds and records wall-clock milliseconds including startup and output serialization. OS file caches may be warm. Each JSON line includes raw samples and nearest-rank median and p95. Use many rounds before interpreting a tail percentile.

The harness requires identical multisets of relative source path, one-based line and column, and diagnostic code on every run. It checks successful and failing exit statuses and that cache artifacts exist. Message wording, related information and spans beyond the start position are outside this comparison. A mismatch aborts that corpus before printing timings. To investigate a version difference, rerun it with only one optional CLI at a time.

## Reference measurements

The table gives median wall times in milliseconds over five rounds on a Linux ARM64 VM with four CPUs and 4 GiB of memory, Node 24.23.0 and TypeScript 6.0.3 as the check peer. Each cell lists a cold process followed by an unchanged restart with a primed cache. TypeScript CLIs use incremental build info for restarts.

| Snapshot | Files | Diagnostics | Pulsec | tsc 6.0.3 | tsc 7.0.2 | tsgo 7.0.0-dev.20260707.2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hono | 189 | 17 | 1422.8 / 36.6 | 1299.4 / 331.8 | 296.0 / 53.0 | 308.3 / 57.4 |
| noble-curves | 23 | 99 | 990.4 / 30.5 | 896.0 / 238.5 | 142.0 / 37.3 | 139.1 / 39.6 |
| Synthetic clean | 32 | 0 | 288.7 / 34.1 | 170.1 / 175.1 | 31.4 / 31.7 | 33.0 / 31.8 |
| Synthetic errors | 32 | 32 | 300.7 / 32.6 | 174.0 / 181.2 | 33.6 / 34.2 | 34.9 / 33.8 |

The native TypeScript CLIs led cold checks. Pulsec led unchanged restarts on the two real source snapshots. No timings are reported for VS Code because the TypeScript versions produced different diagnostic codes for missing names. These are isolated snapshots, so missing project dependencies can cause errors. Timings do not measure full upstream builds or single-file edits.

### Comparing native test runs

For the plain and adapter test binaries built from the same revision, run both in parallel with `GOMAXPROCS=4` per process. Keep the working directory at `packages/check/native` so the tests can read the PICT fixtures. Compare the sorted test names and outcomes after removing elapsed times. In one Linux arm64 VM comparison on an 18-core host, the pair took 72.98 s with a four-CPU limit and 61.03 s with an eight-CPU limit. All 2,125 test and subtest outcomes matched. The VM runs overlapped, so the timings include host contention. Run the cold CLI benchmark separately with its original CPU limit.

## Wave 1 native checker coverage

Run the six pinned fixtures with the workspace TypeScript CLI as the reference. Use a fresh fixture directory when switching revisions.

```sh
node packages/check/c-native/build.mjs
node packages/check/bench/bench-ci.mjs --wave1 --fixtures-dir build/wave1 --rounds 5
```

The shared definitions in `wave1.mjs` also feed the corpus smoke gate. Both checkers start from the same root files and resolve their dependencies. The measurements apply only to these inputs.

| Project | Root selection |
| --- | --- |
| p-queue | TypeScript under `source/` |
| ky | TypeScript under `source/` |
| Solid | Reactive scheduler |
| yaml | Line counting and flow-line folding |
| date-fns | Date predicates and 21 time-unit conversions |
| RxJS | 12 internal utilities including iterable, promise and array-like checks |
