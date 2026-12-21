// Run after building the matcher. Supply an optional baseline .node path as argv[2].
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { compileMatcher, nativeAvailable } from '../dist/native.mjs'

assert(nativeAvailable)
const require = createRequire(import.meta.url)
const bindings = process.argv.slice(2).map(p => require(resolve(p)))
bindings.push(require('../build/matcher.node'))
for (const size of [1, 10, 100]) {
  for (const [kinds, hitRate] of [[4, 0.2], [1, 1], [1, 0]]) {
    const patterns = Array.from({ length: size }, (_, i) => ({kind: i % kinds, required: 1}))
    const rows = patterns.map(({kind, required}, i) => [kind, required, 0, i]).sort((a, b) => a[0] - b[0])
    const rules = new Uint32Array(rows.flat())
    const batch = new Uint32Array(20000)
    for (let i = 0; i < batch.length / 2; ++i) {
      batch[2 * i] = i % kinds
      batch[2 * i + 1] = Number(i % 5 < 5 * hitRate)
    }
    const expected = compileMatcher(patterns, {native:false})(batch)
    for (const match of bindings) assert.deepEqual(match(rules, batch), expected)
    const runs = bindings.map(() => [])
    for (let round = 0; round < 33; ++round) {
      for (let j = 0; j < bindings.length; ++j) {
        const index = (j + round) % bindings.length
        const start = performance.now()
        const out = bindings[index](rules, batch)
        const elapsed = performance.now() - start
        assert.equal(out.length, expected.length)
        if (round >= 8) runs[index].push(elapsed)
      }
    }
    console.log({ size, kinds, hitRate, medianUs: runs.map(run => Math.round(run.sort((a,b) => a-b)[12] * 1000)) })
  }
}
