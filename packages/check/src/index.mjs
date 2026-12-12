import { createSession, checkSession, checkOverlay, checkOnce } from './runtime.mjs'
import { resolve } from 'node:path'
export function createProject(options = {}) {
  const session = createSession(options)
  function check(files = []) {
    return checkSession(session, files, options)
  }
  return {
    check,
    getProgram(files = []) {
      return session.run(files, 'program', (program) => program, false)
    },
    get stats() {
      return session.stats
    },
  }
}
export function checkFiles(files, options = {}) {
  return options.cacheDir ? createProject(options).check(files) : checkOnce(files, options)
}
export function checkText(text, options = {}) {
  const path = resolve(options.fileName ?? 'input.ts')
  return checkOverlay(options, path, text)
}
