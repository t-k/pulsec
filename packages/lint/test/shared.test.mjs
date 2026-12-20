import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '../dist/index.mjs'
test('check and lint share program and persist separate results', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'shared-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'app.ts')
  const options = { tsconfig: join(root, 'tsconfig.json'), cacheDir: join(root, 'cache') }
  writeFileSync(
    options.tsconfig,
    JSON.stringify({ compilerOptions: { skipLibCheck: true, types: [] }, files: ['app.ts'] }),
  )
  writeFileSync(file, 'const a:number="a"; Promise.resolve();')
  const project = createProject(options)
  assert.equal(project.check([file])[0].code, 2322)
  assert.equal(project.lint([file])[0].ruleId, 'no-floating-promises')
  assert.equal(project.stats.programs, 1)
  const fresh = createProject(options)
  assert.equal(fresh.lint([file])[0].ruleId, 'no-floating-promises')
  assert.equal(fresh.check([file])[0].code, 2322)
  assert.equal(fresh.stats.programs, 0)
  writeFileSync(file, 'const a:number=1; void Promise.resolve();')
  assert.deepEqual(fresh.lint([file]), [])
  assert.deepEqual(fresh.check([file]), [])
  assert.equal(fresh.stats.programs, 1)
})
test('lint preserves original offsets for BOM before shebang', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'shared-bom-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'a.ts')
  const text = '\ufeff#!/usr/bin/env node\ndebugger;'
  writeFileSync(file, text)
  const [d] = createProject().lint([file])
  assert.equal(d.ruleId, 'no-debugger')
  assert.equal(d.fix.start, text.indexOf('debugger'))
  assert.equal(d.column, 1)
})
