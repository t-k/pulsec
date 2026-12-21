import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
const cli = join(import.meta.dirname, '../dist/bin/pulsec-lint.mjs')
test('CLI, edits, BOM and typed config', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
  const file = join(cwd, 'a.ts')
  writeFileSync(file, '\ufeffif (true) debugger;')
  const result = run('--json', '.')
  assert.equal(result.status, 1, result.stderr)
  assert.equal(JSON.parse(result.stdout)[0].start, 11)
  assert.equal(run('--fix', file).status, 0)
  assert.equal(readFileSync(file, 'utf8'), '\ufeffif (true) ;')
  writeFileSync(
    join(cwd, 'config.ts'),
    'export default {rules:[{name:"mine",create(ctx:any){return {ExpressionStatement(n:any){ctx.report({node:n,message:ctx.typeOf(n.expression).toString()})}}}}]}',
  )
  writeFileSync(file, '42;')
  assert.match(run('--config', 'config.ts', file).stdout, /mine 42/)
  assert.equal(run('--unknown').status, 2)
})
test('watch rescans directory membership', { timeout: 10000 }, async (t) => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { createInterface } = await import('node:readline')
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-watch-'))
  const child = spawn(process.execPath, [cli, '--syntax', '--watch', '--json', '.'], { cwd })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => {})
      child.kill()
      await exited
    }
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  assert.equal((await lines.next()).value, '[]')
  const file = join(cwd, 'new.ts')
  writeFileSync(file, 'debugger;')
  assert.equal(JSON.parse((await lines.next()).value)[0].ruleId, 'no-debugger')
  rmSync(file)
  assert.equal((await lines.next()).value, '[]')
})

test('CLI: files outside tsconfig include do not abort run and use syntax-only rules', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-lint-outside-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(join(cwd, 'scripts'), { recursive: true })
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
      include: ['src'],
    }),
  )
  writeFileSync(
    join(cwd, 'src', 'app.ts'),
    'async function run() { return 1; }\nrun();\n',
  )
  writeFileSync(
    join(cwd, 'scripts', 'helper.mjs'),
    'async function s() { return 1; }\ns();\ndebugger;\n',
  )
  const result = spawnSync(
    process.execPath,
    [cli, '--tsconfig', 'tsconfig.json', '--json', 'src', 'scripts'],
    { cwd, encoding: 'utf8' },
  )
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /helper\.mjs/)
  assert.match(result.stderr, /outside tsconfig include/i)
  const diags = JSON.parse(result.stdout)
  assert.ok(
    diags.some((d) => d.fileName.endsWith('app.ts') && d.ruleId === 'no-floating-promises'),
    `expected no-floating-promises in src/app.ts, got ${JSON.stringify(diags)}`,
  )
  assert.ok(
    diags.some((d) => d.fileName.endsWith('helper.mjs') && d.ruleId === 'no-debugger'),
    `expected no-debugger in scripts/helper.mjs, got ${JSON.stringify(diags)}`,
  )
  assert.ok(
    !diags.some((d) => d.fileName.endsWith('helper.mjs') && d.ruleId === 'no-floating-promises'),
    `out-of-program file should only run syntax rules, got ${JSON.stringify(diags)}`,
  )
})
