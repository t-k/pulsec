import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { strict as strictRules } from '@pulsec/lint'
import { createDiagnosticsEngine, createMessageReader, encodeMessage, startServer, TextDocument } from '../dist/index.mjs'
import { fileMatcher, nativeCacheDirectory, parseNativeOutput } from '../dist/native.mjs'
import { pathKey } from '../dist/program.mjs'

const bin = fileURLToPath(new URL('../dist/bin/pulsec-lsp.mjs', import.meta.url))
const checker = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const needsChecker = { skip: !existsSync(checker) && 'pulsec-check-c is not built' }
// A stand-in for the checker is a script with a shebang.
const needsShebang = { skip: process.platform === 'win32' && 'scripts are not executable' }

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    strict: true,
    noEmit: true,
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    types: [],
  },
  include: ['src'],
})

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name]
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value as string
  }
}

function workspace(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-lsp-native-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Neither the caller's settings nor its cache take part.
  const temporary = join(dir, 'tmp')
  mkdirSync(temporary)
  setEnv(t, {
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    PULSEC_TS_PATH: undefined,
    PULSEC_CHECK_NO_NATIVE: undefined,
    PULSEC_LINT_NO_NATIVE: undefined,
    PULSEC_CHECK_C_BIN: undefined,
  })
  const ws = {
    dir,
    at: (name) => join(dir, name),
    uri: (name) => pathToFileURL(join(dir, name)).href,
    write(name, text) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), text)
    },
    read: (name) => readFileSync(join(dir, name), 'utf8'),
  }
  for (const [name, text] of Object.entries({ 'tsconfig.json': TSCONFIG, ...files })) ws.write(name, text)
  return ws
}

/**
 * Replaces the checker with a script that records its arguments and then runs `body`, in which
 * `command` is `check` or `lint` and `reply(status, entries)` ends it. Returns the recorded calls.
 */
function fakeChecker(t, ws, body) {
  const script = ws.at('checker.cjs')
  const log = ws.at('calls.log')
  writeFileSync(
    script,
    `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
const command = args[0]
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const reply = (status, entries = []) => process.stdout.write(JSON.stringify(entries), () => process.exit(status))
${body}
`,
  )
  chmodSync(script, 0o755)
  setEnv(t, { PULSEC_CHECK_C_BIN: script })
  return () => {
    if (!existsSync(log)) return []
    const text = readFileSync(log, 'utf8')
    if (!text.endsWith('\n')) return []
    return text
      .slice(0, -1)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
}

const entry = (fileName, line, column, rest) => ({ fileName, line, column, message: 'from the checker', ...rest })
const engineFor = (ws, options = {}) => createDiagnosticsEngine({ roots: [ws.dir], analyzer: false, ...options })
const documentOf = (ws, name, text = ws.read(name)) => new TextDocument(ws.uri(name), 1, text)
const codes = (diagnostics) => diagnostics.map((d) => d.code).sort()

async function open(t, ws, options = {}, capabilities = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const events = []
  const server = startServer({ input, output, analyzer: false, onSource: (event) => events.push(event), ...options })
  t.after(() => server.dispose())
  const messages = []
  const checks = new Set<() => void>()
  const reader = createMessageReader({
    onMessage(message) {
      messages.push(message)
      for (const check of [...checks]) check()
    },
    onError: (reason) => assert.fail(reason),
  })
  output.on('data', (chunk) => reader.push(chunk))
  const waitFor = (predicate, from = 0): Promise<any> =>
    new Promise((settle, reject) => {
      const check = () => {
        const found = messages.slice(from).find(predicate)
        if (!found) return
        clearTimeout(timer)
        checks.delete(check)
        settle(found)
      }
      const timer = setTimeout(() => {
        checks.delete(check)
        reject(new Error('timeout; received ' + JSON.stringify(messages.slice(from))))
      }, 30_000)
      checks.add(check)
      check()
    })
  let nextId = 0
  const send = (message) => input.write(encodeMessage({ jsonrpc: '2.0', ...message }))
  const client = {
    messages,
    events,
    server,
    backends: () => events.map((event) => event.backend),
    notify: (method, params = {}) => send({ method, params }),
    request(method, params = {}) {
      const id = ++nextId
      send({ id, method, params })
      return waitFor((m) => m.id === id && !m.method)
    },
    /** The diagnostics published for one version of a document. */
    async published(uri, version, from = 0) {
      const message = await waitFor(
        (m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.version === version,
        from,
      )
      return message.params.diagnostics
    },
    open: (name, text = ws.read(name)) =>
      client.notify('textDocument/didOpen', {
        textDocument: { uri: ws.uri(name), version: 1, languageId: 'typescript', text },
      }),
    change: (name, version, text) =>
      client.notify('textDocument/didChange', { textDocument: { uri: ws.uri(name), version }, contentChanges: [{ text }] }),
    save: (name) => client.notify('textDocument/didSave', { textDocument: { uri: ws.uri(name) } }),
    pull: (name) => client.request('textDocument/diagnostic', { textDocument: { uri: ws.uri(name) } }),
  }
  await client.request('initialize', { rootUri: pathToFileURL(ws.dir).href, capabilities })
  client.notify('initialized')
  return client
}

const PULL = { textDocument: { diagnostic: {} }, workspace: { diagnostics: { refreshSupport: true } } }

async function until(condition) {
  const deadline = Date.now() + 30_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timeout')
    await new Promise((settle) => setTimeout(settle, 5))
  }
}

test('the output of the checker is only accepted as a whole', () => {
  const good = entry('/a.ts', 1, 1, { code: 2322 })
  assert.deepEqual(parseNativeOutput('', 0), [])
  assert.deepEqual(parseNativeOutput('[]\n', 0), [])
  assert.deepEqual(parseNativeOutput(JSON.stringify([good]), 1), [good])
  for (const [output, status] of [
    ['[]', 2],
    [JSON.stringify([good]), 2],
    ['[]', null],
    ['[]', 'ENOENT'],
    // The status and the output contradict each other.
    ['', 1],
    ['[]', 1],
    [JSON.stringify([good]), 0],
    ['[', 0],
    ['{}', 0],
    // A diagnostic of the project, and malformed ones.
    [JSON.stringify([good, { code: 5083, message: 'Cannot read file.' }]), 1],
    [JSON.stringify([{ ...good, line: 0 }]), 1],
    [JSON.stringify([{ ...good, column: '1' }]), 1],
    [JSON.stringify([{ ...good, message: undefined }]), 1],
    ['[null]', 1],
  ] as const) {
    assert.equal(parseNativeOutput(output, status), undefined, `${status}: ${output}`)
  }
})

test('paths are compared the way the platform does', (t) => {
  assert.equal(pathKey('C:\\Work\\Src\\A.ts', 'win32'), pathKey('c:/work/src/a.ts', 'win32'))
  assert.notEqual(pathKey('/work/A.ts', 'linux'), pathKey('/work/a.ts', 'linux'))
  const ws = workspace(t, { 'src/a.ts': '', 'src/b.ts': '' })
  const matches = fileMatcher(ws.at('src/a.ts'))
  assert.equal(matches(ws.at('src/a.ts')), true)
  assert.equal(matches(ws.at('src/../src/a.ts')), true)
  assert.equal(matches(ws.at('src/b.ts')), false)
  assert.equal(matches(ws.at('src/missing.ts')), false)
  if (process.platform === 'win32') {
    assert.equal(matches(ws.at('src/a.ts').toUpperCase()), true)
  } else {
    symlinkSync(ws.at('src'), ws.at('link'))
    assert.equal(fileMatcher(ws.at('link/a.ts'))(ws.at('src/a.ts')), true)
  }
})

test('the cache directory belongs to one project, one binary, and one user', needsShebang, (t) => {
  const ws = workspace(t, { 'one/tsconfig.json': '{}', 'two/tsconfig.json': '{}', bin: 'v1' })
  const directory = (project) => nativeCacheDirectory(ws.at(`${project}/tsconfig.json`), ws.at('bin'))
  const one = directory('one')!
  assert.ok(one.startsWith(ws.at('tmp')))
  assert.equal(directory('one'), one)
  assert.notEqual(directory('two'), one)
  ws.write('bin', 'version 2')
  assert.notEqual(directory('one'), one)
  // Old results do not pile up.
  const current = directory('one')!
  mkdirSync(current)
  for (let i = 0; i < 65; i++) writeFileSync(join(current, `${i}.cache`), '')
  directory('one')
  assert.equal(readdirSync(current).length, 32)
  // Others could write here, or have put a link in its place.
  const base = dirname(current)
  chmodSync(base, 0o777)
  assert.equal(directory('one'), undefined)
  rmSync(base, { recursive: true })
  mkdirSync(ws.at('elsewhere'), { mode: 0o700 })
  symlinkSync(ws.at('elsewhere'), base)
  assert.equal(directory('one'), undefined)
})

test('a saved document is diagnosed without a program', needsShebang, async (t) => {
  const text = 'const s = "😀"; debugger\nexport const value: number = s\n'
  const ws = workspace(t, { 'src/a.ts': text, 'src/b.ts': 'export {}\n' })
  // TypeScript knows no such code, so it can only come from the checker.
  const calls = fakeChecker(t, ws, `
const file = ${JSON.stringify(ws.at('src/a.ts'))}
const other = ${JSON.stringify(ws.at('src/b.ts'))}
if (command === 'check') reply(1, [
  { fileName: other, line: 1, column: 1, code: 1, category: 'error', message: 'elsewhere' },
  { fileName: file, line: 2, column: 14, code: 99999, category: 'warning', message: 'from the checker',
    related: [{ fileName: other, line: 1, column: 1, code: 0, category: 'message', message: 'see here' }] },
])
else reply(1, [{ fileName: file, line: 1, column: 17, ruleId: 'no-debugger', message: 'Unexpected debugger statement.' }])
`)
  const c = await open(t, ws)
  const uri = ws.uri('src/a.ts')
  c.open('src/a.ts')
  const diagnostics = await c.published(uri, 1)
  assert.deepEqual(diagnostics, [
    {
      range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
      severity: 2,
      code: 'TS99999',
      source: 'pulsec-check',
      message: 'from the checker',
      relatedInformation: [
        {
          location: {
            uri: ws.uri('src/b.ts'),
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
          },
          message: 'see here',
        },
      ],
    },
    {
      // UTF-16 columns, and the end that only a syntax tree knows.
      range: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } },
      severity: 2,
      code: 'no-debugger',
      source: 'pulsec-lint',
      message: 'Unexpected debugger statement.',
    },
  ])
  assert.deepEqual(c.events, [{ uri, version: 1, backend: 'native' }])
  const action = await c.request('textDocument/codeAction', {
    textDocument: { uri },
    range: diagnostics[1].range,
    context: { diagnostics: [], only: ['quickfix'] },
  })
  assert.deepEqual(action.result[0].edit.changes[uri], [{ range: diagnostics[1].range, newText: ';' }])
  const [check, lint] = calls().sort()
  assert.deepEqual(check.slice(0, 4), ['check', '-p', ws.at('tsconfig.json'), '--json'])
  assert.equal(check[4], '--cache-dir')
  assert.ok(check[5].startsWith(ws.at('tmp')))
  assert.deepEqual(lint.slice(0, 6), ['lint', '-p', ws.at('tsconfig.json'), '--json', '--rule', 'no-debugger,no-floating-promises'])
})

test('unsaved changes are checked by a program, and never written to disk', needsShebang, async (t) => {
  const saved = 'export const value: number = 1\n'
  const ws = workspace(t, { 'src/a.ts': saved })
  const calls = fakeChecker(t, ws, 'reply(0)')
  const c = await open(t, ws)
  const uri = ws.uri('src/a.ts')
  c.open('src/a.ts')
  assert.deepEqual(await c.published(uri, 1), [])
  assert.equal(calls().length, 2)
  c.change('src/a.ts', 2, 'export const value: number = ""\n')
  assert.deepEqual(codes(await c.published(uri, 2)), ['TS2322'])
  assert.equal(ws.read('src/a.ts'), saved)
  assert.equal(calls().length, 2)
  // Going back to the saved text makes the disk the truth again.
  c.change('src/a.ts', 3, saved)
  assert.deepEqual(await c.published(uri, 3), [])
  assert.deepEqual(c.backends(), ['native', 'ts', 'native'])
  // So does saving.
  const next = 'export const value = 2\n'
  c.change('src/a.ts', 4, next)
  await c.published(uri, 4)
  ws.write('src/a.ts', next)
  c.save('src/a.ts')
  await until(() => c.events.length === 5)
  assert.deepEqual(c.backends().slice(3), ['ts', 'native'])
})

test('whatever the checker cannot answer goes to a program', needsShebang, async (t) => {
  const text = 'export const value: number = ""\ndebugger\n'
  const file = (ws) => JSON.stringify(ws.at('src/a.ts'))
  const bodies = {
    'declined': () => 'reply(2)',
    'declined with partial diagnostics': (ws) => `reply(2, [{ fileName: ${file(ws)}, line: 1, column: 1, code: 1, message: 'x' }])`,
    'only lint declined': (ws) =>
      `command === 'lint' ? reply(2) : reply(1, [{ fileName: ${file(ws)}, line: 1, column: 1, code: 1, message: 'x' }])`,
    'crashed': () => 'process.kill(process.pid, "SIGKILL")',
    'no JSON': () => 'process.stdout.write("oops")',
    'a position that the text does not have': (ws) =>
      `command === 'lint' ? reply(0) : reply(1, [{ fileName: ${file(ws)}, line: 1, column: 500, code: 1, message: 'x' }])`,
    'a lint report where no such statement is': (ws) =>
      `command === 'check' ? reply(0) : reply(1, [{ fileName: ${file(ws)}, line: 1, column: 1, ruleId: 'no-debugger', message: 'x' }])`,
    'a rule that was not asked for': (ws) =>
      `command === 'check' ? reply(0) : reply(1, [{ fileName: ${file(ws)}, line: 2, column: 1, ruleId: 'other', message: 'x' }])`,
    'the file changed meanwhile': (ws) =>
      `require('node:fs').appendFileSync(${file(ws)}, '// changed\\n'); reply(0)`,
  }
  for (const [name, body] of Object.entries(bodies)) {
    await t.test(name, async (t) => {
      const ws = workspace(t, { 'src/a.ts': text })
      const calls = fakeChecker(t, ws, body(ws))
      const c = await open(t, ws)
      c.open('src/a.ts')
      assert.deepEqual(codes(await c.published(ws.uri('src/a.ts'), 1)), ['TS2322', 'no-debugger'])
      assert.deepEqual(c.backends(), ['ts'])
      assert.equal(calls().length, 2)
      assert.ok(!c.messages.some((m) => m.method?.startsWith('window/')), 'nothing is shown to the user')
    })
  }
})

test('documents that the checker would judge differently are not given to it', needsShebang, async (t) => {
  const ws = workspace(t, {
    'src/a.ts': 'export {}\n',
    'src/types.d.ts': 'declare const x: number\n',
    'src/bom.ts': '\ufeffexport {}\n',
    'src/lines.ts': 'export {}\r// old\r',
    'src/separator.ts': 'export const s = "\u2028"\n',
    'src/a.js': 'export {}\n',
    'outside.ts': 'export {}\n',
    'bare/a.ts': 'export {}\n',
    'broken/tsconfig.json': '{ "compilerOptions": { "target": "nope" } }',
    'broken/a.ts': 'export {}\n',
  })
  const calls = fakeChecker(t, ws, 'reply(0)')
  const ask = (name, options = {}, text = undefined) => engineFor(ws, options).nativeSource(documentOf(ws, name, text))
  assert.deepEqual(await ask('src/a.ts'), { diagnostics: [], fixes: [], backend: 'native' })
  assert.equal(calls().length, 2)
  for (const name of ['src/types.d.ts', 'src/bom.ts', 'src/lines.ts', 'src/separator.ts', 'src/a.js']) {
    assert.equal(ask(name), undefined, name)
  }
  assert.equal(ask('src/a.ts', {}, 'export {}'), undefined, 'unsaved')
  assert.equal(ask('src/a.ts', { native: false }), undefined, 'disabled')
  assert.equal(ask('src/a.ts', { lintOptions: { rules: [{ name: 'own', typed: false, create: () => ({}) }] } }), undefined, 'custom rule')
  assert.equal(ask('src/a.ts', { check: false, lintOptions: { rules: [strictRules[0]] } }), undefined, 'no types needed')
  assert.equal(calls().length, 2)
  // No output about these files does not mean that they are clean.
  for (const name of ['outside.ts', 'bare/a.ts', 'broken/a.ts']) assert.equal(ask(name), undefined, name)
  for (const [name, value] of [
    ['PULSEC_CHECK_NO_NATIVE', '1'],
    ['PULSEC_LINT_NO_NATIVE', '1'],
    ['PULSEC_TS_PATH', 'typescript'],
    ['PULSEC_CHECK_C_BIN', ws.at('missing')],
  ]) {
    const before = process.env[name]
    process.env[name] = value
    assert.equal(ask('src/a.ts'), undefined, name)
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
})

test('a URI that spells the path differently still names the document', needsShebang, async (t) => {
  const ws = workspace(t, { 'src/a.ts': 'export const value = 1\n' })
  fakeChecker(t, ws, `command === 'lint' ? reply(0) : reply(1, [
  { fileName: ${JSON.stringify(ws.at('src/a.ts'))}, line: 1, column: 14, code: 1, message: 'x' }])`)
  const escaped = ws.uri('src/a.ts').replace(/a\.ts$/, '%61.ts')
  symlinkSync(ws.dir, ws.at('alias'))
  const linked = pathToFileURL(ws.at('alias/src/a.ts')).href
  for (const uri of [escaped, linked]) {
    // The checker prints the real path, also for a project that was opened through a link.
    const found = await engineFor(ws).nativeSource(new TextDocument(uri, 1, ws.read('src/a.ts')))
    assert.deepEqual(codes(found?.diagnostics ?? []), ['TS1'], uri)
  }
})

test('documents of one project share the processes, and leaving one does not end them', needsShebang, async (t) => {
  const ws = workspace(t, { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n' })
  const calls = fakeChecker(t, ws, 'setTimeout(() => reply(0), 100)')
  const engine = engineFor(ws)
  const first = new AbortController()
  const a = engine.nativeSource(documentOf(ws, 'src/a.ts'), first.signal)
  const b = engine.nativeSource(documentOf(ws, 'src/b.ts'))
  first.abort()
  assert.equal(await a, undefined)
  assert.equal((await b)?.backend, 'native')
  assert.equal(calls().length, 2)
  // Files may have changed since, so a later request starts anew.
  assert.equal((await engine.nativeSource(documentOf(ws, 'src/a.ts')))?.backend, 'native')
  assert.equal(calls().length, 4)
  // A run that everyone left is not handed out again.
  const second = new AbortController()
  const left = engine.nativeSource(documentOf(ws, 'src/a.ts'), second.signal)
  second.abort()
  const fresh = engine.nativeSource(documentOf(ws, 'src/b.ts'))
  assert.equal(await left, undefined)
  assert.equal((await fresh)?.backend, 'native')
})

/** The checker answers only after `release()`. */
function heldChecker(t, ws, body) {
  const gate = ws.at('gate')
  const calls = fakeChecker(t, ws, `
const { existsSync } = require('node:fs')
const answer = () => { ${body} }
const poll = () => (existsSync(${JSON.stringify(gate)}) ? answer() : setTimeout(poll, 5))
poll()`)
  return { calls, release: () => writeFileSync(gate, '') }
}

test('an edit discards the run that is in flight', needsShebang, async (t) => {
  const ws = workspace(t, { 'src/a.ts': 'export const value: number = 1\n' })
  const { calls, release } = heldChecker(t, ws, `command === 'lint' ? reply(0) : reply(1, [
  { fileName: ${JSON.stringify(ws.at('src/a.ts'))}, line: 1, column: 1, code: 99999, message: 'outdated' }])`)
  const c = await open(t, ws)
  const uri = ws.uri('src/a.ts')
  c.open('src/a.ts')
  await until(() => calls().length === 2)
  c.change('src/a.ts', 2, 'export const value: number = ""\n')
  assert.deepEqual(codes(await c.published(uri, 2)), ['TS2322'])
  release()
  await new Promise((settle) => setTimeout(settle, 200))
  assert.deepEqual(c.events, [{ uri, version: 2, backend: 'ts' }])
  assert.ok(!JSON.stringify(c.messages).includes('outdated'))
})

test('pulled diagnostics wait for the run, and other messages do not', needsShebang, async (t) => {
  const ws = workspace(t, { 'src/a.ts': 'debugger\n' })
  const { calls, release } = heldChecker(t, ws, `command === 'check' ? reply(0) : reply(1, [
  { fileName: ${JSON.stringify(ws.at('src/a.ts'))}, line: 1, column: 1, ruleId: 'no-debugger', message: 'x' }])`)
  const c = await open(t, ws, {}, PULL)
  c.open('src/a.ts')
  const pulled = c.pull('src/a.ts')
  await until(() => calls().length === 2)
  assert.equal((await c.request('unknown/method')).error.code, -32601)
  assert.deepEqual(c.events, [])
  release()
  assert.deepEqual(codes((await pulled).result.items), ['no-debugger'])
  assert.deepEqual(c.backends(), ['native'])
})

test('a pull whose document changes, closes, or loses its server is still answered', needsShebang, async (t) => {
  const start = async (t) => {
    const ws = workspace(t, { 'src/a.ts': 'export {}\n' })
    const { calls } = heldChecker(t, ws, 'reply(0)')
    const c = await open(t, ws, {}, PULL)
    c.open('src/a.ts')
    const pulled = c.pull('src/a.ts')
    await until(() => calls().length === 2)
    return { ws, c, pulled }
  }
  await t.test('changed', async (t) => {
    const { c, pulled } = await start(t)
    c.change('src/a.ts', 2, 'debugger\nexport {}\n')
    assert.deepEqual(codes((await pulled).result.items), ['no-debugger'])
    assert.deepEqual(c.backends(), ['ts'])
  })
  await t.test('closed', async (t) => {
    const { ws, c, pulled } = await start(t)
    c.notify('textDocument/didClose', { textDocument: { uri: ws.uri('src/a.ts') } })
    assert.deepEqual((await pulled).result, { kind: 'full', items: [] })
    assert.deepEqual(c.events, [])
  })
  await t.test('shutdown', async (t) => {
    const { c, pulled } = await start(t)
    assert.equal((await c.request('shutdown')).result, null)
    assert.equal((await pulled).error.code, -32600)
    const count = c.messages.length
    c.notify('exit')
    assert.equal(await c.server.closed, 0)
    await new Promise((settle) => setTimeout(settle, 50))
    assert.equal(c.messages.length, count)
    assert.deepEqual(c.events, [])
  })
})

const PROJECT = {
  'src/lib.ts': 'export const count = 1\nexport async function save(): Promise<void> {}\n',
  'src/a.ts': [
    'import { count, save } from "./lib"',
    'export const label: string = count',
    'export function run() {',
    '  const s = "😀"; save()',
    '}',
    '',
  ].join('\n'),
  'src/clean.ts': 'export const clean = true\n',
}

test('the real checker agrees with the program', needsChecker, async (t) => {
  const ws = workspace(t, PROJECT)
  const engine = engineFor(ws)
  for (const [name, expected] of [
    ['src/a.ts', ['TS2322', 'no-floating-promises']],
    ['src/clean.ts', []],
  ] as const) {
    // The second round reads the cache.
    for (let round = 0; round < 2; round++) {
      const native = await engine.nativeSource(documentOf(ws, name))
      assert.equal(native?.backend, 'native', name)
      assert.deepEqual(codes(native.diagnostics), expected)
      assert.deepEqual({ ...native, backend: 'ts' }, engine.source(documentOf(ws, name)))
    }
  }
})

test('open and save use the real checker', needsChecker, async (t) => {
  const ws = workspace(t, PROJECT)
  const c = await open(t, ws)
  const uri = ws.uri('src/a.ts')
  c.open('src/a.ts')
  assert.deepEqual(codes(await c.published(uri, 1)), ['TS2322', 'no-floating-promises'])
  const fixed = 'import { count } from "./lib"\nexport const label: number = count\n'
  c.change('src/a.ts', 2, fixed)
  assert.deepEqual(await c.published(uri, 2), [])
  // Saving another file changes the answer for the open one.
  ws.write('src/a.ts', fixed)
  ws.write('src/lib.ts', 'export const count = "one"\n')
  const from = c.messages.length
  c.save('src/a.ts')
  assert.deepEqual(codes(await c.published(uri, 2, from)), ['TS2322'])
  assert.deepEqual(c.backends(), ['native', 'ts', 'native'])
})

test('command line options of the fast path', () => {
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', input: '' })
  assert.match(run('--help').stdout, /--no-native/)
  assert.equal(run('--no-native', '--preset', 'strict').status, 1, 'the input ended without a shutdown')
  assert.match(run('--preset', 'all').stderr, /--preset expects recommended or strict/)
  assert.match(run('--preset', 'strict', '--config', bin).stderr, /cannot be combined/)
})
