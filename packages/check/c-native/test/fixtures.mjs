import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const [binary, oracle, fixtures, ...selected] = process.argv.slice(2)
if (!fixtures) throw new Error('Usage: node test/fixtures.mjs <C executable> <pulsec-native> <fixtures> [projects...]')
const projects = selected.length ? selected : ['defu', 'ms', 'cookie', 'jose', 'neverthrow', 'immer', 'radashi', 'ts-pattern']
const samples = Number(process.env.BENCH_RUNS ?? 0)
const build = join(import.meta.dirname, '../build')
mkdirSync(build, { recursive: true })

function invoke(engine, mode, path, stats = false) {
  const args = [mode, '-p', path, '--json']
  if (engine === 'reference') args.push('--reference')
  const options = { env: { ...process.env, PULSEC_NATIVE_STATS: stats ? '1' : '0' }, maxBuffer: 16 * 1024 * 1024 }
  const exe = resolve(engine === 'c' ? binary : oracle)
  const start = performance.now()
  const result = spawnSync(exe, args, options)
  const ms = performance.now() - start
  if (result.error) throw result.error
  const stderr = result.stderr.toString()
  if (result.signal || /Sanitizer|runtime error:/.test(stderr)) throw new Error(engine + ' ' + result.signal + ' ' + stderr)
  const last = stderr.trim().split('\n').at(-1)
  return { status: result.status, stdout: result.stdout, ms, stats: stats && last.startsWith('{') ? JSON.parse(last) : null }
}
const same = (a, b) => a.status === b.status && a.stdout.equals(b.stdout)
let failed = false
for (const name of projects) {
  const src = join(fixtures, name)
  const dir = mkdtempSync(join(build, name + '-'))
  try {
    cpSync(join(src, 'src'), join(dir, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.pulsec.json', 'pulsec-env.d.ts']) {
      if (existsSync(join(src, file))) cpSync(join(src, file), join(dir, file))
    }
    const config = existsSync(join(dir, 'tsconfig.pulsec.json')) ? 'tsconfig.pulsec.json' : 'tsconfig.json'
    const path = join(dir, config)
    const entry = join(dir, 'src', ({ defu: 'defu', immer: 'immer', radashi: 'mod' }[name] || 'index') + '.ts')
    const clean = readFileSync(entry, 'utf8')
    const results = {}
    for (const mode of ['check', 'lint']) {
      const injection = mode === 'check' ? 'export const __pulsecProbe: number = "wrong";' : 'Promise.resolve(42);'
      const pair = []
      for (const injected of [false, true]) {
        writeFileSync(entry, clean + (injected ? '\n' + injection + '\n' : ''))
        const ref = invoke('reference', mode, path)
        const actual = invoke('c', mode, path, true)
        const expected = JSON.parse(ref.stdout)
        const found = JSON.parse(actual.stdout)
        const hasProbe = r => r.fileName === entry && r.line === clean.split('\n').length + 1 && (mode === 'check' ? r.code === 2322 : r.ruleId === 'no-floating-promises')
        if (injected && !expected.some(hasProbe)) throw new Error('Missing reference probe for ' + name + ' ' + mode)
        const ok = same(ref, actual)
        if (!ok) failed = true
        pair.push({ ok, bytes: actual.stdout.equals(ref.stdout), status: [actual.status, ref.status], counts: [found.length, expected.length],
          independent: actual.stats?.Independent, unsupported: actual.stats?.Unsupported, probe: injected ? found.some(hasProbe) : undefined })
      }
      writeFileSync(entry, clean)
      results[mode] = pair
      const verified = pair.every(r => r.ok) && pair[0].status[0] === 0
      const measurePartial = process.env.BENCH_PARTIAL === '1' && pair[0].bytes && pair[0].status[1] === 0
      if (samples && (verified || measurePartial)) {
        const engines = ['c', 'native', 'reference']
        const times = { c: [], native: [], reference: [] }
        for (let i = 0; i < samples; i++) {
          for (let j = 0; j < engines.length; j++) {
            const engine = engines[(i + j) % engines.length]
            const result = invoke(engine, mode, path)
            const expectedStatus = engine === 'c' ? pair[0].status[0] : 0
            if (result.status !== expectedStatus || !result.stdout.equals(Buffer.from('[]\n'))) throw new Error('Benchmark output mismatch ' + name + ' ' + engine)
            times[engine].push(+result.ms.toFixed(3))
          }
        }
        results[mode + (verified ? 'Ms' : 'IncompleteMs')] = times
      }
    }
    console.log(JSON.stringify({ name, config, ...results }))
  } finally {
    rmSync(dir, { recursive: true })
  }
}
if (failed) process.exitCode = 1
