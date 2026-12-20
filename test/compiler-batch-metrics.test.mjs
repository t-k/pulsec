import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { measureInterleaved, summarize, inspectMinifiers, coldCompile } from '../scripts/bench-metrics.mjs';

test('percentiles use nearest ranks, keeping the historic upper median', () => {
  const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(summarize(samples), { median: 51, p95: 95, p99: 99 });
  assert.equal(samples[0], 100);
  assert.deepEqual(summarize(samples.slice(45)), { median: 28, p95: 53, p99: 55 });
  assert.deepEqual(summarize([10, 2]), { median: 10, p95: 10, p99: 10 });
  assert.deepEqual(summarize([2]), { median: 2, p95: 2, p99: 2 });
});

test('await each invocation and convert CPU deltas from microseconds to milliseconds', async t => {
  let clock = 100;
  let pending = 0;
  let completed = 0;
  let maxPending = 0;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(process, 'cpuUsage', previous => previous
    ? { user: 1400, system: 800 }
    : { user: 8000, system: 3000 });
  const { profiles } = await measureInterleaved({
    async deferred() {
      maxPending = Math.max(maxPending, ++pending);
      await new Promise(resolve => setImmediate(resolve));
      clock += 7;
      completed++;
      pending--;
    },
  }, 2);
  assert.equal(completed, 3);
  assert.equal(maxPending, 1);
  assert.equal(profiles.deferred.wallMs.median, 7);
  assert.equal(profiles.deferred.processCpuMs.median, 2.2);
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

test('the benchmark cost model may reorder work without changing byte ranges or results', async () => {
  const { compileBatch, disposeCompilePool } = await import('../dist/compiler-batch.cjs');
  const { compile } = await import('../dist/compiler.mjs');
  const entries = ['ts', 'tsx', 'js'].map((ext, i) => ({
    source: Buffer.from(`export const label = "テスト${i}";` + ' '.repeat(23000)),
    file: `id.${ext}`,
  }));
  let calls = 0;
  try {
    const actual = await compileBatch(entries, { concurrency: 2 }, compile, item => {
      calls++;
      return item.index + 1;
    });
    assert.equal(calls, entries.length);
    assert.deepEqual(actual, entries.map(e => compile(e.source, { file: e.file })));
  } finally {
    await disposeCompilePool();
  }
});

test('scheduling validates opt-in before selecting the inline path', async () => {
  const { compileBatch } = await import('../dist/compiler.mjs');
  for (const scheduling of [false, 'auto', null]) {
    await assert.rejects(compileBatch([], { scheduling }), /scheduling/);
  }
});

// Pairwise rows from history.pict, plus mixed history during pool disposal.
for (const [mode, concurrency, input, sourceMap] of [
  ['default', 2, 'text', false], ['history', 2, 'bytes', true], ['bytes', 1, 'bytes', false],
  ['bytes', 1, 'text', true], ['history', 1, 'text', false], ['default', 1, 'bytes', true],
  ['bytes', 2, 'bytes', true], ['history', 2, 'text', false],
]) {
  test(`schedule ${mode} workers=${concurrency} input=${input} maps=${sourceMap}`, async t => {
    const { Worker } = await import('node:worker_threads');
    const { compile, compileBatch, disposeCompilePool } = await import('../dist/compiler.mjs');
    const options = { concurrency, sourceMap };
    if (mode !== 'default') options.scheduling = mode;
    const sent = t.mock.method(Worker.prototype, 'postMessage');
    const entries = ['ts', 'tsx', 'js'].map((ext, i) => {
      const text = `export const value = ${i};` + ' '.repeat(23000);
      return { file: 'sample.' + ext, source: input === 'text' ? text : Buffer.from(text) };
    });
    const reference = () => entries.map(e => compile(e.source, { file: e.file, sourceMap }));
    try {
      assert.deepEqual(await compileBatch(entries, options), reference());
      assert.deepEqual(await compileBatch(entries, options), reference());
      entries.push({ file: 'extra.ts', source: 'export const x: number = 4;' });
      const closing = compileBatch(entries, options);
      const drained = disposeCompilePool();
      assert.deepEqual(await closing, reference());
      await drained;
      assert.deepEqual(await compileBatch(entries, options), reference());
      const jobs = sent.mock.calls.map(c => c.arguments[0]).filter(m => m?.items);
      assert.equal(jobs.length, concurrency === 1 ? 0 : 8);
      for (const job of jobs) {
        assert.equal(Boolean(job.profile), mode === 'history');
        assert.equal(job.sharedOptions?.scheduling, undefined);
      }
    } finally {
      await disposeCompilePool();
    }
  });
}

test('measured weights affect dispatch, while an options change or disposal starts cold', async t => {
  const { Worker } = await import('node:worker_threads');
  const { compileBatch, disposeCompilePool } = await import('../dist/compiler.mjs');
  const jobs = new Map();
  const dispatch = [];
  const post = Worker.prototype.postMessage;
  const emit = Worker.prototype.emit;
  t.mock.method(Worker.prototype, 'postMessage', function (job, ...args) {
    if (job?.profile) {
      const files = job.items.map(item => item.file);
      jobs.set(job.id, files);
      dispatch.push(files);
    }
    return post.call(this, job, ...args);
  });
  t.mock.method(Worker.prototype, 'emit', function (event, job, ...args) {
    if (event === 'message' && job?.durations && jobs.has(job.id)) {
      job.durations.set(jobs.get(job.id).map(file => file === 'small.ts' ? 100 : 1));
    }
    return emit.call(this, event, job, ...args);
  });
  const entries = ['large.ts', 'medium.ts', 'small.ts'].map((file, i) => ({
    file, source: 'export const x = 3;' + ' '.repeat(24000 - i * 1000),
  }));
  async function first(sourceMap = false) {
    dispatch.length = 0;
    await compileBatch(entries, { concurrency: 2, scheduling: 'history', sourceMap });
    return dispatch[0][0];
  }
  try {
    assert.equal(await first(), 'large.ts');
    assert.equal(await first(), 'small.ts');
    assert.equal(await first(true), 'large.ts');
    await disposeCompilePool();
    assert.equal(await first(), 'large.ts');
  } finally {
    await disposeCompilePool();
  }
});
