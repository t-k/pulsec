export interface Edit {
  start: number
  end: number
  text: string
}

export interface FixableDiagnostic {
  fix?: Edit
}

export function applyFixes(text: string, diagnostics: readonly FixableDiagnostic[]): string {
  const edits = diagnostics
    .map((d) => d.fix)
    .filter((f): f is Edit => Boolean(f))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  let cursor = 0
  let output = ''
  for (const { start, end, text: replacement } of edits) {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > text.length ||
      typeof replacement !== 'string'
    )
      throw new RangeError('Invalid edit range or text')
    if (start < cursor) throw new Error('Fixes overlap')
    output += text.slice(cursor, start) + replacement
    cursor = end
  }
  return output + text.slice(cursor)
}
