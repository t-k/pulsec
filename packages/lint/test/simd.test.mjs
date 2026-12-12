import test from 'node:test'
import assert from 'node:assert/strict'
import { compileMatcher, nativeAvailable } from '../src/native.mjs'

// PICT covering rows grouped by rule count. Columns are rules, candidates, kind width and high-bit predicates.
const cases = [
  [1, 4, 1, 1],
  [1, 65, 1, 0],
  [10, 257, 4, 0],
  [100, 257, 4, 0],
  [256, 64, 64, 0],
  [257, 65, 65, 1],
  [1, 3, 4, 1],
  [10, 33, 64, 1],
  [2, 0, 4294967295, 0],
  [257, 0, 4294967295, 1],
  [1, 0, 65, 0],
  [1, 1, 4294967295, 0],
  [256, 1, 1, 1],
  [10, 1, 65, 1],
  [2, 1, 4, 1],
  [2, 33, 65, 0],
  [100, 33, 1, 1],
  [100, 0, 64, 1],
  [2, 65, 64, 0],
  [10, 65, 4294967295, 1],
  [10, 4, 4, 0],
  [2, 31, 1, 1],
  [257, 257, 1, 0],
  [1, 32, 64, 1],
  [256, 0, 4, 1],
  [100, 32, 65, 0],
  [1, 31, 4294967295, 0],
  [256, 33, 4294967295, 0],
  [256, 63, 65, 0],
  [257, 3, 64, 0],
  [10, 5, 1, 1],
  [257, 63, 4, 1],
  [10, 32, 1, 1],
  [100, 4, 4294967295, 1],
  [100, 63, 4294967295, 1],
  [10, 63, 64, 0],
  [2, 5, 64, 0],
  [257, 4, 64, 1],
  [256, 31, 64, 1],
  [100, 1, 64, 1],
  [256, 3, 4294967295, 0],
  [2, 32, 4294967295, 1],
  [100, 65, 4, 0],
  [100, 31, 65, 0],
  [1, 257, 4294967295, 1],
  [2, 3, 1, 1],
  [256, 32, 4, 0],
  [100, 3, 65, 1],
  [1, 33, 4, 1],
  [2, 63, 1, 0],
  [2, 257, 65, 0],
  [10, 64, 1, 1],
  [256, 257, 64, 1],
  [256, 5, 4, 1],
  [256, 4, 65, 1],
  [257, 1, 65, 0],
  [2, 4, 4294967295, 0],
  [100, 5, 4294967295, 0],
  [257, 5, 65, 0],
  [1, 63, 65, 0],
  [256, 65, 4, 1],
  [10, 31, 4, 0],
  [257, 31, 64, 1],
  [10, 0, 1, 0],
  [1, 64, 4294967295, 0],
  [257, 33, 4, 0],
  [10, 3, 1, 1],
  [1, 5, 64, 0],
  [257, 64, 4, 0],
  [257, 32, 4294967295, 1],
  [100, 64, 65, 0],
  [2, 64, 4, 0],
]

test('batch specialization preserves the scalar oracle for thresholds, masks and subarray offsets', { skip: !nativeAvailable }, () => {
  for (const [rules, count, width, high] of cases) {
    const base = 2 ** 32 - width
    const patterns = Array.from({ length: rules }, (_, i) => ({
      kind: base + (i % width),
      required: high && i % 3 === 0 ? 0x80000000 : i % 4,
      forbidden: i % 5 === 0 ? 2 : 0,
    })).reverse()
    const batch = new Uint32Array(1 + count * 2).subarray(1)
    for (let i = 0; i < count; ++i) {
      batch[2 * i] = i % 9 ? base + (i % width) : base - 1
      batch[2 * i + 1] = (i % 2) * 0x80000000 + (i % 4)
    }
    assert.deepEqual(compileMatcher(patterns)(batch), compileMatcher(patterns, { native: false })(batch),
      JSON.stringify([rules, count, width, high]))
  }
})
