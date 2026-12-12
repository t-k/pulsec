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
