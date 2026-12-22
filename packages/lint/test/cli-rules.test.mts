import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { strict } from '../dist/index.mjs'

const cli = join(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')

function workspace(t: import('node:test').TestContext, source: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-cli-rules-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'src'))
  writeFileSync(join(cwd, 'src/a.ts'), source)
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', types: [] }, include: ['src'] }),
  )
  const run = (...args: string[]) => {
    const res = spawnSync(process.execPath, [cli, '--json', ...args, 'src'], { cwd, encoding: 'utf8' })
    const rules = res.stdout.trim() ? (JSON.parse(res.stdout) as { ruleId: string }[]).map((d) => d.ruleId).sort() : null
    return { status: res.status, stderr: res.stderr, rules }
  }
  // どの設定が読まれたかを、報告するルール名で見分ける
  const config = (name: string, cjs = false) => {
    const body = `{ rules: [{ name: '${name}', typed: false, create: (ctx) => ({ DebuggerStatement: (node) => ctx.report({ node, message: 'm' }) }) }] }`
    writeFileSync(join(cwd, 'pulsec-lint.config.' + name), (cjs ? 'module.exports = ' : 'export default ') + body.replaceAll(/\((ctx|node)\) =>/g, /ts$/.test(name) ? '($1: any) =>' : '($1) =>'))
  }
  return { cwd, run, config }
}

const mixed = 'debugger\nasync function p() { return 1 }\np()\nexport async function f(o: { a: number }) { await 1; if (o) {} }\n'

test('config discovery follows the documented order and can be turned off', (t) => {
  const { cwd, run, config } = workspace(t, 'debugger\n')
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}')
  assert.deepEqual(run().rules, ['no-debugger'])
  for (const name of ['ts', 'mts', 'cjs', 'js', 'mjs']) {
    config(name, name === 'cjs')
    const found = run()
    assert.deepEqual(found.rules, [name], found.stderr)
  }
  assert.deepEqual(run('--no-config').rules, ['no-debugger'])
  assert.deepEqual(run('--config', 'pulsec-lint.config.ts').rules, ['ts'])
  const conflict = run('--config', 'pulsec-lint.config.ts', '--no-config')
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /--no-config/)
})

test('discovery skips directories, ignores parents and reports broken configs', (t) => {
  const { cwd, run } = workspace(t, 'debugger\n')
  mkdirSync(join(cwd, 'pulsec-lint.config.mjs'))
  assert.deepEqual(run().rules, ['no-debugger'])
  writeFileSync(join(cwd, 'pulsec-lint.config.js'), 'throw new Error("broken config")')
  const broken = run()
  assert.equal(broken.status, 2)
  assert.match(broken.stderr, /broken config/)
  const nested = spawnSync(process.execPath, [cli, '--json', '.'], { cwd: join(cwd, 'src'), encoding: 'utf8' })
  assert.equal(nested.status, 1, nested.stderr)
})

test('--preset selects a rule set and rejects unknown names', (t) => {
  const { run } = workspace(t, mixed)
  const base = ['no-debugger', 'no-floating-promises']
  const all = ['await-thenable', ...base, 'no-unnecessary-condition']
  // tsconfigを付けるとネイティブ、付けないとJavaScriptのエンジンを通る
  for (const project of [[], ['--tsconfig', 'tsconfig.json']]) {
    assert.deepEqual(run('--preset', 'recommended', ...project).rules, base)
    assert.deepEqual(run('--preset', 'strict', ...project).rules, all)
  }
  const unknown = run('--preset', 'all')
  assert.equal(unknown.status, 2)
  assert.equal(unknown.stderr, "Unknown preset 'all'. Use one of: recommended, strict\n")
})

test('--rule is repeatable, comma-separated and additive to --preset', (t) => {
  const { run } = workspace(t, mixed)
  for (const project of [[], ['--tsconfig', 'tsconfig.json']]) {
    assert.deepEqual(run('--rule', 'await-thenable', ...project).rules, ['await-thenable'])
    assert.deepEqual(
      run('--rule', 'await-thenable, no-debugger', '--rule', 'no-unnecessary-condition', ...project).rules,
      ['await-thenable', 'no-debugger', 'no-unnecessary-condition'],
    )
    assert.deepEqual(run('--preset', 'recommended', '--rule', 'await-thenable,no-debugger', ...project).rules, [
      'await-thenable',
      'no-debugger',
      'no-floating-promises',
    ])
  }
  for (const rule of strict) assert.notEqual(run('--rule', rule.name).status, 2)
  for (const bad of ['no-such-rule', 'no-debugger,', '']) {
    const res = run('--rule', bad)
    assert.equal(res.status, 2)
    assert.match(res.stderr, /^Unknown rule '(no-such-rule)?'\. Use one of: no-debugger, /)
  }
})

test('command-line rules replace config rules but keep its other options', (t) => {
  const { cwd, run } = workspace(t, 'export function f(x: string | null) { if (x!) {} debugger }\nexport const n = null! as { a: 1 }; if (n) {}\n')
  writeFileSync(join(cwd, 'loose.json'), JSON.stringify({ compilerOptions: { strict: false, types: [] }, include: ['src'] }))
  writeFileSync(join(cwd, 'pulsec-lint.config.mjs'), 'export default { tsconfig: "loose.json", rules: [] }')
  assert.deepEqual(run().rules, [])
  assert.deepEqual(run('--rule', 'no-debugger').rules, ['no-debugger'])
  // strictNullChecksが無効な設定では、このルールは何も報告しない
  assert.deepEqual(run('--rule', 'no-unnecessary-condition').rules, [])
  assert.deepEqual(run('--rule', 'no-unnecessary-condition', '--no-config').rules, ['no-unnecessary-condition'])
  const conflict = run('--syntax', '--rule', 'no-debugger')
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /--syntax/)
})

test('--help lists the options, presets and rules', () => {
  const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(res.status, 0)
  for (const word of ['--no-config', '--preset', '--rule', 'recommended', 'strict', ...strict.map((r) => r.name)])
    assert.ok(res.stdout.includes(word), word)
})
