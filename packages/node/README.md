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

### Programmatic API

```js
import { register } from '@pulsec/node';

const handle = register({ sourceMap: true });
await import('./app.ts');
handle.unregister();
```
