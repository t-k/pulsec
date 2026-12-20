import { fileURLToPath } from 'node:url'
import type { LintDiagnostic, LintOptions } from './engine.mjs'

interface LspPosition {
  line: number
  character: number
}

interface LspRange {
  start: LspPosition
  end: LspPosition
}

interface LspDiagnostic {
  source: string
  code: string
  message: string
  severity: number
  range: LspRange
}

interface LspCodeAction {
  title: string
  kind: string
  diagnostics: LspDiagnostic[]
  edit: {
    documentChanges: {
      textDocument: { uri: string; version: number }
      edits: { range: LspRange; newText: string }[]
    }[]
  }
}

interface LspDocumentState {
  version: number
  actions: LspCodeAction[]
}

interface LspMessage {
  id?: number | string | null
  method?: string
  params?: {
    textDocument?: { uri?: string; version?: number; text?: string }
    contentChanges?: { text: string }[]
    context?: { only?: string[] }
    range?: LspRange
  }
}

export interface ServeOptions {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  lintText: (text: string, options: LintOptions & { fileName?: string }) => LintDiagnostic[]
  options: LintOptions
  exit: (code: number) => void
}

function positionAt(text: string): (offset: number) => LspPosition {
  const starts = [0]
  for (const newline of text.matchAll(/\r\n|\n|\r/g)) starts.push(newline.index + newline[0].length)
  return (offset: number): LspPosition => {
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

function before(a: LspPosition, b: LspPosition): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character)
}

export function serve({ input, output, lintText, options, exit }: ServeOptions): void {
  let initialized = false
  let shutdown = false
  const documents = new Map<string, LspDocumentState>()

  function send(message: Record<string, unknown>): void {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    output.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
  }

  function publish(uri: string, version: number, text: string): void {
    const diagnostics: LspDiagnostic[] = []
    const actions: LspCodeAction[] = []
    try {
      const results = lintText(text, { ...options, fileName: fileURLToPath(uri) })
      const position = positionAt(text)
      const rangeOf = (span: { start: number; end: number }): LspRange => ({
        start: position(span.start),
        end: position(span.end),
      })
      for (const item of results) {
        const diagnostic: LspDiagnostic = {
          source: 'pulsec',
          code: item.ruleId,
          message: item.message,
          severity: 1,
          range: rangeOf(item),
        }
        diagnostics.push(diagnostic)
        if (item.fix) {
          actions.push({
            title: 'Fix ' + item.ruleId,
            kind: 'quickfix',
            diagnostics: [diagnostic],
            edit: {
              documentChanges: [
                {
                  textDocument: { uri, version },
                  edits: [{ range: rangeOf(item.fix), newText: item.fix.text }],
                },
              ],
            },
          })
        }
      }
    } catch (error: unknown) {
      actions.length = diagnostics.length = 0
      send({ method: 'window/logMessage', params: { type: 1, message: String(error) } })
    }
    documents.set(uri, { version, actions })
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } })
  }

  function handle({ id, method, params }: LspMessage): void {
    const reply = (result: unknown) => send({ id, result })
    const fail = (code: number, message: string) => {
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
    const current = uri !== undefined ? documents.get(uri) : undefined
    switch (method) {
      case 'textDocument/didOpen':
        if (uri?.startsWith('file:') && doc?.version !== undefined && doc.text !== undefined) {
          publish(uri, doc.version, doc.text)
        }
        break
      case 'textDocument/didChange':
        if (
          uri !== undefined &&
          current &&
          doc?.version !== undefined &&
          doc.version > current.version &&
          params?.contentChanges?.length
        ) {
          publish(uri, doc.version, params.contentChanges.at(-1)!.text)
        }
        break
      case 'textDocument/didClose':
        if (uri !== undefined && documents.delete(uri)) {
          send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } })
        }
        break
      case 'textDocument/codeAction': {
        const context = params?.context
        const range = params?.range
        if (context?.only && !context.only.includes('quickfix')) return reply([])
        if (!range) return reply([])
        return reply(
          (current?.actions ?? []).filter((action) => {
            const target = action.diagnostics[0].range
            return !before(target.end, range.start) && !before(range.end, target.start)
          }),
        )
      }
      default:
        fail(-32601, 'Method not found')
    }
  }

  // Frame lengths are bytes. LSP document offsets are UTF-16 code units.
  let header = ''
  let body: Buffer | undefined
  let used = 0
  input.on('data', (rawChunk: Buffer | string) => {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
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
        let message: LspMessage | undefined
        try {
          message = JSON.parse(body.toString()) as LspMessage
        } catch {
          send({ id: null, error: { code: -32700, message: 'Parse error' } })
        }
        body = undefined
        if (message) handle(message)
      }
    }
  })
}
