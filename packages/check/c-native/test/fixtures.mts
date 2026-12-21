import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const v2 = process.argv.includes('--v2')
const [binary, oracle, fixtures, ...selected] = process.argv.slice(2).filter(arg => arg !== '--v2')
if (!fixtures) throw new Error('Usage: node test/fixtures.mjs <C executable> <pulsec-native> <fixtures> [projects...] [--v2]')
const defaults = ['defu', 'ms', 'cookie', 'jose', 'neverthrow', 'immer', 'radashi', 'ts-pattern']
const projects = selected.length ? selected : process.env.LEAN_BENCH === '1'
  ? [...defaults, 'es-toolkit', 'zod', 'kysely', 'hono', 'valibot', 'preact', 'trpc']
  : defaults
const samples = Number(process.env.BENCH_RUNS ?? 0)
const build = join(import.meta.dirname, '../build')
mkdirSync(build, { recursive: true })

function invoke(engine, mode, path, stats = false) {
  const args = [mode, '-p', path, '--json']
  if (engine === 'reference') args.push('--reference')
  if (v2 && mode === 'check' && (engine === 'c' || engine === 'compare')) args.push('--v2')
  const options = { env: { ...process.env, PULSEC_NATIVE_STATS: stats ? '1' : '0' }, maxBuffer: 16 * 1024 * 1024 }
  const exe = resolve(engine === 'c' ? binary : engine === 'compare' ? process.env.PULSEC_C_COMPARE : oracle)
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
  const subdir = { zod: 'packages/zod', trpc: 'packages/server', valibot: 'library' }[name] ?? ''
  const src = join(fixtures, name, subdir)
  const dir = mkdtempSync(join(build, name + '-'))
  try {
    const extra = {
      preact: ['test/ts'],
      hono: ['tsconfig.build.json', 'tsconfig.base.json', 'node_modules/@types/node', 'node_modules/undici-types'],
      kysely: ['pulsec-buffer.d.ts']
    }
    for (const file of ['src', ...(extra[name] ?? [])]) {
      cpSync(join(src, file), join(dir, file), { recursive: true })
    }
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.pulsec.json', 'pulsec-env.d.ts']) {
      if (existsSync(join(src, file))) cpSync(join(src, file), join(dir, file))
    }
    const config = ['test/ts/tsconfig.pulsec.json', 'tsconfig.pulsec.json', 'tsconfig.json'].find(file => existsSync(join(dir, file)))
    const projectConfig = name === 'hono' ? 'tsconfig.build.json' : config
    const path = join(dir, projectConfig)
    const entry = name === 'preact' ? join(dir, 'test/ts/preact.tsx') : join(dir, 'src', ({ defu: 'defu', immer: 'immer', radashi: 'mod' }[name] || 'index') + '.ts')
    const clean = readFileSync(entry, 'utf8')
    const results = {}
    for (const mode of ['check', 'lint']) {
      const injection = mode === 'check' ? 'export const __pulsecProbe: number = "wrong";' : 'Promise.resolve(42);'
      const pair = []
      let baseline, cBaseline
      for (const injected of [false, true]) {
        writeFileSync(entry, clean + (injected ? '\n' + injection + '\n' : ''))
        const ref = invoke('reference', mode, path)
        const actual = invoke('c', mode, path, true)
        if (process.env.PULSEC_C_COMPARE) {
          const other = invoke('compare', mode, path, true)
          if (!same(actual, other) || !other.stats || JSON.stringify(actual.stats) !== JSON.stringify(other.stats))
            throw new Error('C build mismatch ' + name + ' ' + mode + ' injected=' + injected)
        }
        if (!injected) {
          baseline = ref
          cBaseline = actual
        }
        const expected = JSON.parse(ref.stdout)
        const found = JSON.parse(actual.stdout)
        const hasProbe = r => r.fileName === entry && r.line === clean.split('\n').length + 1 && (mode === 'check' ? r.code === 2322 : r.ruleId === 'no-floating-promises')
        if (injected && !expected.some(hasProbe)) throw new Error('Missing reference probe for ' + name + ' ' + mode)
        const ok = same(ref, actual) && ref.status === Number(expected.length > 0) && actual.stats?.Unsupported === 0
        if (!ok) failed = true
        pair.push({ ok, bytes: actual.stdout.equals(ref.stdout), status: [actual.status, ref.status], counts: [found.length, expected.length],
          independent: actual.stats?.Independent, unsupported: actual.stats?.Unsupported, probe: injected ? found.some(hasProbe) : undefined })
      }
      writeFileSync(entry, clean)
      results[mode] = pair
      const complete = pair.every(r => r.ok)
      if (samples && complete) {
        const engines = ['c', 'native', 'reference']
        const times = { c: [], native: [], reference: [] }
        for (let i = 0; i < samples; i++) {
          for (let j = 0; j < engines.length; j++) {
            const engine = engines[(i + j) % engines.length]
            const result = invoke(engine, mode, path)
            if (!same(result, engine === 'c' ? cBaseline : baseline)) throw new Error('Benchmark output mismatch ' + name + ' ' + engine)
            times[engine].push(+result.ms.toFixed(3))
          }
        }
        results[mode + 'Ms'] = times
      }
    }
    console.log(JSON.stringify({ name, config: projectConfig, ...results }))
  } finally {
    rmSync(dir, { recursive: true })
  }
}
if (failed) process.exitCode = 1
