# @pulsec/bundler

[![npm](https://img.shields.io/npm/v/@pulsec/bundler)](https://www.npmjs.com/package/@pulsec/bundler)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Ultra-fast native C11+SIMD JavaScript and TypeScript bundler with **Tree Shaking**, **Scope Hoisting**, **Code Splitting**, **Inline Minification**, **Composed Source Maps v3**, and **HMR**.

## Install

```bash
npm install @pulsec/bundler
```

## Features

- **Native C11 + SIMD Architecture**: Zero full-AST overhead with parallel C11 worker threads and NEON/SSE2 SIMD scanning.
- **Tree Shaking**: Worklist-based dead-code elimination preserving side-effectful classes (`extends <expr>`, computed keys, `static` blocks, decorators), `/*#__PURE__*/` annotations, and `package.json` `sideEffects`. Backed by TLA+ and C with PAL (F\*/Pulse) formal proofs.
- **Scope Hoisting & ESM Semantics**: Preserves DFS post-order evaluation, live bindings, TDZ, circular dependencies, shorthand property expansion, and CJS interop (`__commonJS` / `__toESM`).
- **Code Splitting & Standard Lazy `import()`**: Shared chunk extraction for multi-entry and dynamic imports (`splitting: true`), plus cycle-safe Promise-cached lazy evaluation and null-prototype sealed Module Namespace Objects when `splitting: false`.
- **Composed Source Maps v3**: Composes TypeScript stripping, statement-level bundle mappings, and minifier token mappings into UTF-16 accurate VLQ `mappings` with `sourcesContent`.
- **Native Module Resolution**: Resolves `package.json` `exports` (separating `import` vs `require` conditions, key-order precedence, and `null`-blocked subpaths) and the main fields, for the `platform` the bundle runs on.
- **HMR & Dev Server**: Incremental module graph updates with `baseEpoch` continuity, `dispose`/`data` handoff, atomic rollback, and ESM TypeScript patch compilation.

## Programmatic API

```js
import { bundle, createBundler, createDevServer, createHmrRuntime } from '@pulsec/bundler';

const result = bundle({
  entry: 'src/index.ts',
  cwd: process.cwd(),
  format: 'esm',       // 'esm' | 'cjs' | 'iife'
  treeshake: true,
  splitting: false,
  minify: true,
  sourcemap: true,
  resolveNodeModules: true,
});

for (const chunk of result.chunks) {
  console.log(chunk.fileName, chunk.code.length);
}
```

### HMR & Dev Server

```js
const bundler = createBundler({ entry: 'src/index.ts', cwd: process.cwd() });
const initial = bundler.build();
const patch = bundler.update('src/component.ts');

const server = createDevServer({ entry: 'src/index.ts', cwd: process.cwd(), port: 3000 });
await server.listen();
// ...
await server.close();
```

An update evicts changed modules and intermediate importers before evaluating accepted targets. A module accepting a dependency keeps its instance unless another propagation path also invalidates it. The runtime resolves dependency callbacks with the same rules as local `require`, including extensionless paths. Failed updates restore the previous factories, cache entries and epoch. Application side effects such as writes through shared objects or DOM changes cannot be rolled back.

From the repository root, run `node packages/bundler/bench/bench-hmr.mjs` to measure single-module updates at four cache sizes. If the Hono corpus is present under `build/benchmarks/realworld/hono/files`, the benchmark also measures graph updates and compilation on its entry point. Set `PULSEC_HMR_BASELINE` to a built checkout to interleave both versions and compare their results. The script reports medians and p95 over 30 samples after five warmups. RSS covers the entire process, including both versions when comparing.

To mutate the update path after building locally, use `targeted-mutation analyze . packages/bundler/src/hmr.cjs --runner node --test packages/bundler/test/hmr-review.test.mjs --copy-exclude-gitignore --copy-include build/compiler-module.node --copy-include build/compiler.node --copy-include build/compiler-js.node --copy-include build/compiler-napi.node` and add `--lines` for the changed range. This keeps generated headers and benchmark corpora out of per-mutant copies.

## Semantics and known limitations

### `define` is applied after linking

`pulsec-bundle --define:process.env.NODE_ENV='"production"'` removes the branches that the define rules out, with and without `--minify`. The modules of the bundle are chosen before that, so a module that only a removed branch requires is still part of the bundle.

The bundle is meant to behave like the unbundled program run by Node.js. The differences below are deliberate. When an output format cannot express what a source needs, the build fails with a diagnostic that names the file and position.

### CommonJS interop follows bundler conventions

An ES module that imports a CommonJS module sees it the way esbuild and webpack present it, not the way Node.js does:

- The namespace holds every own enumerable property of `module.exports`, plus `default`. Node.js lists only the names its static lexer finds, and adds a `"module.exports"` key that pulsec does not provide.
- `default` is `module.exports`, or `module.exports.default` when the module sets `__esModule`.
- A named import that Node.js rejects at link time is accepted and reads the property at run time. An example is `import { x } from './d.cjs'` where `d.cjs` runs `module.exports = { x: 1 }`.
- Named imports and namespace properties hold the values that the data properties of `module.exports` had when the module finished loading. Later assignments to `exports.x` are visible through `default.x` only. For a property defined with a getter, a named import holds what the getter returned at that time, and the namespace property calls the getter at every read.
- Under `export * from './d.cjs'`, the names that the module is seen to export in its source are the names of the star, as in Node.js. When two stars provide the same name, a bundle that reads the name through the re-exporting module decides with the keys the CommonJS module has at run time. A name that the source shows reads as `undefined` when the object lacks it at run time. The namespace object of the re-exporting module (`import * as ns from './a.mjs'`) lists the keys the CommonJS module has at run time, which can include names that Node.js does not show.

### Limits of CommonJS in a bundle

- A CommonJS module is wrapped as `function (exports, module)`. Its top-level `arguments` has length 2, and `arguments[1]` is `module`. Node.js passes five arguments (`exports`, `require`, `module`, `__filename`, `__dirname`). Use the named bindings.
- Free references to `require`, `__filename` and `__dirname` are left as they are. With `format: 'cjs'`, and with `format: 'iife'` loaded as a CommonJS file, they refer to the output file, not to the source file. With `format: 'esm'` they are not defined unless the host defines them.
- With `format: 'esm'` the whole output is an ES module, so CommonJS modules and plain scripts in it run in strict mode. With `'cjs'` and `'iife'` they keep sloppy mode.
- With several entries and `splitting: false`, each entry gets a bundle of its own that holds every module it reaches. A module that two entries share is in both bundles and runs once in each, so its state is not shared between them. Use `splitting: true` to share it.
- With `splitting: true` across multiple chunks, the data properties of a CommonJS module's initial `exports` object whose names appear in source (`exports.x = ...`) are snapshotted once via `Reflect.getOwnPropertyDescriptor` at the first static ES module import (including default-only and side-effect imports), so a later assignment, `delete` or redefinition from another chunk does not reach subsequent importers. Getters behind such names are not invoked eagerly and run on property read; code that monkey-patches `Reflect.getOwnPropertyDescriptor` across that first ES module import is not preserved. Without splitting (or in a single-chunk bundle) the names are read when the first namespace/named importer runs. Names that the source does not show (`exports[key] = ...`) follow the object as it is when the first importer reads them, in both modes.
- An ES module that is reached only through `require()` is evaluated when the bundle starts, in dependency order. Node.js evaluates it when the `require()` call runs, and never if the call does not run.

### Direct `eval` at the top level of an ES module

In an ES module, a direct `eval` outside every function sees no `arguments`, and its `this` is `undefined`. A script has no such place. ES module code of a `cjs` bundle, and of a module loaded with `import()` in a bundle without `splitting`, runs in a function, where the eval would see the function's `arguments`. An `iife` runs it in an arrow function, where the eval would see the `this` of the script.

- The build fails when the eval is given a string literal whose code names what its place gets wrong: `eval("typeof arguments")` in a function, `eval("this")` in an arrow function. The literal may stand in parentheses and use escapes; a word inside a string of that code (`eval("'this'")`) does not count. A literal with an escape for U+0000 is treated as naming both. The message names the module, not the position of the call.
- An `iife` uses a function instead of an arrow function when a module of the bundle may read `this` outside its functions. `eval("this")` then builds, and `eval("typeof arguments")` fails.
- Code built at run time (`eval(code)`) is not checked. If it reads `this` or `arguments` there, the result differs from the ES module.
- A direct `eval` inside a function is not affected.

### Function and class names

`minify: true` shortens names, and two modules that declare the same top-level name get distinct names in the bundle (`helper` and `helper$1`). Both change what `fn.name` and `Class.name` return. Set `keepNames: true` if the program reads `.name`. It keeps the original value in both cases.

### The `iife` global

For an ES module entry, `globalName` receives an object whose properties are getters, so `Lib.count` follows a later change to an exported `let`. A copy such as `Object.assign({}, Lib)` or `const { count } = Lib` holds the value at the time of the copy. For a CommonJS entry, `globalName` receives `module.exports` itself.

### The entry of a package depends on `platform`

`platform` says where the bundle runs. It is `'node'` by default, whatever the `format`; pass `'browser'` for a web page, `createDevServer` included.

| `platform` | Conditions of `exports` and `imports` | Main fields without `exports` |
|---|---|---|
| `'node'` | `node`, `module` | `module`, `main` |
| `'browser'` | `browser`, `module` | `browser`, `module`, `main` |
| `'neutral'` | none | `module`, `main` |

`default` and `import` or `require` are always active, and `conditions: ['worker']` adds others. A `require()` does not take the `module` condition, and it prefers `main` to `module`. Only the string form of the `browser` field is read: the object form, which replaces single files of a package, is ignored.

### JSON modules are data

An imported `.json` file must be valid JSON (RFC 8259), or the build fails with the position of the error. The bundle passes its text to `JSON.parse`, so a file cannot contribute code, and a `"__proto__"` key is an ordinary property.

### Output files never follow a symbolic link

With an output directory, the build fails when a chunk, a source map or a directory between them and `outDir` is a symbolic link. `outDir` itself may be one, unless it is named inside the working directory and leads out of it.

## CLI

```bash
npx pulsec-bundle src/index.ts --outdir dist --format esm --minify --sourcemap
npx pulsec-bundle src/a.ts src/b.ts --outdir dist --splitting
npx pulsec-bundle src/index.ts --outdir dist --platform browser --conditions worker,production
npx pulsec-bundle --version
```

The `sources` of a source map are relative to the directory of the map (`--outdir`, or `outDir` in the API), and to the working directory when there is no output directory. Files given through `files` keep their names.

## License

[Apache-2.0](LICENSE)
