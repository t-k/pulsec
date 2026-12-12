export function applyFixes(text, diagnostics) {
  const edits = diagnostics
    .map((d) => d.fix)
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  let cursor = 0,
    output = ''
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
