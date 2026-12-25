# @pulsec/lint

Type-aware TypeScript ESM linter for Node.js 22.18+ or 24.11+ with TypeScript 5.9.3 or 6.x.

## Install

```sh
npm install --save-dev @pulsec/lint typescript
```

```sh
npx pulsec-lint src
npx pulsec-lint --tsconfig tsconfig.build.json src
npx pulsec-lint --syntax --fix src
npx pulsec-lint --watch --cache-dir .lint-cache src
npx pulsec-lint --preset strict --tsconfig tsconfig.json src
npx pulsec-lint --rule await-thenable,no-misused-promises --rule no-debugger src
npx pulsec-lint --preset strict --stats src
```

Type-aware rules use `tsconfig.json` in the working directory unless `--tsconfig` or a config file names another one. Parent directories are not searched. `--no-tsconfig` turns this off and selects the default options listed under [Running and testing rules](#running-and-testing-rules). Files the project does not cover, such as JavaScript without `allowJs`, get only the syntax rules. One line on stderr names the file, or gives the count if there are several. If the discovered `tsconfig.json` covers none of the files, for example because it only lists project references, the CLI exits with status 2 and asks for `--tsconfig`.

On TypeScript 7, or without TypeScript, the type-aware rules run only through the native `pulsec-check-c`, which needs a tsconfig. When it cannot run them, the CLI exits with status 2 and prints the reason, such as `unsupported compilerOptions.allowJs=true` or a TypeScript file outside the tsconfig. It never drops requested or default rules to report success. Pass `--syntax` if `no-debugger` alone is enough.

Without `--config`, the CLI loads the first of `pulsec-lint.config.mjs`, `.js`, `.cjs`, `.mts` and `.ts` in the working directory. Parent directories are not searched. The config is an executable module, so pass `--no-config` when linting a directory you do not trust. That option also keeps the CLI from loading the TypeScript installed in the working directory: it uses the one installed next to pulsec, or the one that an absolute `PULSEC_TS_PATH` names. `PULSEC_TS_UNTRUSTED_CWD=1` does the same for the programmatic API.

`--preset recommended` or `--preset strict` selects a built-in rule set. `--rule` selects built-in rules by name and can be repeated or comma-separated. The two add up. They replace the `rules` of a config file, whose other options still apply. Unknown names exit with status 2.

The default rules are `no-debugger` and `no-floating-promises`. The latter inspects expression statements, including thenables and arrays or tuples containing promises. It recognizes explicit void discards, assignments and callable rejection handlers. This rule approximates handling, and cannot establish that a rejection will ultimately be observed. Syntax errors suppress rule execution for that file. Semantic compiler errors are not reported.

Four further type-aware rules are opt-in and included in the `strict` preset (`recommended` plus all four). `await-thenable` reports `await` on a value that cannot be a thenable; `any`, `unknown`, unconstrained type parameters and anything with a `then` property are accepted. `no-misused-promises` covers boolean conditionals (`if`, `while`, `do`, `for`, `?:`, `!`, and the operands of `&&` and `||`), `void`-returning function positions (arguments, variables, assignments, returns, object properties/methods, and JSX attributes), and object spreads (`{ ...promise }`): conditionals and object spreads report an operand whose every union member is a thenable (so `Promise<T> | undefined` and `??` are accepted under `strictNullChecks`), and `void`-return checks report a Promise-returning function provided where a `void` return is expected without allowing a Promise/thenable or `any`/`unknown`. `switch-exhaustiveness-check` reports `switch` statements over union types (including `boolean` and multi-member enums) that lack a `default` clause and leave one or more union members unmatched. `no-unnecessary-condition` reports always-truthy or always-falsy conditionals (`if`, `while`, `do`, `for`, `?:`, `&&`, `||`), unnecessary `??` operands, and unnecessary optional chains (`?.`) under `strictNullChecks`.

TypeScript keeps a variable narrowed across `await` and calls even when a closure assigns it in the meantime. `no-unnecessary-condition` therefore ignores a narrowed type if the variable is assigned inside a function other than the one that declares it and its declared type would change the verdict. This applies to both engines.

An unnecessary optional chain is reported at its `?.`, so each `?.` in `a?.b?.c` has its own position.

```ts
let active = true
const cancel = () => { active = false }
await load()
if (!active) return // not reported
```

```js
import { lintFiles, strict } from '@pulsec/lint'
lintFiles(files, { rules: strict, tsconfig: 'tsconfig.json' })
```

The native engine implements a subset of these two rules: literals, identifiers and direct calls whose type cannot change the verdict through narrowing. For anything else it exits with status 2 without guessing, and the JavaScript engine takes over where a supported TypeScript is installed. One known difference remains: in unreachable code where control flow narrows a promise to `never` (`if (p) {} else if (!p) {}`), the native engine still reports it.

`--rule` of `pulsec-check-c lint` accepts `no-debugger`, `no-floating-promises`, `await-thenable`, `no-misused-promises`, `switch-exhaustiveness-check` and `no-unnecessary-condition`, repeated or comma-separated.

## Native project lint

For the two built-in rules, build the standalone pure C11 project runner with a C11 compiler (no Go required).

```sh
npm run build:native --workspace @pulsec/check
packages/check/build/pulsec-check-c lint -p tsconfig.json --json
packages/check/build/pulsec-check-c lint -p . --rule no-debugger
packages/check/build/pulsec-check-c lint -p . --rule no-floating-promises --cache-dir ../pulsec-cache
```

With `--cache-dir`, native typed lint caches exact project snapshots across runs. Set `PULSEC_NATIVE_STATS=1` to inspect file counts (`Reused`, `Independent`, `Unsupported`, `Diagnostics`). Unsupported files decline safely with exit code 2. Use the Node.js CLI for custom rules, configuration modules, fixes, watch mode and editor integrations.

## Custom rules

Save the following as `pulsec-lint.config.ts` in a workspace with the package linked. The CLI finds it in the working directory, or pass another path with `--config`. The config is an executable module. Load trusted configs only. Use erasable TypeScript syntax for Node's built-in loader. Node paths are relative to the working directory.

```ts
import { defineRule, recommended } from '@pulsec/lint'

const discarded = defineRule({
  name: 'no-discarded-save',
  create(ctx) {
    return {
      ExpressionStatement(node) {
        const expression = node.expression
        if (expression.getText().startsWith('save(') && ctx.typeOf(expression).isPromiseLike()) {
          ctx.report({ node, message: 'Await save() before continuing.' })
        }
      },
    }
  },
})

export default { rules: [...recommended, discarded] }
```

Visitors use TypeScript syntax kind names and receive TypeScript nodes. Use `ctx.ts.checker.getResolvedSignature(node)` in a `CallExpression` visitor, or `ctx.typeOf(node).isAssignableTo('User')` for an in-scope type name. The latter also accepts a TypeScript Type. A rule with `typed: false` has only syntax context. All visitors share one traversal of each source file. Pattern matches run after visitors.

```ts
import { defineRule } from '@pulsec/lint'

export const rule = defineRule({
  name: 'promise-result',
  match: { node: 'ExpressionStatement', expression: { type: { promiseLike: true } } },
  message: 'Review this promise result.',
})
```

Patterns support a node kind and, on expression statements, either `promiseLike: true`, `promiseLike: false` or `floating: true`. The latter applies the handling checks from the built-in rule. The matcher compiles conditions to masks and processes a batch per file. TypeScript supplies syntax trees and complex types. A small classifier skips type queries for known primitive expressions. Build the optional C matcher on macOS or Linux with `node packages/lint/native/build.mjs` and Node headers. Set `NODE_INCLUDE_DIR` if needed. The same API uses JS when the addon is unavailable. Check `nativeAvailable` to see which backend loaded.

## Running and testing rules

`lintText(text, options)` and `lintFiles(paths, options)` return synchronous diagnostics with one-based lines and columns and half-open UTF-16 offsets. Pass an explicit `tsconfig` to use your project's settings. Without one the defaults include strict checking, NodeNext, JS support and no automatic ambient type packages. Pass a matching `program` to reuse an existing TypeScript Program. A report may specify `fix` as replacement text or an edit with start, end and text. `applyFixes(text, diagnostics)` rejects overlapping or invalid edits. CLI fixes run once and lint the result.

```ts
import { RuleTester, noDebugger } from '@pulsec/lint'
new RuleTester().run(noDebugger, {
  valid: ['"debugger"'],
  invalid: [{ code: 'debugger;', errors: 1, output: ';' }],
})
```

- `--json` emits diagnostics. Exit codes are 0 for clean, 1 for diagnostics and 2 for execution errors.
- `--syntax` selects only no-debugger. With `--assume-valid` it skips files without the keyword. Only enable this if another step already checked syntax. Without TypeScript 5.9.3 or 6.x, a lightweight scanner finds the statements. It reports without a fix where it cannot tell a statement from other text, such as a line between JSX tags or an unbalanced file.
- `--stats` prints on stderr which backend ran, how long the run took and, when the native engine was not used, why. `--verbose` adds the path of the binary or compiler, every decline reason and the cache counters. Diagnostics on stdout and the exit code stay the same.
- `--cache-dir PATH` reuses the results of the built-in rules across runs, whichever of them you select. Results from another version of this package are not reused.
- `-V`, `--version` prints the package name and version.
- `--changed REF` selects working tree changes against a Git revision, including untracked files. `--affected` defaults to HEAD and conservatively selects all inputs for typed changes because declarations and resolution can affect unrelated files.
- `createProject(options).lint(paths)` reuses unchanged source trees and caches results by project snapshot. The optional `cacheDir` must be a trusted local directory. Supply a unique `cacheKey` for pure custom rules and change it whenever implementations or external inputs change. Otherwise custom diagnostics are recalculated. Watch uses polling and emits changes in diagnostics. Call `close()` on the handle returned by `project.watch(paths, callback)`.
- The separate [ESLint adapter](ESLINT.md) executes flat configurations through the optional ESLint peer. Run `pulsec-lsp --stdio` for editor diagnostics and versioned quick fixes. Open documents are checked individually against on-disk dependencies.

See the repository for the [VS Code extension](../../editors/vscode/README.md) and [benchmark protocol](bench/README.md).

## Sharing a type check

```ts
import { createProject } from '@pulsec/lint'

const project = createProject({ tsconfig: 'tsconfig.json', cacheDir: '.lint-cache' })
const inputs = ['src/main.ts']
const types = project.check(inputs)
const lint = project.lint(inputs)
console.log(project.stats)
```

The project uses @pulsec/check for both operations. Type diagnostics and lint reports use separate cache keys. On the same inputs they can share an in-memory Program. A persistent hit validates recorded inputs before the compiler is loaded. Type diagnostics follow TypeScript's BOM-free offsets. Lint reports and edits use offsets in the original UTF-8 source.
