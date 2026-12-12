# @pulsec/lint

Experimental ESM linter for Node.js 22.18+ or 24.11+ with TypeScript 5.9.3 or 6.x. Use the workspace checkout until the package is published.

```sh
node packages/lint/bin/pulsec-lint.mjs --tsconfig tsconfig.json src
node packages/lint/bin/pulsec-lint.mjs --syntax --fix src
node packages/lint/bin/pulsec-lint.mjs --watch --cache-dir .lint-cache src
```

The default rules are `no-debugger` and `no-floating-promises`. The latter inspects expression statements, including thenables and arrays or tuples containing promises. It recognizes explicit void discards, assignments and callable rejection handlers. This rule approximates handling, and cannot establish that a rejection will ultimately be observed. Syntax errors suppress rule execution for that file. Semantic compiler errors are not reported.

## Native project lint

For the two built-in rules, build the optional standalone project runner with Go 1.26 or newer.

```sh
npm run build:native --workspace @pulsec/check
packages/check/build/pulsec-native lint -p tsconfig.json --json
packages/check/build/pulsec-native lint -p . --rule no-debugger
packages/check/build/pulsec-native lint -p . --rule no-floating-promises --cache-dir ../pulsec-cache
```

With `--cache-dir`, native typed lint retains findings for unaffected root files across edits. It rebuilds the dependency graph before reusing findings and revisits transitive importers even when their own source is unchanged. Set `PULSEC_NATIVE_STATS=1` to see the number of roots reused (`Reused`) and the number acquiring a type checker (`TypedLint`). An exact snapshot hit skips analysis and emits no counters.

The native runner reports findings in tsconfig root-file order. When every input passes the independent closed-module checker, its grammar excludes debugger and standalone expression statements, so the two built-in rules can return immediately. Use `--reference` to force the regular visitors. For mixed projects, the floating-promise visitor only acquires a checker when a rule actually requests a type. For example, explicit void discards and assignments can be classified syntactically. Set `PULSEC_NATIVE_STATS=1` to inspect the file count in `TypedLint`. Selecting only `no-debugger` skips type checking. The typed rule uses the pinned TypeScript Go checker, which may differ from your installed TypeScript. Use the Node.js CLI for custom rules, configuration modules, fixes, watch mode and editor integrations.

## Custom rules

Save the following as `lint.config.ts` in a workspace with the package linked and pass `--config lint.config.ts`. The config is an executable module. Load trusted configs only. Use erasable TypeScript syntax for Node's built-in loader. Node paths are relative to the working directory.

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
- `--syntax` selects only no-debugger. With `--assume-valid` it skips files without the keyword. Only enable this if another step already checked syntax.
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
