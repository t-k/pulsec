import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    corpus: { type: 'string', multiple: true },
    rounds: { type: 'string', default: '5' },
    tsgo: { type: 'string' },
    tsc7: { type: 'string' },
  },
})
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected a positive round count')
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const check = resolve(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const tools = {
  tsc: [process.execPath, tsc],
  check: [process.execPath, check],
  ...(values.tsc7 && { tsc7: [resolve(values.tsc7)] }),
  ...(values.tsgo && { tsgo: [resolve(values.tsgo)] }),
}

function prepare(corpus, cwd) {
  const files = []
  const hash = createHash('sha256')
  function add(name, data) {
    const dest = join(cwd, name)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, data)
    files.push(name)
    hash.update(JSON.stringify([name, Buffer.byteLength(data)])).update(data)
  }
  if (corpus === 'clean' || corpus === 'errors') {
    for (let i = 0; i < 32; ++i) {
      const result = corpus === 'clean' ? 'number' : 'string'
      add('case-' + i + '.ts', 'export const value' + i + ': ' + result + ' = ' + i + ';\n')
    }
  } else {
    const root = resolve(corpus)
    const names = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name))
      .map(entry => relative(root, join(entry.parentPath, entry.name)))
      .filter(name => !name.split(/[\\/]/).includes('node_modules'))
      .sort()
    for (const name of names) add(name, readFileSync(join(root, name)))
  }
  assert(files.length, 'Empty corpus: ' + corpus)
  const compilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, types: [], jsx: 'preserve',
    module: 'esnext', moduleResolution: 'bundler', target: 'es2022',
  }
  const config = JSON.stringify({ compilerOptions, files })
  writeFileSync(join(cwd, 'tsconfig.json'), config)
  return { files: files.length, sha256: hash.update(config).digest('hex') }
}

function diagnostics(cwd, tool, stdout) {
  function key(file, line, column, code) {
    return JSON.stringify([file ? relative(cwd, resolve(cwd, file)) : '', line, column, code])
  }
  if (tool === 'check') {
    return JSON.parse(stdout).map(d => key(d.fileName, d.line, d.column, d.code)).sort()
  }
  const locations = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || /^\s/.test(line)) continue
    const m = /^(?:(.+)\((\d+),(\d+)\): )?error TS(\d+):/.exec(line)
    assert(m, 'Unexpected output from ' + tool + ': ' + line)
    locations.push(key(m[1], m[2] && Number(m[2]), m[3] && Number(m[3]), Number(m[4])))
  }
  return locations.sort()
}

function measure(cwd, tool, cached) {
  const [command, ...args] = tools[tool]
  args.push('--project', 'tsconfig.json')
  if (tool === 'check') {
    args.push('--json')
    if (cached) args.push('--cache-dir', '../cache')
  } else {
    args.push('--noEmit', '--pretty', 'false')
    if (cached) args.push('--incremental', '--tsBuildInfoFile', '../' + tool + '.tsbuildinfo')
  }
  const start = performance.now()
  const child = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 128 << 20 })
  const ms = performance.now() - start
  if (child.error) throw child.error
  assert(!child.signal && !child.stderr, tool + ': ' + (child.signal || child.stderr))
  const keys = diagnostics(cwd, tool, child.stdout)
  // TS 6 reports 2 when writing build info and 1 when reusing it with the same errors.
  const statuses = !keys.length ? [0] : tool === 'tsc' ? [1, 2] : [1]
  assert(statuses.includes(child.status), tool + ': unexpected exit ' + child.status)
  return { ms, keys }
}

function summary(samples) {
  const sorted = samples.toSorted((a, b) => a - b)
  const quantile = p => sorted[Math.ceil(p * samples.length) - 1]
  return { median: quantile(0.5), p95: quantile(0.95), samples }
}

function compare(corpus, cwd) {
  const fixture = prepare(corpus, cwd)
  const baseline = measure(cwd, 'tsc', false).keys
  if (corpus === 'clean') assert.deepEqual(baseline, [])
  if (corpus === 'errors') {
    assert.deepEqual(baseline, Array.from({ length: 32 }, (_, i) =>
      JSON.stringify(['case-' + i + '.ts', 1, 14, 2322])).sort())
  }
  const profiles = {}
  const jobs = []
  for (const tool of Object.keys(tools)) {
    profiles[tool] = { cold: [], unchanged: [] }
    assert.deepEqual(measure(cwd, tool, true).keys, baseline, corpus + ' prime ' + tool)
    if (tool === 'check') assert(readdirSync(join(cwd, '../cache')).length, 'No persisted check results')
    else assert(readFileSync(join(cwd, '../' + tool + '.tsbuildinfo')).length, 'No incremental build info')
    jobs.push([tool, 'cold'], [tool, 'unchanged'])
  }
  for (let i = 0; i < rounds; i++) {
    for (let j = 0; j < jobs.length; j++) {
      const [tool, mode] = jobs[(i + j) % jobs.length]
      const { keys, ms } = measure(cwd, tool, mode === 'unchanged')
      assert.deepEqual(keys, baseline, [corpus, tool, mode, i].join(' '))
      profiles[tool][mode].push(ms)
    }
  }
  for (const profile of Object.values(profiles)) {
    for (const mode of ['cold', 'unchanged']) profile[mode] = summary(profile[mode])
  }
  return { corpus, ...fixture, diagnostics: baseline.length, rounds, profiles }
}

const versions = { node: process.version }
for (const [name, [command, ...args]] of Object.entries(tools)) {
  if (name === 'check') continue
  const result = spawnSync(command, [...args, '--version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  versions[name] = result.stdout.trim()
}
for (const corpus of values.corpus ?? ['clean', 'errors']) {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-check-bench-'))
  try {
    const cwd = join(dir, 'project')
    mkdirSync(cwd)
    console.log(JSON.stringify({ versions, ...compare(corpus, cwd) }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
