#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

const HELP = `Usage: pulsec-language-server [options]

Language server for Pulsec type, lint, and module graph diagnostics.

Options:
  --stdio            Use stdin and stdout (default)
  --tsconfig <path>  Use this tsconfig for every document
  --config <path>    Lint configuration module (it is executed)
  --preset <name>    Built-in lint rules: recommended (default) or strict
  --no-check         Disable type diagnostics
  --no-lint          Disable lint diagnostics
  --no-analyzer      Disable module graph diagnostics
  --no-native        Never use the native checker for saved documents
  --debounce <ms>    Delay before diagnostics after a change (default 0)
  --clientProcessId <pid>
                     Stop when this process ends
  -h, --help         Show this help
  -v, -V, --version  Show the version
`

function usageError(message: string): never {
  process.stderr.write(`pulsec-language-server: ${message}\n`)
  process.exit(2)
}

function parse() {
  try {
    return parseArgs({
      options: {
        stdio: { type: 'boolean' },
        tsconfig: { type: 'string' },
        config: { type: 'string' },
        preset: { type: 'string' },
        'no-check': { type: 'boolean' },
        'no-lint': { type: 'boolean' },
        'no-analyzer': { type: 'boolean' },
        'no-native': { type: 'boolean' },
        debounce: { type: 'string' },
        clientProcessId: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        // ほかのpulsec系CLIと同じ-Vも受け付ける。parseArgsは1つの項目に短縮形を1つしか持てない。
        'version-upper': { type: 'boolean', short: 'V' },
      },
    }).values
  } catch (error) {
    return usageError((error as Error).message)
  }
}

const values = parse()
if (values.help) {
  process.stdout.write(HELP)
} else if (values.version || values['version-upper']) {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
  process.stdout.write(manifest.version + '\n')
} else {
  const debounce = values.debounce ?? '0'
  if (!/^\d+$/.test(debounce) || Number(debounce) > 60_000) usageError('--debounce expects 0 to 60000')
  const { clientProcessId } = values
  if (clientProcessId !== undefined && !(/^\d+$/.test(clientProcessId) && Number.isSafeInteger(+clientProcessId) && +clientProcessId > 0)) {
    usageError('--clientProcessId expects a process id')
  }
  for (const key of ['tsconfig', 'config'] as const) {
    const path = values[key]
    if (path !== undefined && (!path || !existsSync(path))) usageError(`--${key}: no such file: ${path}`)
  }
  if (values.preset !== undefined) {
    if (!['recommended', 'strict'].includes(values.preset)) usageError('--preset expects recommended or strict')
    if (values.config !== undefined) usageError('--preset cannot be combined with --config')
  }
  // Only protocol messages may reach stdout, also when a configuration or plugin logs.
  console.log = console.info = console.debug = console.error

  const { startServer } = (await import(new URL('../index.mjs', import.meta.url).href)) as typeof import('../src/index.mjs')
  let lintOptions
  if (values.preset === 'strict' && !values['no-lint']) {
    lintOptions = { rules: (await import('@pulsec/lint')).strict }
  } else if (values.config && !values['no-lint']) {
    const { loadConfig } = await import('@pulsec/lint')
    try {
      lintOptions = await loadConfig(values.config)
    } catch (error) {
      usageError(`--config: ${error instanceof Error ? error.message : String(error)}`)
    }
    const { lintConfigProblem } = (await import(
      new URL('../lint-config.mjs', import.meta.url).href
    )) as typeof import('../src/lint-config.mjs')
    const problem = lintConfigProblem(lintOptions)
    if (problem) usageError(`--config: ${values.config}: ${problem}`)
  }
  startServer({
    input: process.stdin,
    output: process.stdout,
    check: !values['no-check'],
    lint: !values['no-lint'],
    analyzer: !values['no-analyzer'],
    native: !values['no-native'],
    tsconfig: values.tsconfig === undefined ? undefined : resolve(values.tsconfig),
    lintOptions,
    debounceMs: Number(debounce),
    clientProcessId: clientProcessId === undefined ? undefined : Number(clientProcessId),
    // Exit after the last response has been flushed, but do not wait forever for a client that is gone.
    onExit: (code) => {
      setTimeout(() => process.exit(code), 5000)
      process.stdout.write('', () => process.exit(code))
    },
  })
}
