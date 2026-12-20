/// <reference path="./external-deps.d.ts" />
import { ESLint } from 'eslint'
import { resolve } from 'node:path'
import type { Edit } from './fix.mjs'

export interface ESLintOptions {
  config: unknown
  fileName?: string
  cwd?: string
}

export interface ESLintDiagnostic {
  fileName: string
  ruleId: string
  message: string
  severity: 1 | 2
  fatal: boolean
  start: number
  end: number
  line: number
  column: number
  fix?: Edit
}

/** Run an explicitly supplied ESLint flat config without reading workspace configs or applying fixes. */
export async function lintESLint(
  text: string,
  { config, fileName = 'input.js', cwd = process.cwd() }: ESLintOptions,
): Promise<ESLintDiagnostic[]> {
  const path = resolve(cwd, fileName)
  const eslint = new ESLint({ cwd, overrideConfigFile: true, overrideConfig: config })
  const [result] = await eslint.lintText(text, { filePath: path, warnIgnored: true })
  if (!result?.messages.length) return []

  // ESLint strips the BOM before parsing and counts columns in UTF-16 code units.
  const bom = Number(text.startsWith('\uFEFF'))
  const starts = [bom]
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    starts.push(match.index + match[0].length)
  }
  const offset = (line: number, column: number) => starts[line - 1] + column - 1

  return result.messages.map((message) => {
    const line = message.line || 1
    const column = message.column || 1
    const start = offset(line, column)
    const end =
      message.endLine && message.endColumn ? offset(message.endLine, message.endColumn) : start
    const diagnostic: ESLintDiagnostic = {
      fileName: path,
      ruleId: message.ruleId ?? 'eslint',
      message: message.message,
      severity: message.severity,
      fatal: Boolean(message.fatal),
      start,
      end,
      line,
      column: line === 1 ? column + bom : column,
    }
    if (message.fix) {
      const { range, text: replacement } = message.fix
      diagnostic.fix = { start: range[0] + bom, end: range[1] + bom, text: replacement }
    }
    return diagnostic
  })
}
