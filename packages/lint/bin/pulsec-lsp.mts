#!/usr/bin/env node
import { parseArgs } from 'node:util'
import type { ProjectOptions } from '../src/engine.mjs'

const { lintText, loadConfig, recommended } = (await import(
  new URL('../index.mjs', import.meta.url).href
)) as typeof import('../src/index.mjs')
const { serve } = (await import(
  new URL('../lsp.mjs', import.meta.url).href
)) as typeof import('../src/lsp.mjs')

const { values } = parseArgs({
  options: { config: { type: 'string' }, tsconfig: { type: 'string' }, stdio: { type: 'boolean' } },
})
// Keep plugin logs away from protocol output.
console.log = console.info = console.debug = console.error
const options: ProjectOptions = values.config ? await loadConfig(values.config) : { rules: recommended }
if (values.tsconfig) options.tsconfig = values.tsconfig
serve({
  input: process.stdin,
  output: process.stdout,
  lintText,
  options,
  exit: (code) => process.exit(code),
})
