import type ts from 'typescript'

export interface Diagnostic {
  code: number
  category: 'error' | 'warning' | 'suggestion' | 'message'
  message: string
  fileName?: string
  line?: number
  column?: number
  start?: number
  length?: number
  related?: Diagnostic[]
}
export interface Options {
  tsconfig?: string
  cacheDir?: string
}
export interface Stats {
  hits: number
  misses: number
  programs: number
  reusedFiles: number
}
export interface Project {
  check(files?: readonly string[]): Diagnostic[]
  getProgram(files?: readonly string[]): ts.Program
  readonly stats: Stats
}
export function createProject(options?: Options): Project
export function checkFiles(files: readonly string[], options?: Options): Diagnostic[]
export function checkText(text: string, options?: { fileName?: string; tsconfig?: string }): Diagnostic[]
