# @pulsec/analyzer

Ultra-fast native C11+SIMD import/export and dependency graph analyzer for TypeScript, TSX, JavaScript, and JSX, powered by `pulsec`.

Designed as a reusable foundation for bundlers, linters, tree shakers, incremental compilers, Next.js/Vite integrations, and mutation testing.

## Features

- **Single-pass C11 + NEON/SSE2 SIMD scanner**: Zero AST allocation, flat `Uint32Array` record wire format, fast bigram block-body SIMD skipping.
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

## Side-effect status and its limits

`sideEffectStatus` is `pure`, `unknown` or `effectful`. It comes from a single pass over the tokens of the module, without a syntax tree, so it is an estimate that leans to `unknown`:

- `pure` is reported only for forms the scanner recognizes as free of effects. Treat `unknown` as "may have effects".
- A declaration that destructures, and an initializer that holds both an object literal and an operator or template outside that literal, are reported `unknown`: converting an object to a primitive can call `valueOf`, `toString` or `Symbol.toPrimitive`. A type can trigger the same answer (`{ b: 1 } as A & { b: 1 }`).
- An object literal with a key spelled `valueOf` or `toString`, or with a computed key, is reported `unknown` wherever it is.
- Known gap, where a module with an effect is still reported `pure`: an object whose conversion method is written with an escape in its name and that reaches the operator through a variable (`const o = { \u0076alueOf() { ... } }; export const n = +o;`). Operators on variables are taken to be free of effects.

Do not rely on `pure` alone to drop a module whose correctness matters; pair it with the `sideEffects` field of `package.json`, as bundlers do.

## CLI

```bash
npx pulsec-analyze src/index.ts
npx pulsec-analyze --cycles src/index.ts
npx pulsec-analyze --unused src/index.ts
npx pulsec-analyze --affected src/math.ts src/index.ts
```

## License

Apache-2.0
