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

// Check against TypeScript's BOM-free view, while retaining edit offsets for lint.
const prefixed = new WeakSet()
export function sourceOffset(source) {
  return Number(prefixed.has(source))
}
export function stripBom(host) {
  const read = host.readFile,
    parse = host.getSourceFile
  const bom = new Set()
  host.readFile = (path) => {
    const text = read(path)
    if (text?.charCodeAt(0) !== 0xfeff) return text
    bom.add(path)
    return text.slice(1)
  }
  host.getSourceFile = (path, ...args) => {
    const source = parse(path, ...args)
    if (source && bom.has(path)) prefixed.add(source)
    return source
  }
  host.hasBom = (path) => bom.has(path)
  return host
}
