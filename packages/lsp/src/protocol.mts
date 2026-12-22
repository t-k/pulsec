// JSON-RPC 2.0 over the LSP base protocol. Frame lengths count UTF-8 bytes.

const HEADER_END = Buffer.from('\r\n\r\n')
const MAX_HEADER_BYTES = 8 * 1024
const MAX_BODY_BYTES = 64 * 1024 * 1024

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InternalError: -32603,
  ServerNotInitialized: -32002,
} as const

export interface ReaderHandlers {
  onMessage(message: unknown): void
  /** `fatal` means the stream can no longer be framed. */
  onError(reason: string, fatal: boolean): void
}

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

// RFC 7230 `token`: no whitespace, so none before the colon either.
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** The single, well formed `Content-Length` of a header block. */
function contentLength(header: string): number | undefined {
  let length: number | undefined
  for (const line of header.split('\r\n')) {
    const colon = line.indexOf(':')
    const name = line.slice(0, Math.max(0, colon))
    if (!FIELD_NAME.test(name)) return undefined
    if (name.toLowerCase() !== 'content-length') continue
    const value = /^[ \t]*(\d+)[ \t]*$/.exec(line.slice(colon + 1))
    if (length !== undefined || !value) return undefined
    length = Number(value[1])
    if (!Number.isSafeInteger(length)) return undefined
  }
  return length
}

export function createMessageReader(handlers: ReaderHandlers): { push(chunk: Buffer | string): void } {
  let pending: Buffer = Buffer.alloc(0)
  let body: Buffer | undefined
  let used = 0
  let dead = false

  function fatal(reason: string): void {
    dead = true
    pending = Buffer.alloc(0)
    body = undefined
    handlers.onError(reason, true)
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })

  function deliver(bytes: Buffer): void {
    let message: unknown
    try {
      message = JSON.parse(decoder.decode(bytes))
    } catch {
      handlers.onError('Invalid UTF-8 or JSON body', false)
      return
    }
    handlers.onMessage(message)
  }

  return {
    push(input) {
      let chunk = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
      while (!dead && chunk.length > 0) {
        if (body) {
          const count = chunk.copy(body, used)
          used += count
          chunk = chunk.subarray(count)
          if (used < body.length) return
          const complete = body
          body = undefined
          deliver(complete)
          continue
        }
        const previous = pending.length
        pending = previous ? Buffer.concat([pending, chunk]) : chunk
        const end = pending.indexOf(HEADER_END, Math.max(0, previous - HEADER_END.length + 1))
        // The limit does not depend on how the header is split into chunks.
        if (end < 0 ? pending.length >= MAX_HEADER_BYTES + HEADER_END.length : end > MAX_HEADER_BYTES) {
          return fatal('Header block too large')
        }
        if (end < 0) return
        const header = pending.toString('latin1', 0, end)
        chunk = pending.subarray(end + HEADER_END.length)
        pending = Buffer.alloc(0)
        const length = contentLength(header)
        // Without a trustworthy length the next frame cannot be located.
        if (length === undefined) return fatal('Missing or invalid Content-Length header')
        if (length > MAX_BODY_BYTES) return fatal('Message too large')
        if (length === 0) {
          handlers.onError('Empty message body', false)
          continue
        }
        body = Buffer.allocUnsafe(length)
        used = 0
      }
    },
  }
}
