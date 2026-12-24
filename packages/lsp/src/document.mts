// Open text documents. LSP positions are UTF-16 code units, which is what JavaScript strings index.

export interface Position {
  line: number
  character: number
}

export interface Range {
  start: Position
  end: Position
}

export interface ContentChange {
  range?: Range
  text: string
}

const isPosition = (value: unknown): boolean => {
  const { line, character } = (value ?? {}) as Partial<Position>
  return Number.isInteger(line) && line! >= 0 && Number.isInteger(character) && character! >= 0
}

function isChange(value: unknown): boolean {
  const { text, range } = (value ?? {}) as Partial<ContentChange>
  if (typeof text !== 'string') return false
  if (range === undefined) return true
  return isPosition(range?.start) && isPosition(range?.end) && !isInverted(range!)
}

const isInverted = ({ start, end }: Range): boolean =>
  start.line > end.line || (start.line === end.line && start.character > end.character)

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++
    else if (code !== 10 && code !== 13) continue
    starts.push(i + 1)
  }
  return starts
}

/**
 * The range of `[start, end)` of `saved` in an editor buffer of the same file. Only the text before the
 * first and after the last difference is known to correspond; undefined for anything else.
 */
export function rangeInBuffer(saved: string, buffer: string, start: number, end: number): Range | undefined {
  const limit = Math.min(saved.length, buffer.length)
  let prefix = 0
  while (prefix < limit && saved.charCodeAt(prefix) === buffer.charCodeAt(prefix)) prefix++
  let shift = 0
  if (end > prefix) {
    let suffix = 0
    while (
      suffix < limit - prefix &&
      saved.charCodeAt(saved.length - 1 - suffix) === buffer.charCodeAt(buffer.length - 1 - suffix)
    ) {
      suffix++
    }
    if (start < saved.length - suffix) return undefined
    shift = buffer.length - saved.length
  }
  return new TextDocument('', 0, buffer).rangeAt(start + shift, end + shift)
}

export class TextDocument {
  readonly uri: string
  version: number
  private content: string
  private starts: number[] | undefined

  constructor(uri: string, version: number, text: string) {
    this.uri = uri
    this.version = version
    this.content = text
  }

  get text(): string {
    return this.content
  }

  private get lines(): number[] {
    return (this.starts ??= lineStarts(this.content))
  }

  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.content.length))
    const lines = this.lines
    let low = 0
    let high = lines.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (lines[mid] <= clamped) low = mid
      else high = mid
    }
    return { line: low, character: clamped - lines[low] }
  }

  offsetAt({ line, character }: Position): number {
    const lines = this.lines
    if (line < 0) return 0
    if (line >= lines.length) return this.content.length
    const start = lines[line]
    let end = line + 1 < lines.length ? lines[line + 1] : this.content.length
    // A character past the end of the line means the end of the line, before its terminator.
    while (end > start && (this.content[end - 1] === '\n' || this.content[end - 1] === '\r')) end--
    return Math.max(start, Math.min(start + character, end))
  }

  rangeAt(start: number, end: number): Range {
    return { start: this.positionAt(start), end: this.positionAt(end) }
  }

  /**
   * Changes apply in order; each range refers to the text produced by the previous change.
   * A batch with a malformed change is rejected as a whole, before anything is modified.
   */
  update(changes: readonly ContentChange[], version: number): void {
    if (!changes.every(isChange)) throw new TypeError('Malformed content change')
    for (const change of changes) {
      if (change.range) {
        const start = this.offsetAt(change.range.start)
        const end = this.offsetAt(change.range.end)
        this.content = this.content.slice(0, start) + change.text + this.content.slice(end)
      } else {
        this.content = change.text
      }
      this.starts = undefined
    }
    this.version = version
  }
}
