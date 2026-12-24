import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createDiagnosticsEngine,
  createMessageReader,
  diagnoseDocument,
  encodeMessage,
  startServer,
  TextDocument,
  uriToPath,
} from '../dist/index.mjs'

const bin = fileURLToPath(new URL('../dist/bin/pulsec-lsp.mjs', import.meta.url))

function workspace(t, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-lsp-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return { dir, uri: (name) => pathToFileURL(join(dir, name)).href }
}

/** Collects the messages a server writes and waits for the ones a test expects. */
function client(write, readable) {
  const messages = []
  const waiting = new Set()
  const reader = createMessageReader({
    onMessage(message) {
      messages.push(message)
      for (const check of [...waiting]) check()
    },
    onError: (reason) => assert.fail(reason),
  })
  readable.on('data', (chunk) => reader.push(chunk))
  let nextId = 0
  let cursor = 0
  function waitFor(predicate, from = 0) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = messages.slice(from).find(predicate)
        if (!found) return
        clearTimeout(timer)
        waiting.delete(check)
        resolve(found)
      }
      const timer = setTimeout(() => {
        waiting.delete(check)
        reject(new Error('timeout; received ' + JSON.stringify(messages.slice(from))))
      }, 30_000)
      waiting.add(check)
      check()
    })
  }
  const notify = (method, params) => {
    cursor = messages.length
    write(encodeMessage({ jsonrpc: '2.0', method, params }))
  }
  return {
    messages,
    waitFor,
    notify,
    request(method, params) {
      const id = ++nextId
      write(encodeMessage({ jsonrpc: '2.0', id, method, params }))
      return waitFor((m) => m.id === id && !m.method)
    },
    /** The diagnostics of `uri` published after the last notification this client sent. */
    async published(uri, match = () => true) {
      const message = await waitFor(
        (m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && match(m.params.diagnostics),
        cursor,
      )
      return message.params.diagnostics
    },
  }
}

function session(t, options = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = startServer({ input, output, ...options })
  t.after(() => server.dispose())
  return { ...client((frame) => input.write(frame), output), input, server }
}

async function open(t, ws, options = {}, capabilities = {}) {
  const c = session(t, options)
  await c.request('initialize', { rootUri: pathToFileURL(ws.dir).href, capabilities })
  c.notify('initialized', {})
  return c
}

/** What a client has to advertise to be served by pulling. */
const PULL = { textDocument: { diagnostic: {} }, workspace: { diagnostics: { refreshSupport: true } } }

const didOpen = (c, uri, text, version = 1) =>
  c.notify('textDocument/didOpen', { textDocument: { uri, version, languageId: 'typescript', text } })
const didChange = (c, uri, version, contentChanges) =>
  c.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges })
const range = (l1, c1, l2, c2) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } })
const codes = (diagnostics) => diagnostics.map((d) => d.code).sort()
const applyEdits = (text, edits) => {
  const document = new TextDocument('', 0, text)
  return [...edits]
    .map((e) => [document.offsetAt(e.range.start), document.offsetAt(e.range.end), e.newText])
    .sort((a, b) => b[0] - a[0])
    .reduce((out, [start, end, newText]) => out.slice(0, start) + newText + out.slice(end), text)
}

test('framing survives split chunks, multi-byte text, and bad input', () => {
  const messages = []
  const errors = []
  const reader = createMessageReader({
    onMessage: (m) => messages.push(m),
    onError: (reason, fatal) => errors.push([reason, fatal]),
  })
  const frame = encodeMessage({ text: 'é€😀' })
  assert.match(frame.toString(), new RegExp(`^Content-Length: ${Buffer.byteLength('{"text":"é€😀"}')}\r\n`))
  for (const byte of frame) reader.push(Buffer.of(byte))
  reader.push(Buffer.concat([frame, frame]))
  assert.deepEqual(messages, [{ text: 'é€😀' }, { text: 'é€😀' }, { text: 'é€😀' }])
  reader.push('Content-Length: 3\r\n\r\n{x}')
  reader.push('Content-Length: 0\r\n\r\n')
  reader.push(encodeMessage({ after: true }))
  assert.equal(errors.length, 2)
  assert.ok(errors.every(([, fatal]) => !fatal))
  assert.deepEqual(messages.at(-1), { after: true })
  reader.push('x'.repeat(9000))
  assert.equal(errors.at(-1)[1], true)
})

function read(...chunks) {
  const messages = []
  const errors = []
  const reader = createMessageReader({
    onMessage: (m) => messages.push(m),
    onError: (reason, fatal) => errors.push([reason, fatal]),
  })
  for (const chunk of chunks) reader.push(chunk)
  return { messages, errors }
}

test('only one exact, numeric Content-Length header frames a message', () => {
  for (const header of [
    'X-Content-Length: 2',
    'Content-Length : 2',
    'Content-Length: 2\r\nContent-Length: 2',
    'Content-Length: 2\r\ncontent-length: 3',
    'Content-Length: -2',
    'Content-Length: 2x',
    'Content-Length: 99999999999999999999',
    'Content-Type: x',
    'garbage\r\nContent-Length: 2',
    'Content-Length : 2\r\nContent-Length: 2',
    'Content-Length\t: 2\r\nContent-Length: 2',
    'Bad Header: x\r\nContent-Length: 2',
    ' X: y\r\nContent-Length: 2',
  ]) {
    const { messages, errors } = read(header + '\r\n\r\n{}', encodeMessage({}))
    assert.deepEqual(messages, [], header)
    assert.deepEqual(errors.map(([, fatal]) => fatal), [true], header)
  }
  const ok = read('X-Content-Length: 10\r\ncontent-length: 2\r\n\r\n{}')
  assert.deepEqual(ok, { messages: [{}], errors: [] })
})

test('invalid UTF-8 is a parse error and the next frame is read', () => {
  const body = Buffer.from([0x22, 0xff, 0x22])
  const { messages, errors } = read('Content-Length: 3\r\n\r\n', body, encodeMessage({ next: 1 }))
  assert.deepEqual(messages, [{ next: 1 }])
  assert.deepEqual(errors.map(([, fatal]) => fatal), [false])
})

test('the header size cap does not depend on chunk boundaries', () => {
  const frame = (size) => {
    const tail = '\r\nContent-Length: 2'
    return Buffer.from('a:' + 'x'.repeat(size - 2 - tail.length) + tail + '\r\n\r\n{}')
  }
  for (const [size, fits] of [[8192, true], [8193, false]]) {
    const bytes = frame(size)
    for (const chunks of [[bytes], [bytes.subarray(0, size), bytes.subarray(size)], [...bytes].map((b) => Buffer.of(b))]) {
      const { messages, errors } = read(...chunks)
      assert.equal(messages.length, fits ? 1 : 0, `${size} in ${chunks.length}`)
      assert.equal(errors.length, fits ? 0 : 1, `${size} in ${chunks.length}`)
    }
  }
})

test('a slow output pauses the input and keeps the order', async (t) => {
  const input = new PassThrough()
  const written = []
  const flushes = []
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      written.push(chunk)
      flushes.push(callback)
    },
  })
  const server = startServer({ input, output })
  t.after(() => server.dispose())
  const request = (id) => encodeMessage({ jsonrpc: '2.0', id, method: 'unknown' })
  input.write(Buffer.concat([request(1), request(2), request(3)]))
  input.end()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(written.length, 1)
  assert.equal(input.isPaused(), true)
  for (let i = 0; i < 3; i++) {
    assert.equal(written.length, i + 1)
    flushes[i]()
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.deepEqual(read(...written).messages.map((m) => m.id), [1, 2, 3])
  assert.equal(await server.closed, 1)
})

test('a destroyed or failing input resolves closed', async (t) => {
  for (const error of [undefined, new Error('gone')]) {
    const c = session(t)
    c.input.destroy(error)
    assert.equal(await c.server.closed, 1)
  }
})

test('JSON-RPC 2.0 envelopes are validated', async (t) => {
  const c = session(t)
  const send = async (message) => {
    const from = c.messages.length
    c.input.write(encodeMessage(message))
    return c.waitFor(() => true, from)
  }
  for (const [message, id] of [
    [{ id: 1, method: 'initialize' }, 1],
    [{ jsonrpc: '1.0', id: 2, method: 'initialize' }, 2],
    [{ jsonrpc: '2.0', id: {}, method: 'initialize' }, null],
    [{ jsonrpc: '2.0', id: true, method: 'initialize' }, null],
    [{ jsonrpc: '2.0', id: 3, method: 'exit' }, 3],
  ]) {
    const response = await send(message)
    assert.equal(response.error.code, -32600, JSON.stringify(message))
    assert.equal(response.id, id)
  }
  // The server is still running.
  assert.ok((await send({ jsonrpc: '2.0', id: 'init', method: 'initialize' })).result)
})

test('a malformed change rejects the whole batch', () => {
  const document = new TextDocument('file:///a.ts', 1, 'abc')
  for (const bad of [null, {}, { text: 1 }, { text: 'x', range: null }, { text: 'x', range: range(0, -1, 0, 0) }]) {
    assert.throws(() => document.update([{ text: 'changed' }, bad], 2), /Malformed/)
    assert.equal(document.text, 'abc')
    assert.equal(document.version, 1)
  }
})

test('rejected and empty change batches', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await open(t, ws, { check: false, analyzer: false })
  const uri = ws.uri('a.ts')
  const version = async (expected) =>
    c.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params.version === expected)
  didOpen(c, uri, 'debugger\n')
  await version(1)
  didChange(c, uri, 2, [{ text: '' }, { range: {}, text: 'x' }])
  // The text of the client is unknown now, and so is the version it belongs to.
  assert.deepEqual(await c.published(uri), [])
  assert.equal(c.messages.at(-1).params.version, undefined)
  didChange(c, uri, 3, [])
  const pulled = await c.request('textDocument/diagnostic', { textDocument: { uri } })
  assert.deepEqual(pulled.result.items, [])
  didChange(c, uri, 4, [{ text: 'debugger\n\n' }])
  assert.deepEqual(codes((await version(4)).params.diagnostics), ['no-debugger'])
  didChange(c, uri, 5, [])
  assert.deepEqual(codes((await version(5)).params.diagnostics), ['no-debugger'])
})

test('pulling clients get nothing pushed on close', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await open(t, ws, {}, PULL)
  didOpen(c, ws.uri('a.ts'), '')
  c.notify('textDocument/didClose', { textDocument: { uri: ws.uri('a.ts') } })
  await c.request('shutdown')
  assert.ok(!c.messages.some((m) => m.method === 'textDocument/publishDiagnostics'))
})

test('closing one of two URIs of a file keeps the other buffer', async (t) => {
  const ws = workspace(t, { 'a.ts': '', 'main.ts': '' })
  const c = await open(t, ws, { check: false, lint: false })
  const [uri, alias, main] = [ws.uri('a.ts'), ws.uri('a.ts').replace(/a\.ts$/, '%61.ts'), ws.uri('main.ts')]
  const text = 'export const unsaved = 1\n'
  didOpen(c, uri, text)
  didOpen(c, alias, text)
  c.notify('textDocument/didClose', { textDocument: { uri: alias } })
  didOpen(c, main, 'import { unsaved } from "./a"\nunsaved\n')
  await c.published(main)
  const pulled = await c.request('textDocument/diagnostic', { textDocument: { uri } })
  assert.deepEqual(pulled.result.items, [])
})

test('JavaScript outside a project that allows it has no TS6504', (t) => {
  const source = 'const n = 1\nn.toUpperCase()\n'
  const diagnose = (compilerOptions) => {
    const ws = workspace(t, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, ...compilerOptions }, include: ['*.ts'] }),
      'a.ts': '',
      'x.js': '',
    })
    return codes(diagnoseDocument(ws.uri('x.js'), source, { roots: [ws.dir], lint: false, analyzer: false }))
  }
  assert.deepEqual(diagnose({}), [])
  assert.deepEqual(diagnose({ allowJs: true }), [])
  assert.deepEqual(diagnose({ checkJs: true }), ['TS2339'])
  const ws = workspace(t, { 'tsconfig.json': '{"include":["*.ts"]}', 'a.ts': '', 'x.js': '' })
  const broken = diagnoseDocument(ws.uri('x.js'), 'const = \n', { roots: [ws.dir], analyzer: false })
  assert.ok(broken.some((d) => d.code === 'parse-error'), JSON.stringify(broken))
})

test('unsaved new files take part in the module graph', async (t) => {
  const ws = workspace(t, { 'a.ts': '', 'main.ts': 'import { a } from "./a"\na\n' })
  const c = await open(t, ws, { check: false, lint: false })
  const a = 'import { b } from "./new"\nimport { d } from "./dir"\nexport const a = [b, d]\n'
  didOpen(c, ws.uri('a.ts'), a)
  assert.deepEqual(await c.published(ws.uri('a.ts')), [])
  didOpen(c, ws.uri('new.ts'), 'import { a } from "./a"\nexport const b = a\nexport const lonely = 1\n')
  assert.deepEqual(codes(await c.published(ws.uri('new.ts'))), ['pulsec/no-circular-dependency', 'pulsec/no-unused-export'])
  didOpen(c, ws.uri('dir/index.ts'), 'import { a } from "../a"\nexport const d = a\n')
  assert.deepEqual(codes(await c.published(ws.uri('dir/index.ts'))), ['pulsec/no-circular-dependency'])
  c.notify('textDocument/didClose', { textDocument: { uri: ws.uri('new.ts') } })
  c.notify('textDocument/didClose', { textDocument: { uri: ws.uri('dir/index.ts') } })
  await c.published(ws.uri('dir/index.ts'))
  const pulled = await c.request('textDocument/diagnostic', { textDocument: { uri: ws.uri('a.ts') } })
  assert.deepEqual(pulled.result.items, [])
})

test('watched file events in excluded directories are ignored', async (t) => {
  const ws = workspace(t, { 'a.ts': '', 'b.ts': 'export const b = 1\n' })
  const c = await open(t, ws, { check: false, lint: false }, PULL)
  const changed = async (...names) => {
    c.notify('workspace/didChangeWatchedFiles', { changes: names.map((name) => ({ uri: ws.uri(name), type: 2 })) })
    await c.request('textDocument/diagnostic', { textDocument: { uri: ws.uri('a.ts') } })
    return c.messages.filter((m) => m.method === 'workspace/diagnostic/refresh').length
  }
  assert.equal(await changed('node_modules/p/package.json', 'node_modules/p/i.js', 'dist/x.js', '.cache/y.ts'), 0)
  assert.equal(await changed('node_modules/p/i.js', 'b.ts'), 1)
})

test('protocol errors and lifecycle', async (t) => {
  const c = session(t)
  assert.equal((await c.request('textDocument/diagnostic', {})).error.code, -32002)
  c.input.write('Content-Length: 1\r\n\r\n{')
  await c.waitFor((m) => m.error?.code === -32700)
  const { result } = await c.request('initialize', { capabilities: {} })
  assert.deepEqual(result.capabilities.textDocumentSync, { openClose: true, change: 2, save: { includeText: true } })
  assert.equal(result.capabilities.diagnosticProvider, undefined)
  assert.equal((await c.request('unknown/method', {})).error.code, -32601)
  assert.equal((await c.request('toString', {})).error.code, -32601)
  assert.equal((await c.request('initialize', {})).error.code, -32600)
  const count = c.messages.length
  c.notify('unknown/notification', {})
  assert.equal((await c.request('shutdown')).result, null)
  assert.equal(c.messages.length, count + 1)
  assert.equal((await c.request('textDocument/diagnostic', {})).error.code, -32600)
  c.notify('exit')
  assert.equal(await c.server.closed, 0)
})

test('exit without shutdown, and end of input, give exit code 1', async (t) => {
  const first = session(t)
  first.notify('exit')
  assert.equal(await first.server.closed, 1)
  const second = session(t)
  second.input.end()
  assert.equal(await second.server.closed, 1)
})

test('incremental edits use UTF-16 offsets and every line terminator', () => {
  const document = new TextDocument('file:///a.ts', 1, 'ab\r\ncd\n😀x\rz')
  assert.deepEqual(document.positionAt(10), { line: 2, character: 3 })
  assert.equal(document.offsetAt({ line: 0, character: 99 }), 2)
  assert.equal(document.offsetAt({ line: 99, character: 0 }), document.text.length)
  document.update([{ range: range(2, 2, 2, 3), text: 'Y' }], 2)
  assert.equal(document.text, 'ab\r\ncd\n😀Y\rz')
  document.update([{ range: range(0, 1, 1, 1), text: '1\n2' }, { range: range(1, 0, 1, 1), text: '3' }], 3)
  assert.equal(document.text, 'a1\n3d\n😀Y\rz')
  document.update([{ text: 'full' }], 4)
  assert.equal(document.text, 'full')
  assert.equal(document.version, 4)
})

test('only file URIs name a path', () => {
  assert.equal(uriToPath('untitled:Untitled-1'), undefined)
  assert.equal(uriToPath('git:/a.ts'), undefined)
  assert.equal(uriToPath('file:///a%00.ts'), undefined)
  assert.equal(uriToPath('file:///a%2Fb.ts'), undefined)
})

test('type errors follow incremental changes and stale versions are ignored', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await open(t, ws, { lint: false, analyzer: false })
  const uri = ws.uri('a.ts')
  didOpen(c, uri, '// 😀\r\nexport const n: number = "x"\r\n')
  const [error] = await c.published(uri)
  assert.equal(error.source, 'pulsec-check')
  assert.equal(error.code, 'TS2322')
  assert.equal(error.severity, 1)
  assert.deepEqual(error.range, range(1, 13, 1, 14))
  didChange(c, uri, 2, [{ range: range(1, 25, 1, 28), text: '1' }])
  assert.deepEqual(await c.published(uri), [])
  didChange(c, uri, 2, [{ text: 'const s: string = 1' }])
  const pulled = await c.request('textDocument/diagnostic', { textDocument: { uri } })
  assert.deepEqual(pulled.result, { kind: 'full', items: [] })
})

test('lint diagnostics, quick fix, and fix all', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await open(t, ws, { check: false, analyzer: false })
  const uri = ws.uri('a.ts')
  const text = 'debugger\nconst s = "😀"; debugger\nasync function f() {}\nf()\n'
  didOpen(c, uri, text)
  const diagnostics = await c.published(uri)
  assert.deepEqual(codes(diagnostics), ['no-debugger', 'no-debugger', 'no-floating-promises'])
  assert.ok(diagnostics.every((d) => d.source === 'pulsec-lint'))
  const actions = async (only, at = range(1, 0, 1, 30)) =>
    (await c.request('textDocument/codeAction', { textDocument: { uri }, range: at, context: { diagnostics: [], only } }))
      .result
  const [fix] = await actions(['quickfix'])
  assert.equal(fix.kind, 'quickfix')
  assert.deepEqual(fix.edit.changes[uri], [{ range: range(1, 16, 1, 24), newText: ';' }])
  for (const only of ['source', 'source.fixAll', 'source.fixAll.pulsec']) {
    const all = await actions([only])
    assert.equal(all.length, 1)
    assert.equal(applyEdits(text, all[0].edit.changes[uri]), ';\nconst s = "😀"; ;\nasync function f() {}\nf()\n')
  }
  assert.deepEqual(await actions(['refactor']), [])
  assert.deepEqual(await actions(['quickfix'], range(3, 0, 3, 1)), [])
})

test('module diagnostics follow unsaved changes across files', async (t) => {
  const a = 'import { b, spare } from "./b"\nexport const a = () => b\n'
  const ws = workspace(t, {
    'a.ts': a,
    'b.ts': 'import { a } from "./a"\nexport const b = () => a\nexport const spare = 1\nexport const lonely = 2\n',
    'main.ts': 'import { a } from "./a"\na()\n',
  })
  const c = await open(t, ws, { check: false, lint: false })
  const [aUri, bUri] = [ws.uri('a.ts'), ws.uri('b.ts')]
  didOpen(c, aUri, a)
  let found = await c.published(aUri)
  assert.deepEqual(codes(found), ['pulsec/no-circular-dependency', 'pulsec/no-unused-import'])
  const cycle = found.find((d) => d.code === 'pulsec/no-circular-dependency')
  assert.equal(cycle.message, 'Circular dependency: a.ts -> b.ts -> a.ts')
  assert.deepEqual(cycle.range.start, { line: 0, character: 0 })
  assert.equal(cycle.severity, 2)
  const unused = found.find((d) => d.code === 'pulsec/no-unused-import')
  assert.deepEqual(unused.tags, [1])
  assert.deepEqual(unused.range, range(0, 12, 0, 17))

  didOpen(c, bUri, 'import { a } from "./a"\nexport const b = () => a\nexport const spare = 1\nexport const lonely = 2\n')
  found = await c.published(bUri)
  const exports = found.filter((d) => d.code === 'pulsec/no-unused-export')
  assert.deepEqual(exports.map((d) => d.message.split("'")[1]).sort(), ['lonely', 'spare'])
  assert.ok(exports.every((d) => d.tags[0] === 1 && d.severity === 4))

  // Removing the back edge in the unsaved b.ts clears the cycle of a.ts.
  didChange(c, bUri, 2, [{ range: range(0, 0, 1, 24), text: 'export const b = 1' }])
  found = await c.published(aUri)
  assert.deepEqual(codes(found), ['pulsec/no-unused-import'])

  // Closing discards the buffer, so the cycle on disk is back.
  c.notify('textDocument/didClose', { textDocument: { uri: bUri } })
  assert.deepEqual(await c.published(bUri), [])
  found = await c.published(aUri, (list) => list.length === 2)
  assert.ok(codes(found).includes('pulsec/no-circular-dependency'))
})

test('pulling clients get no pushed diagnostics, and watched files are read again', async (t) => {
  const ws = workspace(t, { 'a.ts': '', 'b.ts': 'export const b = 1\n' })
  const c = await open(t, ws, { check: false, lint: false }, PULL)
  const uri = ws.uri('a.ts')
  didOpen(c, uri, 'import { b } from "./b"\nexport const a = b\n')
  const pull = async () => (await c.request('textDocument/diagnostic', { textDocument: { uri } })).result.items
  assert.deepEqual(await pull(), [])
  writeFileSync(join(ws.dir, 'b.ts'), 'import { a } from "./a"\nexport const b = a\n')
  c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: ws.uri('b.ts'), type: 2 }] })
  assert.deepEqual(codes(await pull()), ['pulsec/no-circular-dependency'])
  c.notify('workspace/didChangeConfiguration', { settings: { pulsec: { analyzer: false } } })
  assert.deepEqual(await pull(), [])
  assert.ok(!c.messages.some((m) => m.method === 'textDocument/publishDiagnostics'))
})

test('a failing engine does not hide the others, and other schemes are ignored', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const c = await open(t, ws, { lintOptions: { rules: [{ name: 'boom', typed: false, create: () => { throw new Error('boom') } }] } })
  const uri = ws.uri('a.ts')
  didOpen(c, uri, 'export const n: number = "x"\n')
  assert.deepEqual(codes(await c.published(uri)), ['TS2322'])
  assert.ok(!c.messages.some((m) => m.method === 'window/showMessage'))
  didOpen(c, 'untitled:one', 'debugger')
  const pulled = await c.request('textDocument/diagnostic', { textDocument: { uri: 'untitled:one' } })
  assert.deepEqual(pulled.result.items, [])
})

test('one-shot diagnosis of a buffer', (t) => {
  const ws = workspace(t, { 'a.ts': '', 'b.ts': 'export const b = 1\n' })
  const found = diagnoseDocument(ws.uri('a.ts'), 'import { b } from "./b"\ndebugger\n', { roots: [ws.dir], check: false })
  assert.deepEqual(codes(found), ['no-debugger', 'pulsec/no-unused-import'])
  assert.deepEqual(found.find((d) => d.source === 'pulsec-analyzer').range, range(0, 0, 0, 23))
})

test('a missing TypeScript compiler is shown to the user once', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const create = () => { throw new Error('TypeScript 5.9.3-6.x is required; found 7.1.2') }
  const c = await open(t, ws, { check: false, analyzer: false, lintOptions: { rules: [{ name: 'x', typed: false, create }] } })
  const uri = ws.uri('a.ts')
  didOpen(c, uri, 'a')
  await c.published(uri)
  didChange(c, uri, 2, [{ text: 'b' }])
  await c.published(uri)
  assert.equal(c.messages.filter((m) => m.method === 'window/showMessage').length, 1)
})

test('command line options', () => {
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' })
  assert.match(run('--help').stdout, /Usage: pulsec-language-server/)
  assert.match(run('-v').stdout, /^\d+\.\d+\.\d+\n$/)
  for (const args of [['--nope'], ['--debounce', 'x'], ['--config', 'missing.mjs'], ['--tsconfig', 'missing.json']]) {
    const result = run(...args)
    assert.equal(result.status, 2, args.join(' '))
    assert.match(result.stderr, /^pulsec-language-server: /)
  }
})

test('stdio process round trip', async (t) => {
  const ws = workspace(t, {
    'a.ts': '',
    'lint.config.mjs': 'console.log("noise")\nexport default {}\n',
  })
  const child = spawn(process.execPath, [bin, '--stdio', '--config', join(ws.dir, 'lint.config.mjs'), '--debounce', '5'])
  t.after(() => child.kill())
  const exited = new Promise((resolve) => child.on('exit', resolve))
  const c = client((frame) => child.stdin.write(frame), child.stdout)
  await c.request('initialize', { rootUri: pathToFileURL(ws.dir).href, capabilities: {} })
  const uri = ws.uri('a.ts')
  didOpen(c, uri, 'debugger\n')
  assert.deepEqual(codes(await c.published(uri)), ['no-debugger'])
  await c.request('shutdown')
  c.notify('exit')
  assert.equal(await exited, 0)
})

test('CommonJS entry point', () => {
  const require = createRequire(import.meta.url)
  assert.equal(typeof require('@pulsec/lsp').startServer, 'function')
})

test('a new file stays resolved after it is saved, closed, and the importer is edited', async (t) => {
  for (const name of ['new', 'sub/new']) {
    const main = `import { b } from "./${name}"\nexport const a = b\n`
    const created = `import { a } from "${name.includes('/') ? '..' : '.'}/main"\nexport const b = a\n`
    const ws = workspace(t, { 'main.ts': main })
    const c = await open(t, ws, { check: false, lint: false })
    const [mainUri, newUri] = [ws.uri('main.ts'), ws.uri(`${name}.ts`)]
    const cycles = async () =>
      codes((await c.request('textDocument/diagnostic', { textDocument: { uri: mainUri } })).result.items)
    didOpen(c, mainUri, main)
    assert.deepEqual(await cycles(), [])
    didOpen(c, newUri, created)
    assert.deepEqual(await cycles(), ['pulsec/no-circular-dependency'])
    mkdirSync(dirname(join(ws.dir, `${name}.ts`)), { recursive: true })
    writeFileSync(join(ws.dir, `${name}.ts`), created)
    c.notify('textDocument/didSave', { textDocument: { uri: newUri }, text: created })
    c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: newUri, type: 1 }] })
    c.notify('textDocument/didClose', { textDocument: { uri: newUri } })
    didChange(c, mainUri, 2, [{ text: main + 'a\n' }])
    assert.deepEqual(await cycles(), ['pulsec/no-circular-dependency'], name)
  }
})

test('shutdown publishes nothing, even when the output drains later', async (t) => {
  const ws = workspace(t, { 'a.ts': '' })
  const input = new PassThrough()
  const written = []
  const pending = []
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      written.push(chunk)
      pending.push(callback)
    },
  })
  const server = startServer({ input, output, check: false, analyzer: false })
  t.after(() => server.dispose())
  const frame = (message) => encodeMessage({ jsonrpc: '2.0', ...message })
  const drain = async () => {
    for (let i = 0; i < 5; i++) {
      pending.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const textDocument = { uri: ws.uri('a.ts'), version: 1, text: 'debugger\n' }
  input.write(
    Buffer.concat([
      frame({ id: 1, method: 'initialize', params: { capabilities: {} } }),
      frame({ method: 'textDocument/didOpen', params: { textDocument } }),
      frame({ id: 2, method: 'shutdown' }),
    ]),
  )
  await drain()
  const { messages } = read(...written)
  assert.deepEqual(messages.map((m) => m.id ?? m.method), [1, 2])
  input.write(frame({ method: 'exit' }))
  assert.equal(await server.closed, 0)
})

test('an exit with non-structured params is rejected', async (t) => {
  const c = session(t)
  for (const params of [1, 'x', true]) {
    const from = c.messages.length
    c.input.write(encodeMessage({ jsonrpc: '2.0', method: 'exit', params }))
    const response = await c.waitFor(() => true, from)
    assert.equal(response.error.code, -32600)
    assert.equal(response.id, null)
  }
  assert.ok((await c.request('initialize', {})).result)
  assert.equal((await c.request('shutdown', 1)).error.code, -32600)
  // Some clients spell absent params as null.
  assert.equal((await c.request('shutdown', null)).result, null)
  c.notify('exit', null)
  assert.equal(await c.server.closed, 0)
})

test('an inverted range rejects the whole batch', () => {
  const document = new TextDocument('file:///a.ts', 1, 'abc\ndef')
  for (const bad of [range(0, 2, 0, 1), range(1, 0, 0, 3), range(0, 99, 0, 98), range(9, 0, 8, 0)]) {
    assert.throws(() => document.update([{ text: 'changed' }, { range: bad, text: 'x' }], 2), /Malformed/)
    assert.equal(document.text, 'abc\ndef')
    assert.equal(document.version, 1)
  }
})

test('pull clients with refresh support are asked to pull again', async (t) => {
  for (const refreshSupport of [true, false]) {
    const ws = workspace(t, { 'a.ts': '' })
    const c = await open(t, ws, { check: false, lint: false }, {
      textDocument: { diagnostic: {} },
      workspace: { diagnostics: { refreshSupport } },
    })
    const uri = ws.uri('a.ts')
    const refreshes = async () => {
      await c.request('textDocument/diagnostic', { textDocument: { uri } })
      return c.messages.filter((m) => m.method === 'workspace/diagnostic/refresh').length
    }
    const step = refreshSupport ? 1 : 0
    didOpen(c, uri, '')
    assert.equal(await refreshes(), 0)
    didChange(c, uri, 2, [{ text: 'x' }])
    assert.equal(await refreshes(), step)
    didChange(c, uri, 3, [])
    assert.equal(await refreshes(), step)
    c.notify('textDocument/didSave', { textDocument: { uri } })
    assert.equal(await refreshes(), 2 * step)
    c.notify('textDocument/didClose', { textDocument: { uri } })
    assert.equal(await refreshes(), 3 * step)
    c.notify('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 2 }] })
    assert.equal(await refreshes(), 4 * step)
  }
})

test('reading diagnostics never changes which buffer of a file is active', async (t) => {
  const plain = 'export const x = 1\n'
  const cyclic = '\n\nimport { b } from "./b"\nexport const x = b\n'
  const b = 'import { x } from "./a"\nexport const b = x\n'
  const ws = workspace(t, { 'a.ts': plain, 'b.ts': b })
  const [uri, alias, bUri] = [ws.uri('a.ts'), ws.uri('a.ts').replace(/a\.ts$/, '%61.ts'), ws.uri('b.ts')]
  const start = async () => {
    const c = await open(t, ws, { check: false, lint: false }, PULL)
    didOpen(c, uri, plain)
    didOpen(c, alias, cyclic)
    didOpen(c, bUri, b)
    return c
  }
  const pull = async (c, target) =>
    (await c.request('textDocument/diagnostic', { textDocument: { uri: target } })).result.items
  const cycle = ['pulsec/no-circular-dependency']
  for (const order of [[uri, alias, bUri], [bUri, alias, uri]]) {
    const c = await start()
    for (const target of order) {
      const items = await pull(c, target)
      assert.deepEqual(codes(items), cycle, target)
      // Ranges belong to the active buffer, whichever URI asks.
      if (target !== bUri) assert.deepEqual(items[0].range.start, { line: 2, character: 0 }, target)
    }
  }
  // Saving the inactive URI does not make it active.
  const saving = await start()
  saving.notify('textDocument/didSave', { textDocument: { uri }, text: plain + '\n' })
  assert.deepEqual(codes(await pull(saving, bUri)), cycle)
  // A change makes its URI active, and a configuration change keeps it that way.
  const c = await start()
  didChange(c, uri, 2, [{ text: plain + '\n' }])
  assert.deepEqual(await pull(c, bUri), [])
  c.notify('workspace/didChangeConfiguration', { settings: {} })
  assert.deepEqual(await pull(c, bUri), [])
  c.notify('textDocument/didClose', { textDocument: { uri } })
  assert.deepEqual(codes(await pull(c, bUri)), cycle)
})

/** Every step must report what a new engine, which has nothing to reuse, reports. */
function reusingEngine(ws, options = {}) {
  const engine = createDiagnosticsEngine({ roots: [ws.dir], analyzer: false, ...options })
  return (name, text) => {
    const found = engine.source(new TextDocument(ws.uri(name), 0, text)).diagnostics
    assert.deepEqual(found, diagnoseDocument(ws.uri(name), text, { roots: [ws.dir], analyzer: false, ...options }))
    return codes(found)
  }
}

const tsconfig = (compilerOptions = {}) =>
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], ...compilerOptions }, include: ['**/*.ts'] })

test('a reused program follows edits and everything it read from disk', (t) => {
  const ws = workspace(t, { 'tsconfig.json': tsconfig(), 'a.ts': '', 'b.ts': 'export const b: number = 1\n' })
  const write = (name, text) => {
    mkdirSync(dirname(join(ws.dir, name)), { recursive: true })
    writeFileSync(join(ws.dir, name), text)
  }
  const diagnose = reusingEngine(ws)
  const main = 'import { b } from "./b"\nexport const a: number = b\n'
  assert.deepEqual(diagnose('a.ts', main), [])
  assert.deepEqual(diagnose('a.ts', main + 'debugger\n'), ['no-debugger'])
  // The same size within the same instant.
  write('b.ts', 'export const b: string = ""\n')
  assert.deepEqual(diagnose('a.ts', main), ['TS2322'])
  write('b.ts', 'export const b: number = 1\n')
  assert.deepEqual(diagnose('a.ts', main), [])
  // An import that did not resolve, although the text of the importer stays the same.
  const importer = 'import { c } from "./sub/c"\nexport const a: number = c\n'
  assert.deepEqual(diagnose('a.ts', importer), ['TS2307'])
  write('sub/c.ts', 'export const c = 1\n')
  assert.deepEqual(diagnose('a.ts', importer), [])
  rmSync(join(ws.dir, 'sub/c.ts'))
  assert.deepEqual(diagnose('a.ts', importer), ['TS2307'])
  // A new project file that nothing imports.
  assert.deepEqual(diagnose('a.ts', 'export const a = ambient\n'), ['TS2304'])
  write('types/ambient.d.ts', 'declare const ambient: string\n')
  assert.deepEqual(diagnose('a.ts', 'export const a = ambient\n'), [])
  write('tsconfig.json', tsconfig({ strict: false }))
  assert.deepEqual(diagnose('a.ts', 'export const a: number = null\n'), [])
  write('tsconfig.json', tsconfig())
  assert.deepEqual(diagnose('a.ts', 'export const a: number = null\n'), ['TS2322'])
  write('tsconfig.json', '{')
  // Errors inside the tsconfig belong to that file.
  assert.deepEqual(diagnose('a.ts', ''), [])
  write('tsconfig.json', tsconfig())
  assert.deepEqual(diagnose('a.ts', main), [])
})

test('a file that is replaced with its old timestamps is read again', (t) => {
  const ws = workspace(t, { 'tsconfig.json': tsconfig(), 'a.ts': '', 'b.ts': 'export const b: number = 1\n' })
  const b = join(ws.dir, 'b.ts')
  const past = new Date(Date.now() - 60_000)
  utimesSync(b, past, past)
  const diagnose = reusingEngine(ws)
  const main = 'import { b } from "./b"\nexport const a: number = b\n'
  assert.deepEqual(diagnose('a.ts', main), [])
  const { size } = statSync(b)
  writeFileSync(b, 'export const b: string = ""'.padEnd(size))
  utimesSync(b, past, past)
  assert.equal(statSync(b).size, size)
  assert.deepEqual(diagnose('a.ts', main), ['TS2322'])
})

test('type diagnostics never see the unsaved text of another document', (t) => {
  const ws = workspace(t, { 'tsconfig.json': tsconfig(), 'a.ts': '', 'b.ts': 'export const b: number = 1\n' })
  const diagnose = reusingEngine(ws)
  const main = 'import { b } from "./b"\nimport { n } from "./new"\nexport const a: number = b + n\n'
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(diagnose('a.ts', main), ['TS2307'])
    assert.deepEqual(diagnose('b.ts', 'export const b: number = ""\n'), ['TS2322'])
    // This file exists only in the editor.
    assert.deepEqual(diagnose('new.ts', 'export const n = 1\n'), [])
  }
})

/** Moves the clock ahead, so that the timestamps of files written just now count as old enough. */
function trustTimestamps(t) {
  const now = Date.now
  t.mock.method(Date, 'now', () => now.call(Date) + 60_000)
}

/** Runs `run` and returns how often it called `[statSync, lstatSync]` for a path. */
function countDiskCalls(t, run) {
  const mocks = ['statSync', 'lstatSync'].map((name) => t.mock.method(fs, name).mock)
  // The named imports of the server follow only after this.
  syncBuiltinESMExports()
  let calls
  try {
    run()
    calls = mocks.map((mock) => mock.calls.map((call) => String(call.arguments[0]).replaceAll('\\', '/')))
  } finally {
    for (const mock of mocks) mock.restore()
    syncBuiltinESMExports()
  }
  return (path) => calls.map((paths) => paths.filter((other) => other === path.replaceAll('\\', '/')).length)
}

test('type check and lint of one edit look at an unchanged file once', (t) => {
  const ws = workspace(t, { 'tsconfig.json': tsconfig(), 'a.ts': '', 'b.ts': 'export const b: number = 1\n' })
  trustTimestamps(t)
  const engine = createDiagnosticsEngine({ roots: [ws.dir], analyzer: false })
  const edit = (text) => codes(engine.source(new TextDocument(ws.uri('a.ts'), 0, text)).diagnostics)
  const main = 'import { b } from "./b"\nexport const a: string = b\n'
  assert.deepEqual(edit(main), ['TS2322'])
  let found
  const calls = countDiskCalls(t, () => (found = edit(main + 'debugger\n')))
  assert.deepEqual(found, ['TS2322', 'no-debugger'])
  // For its text. That it exists follows from its directory.
  assert.deepEqual(calls(join(ws.dir, 'b.ts')), [1, 0])
})

test('another document of the same project takes over the program', (t) => {
  const ws = workspace(t, {
    'tsconfig.json': tsconfig(),
    'a.ts': 'import { c } from "./c"\nexport const a = c\n',
    'b.ts': 'import { c } from "./c"\nexport const b = c\n',
    'c.ts': 'export const c: number = 1\n',
  })
  trustTimestamps(t)
  const engine = createDiagnosticsEngine({ roots: [ws.dir], analyzer: false })
  const edit = (name, text) => codes(engine.source(new TextDocument(ws.uri(name), 0, text)).diagnostics)
  assert.deepEqual(edit('a.ts', 'import { c } from "./c"\nexport const a: string = c\n'), ['TS2322'])
  let found
  const calls = countDiskCalls(t, () => {
    found = edit('b.ts', 'import { a } from "./a"\nimport { c } from "./c"\nexport const b: string = a + c\n')
  })
  // The type of `a` comes from the disk again, not from the buffer that was checked before.
  assert.deepEqual(found, ['TS2322'])
  // A program built from scratch would have to find the file again.
  assert.deepEqual(calls(join(ws.dir, 'c.ts')), [1, 0])
})

test('a document that the project does not include is not left behind in the program', (t) => {
  const ws = workspace(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['src'] }),
    'src/a.ts': '',
    'src/b.ts': 'export const b: number = 1\n',
    'extra.ts': 'declare const leaked: number\n',
  })
  const diagnose = reusingEngine(ws)
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(diagnose('src/a.ts', 'export const a = leaked\n'), ['TS2304'])
    assert.deepEqual(diagnose('extra.ts', 'declare const leaked: number\n'), [])
    assert.deepEqual(diagnose('src/b.ts', 'export const b: string = leaked\n'), ['TS2304'])
    assert.deepEqual(diagnose('src/a.ts', 'import { b } from "./b"\nexport const a: number = b\n'), [])
  }
})

test('an unchanged directory vouches for its entries, but not for the targets of links', {
  skip: process.platform === 'win32' && 'links need privileges',
}, (t) => {
  // Only `*.ts` is listed, so changes in the directories are noticed through module resolution alone.
  const ws = workspace(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] }),
    'a.ts': '',
    'lib/other.ts': '',
    'away/other.ts': '',
    'v1/m.ts': 'export const m: number = 1\n',
    'v2/m.ts': 'export const m: string = ""\n',
  })
  const at = (name) => join(ws.dir, name)
  symlinkSync(at('away/x.ts'), at('lib/x.ts'))
  symlinkSync(at('v1'), at('lib/current'))
  trustTimestamps(t)
  const diagnose = reusingEngine(ws)
  const main = (name) => `import { m } from "./lib/${name}"\nexport const a: number = m\n`
  /** The second edit relies on what the first one found out. */
  const twice = (name, expected) => {
    assert.deepEqual(diagnose('a.ts', main(name)), expected, name)
    assert.deepEqual(diagnose('a.ts', main(name) + '// edit\n'), expected, name)
  }
  // `x.ts` is a link to a file that comes and goes, and `new.ts` an entry that does.
  for (const [name, file] of [['x', 'away/x.ts'], ['new', 'lib/new.ts']]) {
    twice(name, ['TS2307'])
    writeFileSync(at(file), 'export const m = 1\n')
    twice(name, [])
    rmSync(at(file))
    twice(name, ['TS2307'])
  }
  twice('current/m', [])
  rmSync(at('lib/current'))
  symlinkSync(at('v2'), at('lib/current'))
  twice('current/m', ['TS2322'])
})

test('incremental changes publish what a new server would', async (t) => {
  const text = 'import { pong } from "./pong"\nexport const count: number = pong\n'
  const ws = workspace(t, {
    'tsconfig.json': tsconfig(),
    'main.ts': text,
    'pong.ts': 'export const pong = 1\nexport const spare = 2\n',
    'loop.ts': 'import { count } from "./main"\nexport const loop = count\n',
  })
  const c = await open(t, ws)
  const uri = ws.uri('main.ts')
  const mirror = new TextDocument(uri, 1, text)
  const verify = async (expected) => {
    const found = await c.published(uri)
    assert.deepEqual(codes(found), expected)
    assert.deepEqual(found, JSON.parse(JSON.stringify(diagnoseDocument(uri, mirror.text, { roots: [ws.dir] }))))
  }
  didOpen(c, uri, text)
  await verify([])
  let version = 1
  for (const [change, expected] of [
    [{ range: range(2, 0, 2, 0), text: 'debugger\n' }, ['no-debugger']],
    [{ range: range(1, 20, 1, 26), text: 'string' }, ['TS2322', 'no-debugger']],
    [{ range: range(0, 13, 0, 13), text: ', spare' }, ['TS2322', 'no-debugger', 'pulsec/no-unused-import']],
    [
      { range: range(2, 0, 3, 0), text: 'export const lonely = 1\n' },
      ['TS2322', 'pulsec/no-unused-export', 'pulsec/no-unused-import'],
    ],
    [{ text }, []],
    [
      { range: range(0, 0, 0, 0), text: 'import { loop } from "./loop"\nexport const again = loop\n' },
      ['pulsec/no-circular-dependency', 'pulsec/no-unused-export'],
    ],
  ]) {
    mirror.update([change], ++version)
    didChange(c, uri, version, [change])
    await verify(expected)
  }
})

test('lint uses its own tsconfig when it has one, and works without the type check', (t) => {
  const ws = workspace(t, {
    'tsconfig.json': tsconfig(),
    'lint.json': tsconfig({ lib: ['es5'] }),
    'a.ts': '',
  })
  const text = 'export async function f(): Promise<void> {}\nf()\n'
  assert.deepEqual(reusingEngine(ws, { check: false })('a.ts', text), ['no-floating-promises'])
  const diagnose = reusingEngine(ws, { lintOptions: { tsconfig: join(ws.dir, 'lint.json') } })
  for (const edit of ['', '// 1\n', '// 2\n']) assert.ok(!diagnose('a.ts', text + edit).some((code) => code.startsWith('TS')))
})
