/**
 * TypeScriptの適合性ケースによる健全性ゲート。ケースと判定は`scripts/conformance-gate.mts`にあり、CIの単独ステップと同じものを実行する。
 * tscがエラーを報告するソースを、ネイティブが終了コード0で受理しないことを確かめる。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { DEFAULT_BINARY, runConformance } from '../../../scripts/conformance-gate.mts'

const skip = existsSync(DEFAULT_BINARY) ? false : 'pulsec-check-c binary not built'

test('conformance suite has no false negatives', { skip }, async (t) => {
  const report = await runConformance()
  const { summary } = report
  for (const mismatch of report.oracleMismatches) t.diagnostic(`oracle mismatch: ${mismatch}`)
  for (const alarm of report.falsePositives) t.diagnostic(`false positive: ${alarm}`)

  assert.equal(summary.falseNegatives, 0, report.falseNegatives.join('\n\n'))
  assert.equal(summary.crashes, 0, report.crashes.join('\n\n'))
  assert.equal(summary.cleanRegressions, 0, report.cleanRegressions.join('\n\n'))
  // tscが実際に拒否したケースだけを数え、ケースが空洞化したままゲートが通ることを防ぐ。
  assert.ok(summary.tscErrors >= 200, `only ${summary.tscErrors} cases are rejected by tsc`)
  assert.equal(report.ok, true)
})
