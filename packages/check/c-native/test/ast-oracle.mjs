import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const [binary, oracle, fixtures] = process.argv.slice(2)
if (!fixtures) throw new Error('Usage: node test/ast-oracle.mjs <C executable> <Go oracle> <fixtures>')
const manifest = JSON.parse(readFileSync(new URL('../../bench/v2-oracle/manifest.json', import.meta.url)))
let files = 0
let nodes = 0
for (const { name, subdir, tsconfig } of manifest.projects) {
  const config = realpathSync(join(fixtures, name, subdir, tsconfig))
  function run(exe, ...args) {
    const r = spawnSync(exe, ['check', '-p', config, ...args], { maxBuffer: 128 * 1024 * 1024, encoding: 'utf8' })
    if (r.error) throw r.error
    assert.equal(r.status, 0, name + ' ' + r.stderr)
    assert.doesNotMatch(r.stderr, /Sanitizer|runtime error:/)
    return JSON.parse(r.stdout)
  }
  const expected = new Map(run(oracle, '--dump-oracle', 'ast').map(f => [f.fileName, f.nodes]))
  const actual = run(binary, '--v2-dump-ast')
  assert.ok(actual.length, name)
  for (const file of actual) {
    const reference = expected.get(file.fileName)
    assert.ok(reference, file.fileName)
    assert.equal(file.nodes.length, reference.length, file.fileName)
    for (const [i, node] of file.nodes.entries()) assert.deepEqual(node, reference[i], file.fileName + ' #' + i)
    expected.delete(file.fileName)
    files++
    nodes += file.nodes.length
  }
  // The existing C project loader omits Hono's external declaration dependencies.
  if (name !== 'hono') assert.equal(expected.size, 0, name)
  console.log(name, actual.length, 'matched,', expected.size, 'Go-only')
}
assert.equal(files, 1909)
console.log(files, 'files,', nodes, 'nodes')
