import test from 'node:test'
import assert from 'node:assert/strict'
import { applyFixes } from '../dist/fix.mjs'
test('half-open edit boundaries, order and validation', () => {
  const edit = (start, end, text = 'x') => ({ fix: { start, end, text } })
  assert.equal(applyFixes('abcd', [edit(3, 4), edit(0, 2), edit(2, 2, 'y'), {}]), 'xycx')
  assert.equal(applyFixes('abc', [edit(0, 2), edit(2, 3)]), 'xx')
  assert.equal(applyFixes('abc', [edit(1, 2), edit(1, 1, '!')]), 'a!xc')
  assert.equal(applyFixes('abc', [edit(2, 2, '!'), edit(1, 2)]), 'ax!c')
  assert.equal(applyFixes('abc', [edit(3, 3)]), 'abcx')
  for (const e of [edit(1.5, 2), edit(0, 1.2), edit(-1, 1), edit(0, 4), edit(2, 1), edit(0, 1, 0)])
    assert.throws(() => applyFixes('abc', [e]), RangeError)
  assert.throws(() => applyFixes('abc', [edit(0, 2), edit(1, 3)]), /overlap/)
})
