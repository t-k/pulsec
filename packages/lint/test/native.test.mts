import test from 'node:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { compileMatcher, nativeAvailable } from '../dist/native.mjs'

const cases = [
  [0, 0, 0, 0],
  [4294967295, 2147483648, 0, 2147483648],
  [1, 3, 2, 3],
  [1, 1, 2147483648, 0],
  [0, 3, 2147483648, 2147483648],
  [0, 2147483648, 2, 0],
  [4294967295, 1, 2, 4294967295],
  [0, 1, 0, 3],
  [1, 1, 0, 2],
  [4294967295, 2147483648, 2147483648, 1],
  [1, 1, 2, 1],
  [4294967295, 3, 0, 0],
  [4294967295, 2147483648, 2147483648, 3],
  [1, 0, 2147483648, 3],
  [1, 2147483648, 2147483648, 4294967295],
  [4294967295, 0, 2, 2],
  [0, 0, 0, 4294967295],
  [1, 3, 0, 4294967295],
  [1, 0, 2, 2147483648],
  [0, 3, 0, 1],
  [0, 2147483648, 2147483648, 2],
  [1, 3, 2, 2],
  [4294967295, 0, 0, 1],
  [0, 1, 2, 2147483648],
]

function reference(patterns, batch) {
  const out = []
  for (let i = 0; i < batch.length; i += 2) {
    const flags = BigInt(batch[i + 1])
    patterns.forEach(({kind, required = 0, forbidden = 0}, j) => {
      if (batch[i] === kind && (flags & BigInt(required)) === BigInt(required) &&
          !(flags & BigInt(forbidden))) out.push(i / 2, j)
    })
  }
  return new Uint32Array(out)
}

if (process.env.PULSEC_TEST_NATIVE) assert.ok(nativeAvailable)

for (const native of nativeAvailable ? [true, false] : [false]) {
  const backend = native ? 'native' : 'JS'
  const compile = patterns => compileMatcher(patterns, { native })
  test(backend + ' matches the independent bitset specification including high bits', () => {
    const patterns = cases.map(([kind, required, forbidden]) => ({kind, required, forbidden}))
    const batch = new Uint32Array([777, ...cases.flatMap(([kind,,, flags]) => [kind, flags]), 8, 0]).subarray(1)
    const match = compile(patterns)
    const expected = reference(patterns, batch)
    assert.deepEqual(match(batch), expected)
    assert.deepEqual(match(new Uint32Array()), new Uint32Array())
    assert.deepEqual(compile([])(batch), new Uint32Array())
    for (const p of patterns) p.kind = 8
    assert.deepEqual(match(batch), expected)
  })
  test(backend + ' preserves multiplicity, order and offsets across output growth', () => {
    const patterns = [{kind: 1}, {kind: 0}, {kind: 1}]
    const batch = new Uint32Array(Array.from({length: 1024}, (_, i) => i % 4 ? 0 : 1))
    assert.deepEqual(compile(patterns)(batch), reference(patterns, batch))
  })
  test(backend + ' rejects invalid input', () => {
    for (const n of [undefined, NaN, -1, 1.5, 2 ** 32, '0']) {
      assert.throws(() => compile([{kind: n}]), RangeError)
    }
    assert.throws(() => compile([{kind: 0, required: -1}]), RangeError)
    assert.throws(() => compile([{kind: 0, forbidden: -1}]), RangeError)
    const match = compile([])
    assert.throws(() => match(new Uint32Array(1)), TypeError)
    assert.throws(() => match(new Uint16Array(2)), TypeError)
    assert.throws(() => match([]), TypeError)
    assert.throws(() => match(new Uint32Array(new SharedArrayBuffer(8))), TypeError)
  })
}

test('missing and incompatible addons fall back to JS', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'pulsec-lint-native-'))
  try {
    mkdirSync(join(folder, 'src'))
    mkdirSync(join(folder, 'build'))
    const entry = join(folder, 'src', 'native.mjs')
    copyFileSync(new URL('../dist/native.mjs', import.meta.url), entry)
    assert.equal((await import(pathToFileURL(entry))).nativeAvailable, false)
    writeFileSync(join(folder, 'build', 'matcher.node'), '')
    assert.equal((await import(pathToFileURL(entry).href + '?broken')).nativeAvailable, false)
  } finally {
    rmSync(folder, {recursive: true, force: true})
  }
})
