import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { measureInterleaved, summarize, inspectMinifiers, coldCompile } from '../scripts/bench-metrics.mjs';

test('percentiles use nearest ranks, keeping the historic upper median', () => {
  const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(summarize(samples), { median: 51, p95: 95, p99: 99 });
  assert.deepEqual(summarize([10, 2]), { median: 10, p95: 10, p99: 10 });
  assert.deepEqual(summarize([2]), { median: 2, p95: 2, p99: 2 });
});

// Pairwise rows from metrics.pict (rounds, engine count, asynchronous).
for (const [rounds, count, asyncMode] of [
  [7, 3, false], [1, 1, true], [100, 2, true], [1, 3, false],
  [100, 3, true], [1, 2, false], [2, 2, true], [100, 1, false],
  [7, 2, true], [7, 1, true], [2, 1, false], [2, 3, false],
]) {
  test(`interleaving ${rounds} rounds, ${count} engines, async=${asyncMode}`, async () => {
    const runs = [];
    const names = Array.from({ length: count }, (_, i) => 'e' + i);
    const engines = Object.fromEntries(names.map(name => [name, asyncMode
      ? async () => { await Promise.resolve(); runs.push(name); }
      : () => runs.push(name)]));
    const { timings, profiles } = await measureInterleaved(engines, rounds);
    const expected = [...names];
    for (let i = 0; i < rounds; i++) expected.push(...names.slice(i % count), ...names.slice(0, i % count));
    assert.deepEqual(runs, expected);
    for (const name of names) {
      const p = profiles[name];
      assert.equal(timings[name], p.wallMs.median);
      assert.equal(p.samples, rounds);
      assert.ok(p.wallMs.p99 >= p.wallMs.p95 && p.wallMs.p95 >= p.wallMs.median);
      assert.ok(p.processCpuMs.median >= 0);
      assert.ok(p.processPeakRssKiB > 0);
    }
  });
}

test('minifier preflight counts syntax rejections and compares sizes over the intersection', () => {
  const items = ['ok', 'bad', 'throws', 'disagrees'].map(file => ({ file }));
  const code = 'export let π=3';
  const outcome = inspectMinifiers(items, {
    pulsecBuf: () => code,
    pulsecStr: x => x.file === 'disagrees' ? code + ';' : code,
    other: x => {
      if (x.file === 'throws') throw new Error('rejected');
      return x.file === 'bad' ? '!' : code;
    },
  }, text => text !== '!');
  assert.deepEqual(outcome.common, [items[0]]);
  assert.deepEqual(outcome.accepted, { pulsecBuf: 4, pulsecStr: 4, other: 2 });
  assert.equal(outcome.rejected.length, 3);
  assert.deepEqual(outcome.sizes.other, {
    raw: Buffer.byteLength(code), gzip: gzipSync(code).length, brotli: brotliCompressSync(code).length,
  });
});

test('cold CLI compile checks output and reports wall time', () => {
  const src = Buffer.from('export const id = 3;');
  assert.ok(coldCompile('source.ts', src, 'export const id = 3;', 1).median > 0);
  assert.throws(() => coldCompile('source.ts', src, 'wrong', 1), /mismatch/);
});
