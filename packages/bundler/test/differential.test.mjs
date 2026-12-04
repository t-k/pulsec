import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateBundlerCase,
  checkBundlerCase,
  generateMinifierCase,
  checkMinifierCase,
  deltaMinimizeLines,
  deltaMinimizeBundlerCase,
  deepEqualStrict,
  classifyMismatch,
  isSameFailure,
} from '../../../scripts/verify-differential.mjs';

describe('Differential verification & automatic delta-minimizer', () => {
  it('deepEqualStrict distinguishes NaN, -0 vs +0, undefined, Infinity, and BigInt', () => {
    assert.equal(deepEqualStrict(NaN, NaN), true);
    assert.equal(deepEqualStrict(-0, +0), false);
    assert.equal(deepEqualStrict(-0, -0), true);
    assert.equal(deepEqualStrict(undefined, null), false);
    assert.equal(deepEqualStrict(Infinity, -Infinity), false);
    assert.equal(deepEqualStrict(42n, 42n), true);
    assert.equal(deepEqualStrict(42n, 42), false);
  });

  it('isSameFailure preserves reference ok, minify flag, and mismatch category during ddmin', () => {
    const orig = { passed: false, minify: true, ref: { ok: true, value: 42 }, cand: { ok: true, value: 0 } };
    const sameCat = { passed: false, minify: true, ref: { ok: true, value: 1 }, cand: { ok: true, value: 2 } };
    const brokenRef = { passed: false, minify: true, ref: { ok: false, errorName: 'ERR_MODULE_NOT_FOUND' }, cand: { ok: false, errorName: 'BundleError' } };
    const diffMode = { passed: false, minify: false, ref: { ok: true, value: 1 }, cand: { ok: true, value: 2 } };
    const diffCat = { passed: false, minify: true, ref: { ok: true, value: 1 }, cand: { ok: false, errorName: 'ReferenceError' } };
    assert.equal(classifyMismatch(orig), 'value_mismatch');
    assert.equal(isSameFailure(orig, sameCat), true);
    assert.equal(isSameFailure(orig, brokenRef), false);
    assert.equal(isSameFailure(orig, diffMode), false);
    assert.equal(isSameFailure(orig, diffCat), false);
  });

  it('25 seeded multi-module ESM graphs match Node.js native ESM (subprocess+timeout, unminified & minified)', async () => {
    for (let i = 0; i < 25; i++) {
      const tc = generateBundlerCase(2026 + i);
      const res = await checkBundlerCase(tc, { timeoutMs: 5000 });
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

  it('deltaMinimizeLines & deltaMinimizeBundlerCase shrink failing inputs to minimal reproducers', async () => {
    const input = [
      'const a = 1;',
      'const b = 2;',
      'const trigger = 42;',
      'const c = 3;',
      'const boom = trigger + 1;',
      'const e = 5;',
    ];
    const minimized = await deltaMinimizeLines(input, async (lines) => {
      const joined = lines.join('\n');
      return joined.includes('const trigger = 42;') && joined.includes('const boom = trigger + 1;');
    });
    assert.deepEqual(minimized, ['const trigger = 42;', 'const boom = trigger + 1;']);

    const bCase = {
      seed: 1,
      entry: 'src/entry.mjs',
      files: {
        'package.json': '{"type":"module"}',
        'src/unused.mjs': 'export const u = 1;\n',
        'src/keep.mjs': 'const noise = 0;\nexport const bug = 99;\n',
        'src/entry.mjs': 'import { bug } from "./keep.mjs";\nconst pad = 1;\nexport const r = bug;\n',
      },
    };
    const minB = await deltaMinimizeBundlerCase(bCase, async (cand) => {
      return Boolean(cand.files['src/keep.mjs']?.includes('bug = 99') && cand.files['src/entry.mjs']?.includes('r = bug'));
    });
    assert.equal('src/unused.mjs' in minB.files, false);
    assert.equal(minB.files['src/keep.mjs'].trim(), 'export const bug = 99;');
    assert.equal(minB.files['src/entry.mjs'].trim(), 'export const r = bug;');
  });
});
