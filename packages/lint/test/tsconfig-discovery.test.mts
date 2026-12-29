import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')
const hasNative = existsSync(resolve(import.meta.dirname, '../../check/build/pulsec-check-c'))
const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))
const reason = 'src/a.ts: unsupported lint (simulated reason)'

const strictOptions = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true, types: [] }
// NodeNextの既定設定では、拡張子のないimportが解決できず、pの型がanyになる。
const sources = {
  'package.json': '{"type":"module"}',
  'src/b.ts': 'export async function p() { return 1 }\n',
  'src/a.ts': "import { p } from './b'\ndebugger\np()\n",
}

function workspace(t: TestContext, files: Record<string, string>, ts7 = false) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-lint-discovery-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), text)
  }
  mkdirSync(join(cwd, 'node_modules'), { recursive: true })
  const target = join(cwd, 'node_modules/typescript')
  if (ts7) {
    mkdirSync(target)
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'typescript', version: '7.0.2', main: 'index.js' }))
    writeFileSync(join(target, 'index.js'), 'module.exports = { version: "7.0.2" }\n')
  } else symlinkSync(typescript, target, 'dir')
  const run = (args: string[], env: Record<string, string> = {}) => {
    const { PULSEC_TS_PATH: _path, PULSEC_LINT_NO_NATIVE: _off, PULSEC_CHECK_C_BIN: _bin, ...inherited } = process.env
    const result = spawnSync(process.execPath, [cli, '--json', ...args], { cwd, env: { ...inherited, ...env }, encoding: 'utf8' })
    const rules = result.stdout.trim()
      ? (JSON.parse(result.stdout) as { ruleId: string }[]).map((d) => d.ruleId).sort()
      : null
    return { status: result.status, stderr: result.stderr, rules }
  }
  return { cwd, run }
}

/** 決まった終了コード2と理由を返す、pulsec-check-cの代わり。 */
function declining(cwd: string, message = reason): Record<string, string> {
  const path = join(cwd, 'declines.sh')
  writeFileSync(path, `#!/bin/sh\ncat >&2 <<'END'\n${message}\nEND\nexit 2\n`)
  chmodSync(path, 0o755)
  return { PULSEC_CHECK_C_BIN: path }
}

// PICTで作った組み合わせ(tsconfig-discovery.pict、必須の組み合わせはtsconfig-discovery.seed.tsv)
for (const row of readFileSync(join(import.meta.dirname, 'tsconfig-discovery.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [discovered, flag, rules, compiler, native] = row.split('\t')
  const skip = ((native === 'yes' || flag === 'syntax' || rules === 'untyped') && compiler === 'ts7' && !hasNative) ? 'pulsec-check-c binary not built'
    : (native === 'declines' && process.platform === 'win32') ? 'shell shim not executable on Windows' : false
  test('tsconfig discovery: ' + row.replaceAll('\t', ' '), { skip }, (t) => {
    const project = JSON.stringify({ compilerOptions: strictOptions, include: ['src'] })
    const files: Record<string, string> = { ...sources, 'other.json': project }
    if (discovered === 'project') files['tsconfig.json'] = project
    if (discovered === 'solution') files['tsconfig.json'] = JSON.stringify({ files: [], references: [{ path: './other.json' }] })
    if (flag === 'config') files['pulsec-lint.config.mjs'] = "export default { tsconfig: 'other.json' }\n"
    const { cwd, run } = workspace(t, files, compiler === 'ts7')
    const args = [
      ...(flag === 'tsconfig' ? ['--tsconfig', 'other.json'] : flag === 'no-tsconfig' || flag === 'syntax' ? ['--' + flag] : []),
      ...(rules === 'untyped' ? ['--rule', 'no-debugger'] : rules === 'strict' ? ['--preset', 'strict'] : []),
      'src',
    ]
    const env = native === 'off' ? { PULSEC_LINT_NO_NATIVE: '1' } : native === 'declines' ? declining(cwd) : {}
    const result = run(args, env)
    const syntaxOnly = flag === 'syntax' || rules === 'untyped'
    const explicit = flag === 'tsconfig' || flag === 'config'
    const used = explicit ? 'project' : flag === 'no-tsconfig' ? 'absent' : discovered
    if (syntaxOnly) {
      assert.deepEqual([result.status, result.rules], [1, ['no-debugger']], result.stderr)
      return
    }
    if (used === 'solution') {
      assert.deepEqual([result.status, result.rules], [2, null], result.stderr)
      if (compiler === 'ts6' || native === 'yes') assert.match(result.stderr, /tsconfig\.json includes none of the files.*--no-tsconfig/)
      return
    }
    if (compiler === 'ts6') {
      // tsconfig.jsonがなければ既定の設定になり、拡張子のないimportは解決できない。
      const expected = used === 'project' ? ['no-debugger', 'no-floating-promises'] : ['no-debugger']
      assert.deepEqual([result.status, result.rules], [1, expected], result.stderr)
      return
    }
    if (used === 'project' && native === 'yes') {
      assert.deepEqual([result.status, result.rules], [1, ['no-debugger', 'no-floating-promises']], result.stderr)
      return
    }
    // 型を使うルールを動かせないときは、減らして成功扱いにせず終了コード2にする。
    assert.deepEqual([result.status, result.rules], [2, null])
    assert.match(result.stderr, /found 7\.0\.2/)
    assert.match(result.stderr, /--syntax/)
    if (native === 'off') assert.match(result.stderr, /PULSEC_LINT_NO_NATIVE/)
    else {
      assert.doesNotMatch(result.stderr, /PULSEC_LINT_NO_NATIVE/)
      assert.match(result.stderr, used === 'absent' ? /tsconfig/ : /simulated reason/)
    }
  })
}

test('the real decline reason of pulsec-check-c reaches the TypeScript 7 error', { skip: !hasNative }, (t) => {
  const tsconfig = JSON.stringify({ compilerOptions: { ...strictOptions, allowJs: true }, include: ['src'] })
  const { run } = workspace(t, { ...sources, 'tsconfig.json': tsconfig }, true)
  for (const env of [{}, { PULSEC_NATIVE_STATS: '1' }]) {
    const result = run(['src'], env)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /declined this project: .*unsupported compilerOptions\.allowJs=true/)
    assert.doesNotMatch(result.stderr, /PULSEC_LINT_NO_NATIVE|was not found/)
  }
})

test('the decline reason names a root cause, stays on one line and is bounded', { skip: process.platform === 'win32' && 'shell shim not executable on Windows' }, (t) => {
  const tsconfig = JSON.stringify({ compilerOptions: strictOptions, include: ['src'] })
  const { cwd, run } = workspace(t, { ...sources, 'tsconfig.json': tsconfig }, true)
  const chained = run(['src'], declining(cwd, 'a.ts: unsupported lint (dependency declined: ./b)\nb.ts: unsupported lint (root cause)'))
  assert.match(chained.stderr, /declined this project: b\.ts: unsupported lint \(root cause\) \(and 1 more\)/)
  const onlyChained = run(['src'], declining(cwd, 'a.ts: unsupported lint (dependency declined: ./b)'))
  assert.match(onlyChained.stderr, /declined this project: a\.ts: unsupported lint \(dependency declined: \.\/b\)\./)
  const long = run(['src'], declining(cwd, 'x'.repeat(5000) + '\u001b[31m'))
  assert.ok(long.stderr.length < 1500, String(long.stderr.length))
  assert.ok(!long.stderr.includes('\u001b'))
  assert.match(run(['src'], declining(cwd, '')).stderr, /without giving a reason/)
  assert.match(run(['src'], { PULSEC_CHECK_C_BIN: join(cwd, 'missing') }).stderr, /binary was not found/)
})

test('custom rules on TypeScript 7 explain that pulsec-check-c cannot run them', (t) => {
  const { run } = workspace(t, {
    ...sources,
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src'] }),
    'pulsec-lint.config.mjs': "export default { rules: [{ name: 'mine', create: () => ({}) }] }\n",
  }, true)
  const result = run(['src'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /only runs the built-in rules/)
})

test('--tsconfig and --no-tsconfig are exclusive, and only files count as a discovered tsconfig', (t) => {
  const { cwd, run } = workspace(t, sources)
  const conflict = run(['--tsconfig', 'tsconfig.json', '--no-tsconfig', 'src'])
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /--no-tsconfig/)
  mkdirSync(join(cwd, 'tsconfig.json'))
  assert.deepEqual(run(['src']).rules, ['no-debugger'])
})

test('discovery warns about some uncovered files and fails when no file is covered, even with a cache', (t) => {
  const { cwd, run } = workspace(t, {
    ...sources,
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src'] }),
    // allowJsがないので、JSはtsconfigの対象にならない。
    'scripts/tool.mjs': 'debugger\n',
  })
  const mixed = run(['src', 'scripts'])
  assert.deepEqual([mixed.status, mixed.rules], [1, ['no-debugger', 'no-debugger', 'no-floating-promises']], mixed.stderr)
  assert.match(mixed.stderr, /tool\.mjs is outside tsconfig include/)
  for (let i = 0; i < 2; i++) {
    const uncovered = run(['--cache-dir', join(cwd, 'cache'), 'scripts'])
    assert.equal(uncovered.status, 2, uncovered.stderr)
    assert.match(uncovered.stderr, /includes none of the files/)
  }
  // 明示した--tsconfigの挙動は変えない。
  assert.deepEqual(run(['--tsconfig', 'tsconfig.json', 'scripts']).rules, ['no-debugger'])
})

test('an empty selection stays empty with a discovered tsconfig', (t) => {
  const { cwd, run } = workspace(t, {
    ...sources,
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src'] }),
  })
  mkdirSync(join(cwd, 'empty'))
  const result = run(['empty'])
  assert.deepEqual([result.status, result.rules], [0, []], result.stderr)
})

test('--fix still removes debugger statements when pulsec-check-c supplies the diagnostics', { skip: !hasNative }, (t) => {
  const { cwd, run } = workspace(t, {
    'src/a.ts': '\ufeffexport const x = 1\ndebugger;\nexport const y = "debugger"\n',
    'tsconfig.json': JSON.stringify({ compilerOptions: strictOptions, include: ['src'] }),
  }, true)
  const result = run(['--fix', 'src'])
  assert.deepEqual([result.status, result.rules], [0, []], result.stderr)
  assert.equal(readFileSync(join(cwd, 'src/a.ts'), 'utf8'), '\ufeffexport const x = 1\n;\nexport const y = "debugger"\n')
})
