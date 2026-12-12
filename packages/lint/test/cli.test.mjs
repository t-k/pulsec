import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
const cli = join(import.meta.dirname, '../bin/pulsec-lint.mjs')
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
