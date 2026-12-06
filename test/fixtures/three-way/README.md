# Three-way verification fixtures

Fixed cases for `scripts/verify-three-way.mjs`. The PR profile runs every JSON file here.

Each case is compared three ways: the oracle (the unbundled program run by Node, or TypeScript checking the unbundled declarations), a baseline pulsec build (`PULSEC_BASELINE=<built checkout>`), and the candidate (this checkout).

| Verdict | Meaning | Fails the run |
| --- | --- | --- |
| `pass` | baseline and candidate agree with the oracle, or fail the build with an agreed diagnostic | no |
| `regression` | only the baseline agrees | yes |
| `improvement` | only the candidate agrees | no |
| `preexisting` | neither agrees | with `--strict` |
| `mismatch` | no baseline was given and the candidate disagrees | yes |

## Layout

`<suite>/<name>.json`, where suite is `bundler`, `minifier`, `analyzer` or `dts`. Common fields:

- `name`, `description`, `origin`: what the case shows and where it came from.
- `expect`, `expectAgainst`: the verdict recorded when the case was added and the baseline it was measured against. `--check-expect` reports a different verdict.

Suite fields:

- bundler: `files`, `entry`, `configs` (`format`, `splitting`, `treeshake`, `minify`, `runModes`), optional `limits` (probe keys ignored per format), `oracleMayThrow` and `trapContract` (`{ module, use, importer, cjsMarker }`: Proxy traps pushed to `globalThis.__obs.traps` are judged by `scripts/lib/three-way/trap-contract.mjs`, which documents the tolerated esbuild-convention differences). The entry sets `globalThis.__fz` to the result and modules push to `globalThis.__obs.log`.
- minifier: `kind` (`script`, `body` or `module`), `code`, `options`.

Generated metamorphic variants (minifier and analyzer) are used only when Node gives the same result before and after the transform; the run prints how many were dropped.
- analyzer: `source` (`DEP` stands for a module whose loading the oracle observes).
- dts: `files`, `entry`, `consumer` (imports `"__MOD__"`), optional `libs` and `apis`.

## Adding a case found by the exploration

1. Run with `--save-failures <dir>` (the nightly workflow uploads its saved cases as an artifact). Each saved file is already shrunk.
2. Replay it: `node scripts/verify-three-way.mjs --fixture <dir>/<suite>/<file>.json` (add `--baseline <dir>` for three-way).
3. Move it here, give it a descriptive `name`, `description` and `origin`, and set `expect` and `expectAgainst`.
