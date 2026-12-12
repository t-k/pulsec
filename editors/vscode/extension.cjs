const { isAbsolute } = require('node:path')
const vscode = require('vscode')
const { LanguageClient } = require('vscode-languageclient/node')

let client

exports.activate = async () => {
  if (!vscode.workspace.isTrusted) return
  const config = vscode.workspace.getConfiguration('pulsec')
  const args = [require.resolve('@pulsec/lint/lsp'), '--stdio']
  for (const key of ['config', 'tsconfig']) {
    const value = config.get(key)
    if (!value) continue
    if (!isAbsolute(value)) throw new Error('pulsec.' + key + ' must be an absolute path')
    args.push('--' + key, value)
  }
  const server = {
    command: process.execPath,
    args,
    options: { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
  }
  const languages = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact']
  client = new LanguageClient('pulsec', 'Pulsec Lint', server, {
    documentSelector: languages.map(language => ({ language, scheme: 'file' })),
  })
  await client.start()
}

exports.deactivate = () => client?.stop()
