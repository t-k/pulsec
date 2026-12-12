# Additional CLI comparisons

Use a dedicated tools directory with TypeScript 6 installed as `typescript`, TypeScript 5.9 as the npm alias `ts5`, ESLint, @typescript-eslint/parser and @typescript-eslint/eslint-plugin. Supply the platform's Biome executable directly. Run in an isolated environment with Node.js 24 or newer.

```sh
npm install --prefix /tmp/bench-tools --ignore-scripts typescript@6.0.3 ts5@npm:typescript@5.9.3 eslint@10.17.0 @typescript-eslint/parser@8.75.0 @typescript-eslint/eslint-plugin@8.75.0 @biomejs/cli-linux-arm64@2.6.10
node packages/check/bench/extended.mjs \
  --native packages/check/build/pulsec-native \
  --modules /tmp/bench-tools/node_modules \
  --biome /tmp/bench-tools/node_modules/@biomejs/cli-linux-arm64/biome \
  --rounds 5 --corpus synthetic \
  --corpus build/benchmarks/realworld/noble-curves/files
```

Use `--checker ts6` or `--checker ts5` to isolate one compiler. For example, Hono sources without dependencies produced TS2307 in 5.9.3 and TS2591 in Pulsec and 6.0.3 for six imports. That prevented a combined comparison. Record such exclusions alongside any results.

Use `--mode check --corpus shapes --corpus errors` for object types, arrays and generic references or annotated assignment errors. Other modes are `no-debugger` and `no-floating-promises`. Check compares the two TypeScript CLIs. ESLint uses the TypeScript parser for both rules, loading the typed plugin and project only for floating promises. ESLint ignores inline configuration so unrelated disable directives cannot enable other reports. Biome runs only its debugger rule.

Each case uses a temporary source tree with a common strict configuration. Directory inputs are TypeScript source extracts without external dependencies or original package configuration. The synthetic input has 32 modules with one violation per rule and no type errors. Modules are independent.

The harness rotates invocation order across rounds, measures wall time including process startup and output, and leaves OS file caches intact. Each CLI starts a fresh process with persistent caches disabled by default. The JSON lines include milliseconds for every invocation, median, tool versions, input and executable fingerprints, and Pulsec's observed route. Comparison requires matching multisets of relative paths, lines, columns and diagnostic identifiers and the expected exit status. Message wording, range ends, fixes and memory use are outside the comparison. A failed case yields no timing and sets the harness exit code to 1. A version-specific diagnostic difference can prevent comparison even if both tools run successfully.

### Deno comparison

Use a standalone Deno 2.9.9 executable and a checkout of [ts-pattern](https://github.com/gvergnaud/ts-pattern/tree/05e20b6698228090ed3d86039db75a81eca2a673).

```sh
node packages/check/bench/deno.mjs packages/check/build/pulsec-native /path/to/deno /path/to/ts-pattern 7
```

The harness uses the same explicitly enumerated TypeScript sources and a fresh Deno cache per invocation. Deno uses its own defaults with extensionless import resolution. Pulsec uses the strict bundler configuration. Both tools must produce the expected locations and codes. The lint comparison enables only no-debugger and separately verifies Deno's file count using its text reporter. These commands have different runtime libraries and startup work. They compare end-to-end CLI time on the specified inputs.

### Measurements on 2026-12-12

Median wall time in milliseconds, Linux ARM64 VM with four CPUs and 4 GiB RAM, Go 1.27.4, Node 24.23.0. Other jobs were active on the host. Compare tools within the same row. These are independent benchmark runs. Hono and noble-curves are extracted sources with a shared configuration. Missing dependencies contribute to their diagnostic counts. All native runs use the direct executable. No measurement covers custom JavaScript rules, watch mode, fixing, memory or all possible projects.

Five rounds with TypeScript 5.9.3 and 6.0.3, Biome 2.6.10, ESLint 10.17.0 and typescript-eslint 8.75.0. Hono check with TypeScript 5.9 was excluded for the diagnostic difference described above.

| Input | Mode | Diagnostics | Pulsec | TS 5 | TS 6 | Biome | ESLint |
|---|---|---:|---:|---:|---:|---:|---:|
| synthetic | check | 0 | 37.1 | 379.3 | 366.3 | — | — |
| synthetic | no-debugger | 32 | 6.0 | — | — | 13.8 | 373.6 |
| synthetic | no-floating-promises | 32 | 37.9 | — | — | — | 937.3 |
| noble-curves | check | 99 | 243.7 | 2481.7 | 2436.5 | — | — |
| noble-curves | no-debugger | 0 | 8.0 | — | — | 16.7 | 1115.0 |
| noble-curves | no-floating-promises | 0 | 100.1 | — | — | — | 2186.0 |
| shapes | check | 0 | 3.5 | 340.7 | 342.2 | — | — |
| errors | check | 32 | 3.4 | 304.4 | 300.5 | — | — |
| hono | no-debugger | 0 | 11.3 | — | — | 23.1 | 1573.6 |
| hono | no-floating-promises | 16 | 234.6 | — | — | — | 3011.6 |
| hono | check | 17 | 363.0 | — | 2844.7 | — | — |

Seven rounds with Deno 2.9.9. The project input is ts-pattern's 20 source files. The valid and issues inputs have 32 files each.

| Input | Mode | Diagnostics | Pulsec | Deno |
|---|---|---:|---:|---:|
| valid | check | 0 | 4.0 | 643.2 |
| valid | lint | 0 | 4.2 | 20.0 |
| issues | check | 32 | 3.4 | 665.4 |
| issues | lint | 32 | 4.1 | 17.3 |
| project | check | 0 | 112.6 | 1377.8 |
| project | lint | 0 | 4.2 | 21.1 |

Seven rounds using [native.mjs](native.md) with TypeScript 7.0.2, tsgo 7.0.0-dev.20260707.2 and Oxlint 1.80.0 with oxlint-tsgolint 7.0.2009. The reference column forces the same native executable to use the compiler. Only the shapes check took the independent inference route in this table.

| Input | Mode | Diagnostics | Pulsec | Reference | TS 7 | tsgo | Oxlint |
|---|---|---:|---:|---:|---:|---:|---:|
| shapes | check | 0 | 3.8 | 33.2 | 42.8 | 49.1 | — |
| synthetic | check | 0 | 29.7 | 30.3 | 38.3 | 37.0 | — |
| hono | check | 17 | 310.2 | 308.8 | 454.6 | 447.5 | — |
| shapes | no-floating-promises | 0 | 2.7 | — | — | — | 86.9 |
| synthetic | no-floating-promises | 32 | 26.0 | — | — | — | 79.7 |
| hono | no-floating-promises | 16 | 210.2 | — | — | — | 227.4 |
| shapes | no-debugger | 0 | 2.9 | — | — | — | 48.0 |
| synthetic | no-debugger | 32 | 2.9 | — | — | — | 43.2 |
| hono | no-debugger | 0 | 7.4 | — | — | — | 43.7 |
