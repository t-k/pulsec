import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSession } from '../dist/runtime.mjs'
import { checkFiles } from '../dist/index.mjs'

test('content replay, rule identity and damaged snapshots', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'replay-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const options = { tsconfig: join(root, 'tsconfig.json'), cacheDir: join(root, 'cache') }
  const file = join(root, 'src.ts')
  writeFileSync(file, 'const a=1')
  writeFileSync(options.tsconfig, '{"compilerOptions":{"noLib":true,"types":[]},"include":["*.ts"]}')
  const session = createSession(options)
  let calls = 0
  function run(s, mode = 'a') {
    return s.run([], mode, (program) => {
      calls++
      return [program.getSourceFile(file).text, mode]
    })
  }
  assert.deepEqual(run(session), ['const a=1', 'a'])
  assert.equal(calls, 1)
  const path = join(options.cacheDir, readdirSync(options.cacheDir)[0])
  const metadata = readFileSync(path, 'utf8')
  assert.ok(!JSON.stringify(JSON.parse(metadata).record.probes).includes('const a=1'))
  assert.deepEqual(run(session), ['const a=1', 'a'])
  assert.deepEqual(run(createSession(options)), ['const a=1', 'a'])
  assert.equal(calls, 1)
  writeFileSync(path, metadata.replace('"results":["const a=1"', '"results":["wrong"'))
  assert.deepEqual(run(createSession(options)), ['const a=1', 'a'])
  assert.equal(calls, 2)
  assert.deepEqual(run(session, 'b'), ['const a=1', 'b'])
  assert.equal(calls, 3)
  writeFileSync(file, 'const a=2')
  assert.deepEqual(run(session), ['const a=2', 'a'])
  assert.deepEqual(run(createSession(options), 'b'), ['const a=2', 'b'])
  assert.equal(calls, 5)
  assert.deepEqual(session.stats, { programs: 2, hits: 1, misses: 3, reusedFiles: 0 })
})
test('reject absent input', () => {
  assert.throws(() => checkFiles([]), /Specify input/)
})
test('uncacheable calls, overlays and updated flags never reuse stale results', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const options = { cacheDir: join(root, 'cache'), tsconfig: join(root, 'tsconfig.json') }
  const file = join(root, 'x.ts'),
    other = join(root, 'y.ts')
  writeFileSync(file, 'export const x=0')
  writeFileSync(other, 'export const y=1')
  const config = (strict) =>
    writeFileSync(
      options.tsconfig,
      JSON.stringify({ compilerOptions: { noLib: true, types: [], strict }, files: ['x.ts', 'y.ts'] }),
    )
  config(true)
  const session = createSession(options)
  const read = (p) => [p.getSourceFile(file).text]
  session.run([], 'one', read)
  session.run([], 'two', read)
  assert.deepEqual(
    session.run([], 'one', () => ['fresh'], false),
    ['fresh'],
  )
  const disk = createSession(options)
  assert.deepEqual(disk.run([], 'one', read), ['export const x=0'])
  assert.deepEqual(disk.run([], 'two', read), ['export const x=0'])
  assert.equal(disk.stats.programs, 0)
  assert.deepEqual(
    createSession(options).run([], 'one', () => ['fresh'], false),
    ['fresh'],
  )
  assert.deepEqual(disk.run([], 'three', read), ['export const x=0'])
  writeFileSync(other, 'export const y=2')
  session.run([], 'one', read)
  assert.equal(session.stats.reusedFiles, 1)
  config(false)
  session.run([], 'one', read)
  assert.equal(session.stats.reusedFiles, 1)
  writeFileSync(file, '\ufeffexport const x=0')
  session.run([], 'one', read)
  assert.equal(session.stats.reusedFiles, 2)
  assert.deepEqual(session.run([], 'one', read, true, new Map([[file, 'let x=2']])), ['let x=2'])
  assert.deepEqual(session.run([], 'one', read), ['export const x=0'])
})
