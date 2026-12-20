import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '../dist/project.mjs'
import { lintFiles, noDebugger } from '../dist/engine.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'lint-project-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'app.ts')
  const dep = join(root, 'dep.ts')
  const tsconfig = join(root, 'tsconfig.json')
  writeFileSync(file, "import { value } from './dep'; value; debugger;")
  writeFileSync(dep, 'export const value = 1')
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { noLib: true, types: [] } }))
  const options = { tsconfig, cacheDir: join(root, 'cache'), cacheKey: 'test-1', rules: [noDebugger] }
  return { file, dep, options }
}

const typed = {
  name: 'number-expression',
  typed: true,
  create(ctx) {
    return {
      ExpressionStatement(node) {
        const checker = ctx.ts.checker
        if (checker.typeToString(checker.getTypeAtLocation(node.expression)) === '1') {
          ctx.report({ node, message: 'one' })
        }
      },
    }
  },
}

for (const [mode, run, edit] of [
  ['typed', 'warm', false],
  ['syntax', 'cold', true],
  ['typed', 'cold', false],
  ['typed', 'warm', true],
  ['syntax', 'warm', false],
]) {
  test(`cache parity ${mode} ${run} edit=${edit}`, t => {
    const { file, dep, options } = fixture(t)
    const useTypes = mode === 'typed'
    if (useTypes) options.rules = [typed]
    let project = createProject(options)
    const before = project.lint([file])
    assert.equal(before.length, 1)
    before[0].message = 'mutated'
    if (edit) writeFileSync(useTypes ? dep : file, useTypes ? 'export const value = 2' : 'void 0;')
    if (run === 'cold') project = createProject(options)
    const after = project.lint([file])
    assert.deepEqual(after, lintFiles([file], options))
    assert.equal(after.length, edit ? 0 : 1)
    assert.equal(project.stats.hits, edit ? 0 : 1)
    if (!useTypes) assert.equal(project.stats.programs, 0)
    if (useTypes && run === 'warm') assert.equal(project.stats.programs, edit ? 2 : 1)
  })
}

test('ignores damaged records, invalidates rule key and skips unversioned user rules', t => {
  const { file, options } = fixture(t)
  options.rules = [typed]
  createProject(options).lint([file])
  const entry = readdirSync(options.cacheDir)[0]
  writeFileSync(join(options.cacheDir, entry), '{}')
  const recovered = createProject(options)
  assert.equal(recovered.lint([file]).length, 1)
  assert.equal(recovered.stats.hits, 0)
  const changed = createProject({ ...options, cacheKey: 'test-2' })
  changed.lint([file])
  assert.equal(changed.stats.hits, 0)
  const unversioned = createProject({ ...options, cacheKey: undefined })
  unversioned.lint([file])
  unversioned.lint([file])
  assert.equal(unversioned.stats.hits, 0)
})

test('watch publishes updates and stops polling after close', async t => {
  const { file, options } = fixture(t)
  const project = createProject(options)
  const events = []
  const watch = project.watch([file], (results, error) => events.push(error || results.length), { interval: 10 })
  t.after(() => watch.close())
  writeFileSync(file, 'void 0;')
  await t.waitFor(() => assert.ok(events.length >= 2))
  watch.close()
  writeFileSync(file, 'debugger;')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(events, [1, 0])
})

test('empty cache key never caches custom rules', t => {
  const { file, options } = fixture(t)
  const project = createProject({ ...options, rules: [typed], cacheKey: '' })
  project.lint([file])
  project.lint([file])
  assert.equal(project.stats.hits, 0)
})

test('newly resolved dependency and configuration changes invalidate typed results', t => {
  const { file, dep, options } = fixture(t)
  options.rules = [typed]
  writeFileSync(options.tsconfig, JSON.stringify({ files: ['app.ts'], compilerOptions: { noLib: true, types: [] } }))
  rmSync(dep)
  const project = createProject(options)
  assert.equal(project.lint([file]).length, 0)
  writeFileSync(dep, 'export const value = 1')
  assert.equal(project.lint([file]).length, 1)
  assert.ok(project.stats.reusedFiles > 0)
  writeFileSync(options.tsconfig, JSON.stringify({ files: ['app.ts'], compilerOptions: { noLib: true, types: [], noResolve: true } }))
  assert.deepEqual(project.lint([file]), lintFiles([file], options))
  assert.equal(project.stats.programs, 3)
})

test('syntax hashing and analysis use the same snapshot across files', t => {
  const { file, dep, options } = fixture(t)
  writeFileSync(dep, 'debugger;')
  options.rules = [{
    name: 'snapshot',
    typed: false,
    create(ctx) {
      if (ctx.fileName === file) writeFileSync(dep, 'void 0;')
      return { DebuggerStatement(node) { ctx.report({ node, message: 'found' }) } }
    },
  }]
  const project = createProject(options)
  assert.equal(project.lint([file, dep]).length, 2)
  assert.equal(project.lint([file, dep]).length, 1)
})
