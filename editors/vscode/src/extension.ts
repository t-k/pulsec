import { delimiter } from 'node:path'
import * as vscode from 'vscode'
import { LanguageClient } from 'vscode-languageclient/node'
import { COMMAND, findServer, serverArguments } from './server'

const LANGUAGES = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact']
/** The language client itself follows changes of `pulsec.trace.server`. */
const RESTARTING_SETTINGS = ['enable', 'lsp.path', 'lint', 'config', 'tsconfig'].map((name) => `pulsec.${name}`)

let client: LanguageClient | undefined
let last: Promise<void> = Promise.resolve()

/** Starts and stops run one after the other, so that no server is left behind. */
function enqueue(step: () => Promise<void>): Promise<void> {
  last = last.then(step).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    void vscode.window.showErrorMessage(`Pulsec: ${reason}`)
  })
  return last
}

async function stop(): Promise<void> {
  const running = client
  client = undefined
  try {
    await running?.stop()
  } catch {
    // It never started, or has already ended.
  }
}

async function start(): Promise<void> {
  const settings = vscode.workspace.getConfiguration('pulsec')
  // The server is code of the workspace.
  if (!vscode.workspace.isTrusted || !settings.get('enable', true)) return
  const args = serverArguments({
    lint: settings.get('lint.enable', true),
    preset: settings.get('lint.preset', 'recommended'),
    config: settings.get('config', ''),
    tsconfig: settings.get('tsconfig', ''),
  })
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file')
  const server = findServer({
    folders: folders.map(({ uri }) => uri.fsPath),
    configured: settings.get('lsp.path', ''),
    searchPath: (process.env.PATH ?? process.env.Path ?? '').split(delimiter),
    platform: process.platform,
  })
  const executable = server.script
    ? // The editor's own Node.js.
      {
        command: process.execPath,
        args: [server.path, ...args],
        options: { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
      }
    : { command: server.path, args }
  client = new LanguageClient('pulsec', 'Pulsec', executable, {
    documentSelector: LANGUAGES.map((language) => ({ language, scheme: 'file' })),
  })
  try {
    await client.start()
  } catch (error) {
    await stop()
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      server.path === COMMAND
        ? `${COMMAND} was not found. Run "npm install --save-dev @pulsec/lsp" in the workspace, or set pulsec.lsp.path. (${reason})`
        : `${server.path} did not start. (${reason})`,
    )
  }
}

const restart = (): Promise<void> =>
  enqueue(async () => {
    await stop()
    await start()
  })

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  context.subscriptions.push(
    vscode.commands.registerCommand('pulsec.restartServer', restart),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (RESTARTING_SETTINGS.some((name) => event.affectsConfiguration(name))) void restart()
    }),
  )
  await restart()
}

export const deactivate = (): Promise<void> => enqueue(stop)
