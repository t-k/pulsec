# Type-checking benchmarks

Run from the repository root with the workspace TypeScript peer installed. The default synthetic cases contain 32 clean files and 32 files with a known TS2322 diagnostic each.

```sh
node packages/check/bench/run.mjs --rounds 5
node packages/check/bench/run.mjs --rounds 5 --corpus build/benchmarks/realworld/hono/files --corpus build/benchmarks/realworld/noble-curves/files --tsc7 /absolute/path/to/tsc --tsgo /absolute/path/to/tsgo
```

Use trusted native executables for the optional TypeScript 7 stable and preview comparisons. Supply source directories via repeated `--corpus` options. Include `--corpus clean` and `--corpus errors` to add the synthetic cases. The harness copies TypeScript and TSX files into an isolated temporary project. It excludes node_modules, sets an explicit root file list, and uses the same strict configuration for every engine. Library declaration checking is disabled for every engine. The source snapshots omit the repository's installed dependencies and original build settings, so unresolved imports can contribute diagnostics. The fixture hash covers relative paths, source bytes and generated configuration.

The reference is an independent execution of the installed TypeScript CLI. Every measured command runs in a fresh process. Cold runs have no compiler result cache. Unchanged runs use an independently primed `--cache-dir` or `--incremental --tsBuildInfoFile` for each engine. Priming time is excluded. The harness rotates command order across rounds and records wall-clock milliseconds including startup and output serialization. OS file caches may be warm. Each JSON line includes raw samples and nearest-rank median and p95. Use many rounds before interpreting a tail percentile.

The harness requires identical multisets of relative source path, one-based line and column, and diagnostic code on every run. It checks successful and failing exit statuses and that cache artifacts exist. Message wording, related information and spans beyond the start position are outside this comparison. A mismatch aborts that corpus before printing timings. To investigate a version difference, rerun it with only one optional CLI at a time.
