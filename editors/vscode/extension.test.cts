const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { runInNewContext } = require('node:vm')
const ts = require('typescript')

/** Runs a source file the way the compiled extension runs, with `mocks` in place of the editor's modules. */
function load(name, mocks = {}, env = {}) {
  const { outputText } = ts.transpileModule(readFileSync(join(__dirname, 'src', name + '.ts'), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  })
  const exports: any = {}
  runInNewContext(outputText, {
    exports,
    module: { exports },
    require: id => mocks[id] ?? (id === './server' ? load('server') : require(id)),
    process: { execPath: 'electron', env, platform: process.platform },
  })
  return exports
}

const SCRIPT = join('node_modules', '@pulsec', 'lsp', 'dist', 'bin', 'pulsec-lsp.mjs')
const SHIM = join('node_modules', '.bin', 'pulsec-language-server')

function directory(t, ...files) {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-vscode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), '')
  }
  return dir
}

test('the server of the workspace wins over the setting, and the setting over PATH', t => {
  const { findServer } = load('server')
  const find = options => ({ ...findServer({ folders: [], configured: '', searchPath: [], platform: 'linux', ...options }) })
  const [empty, installed, linked] = [directory(t), directory(t, SCRIPT, SHIM), directory(t, SHIM)]
  const configured = resolve('server.mjs')
  assert.deepEqual(find({ folders: [empty, installed], configured }), { path: join(installed, SCRIPT), script: true })
  assert.deepEqual(find({ folders: [linked], configured }), { path: join(linked, SHIM), script: false })
  assert.deepEqual(find({ folders: [empty], configured }), { path: configured, script: true })
  assert.deepEqual(find({ configured: resolve('server') }), { path: resolve('server'), script: false })
  assert.deepEqual(find({ folders: [empty] }), { path: 'pulsec-language-server', script: false })
  assert.throws(() => find({ configured: 'server.mjs' }), /absolute path/)
  assert.throws(() => find({ configured: resolve('server.cmd') }), /shell wrapper/)
  // Windows cannot start the command file, so the script next to it is used.
  assert.deepEqual(find({ folders: [linked], searchPath: ['', empty, installed], platform: 'win32' }), {
    path: join(installed, SCRIPT),
    script: true,
  })
})

test('settings become arguments', () => {
  const { serverArguments } = load('server')
  const args = options => [...serverArguments({ lint: true, preset: 'recommended', config: '', tsconfig: '', ...options })]
  const [config, tsconfig] = [resolve('config.mjs'), resolve('tsconfig.json')]
  assert.deepEqual(args({}), ['--stdio'])
  assert.deepEqual(args({ preset: 'strict' }), ['--stdio', '--preset', 'strict'])
  assert.deepEqual(args({ preset: 'strict', lint: false }), ['--stdio', '--no-lint'])
  assert.deepEqual(args({ preset: 'strict', config, tsconfig }), ['--stdio', '--config', config, '--tsconfig', tsconfig])
  assert.throws(() => args({ config: 'relative.mjs' }), /pulsec\.config must be an absolute path/)
  assert.throws(() => args({ tsconfig: 'tsconfig.json' }), /pulsec\.tsconfig must be an absolute path/)
})

function editor(t, values = {}) {
  const folder = directory(t, SCRIPT)
  const state: any = { settings: values, clients: [], errors: [], commands: {}, failing: false, folder }
  const workspace: any = {
    isTrusted: true,
    workspaceFolders: [{ uri: { scheme: 'vscode-vfs', fsPath: '/remote' } }, { uri: { scheme: 'file', fsPath: folder } }],
    getConfiguration: () => ({ get: (key, fallback) => state.settings[key] ?? fallback }),
    onDidChangeConfiguration: listener => ((state.configure = listener), { dispose() {} }),
  }
  class LanguageClient {
    running = false
    server: any
    constructor(id, name, server) {
      this.server = server
      state.clients.push(this)
    }
    async start() {
      assert.ok(!state.clients.some(other => other.running), 'only one server at a time')
      if (state.failing) throw new Error('no such file')
      this.running = true
    }
    async stop() {
      this.running = false
    }
  }
  const extension = load('extension', {
    vscode: {
      workspace,
      window: { showErrorMessage: async message => void state.errors.push(message) },
      commands: { registerCommand: (name, run) => ((state.commands[name] = run), { dispose() {} }) },
    },
    'vscode-languageclient/node': { LanguageClient },
  }, { KEEP: '1' })
  const running = () => state.clients.filter(client => client.running)
  return { state, workspace, running, activate: () => extension.activate({ subscriptions: [] }), deactivate: extension.deactivate }
}

test('only trusted workspaces launch the server', async t => {
  const { state, workspace, running, activate, deactivate } = editor(t)
  workspace.isTrusted = false
  await activate()
  assert.equal(state.clients.length, 0)
  workspace.isTrusted = true
  await state.commands['pulsec.restartServer']()
  assert.equal(running().length, 1)
  const { command, args, options } = running()[0].server
  assert.equal(command, 'electron')
  assert.deepEqual([...args], [join(state.folder, SCRIPT), '--stdio'])
  assert.deepEqual({ ...options.env }, { KEEP: '1', ELECTRON_RUN_AS_NODE: '1' })
  await deactivate()
  assert.equal(running().length, 0)
})

test('restarts do not overlap, and failures are shown', async t => {
  const { state, running, activate, deactivate } = editor(t)
  await activate()
  const restart = state.commands['pulsec.restartServer']
  await Promise.all([restart(), restart(), restart()])
  assert.equal(state.clients.length, 4)
  assert.equal(running().length, 1)
  state.settings = { 'lint.preset': 'strict' }
  state.configure({ affectsConfiguration: name => name === 'pulsec.lint' })
  state.configure({ affectsConfiguration: name => name === 'pulsec.trace.server' })
  await restart()
  assert.equal(state.clients.length, 6)
  assert.ok([...running()[0].server.args].includes('strict'))
  state.settings = { tsconfig: 'relative.json' }
  await restart()
  assert.equal(running().length, 0)
  state.settings = {}
  state.failing = true
  await restart()
  assert.equal(running().length, 0)
  assert.equal(state.errors.length, 2)
  assert.match(state.errors[0], /absolute path/)
  assert.match(state.errors[1], /did not start.*no such file/)
  state.failing = false
  state.settings = { enable: false }
  await restart()
  assert.equal(running().length, 0)
  state.settings = {}
  await restart()
  assert.equal(running().length, 1)
  await deactivate()
  assert.equal(running().length, 0)
})
