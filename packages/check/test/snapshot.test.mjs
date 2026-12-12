import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSession } from '../src/runtime.mjs'
import { checkFiles } from '../src/index.mjs'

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
