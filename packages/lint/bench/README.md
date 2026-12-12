# Lint benchmarks

Run from the repository root with TypeScript installed. Build the optional matcher first with `node packages/lint/native/build.mjs` to include native pattern matching. Use a fixed Node version, CPU allocation and dependency versions for comparisons.

```sh
node packages/lint/bench/run.mjs --rounds 7
node packages/lint/bench/run.mjs --rounds 7 --mode syntax \
  --corpus build/benchmarks/realworld/hono/files \
  --corpus build/benchmarks/realworld/vscode-base/files \
  --oxlint /path/to/node_modules/.bin/oxlint
node packages/lint/bench/run.mjs --rounds 7 --mode typed \
  --oxlint /path/to/node_modules/.bin/oxlint --oxlint-typed
```

Use the repository's real-world corpus fetcher for the source directories. The runner copies JS and TS sources to a fresh directory, excluding declarations and dependencies. It supplies a common strict tsconfig. These measurements reflect isolated source snapshots without their original build environments. The default synthetic corpus has 32 files with one positive per rule and explicit promise discards.

The syntax case runs only `no-debugger`. The typed case checks floating promises. The Pulsec profiles compare the declarative rule, a JS visitor and the same declarative rule with project reuse on unchanged files. Use `--eslint-dir /path/to/project` to include a project with ESLint and typescript-eslint installed. Use `--oxlint` for syntax comparisons and add `--oxlint-typed` with a compatible typed backend accessible to Oxlint for typed comparisons. Run only on trusted source snapshots.

Each JSON line covers one corpus and rule. Cold measurements rotate fresh processes, including startup, loading and output serialization. Oxlint is measured through its CLI. The JS engines run through a Node worker that calls their APIs. Warm measurements use separate processes per engine, exclude the first run, and report wall time, CPU time and the process peak RSS. Oxlint has no warm API result here. Quantiles use nearest ranks. Use many rounds for tail estimates.

The runner checks the sorted multiset of file names and UTF-16 start positions on every pass. It rejects parser failures and mismatches before publishing timings for the case. A match only establishes agreement for these inputs and locations. For example, handling rejection callbacks may differ between implementations. Investigate any mismatch before comparing that case.

The separate prevalidated syntax profile assumes syntactically valid inputs. It can avoid loading TypeScript when there are no keyword candidates. It omits parse diagnostics on skipped files, so compare the default profile for full syntax checks.
