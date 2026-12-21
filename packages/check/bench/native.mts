import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    corpus: { type: 'string', multiple: true },
    rounds: { type: 'string', default: '5' },
    native: { type: 'string' },
    mode: { type: 'string', multiple: true },
    oxlint: { type: 'string' },
    tsgo: { type: 'string' },
    tsc7: { type: 'string' },
  },
})
const rounds = Number(values.rounds)
assert(Number.isSafeInteger(rounds) && rounds > 0, 'Expected a positive round count')
const tools = { native: resolve(values.native), tsc7: resolve(values.tsc7),
  tsgo: resolve(values.tsgo), oxlint: resolve(values.oxlint) }

function prepare(corpus, cwd) {
  const project = corpus.startsWith("project:") ? resolve(corpus.slice(8)) : null
  const files = []
  const hash = createHash('sha256')
  function add(name, data) {
    const dest = join(cwd, name)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, data)
    files.push(name)
    hash.update(JSON.stringify([name, Buffer.byteLength(data)])).update(data)
  }
  if (corpus === 'synthetic') {
    for (let i = 0; i < 32; ++i) {
      add('case-' + i + '.ts', 'export function test() {\n  debugger;\n  Promise.resolve(1);\n  void Promise.resolve(1);\n}\n')
    }
  } else if (corpus === 'shapes') {
    for (let i = 0; i < 32; ++i) {
      add('case-' + i + '.ts', 'export type Box<T> = { value: T };\nexport const a: Box<number> = { value: 1 };\nexport const b: number[] = [a.value];\n')
    }
  } else if (corpus === 'clean' || corpus === 'errors') {
    for (let i = 0; i < 32; ++i) {
      const result = corpus === 'clean' ? 'number' : 'string'
      add('case-' + i + '.ts', 'export const value' + i + ': ' + result + ' = ' + i + ';\n')
    }
  } else {
    const root = project ?? resolve(corpus)
    const names = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name))
      .map(entry => relative(root, join(entry.parentPath, entry.name)))
      .filter(name => !project || name.split(/[\\/]/)[0] === 'src')
      .filter(name => !name.split(/[\\/]/).includes('node_modules'))
      .sort()
    for (const name of names) add(name, readFileSync(join(root, name)))
  }
  assert(files.length, 'Empty corpus: ' + corpus)
  if (project) {
    for (const name of ['tsconfig.json', 'package.json']) {
      const data = readFileSync(join(project, name))
      writeFileSync(join(cwd, name), data)
      hash.update(name).update(data)
    }
    return { files: files.length, sha256: hash.digest('hex') }
  }
  const compilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, types: [], jsx: 'preserve',
    module: 'esnext', moduleResolution: 'bundler', target: 'es2022',
  }
  const config = JSON.stringify({ compilerOptions, files })
  writeFileSync(join(cwd, 'tsconfig.json'), config)
  return { files: files.length, sha256: hash.update(config).digest('hex') }
}

function diagnostics(cwd, tool, stdout, mode, size) {
  function key(file, line, column, code) {
    return JSON.stringify([file ? relative(cwd, resolve(cwd, file)) : '', line, column, code])
  }
  if (tool === 'native' || tool === 'reference') {
    return JSON.parse(stdout).map(d => key(d.fileName, d.line, d.column, mode === 'check' ? d.code : d.ruleId)).sort()
  }
  if (tool === 'oxlint') {
    const result = JSON.parse(stdout)
    assert.equal(result.number_of_files, size)
    assert.equal(result.number_of_rules, 1)
    return result.diagnostics.map(d => {
      assert.equal(d.code, mode === 'no-debugger' ? 'eslint(no-debugger)' : 'typescript(no-floating-promises)', d.message)
      const bytes = readFileSync(resolve(cwd, d.filename))
      const lines = bytes.subarray(0, d.labels[0].span.offset).toString().split(/\r\n?|\n|\u2028|\u2029/)
      return key(d.filename, lines.length, lines.at(-1).length + 1, mode)
    }).sort()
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

function measure(cwd, tool, mode, cached, size) {
  const args = []
  if (tool === 'native' || tool === 'reference') {
    args.push(mode === 'check' ? 'check' : 'lint', '--project', 'tsconfig.json', '--json')
    if (tool === 'reference') args.push('--reference')
    if (mode !== 'check') args.push('--rule', mode)
    if (cached) args.push('--cache-dir', '../cache')
  } else if (tool === 'oxlint') {
    args.push('-A', 'all', '-D')
    if (mode === 'no-debugger') args.push(mode)
    else args.push('typescript/no-floating-promises', '--type-aware')
    args.push('-f', 'json', '.')
  } else {
    args.push('--project', 'tsconfig.json', '--noEmit', '--pretty', 'false')
    if (cached) args.push('--incremental', '--tsBuildInfoFile', '../' + tool + '.tsbuildinfo')
  }
  const command = tool === 'reference' ? tools.native : tools[tool]
  const start = performance.now()
  const env = { ...process.env, PULSEC_NATIVE_TRACE: '1' }
  const child = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 128 << 20 })
  const ms = performance.now() - start
  if (child.error) throw child.error
  const route = child.stderr.trim()
  if (tool === 'native' || tool === 'reference') {
    assert(!child.signal && (cached && route === 'replay' ? true : mode === 'check' ? ['infer', 'compiler'].includes(route) : route === 'lint'), tool + ': ' + route)
  } else assert(!child.signal && !child.stderr, tool + ': ' + (child.signal || child.stderr))
  const keys = diagnostics(cwd, tool, child.stdout, mode, size)
  assert.equal(child.status, keys.length ? 1 : 0, tool + ' exit status')
  return { ms, keys, route }
}

function summary(samples) {
  const sorted = samples.toSorted((a, b) => a - b)
  const quantile = p => sorted[Math.ceil(p * samples.length) - 1]
  return { median: quantile(0.5), p95: quantile(0.95), samples }
}

function compare(corpus, cwd, mode) {
  const fixture = prepare(corpus, cwd)
  const engines = mode === 'check' ? ['tsc7', 'tsgo', 'native', 'reference'] : ['oxlint', 'native']
  const run = (tool, restart) => measure(cwd, tool, mode, restart, fixture.files)
  const baseline = run(engines[0], false).keys
  if (corpus === 'synthetic' && mode !== 'check') {
    const line = mode === 'no-debugger' ? 2 : 3
    assert.deepEqual(baseline, Array.from({ length: 32 }, (_, i) =>
      JSON.stringify(['case-' + i + '.ts', line, 3, mode])).sort())
  }
  if (corpus === 'shapes' || corpus === 'clean' || (corpus === 'synthetic' && mode === 'check')) assert.deepEqual(baseline, [])
  if (corpus === 'errors' && mode === 'check') {
    assert.deepEqual(baseline, Array.from({ length: 32 }, (_, i) =>
      JSON.stringify(['case-' + i + '.ts', 1, 14, 2322])).sort())
  }
  const profiles = {}
  const jobs = []
  const routes = {}
  for (const tool of engines) {
    if (tool === 'oxlint' || tool === 'reference') {
      profiles[tool] = { cold: [] }
      jobs.push([tool, 'cold'])
      continue
    }
    profiles[tool] = { cold: [], unchanged: [] }
    assert.deepEqual(run(tool, true).keys, baseline, corpus + ' prime ' + tool)
    if (tool === 'native') assert(readdirSync(join(cwd, '../cache')).length, 'No persisted check results')
    else assert(readFileSync(join(cwd, '../' + tool + '.tsbuildinfo')).length, 'No incremental build info')
    jobs.push([tool, 'cold'], [tool, 'unchanged'])
  }
  for (let i = 0; i < rounds; i++) {
    for (let j = 0; j < jobs.length; j++) {
      const [tool, mode] = jobs[(i + j) % jobs.length]
      const { keys, ms, route } = run(tool, mode === 'unchanged')
      assert.deepEqual(keys, baseline, [corpus, tool, mode, i].join(' '))
      if (route) {
        if (mode === 'unchanged') assert.equal(route, 'replay')
        const name = tool + '.' + mode
        routes[name] ??= route
        assert.equal(route, routes[name])
        if (mode === 'cold' && tool === 'reference') assert.equal(route, 'compiler')
        if (mode === 'cold' && tool === 'native' && engines.includes('reference') && ['clean', 'errors', 'shapes'].includes(corpus)) assert.equal(route, 'infer')
      }
      profiles[tool][mode].push(ms)
    }
  }
  for (const profile of Object.values(profiles)) {
    for (const mode of Object.keys(profile)) profile[mode] = summary(profile[mode])
  }
  return { corpus, mode, ...fixture, diagnostics: baseline.length, rounds, routes, profiles }
}

const versions = { node: process.version, nativeSha256: createHash('sha256').update(readFileSync(tools.native)).digest('hex') }
for (const [name, command] of Object.entries(tools)) {
  if (name === 'native') continue
  const result = spawnSync(command, ['--version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  versions[name] = result.stdout.trim()
}
for (const mode of values.mode ?? ['check', 'no-floating-promises', 'no-debugger']) {
  assert(['check', 'no-floating-promises', 'no-debugger'].includes(mode))
  for (const corpus of values.corpus ?? ['synthetic']) {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-native-bench-'))
    try {
      const cwd = join(dir, 'project')
      mkdirSync(cwd)
      console.log(JSON.stringify({ versions, ...compare(corpus, cwd, mode) }))
    } catch (error) {
      console.error(mode, corpus, error)
      process.exitCode = 1
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
