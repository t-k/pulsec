import type { Linter } from 'eslint'

export interface ESLintOptions {
  config: Linter.Config | Linter.Config[]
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
  fix?: { start: number; end: number; text: string }
}

export function lintESLint(text: string, options: ESLintOptions): Promise<ESLintDiagnostic[]>
