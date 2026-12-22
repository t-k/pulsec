# Pulsec for VS Code

Shows the diagnostics of [`@pulsec/lsp`](https://github.com/t-k/pulsec/tree/main/packages/lsp#readme) for TypeScript and JavaScript: type errors, lint problems with quick fixes, and module graph problems. The extension is thin. It finds the language server, starts it, and passes the settings on.

## Requirements

Install the server in your workspace.

```sh
npm install --save-dev @pulsec/lsp typescript@6
```

The extension uses the first server that it finds:

1. `@pulsec/lsp` in the `node_modules` of a workspace folder
2. the absolute path in `pulsec.lsp.path`
3. `pulsec-language-server` on `PATH`

A server that is a script runs with the Node.js of the editor. One server handles all folders of a window. The command `pulsec-lsp` belongs to `@pulsec/lint`. It only lints, and this extension does not use it.

The server is code of the workspace, so the extension stays off until you trust the workspace.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `pulsec.enable` | `true` | Run the language server |
| `pulsec.lsp.path` | | Absolute path to the server, when the workspace has none |
| `pulsec.lint.enable` | `true` | Report lint problems |
| `pulsec.lint.preset` | `recommended` | Built-in rules: `recommended` or `strict` |
| `pulsec.config` | | Absolute path to a lint configuration module, which is executed and replaces the preset |
| `pulsec.tsconfig` | | Absolute path to the tsconfig for every document |
| `pulsec.trace.server` | `off` | Log the protocol messages |

The server restarts when one of them changes, except for `pulsec.trace.server`. **Pulsec: Restart Language Server** restarts it by hand. The paths can only be set in user settings, not by a workspace.

`pulsec.lint.preset: strict` needs a server with the `--preset` option. Older ones do not start with it.

To fix lint problems on save:

```json
{ "editor.codeActionsOnSave": { "source.fixAll.pulsec": "explicit" } }
```

VS Code reports type errors itself as well. Set `typescript.validate.enable` to `false` to see each of them once.

## Development

This directory is not part of the npm workspaces of the repository.

```sh
npm install
npm run compile
code --extensionDevelopmentPath="$PWD"
npm run package
```

`npm test` needs no installation here. It uses the TypeScript of the repository.
