const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { runInNewContext } = require('node:vm')

test('only trusted workspaces launch the server with explicit absolute settings', async () => {
  const settings = { config: 'relative.mjs', tsconfig: resolve('tsconfig.json') }
  const workspace = { isTrusted: false, getConfiguration: () => ({ get: key => settings[key] }) }
  let running = false
  let command
  class LanguageClient {
    constructor(id, name, server) { command = server }
    start() { running = true }
    stop() { running = false }
  }
  const extension = {}
  const load = name => {
    if (name === 'vscode') return { workspace }
    if (name === 'vscode-languageclient/node') return { LanguageClient }
    return require(name)
  }
  load.resolve = name => {
    assert.equal(name, '@pulsec/lint/lsp')
    return 'server.mjs'
  }
  runInNewContext(readFileSync(join(__dirname, 'extension.cjs'), 'utf8'), {
    require: load, exports: extension, process: { execPath: 'electron', env: {} },
  })
  await extension.activate()
  assert.equal(command, undefined)
  workspace.isTrusted = true
  await assert.rejects(extension.activate(), /absolute path/)
  settings.config = resolve('config.mjs')
  await extension.activate()
  assert.equal(running, true)
  assert.equal(command.command, 'electron')
  assert.equal(command.options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.deepEqual([...command.args], ['server.mjs', '--stdio', '--config', settings.config, '--tsconfig', settings.tsconfig])
  await extension.deactivate()
  assert.equal(running, false)
})
