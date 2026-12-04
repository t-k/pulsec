import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateBundlerCase,
  checkBundlerCase,
  generateMinifierCase,
  checkMinifierCase,
  deltaMinimizeLines,
} from '../../../scripts/verify-differential.mjs';

describe('Differential verification & automatic delta-minimizer', () => {
  it('25 seeded multi-module ESM graphs match Node.js native ESM (unminified & minified)', async () => {
    for (let i = 0; i < 25; i++) {
      const tc = generateBundlerCase(2026 + i);
      const res = await checkBundlerCase(tc);
      assert.equal(
        res.passed,
        true,
        `Bundler differential mismatch on seed=${tc.seed} minify=${res.minify}:\nref=${JSON.stringify(res.ref)}\ncand=${JSON.stringify(res.cand)}`
      );
    }
  });

  it('40 seeded JS programs match Node.js execution after @pulsec/minifier', () => {
    for (let i = 0; i < 40; i++) {
      const tc = generateMinifierCase(9000 + i);
      const res = checkMinifierCase(tc);
      assert.equal(
        res.passed,
        true,
        `Minifier differential mismatch on seed=${tc.seed}:\nref=${JSON.stringify(res.ref)}\ncand=${JSON.stringify(res.cand)}`
      );
    }
  });

  it('deltaMinimizeLines shrinks a multi-line failing input to its minimal reproducer', async () => {
    const input = [
      'const a = 1;',
      'const b = 2;',
      'const trigger = 42;',
      'const c = 3;',
      'const d = 4;',
      'const boom = trigger + 1;',
      'const e = 5;',
    ];
    const minimized = await deltaMinimizeLines(input, async (lines) => {
      const joined = lines.join('\n');
      return joined.includes('const trigger = 42;') && joined.includes('const boom = trigger + 1;');
    });
    assert.deepEqual(minimized, [
      'const trigger = 42;',
      'const boom = trigger + 1;',
    ]);
  });
});
