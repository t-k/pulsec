# @pulsec/check

TypeScript diagnostics for Node.js with project reuse and optional persistent caching. This experimental workspace package uses the TypeScript 5.9.3 or 6.x compiler API. It does not provide an independent implementation of the TypeScript type system.

## CLI

```sh
node packages/check/bin/pulsec-check.mjs -p tsconfig.json
node packages/check/bin/pulsec-check.mjs --project . --cache-dir .check-cache --json
node packages/check/bin/pulsec-check.mjs -p tsconfig.json --watch
```

With no project or files, the CLI checks tsconfig.json in the working directory. A project can be a config path or its directory. Explicit files are added to the configured root set. With only file paths, the defaults include strict checking, ESNext target, NodeNext resolution, JS support, preserved JSX and no automatic ambient type packages. Checking never emits JS, declarations or build info. It checks one program and consumes referenced projects through their declarations. Build referenced projects separately if needed.

JSON diagnostics have numeric TypeScript codes, categories and flattened messages. When present, paths are absolute, lines and columns are one-based and start offsets are zero-based UTF-16 positions in TypeScript's BOM-free view. The CLI exits with 0 on success, 1 on compiler errors or 2 on invocation or runtime failure. Watch polls every 300ms and prints changed diagnostic sets.

## API

```ts
import { checkFiles, checkText, createProject } from '@pulsec/check'

const project = createProject({ tsconfig: 'tsconfig.json', cacheDir: '.check-cache' })
const diagnostics = project.check()
const program = project.getProgram()
const checker = program.getTypeChecker()
const stats = project.stats
const inMemory = checkText('const x: number = "bad"', { fileName: 'input.ts' })
const oneShot = checkFiles(['src/index.ts'])
```

Use the returned Program as read-only. An in-memory overlay is confined to that call. A one-shot check without caching skips snapshot recording. Repeated project checks track file contents, absent module candidates, directory listings and resolution queries. A change causes the program to be rebuilt, with unchanged syntax trees reused when compatible. Unchanged results can be replayed in a fresh process without loading the TypeScript compiler. The first call to getProgram after disk replay materializes a program.

Use a trusted local directory outside your source inputs for cacheDir. Cache records contain diagnostics, paths and fingerprints. They assume stable files during a call and a consistent TypeScript installation. Remove that directory to discard cached data. Changes to the TypeScript version, root files, project, or working directory select separate entries.

To share type information with lint rules, use the lint package's createProject and call check(files) and lint(files) with the same paths. See the [benchmark protocol](bench/README.md) and [replay model](../../verification/lean/README.md) in the repository.
