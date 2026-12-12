# Existing ESLint plugins

Install ESLint 9 or 10 alongside `@pulsec/lint`. The optional `@pulsec/lint/eslint` entry point runs an explicit flat config through ESLint, preserving parser services for typed plugins. For this example also install `typescript-eslint` and TypeScript. Use a file path covered by your TypeScript project.

```js
import { lintESLint } from '@pulsec/lint/eslint'
import ts from 'typescript-eslint'

const diagnostics = await lintESLint('Promise.resolve(42);', {
  fileName: 'src/example.ts',
  config: {
    files: ['**/*.ts'],
    languageOptions: {
      parser: ts.parser,
      parserOptions: { projectService: true, tsconfigRootDir: process.cwd() }
    },
    plugins: { ts: ts.plugin },
    rules: { 'ts/no-floating-promises': 'error' }
  }
})
```

Pass a config object or an array. `cwd` defaults to the current directory and must be absolute. `fileName` defaults to `input.js`. The adapter disables automatic ESLint config discovery. Only use trusted plugins, parsers and processors. They execute in the current Node process.

Each message has one-based line and column numbers, an absolute file name, zero-based UTF-16 offsets with an exclusive end, numeric ESLint severity, and a fatal flag. Messages without a rule use `eslint`. Offsets include the original BOM. Fixes are returned as text edits and never written to disk. The adapter does not forward suggestions or suppressed messages.

This entry point creates an ESLint instance per call. It uses ESLint's execution model and does not participate in pulsec's native matcher or project cache.
