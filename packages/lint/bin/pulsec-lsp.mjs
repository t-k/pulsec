#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { lintText, loadConfig, recommended } from '../src/index.mjs'
import { serve } from '../src/lsp.mjs'

const { values } = parseArgs({
  options: { config: { type: 'string' }, tsconfig: { type: 'string' }, stdio: { type: 'boolean' } },
})
// Keep plugin logs away from protocol output.
console.log = console.info = console.debug = console.error
const options = values.config ? await loadConfig(values.config) : { rules: recommended }
if (values.tsconfig) options.tsconfig = values.tsconfig
serve({ input: process.stdin, output: process.stdout, lintText, options, exit: code => process.exit(code) })
