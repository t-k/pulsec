import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

function project(t: import('node:test').TestContext, source: string, compilerOptions: object = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-check-stats-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', types: [], ...compilerOptions }, include: ['*.ts'] }),
  )
  writeFileSync(join(cwd, 'a.ts'), source)
  const base: NodeJS.ProcessEnv = { ...process.env }
  for (const name of ['PULSEC_NATIVE_STATS', 'PULSEC_CHECK_NO_NATIVE', 'PULSEC_TS_PATH', 'PULSEC_CHECK_C_BIN']) delete base[name]
  const run = (args: string[], env: object = {}) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...base, ...env } })
  return { cwd, run, base }
}

const nativeLine = /^pulsec-check: backend: pulsec-check-c \(native\), elapsed: \d+\.\d ms$/m
const fallbackLine = /^pulsec-check: backend: tsc \d+\.\d+\.\S+.*, elapsed: \d+\.\d ms$/m

test('--stats names the native backend and leaves stdout and the exit code alone', { skip }, (t) => {
  const { run } = project(t, 'export const x: number = "bad"\n')
  const plain = run(['--json'])
  const stats = run(['--json', '--stats'])
  assert.equal(plain.stderr, '')
  assert.equal(stats.status, 1)
  assert.equal(stats.stdout, plain.stdout)
  assert.match(stats.stderr, nativeLine)
  assert.doesNotMatch(stats.stderr, /declined|native stats/)
  const verbose = run(['--verbose'])
  assert.match(verbose.stderr, nativeLine)
  assert.ok(verbose.stderr.includes('backend path: ' + bin))
  assert.match(verbose.stderr, /native stats: \{.*"Diagnostics":1/)
})

test('--stats explains a native decline', { skip }, (t) => {
  const { run } = project(t, 'export const x = 1\n', { noPropertyAccessFromIndexSignature: true })
  const res = run(['--stats'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, fallbackLine)
  assert.match(res.stderr, /^pulsec-check: native declined: .*noPropertyAccessFromIndexSignature/m)
  assert.ok(run(['--verbose']).stderr.includes('native binary: ' + bin))
})

test('--stats explains why the native checker was not tried', (t) => {
  const { cwd, run } = project(t, 'export const x = 1\n')
  const cases: [string[], object, RegExp][] = [
    [[], { PULSEC_CHECK_NO_NATIVE: '1' }, /PULSEC_CHECK_NO_NATIVE=1/],
    [[], { PULSEC_CHECK_C_BIN: join(cwd, 'missing') }, /binary not found/],
    [['a.ts'], {}, /explicit file arguments/],
  ]
  for (const [args, env, reason] of cases) {
    const res = run(['--stats', ...args], env)
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stderr, fallbackLine)
    assert.match(res.stderr, reason)
  }
})

test('--stats still reports when the fallback fails', (t) => {
  const { run } = project(t, 'export const x = 1\n')
  const res = run(['--stats'], { PULSEC_TS_PATH: './no-such-typescript' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /backend: none \(TypeScript unavailable\)/)
  assert.match(res.stderr, /native declined: PULSEC_TS_PATH/)
  assert.match(res.stderr, /no-such-typescript/)
})

test('--watch --stats prints once per change', { timeout: 20000 }, async (t) => {
  const { cwd, base } = project(t, 'export const x: number = 1\n')
  const child = spawn(process.execPath, [cli, '--watch', '--json', '--stats'], {
    cwd,
    env: base,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopChild = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000)
        timer.unref()
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  try {
    let out = '', err = ''
    child.stderr.on('data', (d) => (err += d))
    const seen = (count: number) =>
      new Promise<void>((done) => {
        const check = () => out.split('\n').length > count && (child.stdout.off('data', check), done())
        child.stdout.on('data', check)
        check()
      })
    child.stdout.on('data', (d) => (out += d))
    await seen(1)
    await new Promise((r) => setTimeout(r, 700))
    writeFileSync(join(cwd, 'a.ts'), 'export const x: number = "bad"\n')
    await seen(2)
    assert.equal(err.match(/backend: tsc/g)?.length, 2, err)
    assert.match(err, /--watch uses the TypeScript session/)
  } finally {
    await stopChild()
  }
})

test('--help documents --stats and --verbose', () => {
  const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(res.status, 0)
  assert.match(res.stdout, /--stats/)
  assert.match(res.stdout, /--verbose/)
})
