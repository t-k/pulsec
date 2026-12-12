# Pulsec Lint for VS Code

In this directory run `npm install --install-links` to copy the local lint package and install the language client. Launch a development host with `code --extensionDevelopmentPath="$PWD"` in a trusted workspace. Reinstall after changing the local package. Open a TypeScript file containing `debugger;` to inspect the diagnostic and available quick fixes.

The extension launches the included server over stdio. It runs the recommended rules on open and on each full document update. Only the current document uses its unsaved contents. Imported files come from disk. Change the application settings `pulsec.config` and `pulsec.tsconfig` to absolute paths to supply custom rules and a TypeScript project. Reload the window to apply changes. Configuration modules execute in the server process. Only select files you trust.

Other editors can run `pulsec-lsp --stdio` with optional `--config` and `--tsconfig` arguments. The server uses UTF-16 offsets, full document synchronization and versioned quick fixes.
