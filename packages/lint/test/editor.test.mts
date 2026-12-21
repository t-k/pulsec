import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serve } from '../dist/lsp.mjs'

const path = resolve('example.ts')
const uri = pathToFileURL(path).href
const rangeAt = (line, character) => ({ start: { line, character }, end: { line, character: character + 8 } })

function session(lintText = () => []) {
  const input = new PassThrough()
  const output = new PassThrough()
  const messages = []
  let exitCode
  output.on('data', chunk => {
    const [header, body] = chunk.toString().split('\r\n\r\n')
    assert.equal(header, 'Content-Length: ' + Buffer.byteLength(body))
    messages.push(JSON.parse(body))
  })
  serve({ input, output, lintText, options: { rules: [] }, exit(code) { exitCode = code } })
  function send(method, params, id) {
    const body = JSON.stringify({ jsonrpc: '2.0', method, id, params })
    const frame = Buffer.from('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
    for (const byte of frame) input.write(Buffer.of(byte))
    return messages.at(-1)
  }
  return { send, input, messages, code: () => exitCode }
}

test('lifecycle and unsupported requests', () => {
  const { send, code } = session()
  assert.equal(send('other', {}, 0).error.code, -32002)
  assert.equal(send('initialize', {}, 1).result.capabilities.textDocumentSync, 1)
  assert.equal(send('other', {}, 2).error.code, -32601)
  assert.equal(send('shutdown', null, 3).result, null)
  assert.equal(send('other', {}, 4).error.code, -32600)
  send('exit')
  assert.equal(code(), 0)
  const early = session()
  early.send('exit')
  assert.equal(early.code(), 1)
})

// Pairwise cases generated with PICT, including default and boundary seeds.
for (const [prefix, fix, state] of [
  ['', true, 'opened'], ['😀', true, 'stale'], ['x\r\n', true, 'updated'],
  ['', false, 'closed'], ['😀', false, 'updated'], ['x\r\n', false, 'opened'],
  ['x\r\n', false, 'stale'], ['', true, 'stale'], ['😀', true, 'closed'],
  ['x\r\n', false, 'closed'], ['😀', true, 'opened'], ['', false, 'updated'],
]) {
  test(JSON.stringify({ prefix, fix, state }), () => {
    const { send, messages } = session((text, { fileName }) => {
      assert.equal(fileName, path)
      const start = text.indexOf('debugger')
      if (start < 0) return []
      const end = start + 8
      return [{ ruleId: 'debug', message: 'Delete', start, end, fix: fix ? { start, end, text: '' } : undefined }]
    })
    send('initialize', {}, 0)
    const text = prefix + 'debugger'
    const version = state === 'updated' ? 3 : 2
    send('textDocument/didOpen', { textDocument: { uri, version: 2, text: version === 3 ? '' : text } })
    if (state === 'updated' || state === 'stale') {
      send('textDocument/didChange', {
        textDocument: { uri, version: state === 'stale' ? 1 : 3 },
        contentChanges: [{ text: state === 'stale' ? '' : text }],
      })
    }
    const range = prefix.includes('\n') ? rangeAt(1, 0) : rangeAt(0, prefix.length)
    const published = messages.at(-1)
    assert.equal(published.method, 'textDocument/publishDiagnostics')
    assert.equal(published.params.version, version)
    assert.deepEqual(published.params.diagnostics[0].range, range)
    const request = { textDocument: { uri }, range, context: { diagnostics: published.params.diagnostics } }
    if (state === 'closed') assert.deepEqual(send('textDocument/didClose', request).params.diagnostics, [])
    const actions = send('textDocument/codeAction', request, 1).result
    if (!fix || state === 'closed') return assert.deepEqual(actions, [])
    assert.deepEqual(actions[0].edit.documentChanges, [{
      textDocument: { uri, version }, edits: [{ range, newText: '' }],
    }])
    assert.deepEqual(send('textDocument/codeAction', { ...request, range: rangeAt(2, 0) }, 2).result, [])
  })
}

test('lint failures clear fixes and report errors', () => {
  const { send, messages } = session(() => { throw new Error('broken rule') })
  send('initialize', {}, 0)
  send('textDocument/didOpen', { textDocument: { uri, text: '', version: 1 } })
  assert.equal(messages.at(-2).method, 'window/logMessage')
  assert.deepEqual(messages.at(-1).params.diagnostics, [])
})

test('action bounds, filters, duplicate versions and multiple full updates', () => {
  const { send } = session(text => {
    const start = text.indexOf('debugger')
    const end = start + 8
    return start < 0 ? [] : [{ start, end, ruleId: 'debug', message: 'Delete', fix: { start, end, text: '' } }]
  })
  send('initialize', {}, 0)
  assert.equal(send('initialize', {}, 1).error.code, -32601)
  const textDocument = { uri, version: 1 }
  send('textDocument/didChange', { textDocument, contentChanges: [{ text: 'unused' }] })
  send('textDocument/didOpen', { textDocument: { ...textDocument, text: '' } })
  textDocument.version++
  send('textDocument/didChange', {
    textDocument,
    contentChanges: [{ text: '' }, { text: '\n\n         debugger' }],
  })
  send('textDocument/didChange', { textDocument, contentChanges: [{ text: '' }] })
  const request = (range, only) => send('textDocument/codeAction', { textDocument, range, context: { only } }, 2).result
  assert.equal(request(rangeAt(2, 0)).length, 0)
  assert.equal(request(rangeAt(2, 18)).length, 0)
  assert.equal(request(rangeAt(2, 10), ['source']).length, 0)
  assert.equal(request(rangeAt(2, 10), ['quickfix']).length, 1)
  assert.equal(request(rangeAt(3, 0)).length, 0)
  assert.equal(request(rangeAt(0, 20)).length, 0)
})

test('bad JSON recovers at the next frame and invalid lengths terminate the stream', () => {
  const { input, messages, code } = session()
  input.write('Content-Length: 1\r\n\r\n?' + 'Content-Length: 0\r\n\r\n')
  assert.equal(messages[0].error.code, -32700)
  assert.equal(code(), 1)
  for (const header of ['Content-Length: 67108865\r\n\r\n', 'x'.repeat(8193)]) {
    const stream = session()
    stream.input.write(header)
    assert.equal(stream.code(), 1)
  }
})

test('requests spanning several lines intersect the diagnostic independently of columns', () => {
  const { send, messages } = session(() => [
    { start: 3, end: 11, ruleId: 'debug', message: 'Delete', fix: { start: 3, end: 11, text: '' } },
  ])
  send('initialize', {}, 0)
  send('initialized', {})
  assert.equal(messages.length, 1)
  const textDocument = { uri, text: 'x\n debugger\n', version: 1 }
  send('textDocument/didOpen', { textDocument })
  const range = { start: { line: 0, character: 1 }, end: { line: 2, character: 0 } }
  assert.equal(send('textDocument/codeAction', { textDocument, range }, 1).result.length, 1)
  const cursor = { line: 1, character: 1 }
  assert.equal(send('textDocument/codeAction', { textDocument, range: { start: cursor, end: cursor } }, 2).result.length, 1)
})

test('a complete header can fill the header budget and documents may exceed 64 KiB', () => {
  const { input, messages, code } = session()
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: 'x'.repeat(70000) })
  const header = ('Content-Length: ' + body.length + '\r\nX-Data: ').padEnd(8188, 'a') + '\r\n\r\n'
  input.write(header + body)
  assert.equal(code(), undefined)
  assert.equal(messages[0].result.capabilities.codeActionProvider, true)
})
