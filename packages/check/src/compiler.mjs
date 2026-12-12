import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
export let ts
export function compiler() {
  return (ts ??= require('typescript'))
}
export function compilerHost(options) {
  const host = compiler().createCompilerHost(options, true)
  const read = host.readFile
  // TypeScript normally removes BOMs. Keep them for source offsets in edits.
  host.readFile = (path) => {
    if (!/\.[cm]?[jt]sx?$/i.test(path)) return read(path)
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  }
  return host
}
