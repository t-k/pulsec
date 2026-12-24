# @pulsec/node

Zero-IPC synchronous Node.js TypeScript, TSX, and JSX loader powered by [`pulsec`](../../README.md) and Node.js `module.registerHooks`.

## Why it's fast

- **Zero worker thread / zero IPC**: Uses Node.js `module.registerHooks` to run `pulsec`'s native C++/V8 addon synchronously on the main thread.
- **Directory-cached resolution**: Resolves extensionless imports (`./foo -> ./foo.ts`), `index.ts`, and TS ESM mappings (`./foo.js -> ./foo.ts`) with per-directory `readdir` caching.
- **In-memory `mtime + size` cache**: Avoids redundant recompilation across repeated loads.

## Usage

```bash
# Via Node.js --import
node --import @pulsec/node/register src/app.ts

# Via CLI
npx pulsec-node src/app.ts
npx pulsec-node --strip --sourcemap src/app.ts
```

### Behavior

- **Resolution**: In a TypeScript file, `./b.js` means `b.ts` when both exist. The entry and imports from JavaScript files use the JavaScript file that exists, and fall back to TypeScript. `require()` follows the same rules.
- **`import()` in CommonJS**: It stays `import()`, so `.cts` files can load ESM-only packages and modules with top-level `await`.
- **New syntax**: Files that use decorators, `accessor` or `using` are lowered when the running Node.js cannot parse that syntax. This needs TypeScript 5.9–6.x. The strip mode reports an error instead.
- **Source maps**: `--sourcemap` and `register({ sourceMap: true })` make stack traces show the original line and column. `node --enable-source-maps` works too.
- **CLI process**: On POSIX systems `pulsec-node` replaces itself with the target, so signals reach the target directly. On Windows, and when started with an IPC channel, it runs the target as a child and relays signals, messages and the exit status.
- **Node.js 22**: `require()` of an ES module from a transformed CommonJS file fails inside Node.js 22 itself (seen with 22.22.1). Use `import()` there.

### Without TypeScript 5.9–6.x

Some files need the JavaScript API of TypeScript 5.9–6.x to compile. When it is missing, for example because only TypeScript 7 is installed, the loader first tries a transform that keeps the module syntax, and then Node.js's own type stripping. The result is used only if Node.js can run it in the module format of the file. Otherwise loading fails with the original error, as it does for `import x = require()` in an ES module. Install `typescript@6` for such files.

### Programmatic API

```js
import { register } from '@pulsec/node';

const handle = register({ sourceMap: true });
await import('./app.ts');
handle.unregister();
```

## Benchmarks (Node.js v24.14.0, Apple Silicon)

Run `node packages/node/bench/bench-integrations.mts --scale` to reproduce:

| Workload | Node.js native | `@pulsec/node/register` | Speedup / Peak RSS delta |
| --- | --- | --- | --- |
| Transform-required TS (`enum` + parameter props, 40 mods) | 121.8 ms (96.0 MiB) (`--experimental-transform-types`) | 60.6 ms (49.8 MiB) | **2.01x faster**, -46.2 MiB |
| Strip-only TS (40 mods) | 97.3 ms (74.3 MiB) | 66.5 ms (49.3 MiB) | **1.46x faster**, -25.1 MiB |
| Strip-only TS (500 mods) | 177.4 ms (103.6 MiB) | 114.9 ms (59.7 MiB) | **1.54x faster**, -43.8 MiB |
| Strip-only TS (1,000 mods) | 245.7 ms (113.3 MiB) | 172.8 ms (73.1 MiB) | **1.42x faster**, -40.2 MiB |
| Strip-only TS (5,000 mods, single dir) | 272 ms | **234 ms** | **1.16x faster** |
