# @pulsec/analyzer

Ultra-fast native C11+SIMD import/export and dependency graph analyzer for TypeScript, TSX, JavaScript, and JSX, powered by `pulsec`.

Designed as a reusable foundation for bundlers, linters, tree shakers, incremental compilers, Next.js/Vite integrations, and mutation testing.

## Features

- **Single-pass C11 + NEON/SSE2 SIMD scanner**: Zero AST allocation, zero-copy flat `Uint32Array` record wire format, fast block-body SIMD skipping.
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

## CLI

```bash
npx pulsec-analyze src/index.ts
npx pulsec-analyze --cycles src/index.ts
npx pulsec-analyze --unused src/index.ts
npx pulsec-analyze --affected src/math.ts src/index.ts
```

## License

Apache-2.0
