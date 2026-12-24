# @pulsec/analyzer

Ultra-fast native C11+SIMD import/export and dependency graph analyzer for TypeScript, TSX, JavaScript, and JSX, powered by `pulsec`.

Designed as a reusable foundation for bundlers, linters, tree shakers, incremental compilers, Next.js/Vite integrations, and mutation testing.

## Features

- **Arena AST + NEON/SSE2 SIMD analyzer**: Stack-first bump-arena AST + lexical scope & symbol-shape analysis for module declarations, paired with fast bigram block-body SIMD skipping and a flat `Uint32Array` record wire format.
- **Complete TS/ESM/CJS syntax coverage**:
  - Static `import` (default, named, namespace, side-effect-only, `import type`, inline `type`, string-literal names, `import defer`, `import source`, `with`/`assert` attributes, TS `import x = require(...)`)
  - Static `export` (`const`/`let`/`var` including destructuring patterns, `function`/`async function*`, `class`/`abstract class`, `enum`/`const enum`, `namespace`/`module`, `interface`/`type`, `declare`, `export default`, `export { ... }`, `export =`, `export as namespace`)
  - Re-exports (`export { ... } from`, `export * from`, `export * as ns from`, `export type ... from`)
  - Dynamic `import(expr)`, CommonJS `require()`/`require.resolve()`, `module.exports`/`exports.*`, and `import.meta.*`
  - Facade (barrel-file) and side-effect-free hints
- **Parallel C11 batch & disk I/O**: `analyzeBatch()` and `analyzeFiles()` execute file reads and SIMD analysis across C11 worker threads.
- **Dependency graph engine**: Directory-cached resolver (`tsconfig.json` `paths`/`baseUrl`, `package.json` `exports`/`imports`, `.js`→`.ts` remapping), topological sort, Tarjan SCC cycle detection, reverse-dependency `getAffectedModules()`, unused export detection, and incremental `graph.update()`.

## Usage

```js
import { analyzeModule, buildDependencyGraph } from '@pulsec/analyzer';

const info = analyzeModule(`
  import { add } from './math.js';
  import type { Num } from './types.js';
  export const result: Num = add(1, 2);
`, { file: 'app.ts' });

const graph = buildDependencyGraph({
  entries: ['src/index.ts'],
  tsconfig: 'tsconfig.json',
});

console.log(graph.findCycles());
console.log(graph.findUnusedExports());
console.log(graph.getAffectedModules('src/math.ts'));
```

## Resolution of `./file.js`

`./file.js` resolves to `file.ts` or `file.tsx`, then to `file.js`, and to `file.d.ts` only when none of them exists (`.jsx`, `.mjs` and `.cjs` work the same way). An import inside a declaration file prefers the declaration.

A bare specifier such as `events` leads to the file that `paths` or `baseUrl` gives, and to the Node.js module when there is none. `node:events` is always the Node.js module. `.`, `..` and a relative specifier that ends in `/` lead to the index file of the directory, never to a file of the same name.

A module that is reached through a symlink, such as a workspace package in `node_modules`, is known by its real path. A symlink above the project stays as it is written in the entry.

A `tsconfig` that cannot be read or parsed, or that extends a missing file, is an error, also in `graph.update()`, which then leaves the graph unchanged.

## Deleted and renamed files

`getDependents()`, `getAffectedModules()` and `computeHmrUpdate()` accept a file that no longer exists, and answer with the modules whose imports led to it. The deleted file itself is not part of the answer.

## Side-effect status and its limits

`sideEffectStatus` is `pure`, `unknown` or `effectful`. Top-level declarations, classes, enums, and CommonJS export values are parsed into a bump-arena AST with TypeScript type-expression separation, canonical Unicode/string escape decoding, lexical scope tracking (including parameter, block, arrow, and hoisted `var`/`function` shadowing of CommonJS bindings), and module-level value-shape propagation:

- `pure` is reported only for forms proven free of module-load effects; treat `unknown` as "may have effects".
- Destructuring declarations, member/index reads, class `extends` clauses, static class fields, computed keys, and primitive coercions (`+`, `-`, `*`, `/`, `%`, bitwise/relational/`==`/`in`, template substitutions) applied to non-primitive expressions or module-local variables holding objects, arrays, functions, or classes are reported `unknown` (including conversion hooks spelled with Unicode or string escapes such as `{ \u0076alueOf() { ... } }` or `{ "value\u004ff"() { ... } }`, even when reached through a variable).
- TypeScript type assertions and annotations (`{ b: 1 } as A & { b: 1 }`, `satisfies`), non-coerced object/array literals (`[1 + 2, { a: 1 }]`), and static class methods (`class C { static m() {} }`) are distinguished from runtime operators and reported `pure`.
- Because static analysis of a single module cannot inspect values imported from external modules or mutations made to built-in prototypes elsewhere, pair `sideEffectStatus` with the `sideEffects` field of `package.json` when dropping modules in production builds.

## CLI

```bash
npx pulsec-analyze src/index.ts
npx pulsec-analyze --cycles src/index.ts
npx pulsec-analyze --unused src/index.ts
npx pulsec-analyze --affected src/math.ts src/index.ts
npx pulsec-analyze --cycles --unused src
npx pulsec-analyze --version
```

A directory stands for the TypeScript and JavaScript files below it, without declaration files, `node_modules` and `.git`. For `--unused`, the files of a directory that no other module imports are the entries, whose exports are not reported.

`--cycles`, `--unused` and `--affected` can be combined. Each prints its section, and `--json` gives one object with a key for each. A warning on stderr names an `--affected` file that is not in the module graph.

### Exit codes

- `0`: Analysis succeeded. With `--cycles`, no circular dependencies were found. `--unused` reports unused exports without changing the exit code.
- `1`: Circular dependencies were found with `--cycles`, or no entry arguments were provided.
- `2`: Invalid CLI options, an entry or `--affected` target file that does not exist or cannot be read, or a directory without source files.

## License

Apache-2.0
