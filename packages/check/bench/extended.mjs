import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  native: { type: 'string' },
  modules: { type: 'string', default: 'node_modules' },
  biome: { type: 'string' },
  checker: { type: 'string', multiple: true },
  rounds: { type: 'string', default: '5' },
  mode: { type: 'string', multiple: true },
  corpus: { type: 'string', multiple: true },
} })
const checkers = values.checker ?? ['ts5', 'ts6']
assert(checkers.every(name => ['ts5', 'ts6'].includes(name)) && new Set(checkers).size === checkers.length)
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds > 0)
const modules = resolve(values.modules)
const native = resolve(values.native)
const tools = {
  native: [native],
  ts5: [process.execPath, join(modules, 'ts5/bin/tsc')],
  ts6: [process.execPath, join(modules, 'typescript/bin/tsc')],
  biome: [resolve(values.biome)],
  eslint: [process.execPath, join(modules, 'eslint/bin/eslint.js')],
}
const versions = { node: process.version, nativeSha256: createHash('sha256').update(readFileSync(native)).digest('hex') }
for (const [tool, [cmd, ...args]] of Object.entries(tools)) {
  if (tool === 'native') continue
  const result = spawnSync(cmd, [...args, '--version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  versions[tool] = result.stdout.trim()
}
for (const pkg of ['@typescript-eslint/parser', '@typescript-eslint/eslint-plugin']) {
  versions[pkg] = JSON.parse(readFileSync(join(modules, pkg, 'package.json'))).version
}

function prepare(cwd, corpus, mode) {
  const hash = createHash('sha256')
  const files = []
  function add(name, data) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), data)
    files.push(name)
    hash.update(JSON.stringify([name, Buffer.byteLength(data)])).update(data)
  }
  if (['synthetic', 'errors', 'shapes'].includes(corpus)) {
    for (let i = 0; i < 32; i++) {
      const source = {
        synthetic: 'export function test() {\n  debugger;\n  Promise.resolve(1);\n  void Promise.resolve(1);\n}\n',
        errors: 'export const value' + i + ': string = ' + i + ';\n',
        shapes: 'export type Box<T> = { value: T };\nexport const a: Box<number> = { value: 1 };\nexport const b: number[] = [a.value];\n',
      }
      add('case-' + i + '.ts', source[corpus])
    }
  } else {
    const root = resolve(corpus)
    const names = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name))
      .map(entry => relative(root, join(entry.parentPath, entry.name)))
      .filter(name => !name.split(/[\\/]/).includes('node_modules')).sort()
    for (const name of names) add(name, readFileSync(join(root, name)))
  }
  assert(files.length)
  const compilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, types: [], jsx: 'preserve',
    module: 'esnext', moduleResolution: 'bundler', target: 'es2022',
  }
  const config = JSON.stringify({ compilerOptions, files })
  writeFileSync(join(cwd, 'tsconfig.json'), config)
  if (mode !== 'check') {
    const typed = mode === 'no-floating-promises'
    writeFileSync(join(cwd, 'eslint.config.cjs'), `
      const load = require('node:module').createRequire(${JSON.stringify(join(dirname(modules), 'package.json'))})
      module.exports = [{
        files: ['**/*.{ts,tsx,cts,mts}'],
        languageOptions: { parser: load('@typescript-eslint/parser'),
          parserOptions: ${typed ? "{ project: './tsconfig.json', tsconfigRootDir: __dirname }" : '{}'} },
        ${typed ? "plugins: { '@typescript-eslint': load('@typescript-eslint/eslint-plugin') }," : ''}
        rules: { '${typed ? '@typescript-eslint/' : ''}${mode}': 'error' }
      }]
    `)
  }
  return { files, sha256: hash.update(config).digest('hex') }
}

function decode(tool, mode, output, files, cwd) {
  const key = (file, line, col, code) => JSON.stringify([file ? relative(cwd, resolve(cwd, file)) : '', line, col, code])
  if (tool === 'native') return JSON.parse(output).map(d =>
    key(d.fileName, d.line, d.column, mode === 'check' ? d.code : d.ruleId))
  if (tool === 'eslint') {
    const results = JSON.parse(output)
    assert.deepEqual(results.map(r => relative(cwd, r.filePath)).sort(), files)
    return results.flatMap(r => r.messages.map(d => {
      assert.equal(d.ruleId, mode === 'no-debugger' ? mode : '@typescript-eslint/' + mode, d.message)
      return key(r.filePath, d.line, d.column, mode)
    }))
  }
  if (tool === 'biome') {
    const { summary, diagnostics } = JSON.parse(output)
    assert.equal(summary.unchanged, files.length)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.diagnosticsNotPrinted, 0)
    assert.equal(summary.errors, diagnostics.length)
    return diagnostics.map(d => {
      assert.equal(d.category, 'lint/suspicious/noDebugger', d.message)
      const { path, start } = d.location
      return key(path, start.line, start.column, mode)
    })
  }
  const result = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim() || /^\s/.test(line)) continue
    const m = /^(?:(.+)\((\d+),(\d+)\): )?error TS(\d+):/.exec(line)
    assert(m, line)
    result.push(key(m[1], m[2] && Number(m[2]), m[3] && Number(m[3]), Number(m[4])))
  }
  return result
}

function compare(cwd, corpus, mode) {
  const { files, sha256 } = prepare(cwd, corpus, mode)
  files.sort()
  const engines = ['native', ...({
    check: checkers,
    'no-debugger': ['eslint', 'biome'],
    'no-floating-promises': ['eslint'],
  })[mode]]
  const samples = Object.fromEntries(engines.map(tool => [tool, []]))
  let baseline, route
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < engines.length; i++) {
      const tool = engines[(round + i) % engines.length]
      const [cmd, ...args] = tools[tool]
      if (tool === 'native') {
        args.push(mode === 'check' ? 'check' : 'lint', '--project', 'tsconfig.json', '--json')
        if (mode !== 'check') args.push('--rule', mode)
      } else if (tool === 'biome') {
        args.push('lint', '--only=suspicious/noDebugger', '--reporter=json', '--max-diagnostics=none', ...files.map(f => './' + f))
      } else if (tool === 'eslint') {
        args.push('-f', 'json', '--no-inline-config', '--no-config-lookup', '--config', 'eslint.config.cjs', ...files.map(f => './' + f))
      } else args.push('--project', 'tsconfig.json', '--noEmit', '--pretty', 'false')
      const env = { ...process.env, PULSEC_NATIVE_TRACE: '1' }
      const start = performance.now()
      const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 128 << 20 })
      const elapsed = performance.now() - start
      if (result.error) throw result.error
      assert(!result.signal && [0, 1, 2].includes(result.status), tool + ': ' + result.stderr)
      if (tool === 'native') {
        route ??= result.stderr.trim()
        assert.equal(route, result.stderr.trim())
        assert(['compiler', 'infer', 'lint', 'shape', 'shapes'].includes(route), route)
      } else if (tool !== 'biome') assert(!result.stderr, result.stderr)
      const keys = decode(tool, mode, result.stdout, files, cwd).sort()
      assert.equal(result.status, keys.length ? (tool.startsWith('ts') ? 2 : 1) : 0, tool + ' exit status')
      baseline ??= keys
      assert.deepEqual(keys, baseline, tool + ' diagnostics')
      samples[tool].push(elapsed)
    }
  }
  if (['synthetic', 'errors', 'shapes'].includes(corpus)) {
    const lint = corpus === 'synthetic' && mode !== 'check'
    const typeError = corpus === 'errors' && mode === 'check'
    const expected = files.map(f => JSON.stringify([f, typeError ? 1 : mode === 'no-debugger' ? 2 : 3,
      typeError ? 14 : 3, typeError ? 2322 : mode])).sort()
    assert.deepEqual(baseline, (lint || typeError) ? expected : [])
  }
  const median = {}
  for (const [tool, times] of Object.entries(samples)) {
    const sorted = times.toSorted((a, b) => a - b)
    median[tool] = (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2
  }
  return { versions, corpus, mode, files: files.length, sha256, diagnostics: baseline.length, route, rounds, median, samples }
}

for (const corpus of values.corpus ?? ['synthetic']) {
  for (const mode of values.mode ?? ['check', 'no-debugger', 'no-floating-promises']) {
    const cwd = mkdtempSync(join(tmpdir(), 'pulsec-compare-'))
    try {
      console.log(JSON.stringify(compare(cwd, corpus, mode)))
    } catch (error) {
      console.error(corpus, mode, error)
      process.exitCode = 1
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
}
