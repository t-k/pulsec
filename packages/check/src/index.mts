import {
  createSession,
  checkSession,
  checkOverlay,
  checkOnce,
  type Diagnostic,
  type ProjectOptions,
  type Stats,
} from './runtime.mjs'
import { resolve } from 'node:path'
import type TsTypes from 'typescript'

export type { Diagnostic, ProjectOptions, Stats }

export interface Project {
  check(files?: readonly string[]): Diagnostic[]
  getProgram(files?: readonly string[]): TsTypes.Program
  readonly stats: Stats
}

export function createProject(options: ProjectOptions = {}): Project {
  const session = createSession(options)
  function check(files: readonly string[] = []): Diagnostic[] {
    return checkSession(session, files, options)
  }
  return {
    check,
    getProgram(files: readonly string[] = []): TsTypes.Program {
      return session.run(files, 'program', (program) => program, false)
    },
    get stats() {
      return session.stats
    },
  }
}

export function checkFiles(files: readonly string[], options: ProjectOptions = {}): Diagnostic[] {
  return options.cacheDir ? createProject(options).check(files) : checkOnce(files, options)
}

export function checkText(
  text: string,
  options: { fileName?: string; tsconfig?: string } = {},
): Diagnostic[] {
  const path = resolve(options.fileName ?? 'input.ts')
  return checkOverlay(options, path, text)
}
