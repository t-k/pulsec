# @pulsec/lsp

A Language Server Protocol (3.17) server that reports the diagnostics of three Pulsec engines in one place:

| `source` | Engine | Diagnostics |
| --- | --- | --- |
| `pulsec-check` | [`@pulsec/check`](../check/README.md) | TypeScript errors (`TS2322`, ...) |
| `pulsec-lint` | [`@pulsec/lint`](../lint/README.md) | Lint rules, with quick fixes and `source.fixAll.pulsec` |
| `pulsec-analyzer` | [`@pulsec/analyzer`](../analyzer/README.md) | `pulsec/no-circular-dependency`, `pulsec/no-unused-import`, `pulsec/no-unused-export` |

The package adds no third-party dependency of its own. The type and lint engines use your project's `typescript` (a peer dependency of `@pulsec/check` and `@pulsec/lint`) and need version 5.9.3 to 6.x. With TypeScript 7 alone, only the module graph diagnostics are reported and the server shows an error message; add `"typescript-6": "npm:typescript@6"` to your dev dependencies or set `PULSEC_TS_PATH`.

## Install

```sh
npm install --save-dev @pulsec/lsp typescript@6
npx pulsec-language-server --version
```

The command is named `pulsec-language-server`. `pulsec-lsp` is the smaller, lint-only server that `@pulsec/lint` ships.

## Command line

```
pulsec-language-server [options]

  --stdio            Use stdin and stdout (default)
  --tsconfig <path>  Use this tsconfig for every document
  --config <path>    Lint configuration module (it is executed)
  --preset <name>    Built-in lint rules: recommended (default) or strict
  --no-check         Disable type diagnostics
  --no-lint          Disable lint diagnostics
  --no-analyzer      Disable module graph diagnostics
  --no-native        Never use the native checker for saved documents
  --debounce <ms>    Delay before diagnostics after a change (default 0)
  --clientProcessId <pid>
                     Stop when this process ends
  -h, --help         Show this help
  -v, -V, --version  Show the version
```

Without `--tsconfig`, the nearest `tsconfig.json` above each file is used. When it does not include the file and has `references`, as in the templates of Vite, the first referenced project that includes the file is used instead. This also decides which `paths` apply to the imports of a file. Without `--config`, the `recommended` lint rules are used. A configuration module is never discovered automatically, and it cannot be set through editor settings, because loading it executes code. The server does not start when the module has no default export or its `rules` are not an array of rule objects. The `check`, `lint`, `analyzer`, `native` and `debounceMs` settings can be changed with `workspace/didChangeConfiguration` under the `pulsec` key.

## Behavior

- Diagnostics are pushed with `textDocument/publishDiagnostics`, unless the client advertises both pull diagnostics (`textDocument.diagnostic`) and `workspace.diagnostics.refreshSupport`. Without the latter, as in Neovim 0.11, a pulling client would not learn that saving or editing another file changed its diagnostics, so the server does not offer pull diagnostics to it.
- Pulling clients are asked to pull again after a document is changed, saved or closed, and after watched files or the configuration change.
- When a change of a document is malformed or its version does not increase, the server no longer knows the text of the editor. It logs this once and reports no diagnostics and no fixes for the document until the client sends its whole text or opens it again.
- The server stops when the process given by `--clientProcessId` or the `processId` of `initialize` ends.
- When several URIs name one file, the one opened or changed last provides the buffer of the module graph.
- Module graph diagnostics follow unsaved changes in every open document. Type and lint diagnostics of a document use its unsaved text and the saved content of other files.
- A file that no module imports is treated as an entry point, and its exports are not reported. Unused exports are also not reported without a project directory, or when the project has more than 5000 source files. Exports used only outside the workspace are reported as unused.
- Circular dependencies that exist only through type imports are not reported.
- `node_modules`, `dist`, `build`, `out`, `coverage` and hidden directories are not scanned, and watched file events inside them are ignored.

## Performance

Only the edited document is type checked and linted. The TypeScript program is reused from one edit to the next, and also when another document of the same tsconfig is edited, provided that both files are saved on disk and included in the tsconfig. Creating, deleting or changing any other file that the program depends on rebuilds it.

The published `didChange` latency of a few milliseconds is measured on a 5-module workspace (`scripts/bench-new-packages.mts`). In real projects an edit takes longer, depending on the size of the project and on the types that the document uses: TypeScript creates a new type checker for every edit, and the files that the program read are compared with the disk. Use `--debounce` to wait for a pause in typing.

### Saved documents

A document whose text equals its file, as after opening or saving it, is first given to the native `pulsec-check-c`, which checks and lints the project on disk in separate processes. The server keeps answering in the meantime, and an edit discards the run. No TypeScript program is created unless one of these holds:

- The document has unsaved changes. The checker reads files from disk, and the server never writes to them.
- `pulsec-check-c` is not available for the platform, does not support something in the project, or fails.
- The document is not a TypeScript file that the tsconfig includes, is a declaration file, starts with a byte order mark, or has unusual line terminators.
- Lint uses custom rules.

`--no-native`, `PULSEC_CHECK_NO_NATIVE=1`, `PULSEC_LINT_NO_NATIVE=1` and `PULSEC_TS_PATH` turn it off. TypeScript is still loaded, to determine the files of the project and the extent of lint problems. The checker reports only where a type error starts, so the marked range is the first token until the document is edited. The same goes for `no-misused-promises` and `no-unnecessary-condition`. Results are cached in a private directory below the system's temporary directory.

## Editor setup

### Neovim 0.11+

```lua
vim.lsp.config('pulsec', {
  cmd = { 'node_modules/.bin/pulsec-language-server', '--stdio' },
  filetypes = { 'typescript', 'typescriptreact', 'javascript', 'javascriptreact' },
  root_markers = { 'tsconfig.json', 'package.json', '.git' },
})
vim.lsp.enable('pulsec')
```

The relative path in `cmd` is resolved against Neovim's working directory; start Neovim in the project directory or use an absolute path.

### Neovim with nvim-lspconfig (0.10)

```lua
local configs = require('lspconfig.configs')
if not configs.pulsec then
  configs.pulsec = {
    default_config = {
      cmd = { 'node_modules/.bin/pulsec-language-server', '--stdio' },
      filetypes = { 'typescript', 'typescriptreact', 'javascript', 'javascriptreact' },
      root_dir = require('lspconfig.util').root_pattern('tsconfig.json', 'package.json', '.git'),
    },
  }
end
require('lspconfig').pulsec.setup({})
```

### VS Code

The repository contains an [extension](https://github.com/t-k/pulsec/tree/main/editors/vscode#readme) that finds and starts this server. To write your own, a minimal local extension needs these two files and `npm install vscode-languageclient`.

`package.json`:

```json
{
  "name": "pulsec-language-client",
  "version": "0.0.1",
  "publisher": "local",
  "engines": { "vscode": "^1.96.0" },
  "main": "./extension.js",
  "activationEvents": ["onLanguage:typescript", "onLanguage:typescriptreact", "onLanguage:javascript", "onLanguage:javascriptreact"],
  "capabilities": { "untrustedWorkspaces": { "supported": false } },
  "dependencies": { "vscode-languageclient": "^9.0.1" }
}
```

`extension.js`:

```js
const { join } = require('node:path')
const vscode = require('vscode')
const { LanguageClient } = require('vscode-languageclient/node')

let client

exports.activate = async () => {
  const folder = vscode.workspace.workspaceFolders?.[0]
  if (!folder || !vscode.workspace.isTrusted) return
  // The script behind the `pulsec-language-server` command, run with the editor's Node.js.
  const server = join(folder.uri.fsPath, 'node_modules/@pulsec/lsp/dist/bin/pulsec-lsp.mjs')
  client = new LanguageClient(
    'pulsec',
    'Pulsec',
    {
      command: process.execPath,
      args: [server, '--stdio'],
      options: { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    },
    {
      documentSelector: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].map((language) => ({
        language,
        scheme: 'file',
      })),
    },
  )
  await client.start()
}

exports.deactivate = () => client?.stop()
```

To fix lint problems on save, add this to your settings:

```json
{ "editor.codeActionsOnSave": { "source.fixAll.pulsec": "explicit" } }
```

### Zed

Zed also registers new language servers through extensions. Create a directory with these files and run `zed: install dev extension` (Rust installed through rustup is required).

`extension.toml`:

```toml
id = "pulsec"
name = "Pulsec"
version = "0.0.1"
schema_version = 1
authors = ["you"]
description = "Pulsec language server"

[language_servers.pulsec]
name = "Pulsec"
languages = ["TypeScript", "TSX", "JavaScript"]
```

`Cargo.toml` (use the current `zed_extension_api` version from crates.io):

```toml
[package]
name = "pulsec-zed"
version = "0.0.1"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
zed_extension_api = "0.7"
```

`src/lib.rs`:

```rust
use zed_extension_api::{self as zed, LanguageServerId, Result};

struct Pulsec;

impl zed::Extension for Pulsec {
    fn new() -> Self {
        Pulsec
    }

    fn language_server_command(&mut self, _id: &LanguageServerId, worktree: &zed::Worktree) -> Result<zed::Command> {
        // The script behind the `pulsec-language-server` command, run with Zed's Node.js.
        let server = format!("{}/node_modules/@pulsec/lsp/dist/bin/pulsec-lsp.mjs", worktree.root_path());
        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![server, "--stdio".into()],
            env: Default::default(),
        })
    }
}

zed::register_extension!(Pulsec);
```

## Programmatic API

ESM and CommonJS are supported.

```js
import { startServer, diagnoseDocument } from '@pulsec/lsp'
import { pathToFileURL } from 'node:url'

// Serve over any pair of streams.
const server = startServer({ input: process.stdin, output: process.stdout, debounceMs: 50 })
server.closed.then((code) => process.exit(code))

// Or diagnose one buffer.
const diagnostics = diagnoseDocument(pathToFileURL('src/a.ts').href, 'debugger\n', { roots: [process.cwd()] })
```

`createDiagnosticsEngine()` keeps the module graph between calls. Register unsaved buffers with `setOverlay()`; `modules()` only reads the graph. `nativeSource()` asks `pulsec-check-c` about a saved document, and `source()` a TypeScript program; the `backend` of their results tells them apart. `diagnoseDocument()` always uses a program. The `onSource` option of `startServer()` reports the backend of every computation. `TextDocument`, `encodeMessage` and `createMessageReader` are exported for tests and custom transports.

## License

Apache-2.0
