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
