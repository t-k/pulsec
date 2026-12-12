import { fileURLToPath } from 'node:url'

function positionAt(text) {
  const starts = [0]
  for (const newline of text.matchAll(/\r\n|\n|\r/g)) starts.push(newline.index + newline[0].length)
  return offset => {
    let line = 0
    let high = starts.length
    while (line + 1 < high) {
      const mid = Math.floor((line + high) / 2)
      if (starts[mid] <= offset) line = mid
      else high = mid
    }
    return { line, character: offset - starts[line] }
  }
}

function before(a, b) {
  return a.line < b.line || (a.line === b.line && a.character < b.character)
}

export function serve({ input, output, lintText, options, exit }) {
  let initialized = false
  let shutdown = false
  const documents = new Map()
  function send(message) {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    output.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
  }

  function publish(uri, version, text) {
    const diagnostics = []
    const actions = []
    try {
      const results = lintText(text, { ...options, fileName: fileURLToPath(uri) })
      const position = positionAt(text)
      const rangeOf = span => ({ start: position(span.start), end: position(span.end) })
      for (const item of results) {
        const diagnostic = {
          source: 'pulsec', code: item.ruleId, message: item.message,
          severity: 1, range: rangeOf(item),
        }
        diagnostics.push(diagnostic)
        if (item.fix) {
          actions.push({
            title: 'Fix ' + item.ruleId, kind: 'quickfix', diagnostics: [diagnostic],
            edit: { documentChanges: [{
              textDocument: { uri, version },
              edits: [{ range: rangeOf(item.fix), newText: item.fix.text }],
            }] },
          })
        }
      }
    } catch (error) {
      actions.length = diagnostics.length = 0
      send({ method: 'window/logMessage', params: { type: 1, message: String(error) } })
    }
    documents.set(uri, { version, actions })
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } })
  }

  function handle({ id, method, params }) {
    const reply = result => send({ id, result })
    const fail = (code, message) => {
      if (id !== undefined) send({ id, error: { code, message } })
    }
    if (method === 'exit') return exit(shutdown ? 0 : 1)
    if (shutdown) return fail(-32600, 'Shutting down')
    if (method === 'initialize' && !initialized) {
      initialized = true
      return reply({ capabilities: { textDocumentSync: 1, codeActionProvider: true } })
    }
    if (!initialized) return fail(-32002, 'Not initialized')
    if (method === 'shutdown') {
      shutdown = true
      return reply(null)
    }
    const doc = params?.textDocument
    const uri = doc?.uri
    const current = documents.get(uri)
    switch (method) {
      case 'textDocument/didOpen':
        if (uri?.startsWith('file:')) publish(uri, doc.version, doc.text)
        break
      case 'textDocument/didChange':
        if (current && doc.version > current.version) {
          publish(uri, doc.version, params.contentChanges.at(-1).text)
        }
        break
      case 'textDocument/didClose':
        if (documents.delete(uri)) send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } })
        break
      case 'textDocument/codeAction': {
        const { context, range } = params
        if (context?.only && !context.only.includes('quickfix')) return reply([])
        return reply((current?.actions ?? []).filter(action => {
          const target = action.diagnostics[0].range
          return !before(target.end, range.start) && !before(range.end, target.start)
        }))
      }
      default:
        fail(-32601, 'Method not found')
    }
  }

  // Frame lengths are bytes. LSP document offsets are UTF-16 code units.
  let header = ''
  let body
  let used = 0
  input.on('data', chunk => {
    let cursor = 0
    while (cursor < chunk.length) {
      if (!body) {
        header += String.fromCharCode(chunk[cursor++])
        if (header.length > 8192) return exit(1)
        if (!header.endsWith('\r\n\r\n')) continue
        const length = Number(/^Content-Length:\s*(\d+)\r?$/im.exec(header)?.[1])
        if (!(length > 0 && length <= 64 * 1024 * 1024)) return exit(1)
        body = Buffer.alloc(length)
        header = ''
        used = 0
      }
      const count = chunk.copy(body, used, cursor)
      cursor += count
      used += count
      if (used === body.length) {
        let message
        try {
          message = JSON.parse(body.toString())
        } catch {
          send({ id: null, error: { code: -32700, message: 'Parse error' } })
        }
        body = undefined
        if (message) handle(message)
      }
    }
  })
}
