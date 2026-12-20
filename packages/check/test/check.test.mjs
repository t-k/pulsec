import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkFiles, createProject, checkText } from '../dist/index.mjs'
import ts from 'typescript'

function fixture(t, glob = false) {
  const dir = mkdtempSync(join(tmpdir(), 'check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (name, text) => writeFileSync(join(dir, name), text)
  const tsconfig = join(dir, 'tsconfig.json')
  const config = {
    compilerOptions: {
      strict: true,
      types: [],
      skipLibCheck: true,
      target: 'esnext',
      module: 'esnext',
      moduleResolution: 'bundler',
    },
    ...(glob ? { include: ['*.ts'] } : { files: ['main.ts'] }),
  }
  write('tsconfig.json', JSON.stringify(config))
  write('main.ts', 'import { x } from "./dep"; const y:number=x')
  write('dep.ts', 'export const x=1')
  return { dir, write, options: { tsconfig, cacheDir: join(dir, '.cache') }, config }
}
const cases = readFileSync(new URL('../../../verification/pict/check.tsv', import.meta.url), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)
for (const row of cases)
  test(row, (t) => {
    const [mode, change, session] = row.split('\t')
    const { dir, write, options, config } = fixture(t, mode === 'glob')
    let project = createProject(options)
    assert.deepEqual(project.check(), [])
    if (change === 'edit') write('dep.ts', 'export const x="bad"')
    if (change === 'missing') rmSync(join(dir, 'dep.ts'))
    if (change === 'add') write('other.ts', 'const z:number="bad"')
    if (session === 'fresh') project = createProject(options)
    const actual = project.check()
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir, { noEmit: true }, options.tsconfig)
    const oracle = ts.getPreEmitDiagnostics(ts.createProgram(parsed.fileNames, parsed.options))
    assert.deepEqual(
      actual.map((d) => [d.fileName ? resolve(d.fileName) : d.fileName, d.start, d.code]),
      oracle.map((d) => [d.file?.fileName ? resolve(d.file.fileName) : d.file?.fileName, d.start, d.code]),
    )
    if (change === 'none') {
      assert.equal(project.stats.hits, 1)
      if (session === 'fresh') assert.equal(project.stats.programs, 0)
    }
  })
test('text overlays, invalid config and CLI JSON', (t) => {
  const { dir, options, write } = fixture(t)
  const text = 'const s: string = 1'
  const result = checkText(text, { fileName: join(dir, 'main.ts'), tsconfig: options.tsconfig })
  assert.equal(result[0].code, 2322)
  assert.equal(result[0].column, 7)
  assert.deepEqual(checkFiles([], options), [])
  write('dep.ts', 'export const x="bad"')
  const cli = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '../dist/bin/pulsec-check.mjs'), '--json', '-p', dir],
    { encoding: 'utf8' },
  )
  assert.equal(cli.status, 1, cli.stderr)
  assert.equal(JSON.parse(cli.stdout)[0].code, 2322)
  write('tsconfig.json', '{"compilerOptions":{"unknownFlag":true}}')
  assert.deepEqual(
    checkFiles([], options)
      .map((d) => d.code)
      .sort(),
    [2322, 5023],
  )
})
test('failed lookups, config inheritance and cached diagnostic isolation', (t) => {
  const { dir, write, options, config } = fixture(t)
  write('tsconfig.json', JSON.stringify({ extends: './base.json', files: ['main.ts'] }))
  write('base.json', JSON.stringify(config))
  write('main.ts', 'import { x } from "./dep"; const y:number=x; function f(a){return a}')
  const project = createProject(options)
  const original = project.check()
  assert.deepEqual(
    original.map((d) => d.code),
    [7006],
  )
  original[0].code = 0
  assert.equal(project.check()[0].code, 7006)
  write(
    'base.json',
    JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, strict: false } }),
  )
  assert.deepEqual(project.check(), [])
  rmSync(join(dir, 'dep.ts'))
  assert.equal(project.check()[0].code, 2307)
  write('dep.ts', 'export const x=1')
  assert.deepEqual(createProject(options).check(), [])
})
test('one-shot and persisted diagnostics agree on BOM positions and invalidated edits', (t) => {
  const { write, options } = fixture(t)
  write('main.ts', '\ufeffconst bad: number="x"')
  const one = checkFiles([], { tsconfig: options.tsconfig })
  const project = createProject(options)
  assert.equal(one[0].column, 7)
  assert.deepEqual(project.check(), one)
  assert.equal(
    project
      .getProgram()
      .getSourceFiles()
      .some((f) => f.fileName.endsWith('main.ts')),
    true,
  )
  assert.equal(project.stats.programs, 1)
  write('main.ts', 'const bad: number=1')
  assert.deepEqual(project.check(), [])
})
test('parses BOM before shebang and preserves config locations alongside type errors', (t) => {
  const { options, write, config } = fixture(t)
  write('main.ts', '\ufeff#!/usr/bin/env node\nconst x:number=1')
  assert.deepEqual(createProject(options).check(), [])
  write('main.ts', 'const x:number="wrong"')
  config.compilerOptions.unknownFlag = true
  write('tsconfig.json', JSON.stringify(config))
  const errors = checkFiles([], options)
  assert.deepEqual(errors.map((d) => d.code).sort(), [2322, 5023])
  assert.equal(errors.find((d) => d.code === 5023).fileName, options.tsconfig)
})
test('unsaved files participate in module resolution', (t) => {
  const { options, write, dir } = fixture(t)
  write('main.ts', 'import {x} from "./new/module"; const n:number=x')
  const opts = { ...options, fileName: join(dir, 'new', 'module.ts') }
  assert.deepEqual(checkText('export const x=1', opts), [])
  assert.equal(checkText('export const x="x"', opts)[0].code, 2322)
  assert.equal(checkFiles([], options)[0].code, 2307)
})
