import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describeOutsideFiles } from '../dist/native-lint.mjs'

const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')
const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

function project(t: import('node:test').TestContext, files: Record<string, string>, compilerOptions: object = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-lint-stats-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const all = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', noEmit: true, types: [], ...compilerOptions },
      include: ['src'],
    }),
    ...files,
  }
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), text)
  }
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of ['PULSEC_LINT_NO_NATIVE', 'PULSEC_TS_PATH', 'PULSEC_CHECK_C_BIN', 'PULSEC_NATIVE_STATS']) delete env[name]
  const run = (args: string[], extra: object = {}) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } })
  return { cwd, run }
}

const nativeLine = /^pulsec-lint: backend: pulsec-check-c \(native\), elapsed: \d+\.\d ms$/m
const apiLine = /^pulsec-lint: backend: tsc \d+\.\d+\.\S+ \(JavaScript API\), elapsed: \d+\.\d ms$/m
const source = { 'src/a.ts': 'export const a = 1\ndebugger\n' }
const strictRules = ['--preset', 'strict']

test('--stats names the native backend and leaves stdout and the exit code alone', { skip }, (t) => {
  const { run } = project(t, source)
  const plain = run([...strictRules, '--json'])
  const stats = run([...strictRules, '--json', '--stats'])
  assert.equal(plain.stderr, '')
  assert.equal(plain.status, 1)
  assert.equal(stats.status, 1)
  assert.equal(stats.stdout, plain.stdout)
  assert.match(stats.stderr, nativeLine)
  assert.doesNotMatch(stats.stderr, /declined|backend path|cache:/)
  const verbose = run([...strictRules, '--verbose'])
  assert.match(verbose.stderr, nativeLine)
  assert.ok(verbose.stderr.includes('backend path: ' + bin), verbose.stderr)
})

test('--stats explains a native decline', { skip }, (t) => {
  const { run } = project(t, source, { allowJs: true })
  const res = run([...strictRules, '--stats'])
  assert.equal(res.status, 1, res.stderr)
  assert.match(res.stderr, apiLine)
  assert.match(res.stderr, /^pulsec-lint: native declined: .*allowJs=true/m)
  assert.match(run([...strictRules, '--verbose']).stderr, /^pulsec-lint: backend path: .*typescript/m)
})

test('--stats explains why the native linter was not tried', (t) => {
  const { cwd, run } = project(t, source)
  const cases: [string[], object, RegExp][] = [
    [['src'], { PULSEC_LINT_NO_NATIVE: '1' }, /PULSEC_LINT_NO_NATIVE=1/],
    [['src'], { PULSEC_CHECK_C_BIN: join(cwd, 'missing') }, /native declined: /],
    [['src', '--no-tsconfig'], {}, /needs a tsconfig/],
    [['src', '--fix'], {}, /--fix uses/],
  ]
  for (const [args, env, reason] of cases) {
    const { stderr } = run([...args, '--stats'], env)
    assert.match(stderr, apiLine, args.join(' '))
    assert.match(stderr, reason, args.join(' '))
  }
})

test('--stats reports a run without files and stays silent without the flag', (t) => {
  const { cwd, run } = project(t, { ...source, 'empty/keep.txt': '' })
  assert.ok(existsSync(join(cwd, 'empty')))
  const res = run(['--stats', 'empty'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, /backend: none \(no files to lint\)/)
  assert.equal(run(['src'], { PULSEC_LINT_NO_NATIVE: '1' }).stderr, '')
})

for (const args of [
  strictRules,
  ...['no-debugger', 'no-floating-promises', 'await-thenable', 'no-misused-promises', 'no-unnecessary-condition', 'switch-exhaustiveness-check'].map(
    (rule) => ['--rule', rule],
  ),
])
  test(`${args.join(' ')} --cache-dir reuses results across runs`, (t) => {
    const { cwd, run } = project(t, {
      'src/a.ts':
        'export async function f(x: { a: number }, k: "a" | "b") {\n  await 1\n  f(x, k)\n  if (f(x, k)) debugger\n  switch (k) { case "a": break }\n  return x?.a\n}\n',
    })
    // ネイティブ経路は独自に速いので、キャッシュを使うJavaScript APIの経路を選ぶ。
    const lint = () => run([...args, '--cache-dir', 'cache', '--verbose', '--json'], { PULSEC_LINT_NO_NATIVE: '1' })
    const first = lint()
    assert.equal(first.status, 1, first.stderr)
    assert.match(first.stderr, /cache: 0 hit\(s\), [1-9]\d* miss/)
    assert.ok(readdirSync(join(cwd, 'cache')).length > 0)
    const second = lint()
    assert.match(second.stderr, /cache: [1-9]\d* hit\(s\), 0 miss/)
    assert.equal(second.stdout, first.stdout)
    writeFileSync(join(cwd, 'src/a.ts'), 'export {}\n')
    const third = lint()
    assert.match(third.stderr, /cache: 0 hit/)
    assert.equal(third.stdout, '[]\n')
  })

test('cached runs repeat the outside-file notice and notice edits to those files', (t) => {
  const { cwd, run } = project(t, { 'src/a.ts': 'export {}\n', 'src/b.js': 'debugger\n', 'src/c.js': '\n' })
  const lint = () => run([...strictRules, '--cache-dir', 'cache', '--verbose', 'src'], { PULSEC_LINT_NO_NATIVE: '1' })
  const notice = /^pulsec-lint: skipped 2 file\(s\) outside tsconfig program \(enable allowJs if targeting \.js files\)/m
  const first = lint()
  assert.match(first.stderr, notice)
  assert.equal(first.stdout.replaceAll('\\', '/'), 'src/b.js:1:1 no-debugger ' + first.stdout.split('no-debugger ')[1])
  const second = lint()
  assert.match(second.stderr, /cache: [1-9]\d* hit/)
  assert.match(second.stderr, notice)
  assert.equal(second.stdout, first.stdout)
  writeFileSync(join(cwd, 'src/b.js'), '\n')
  assert.equal(lint().stdout, '')
})

for (const native of [true, false])
  test(`files outside the tsconfig share one stderr line (native=${native})`, { skip: native && skip }, (t) => {
    const scripts = Object.fromEntries(Array.from({ length: 66 }, (_, i) => [`scripts/s${i}.js`, '\n']))
    const { run } = project(t, { 'src/a.ts': 'export {}\n', ...scripts })
    const env = native ? {} : { PULSEC_LINT_NO_NATIVE: '1' }
    const many = run(['src', 'scripts'], env)
    assert.equal(many.status, 0, many.stderr)
    assert.equal(many.stderr.trim().split('\n').length, 1, many.stderr)
    assert.match(many.stderr, /^pulsec-lint: skipped 66 file\(s\) outside tsconfig program \(enable allowJs/)
    // 1件だけならファイル名を示す。
    assert.match(run(['src', 'scripts/s0.js'], env).stderr, /^pulsec-lint: \S+s0\.js is outside tsconfig include/)
  })

test('the outside-file notice recommends allowJs only for JavaScript files', () => {
  assert.match(describeOutsideFiles(['a.ts', 'b.mjs']), /skipped 2 file\(s\) .*enable allowJs/)
  assert.match(describeOutsideFiles(['a.ts', 'b.mts']), /skipped 2 file\(s\) .*\(add them to include or files\)/)
})
