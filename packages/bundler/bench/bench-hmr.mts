// Run from the repository root after fetching the optional real-world corpus.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import * as current from '../dist/index.mjs';

const engines = { current };
if (process.env.PULSEC_HMR_BASELINE) {
  engines.baseline = await import(pathToFileURL(resolve(process.env.PULSEC_HMR_BASELINE, 'packages/bundler/src/index.mjs')));
}

function measure(label, setup) {
  const cases = Object.entries(engines).map(([name, api]) => ({ name, ...setup(api), samples: [], cpuUs: 0 }));
  for (let i = 0; i < 35; i++) {
    cases.reverse();
    let expected;
    for (const item of cases) {
      const start = process.cpuUsage();
      const t = performance.now();
      const result = item.step(i);
      const elapsed = performance.now() - t;
      const cpu = process.cpuUsage(start);
      if (i >= 5) {
        item.samples.push(elapsed);
        item.cpuUs += cpu.user + cpu.system;
      }
      assert.equal(result.epoch, i + 1);
      if ('action' in result) assert.equal(result.action, 'updated');
      else assert.equal(result.type, 'update');
      const observed = item.verify(i, result);
      if (expected) assert.deepEqual(observed, expected);
      expected = observed;
    }
  }
  for (const { name, samples, cpuUs, dispose } of cases) {
    samples.sort((a, b) => a - b);
    console.log({ label, name, medianMs: samples[15], p95Ms: samples[28], cpuUs, processRss: process.memoryUsage().rss });
    dispose?.();
  }
}

for (const count of [100, 1000, 10000, 50000]) {
  measure('runtime ' + count, ({ createHmrRuntime }) => {
    const rt = createHmrRuntime(0);
    const factory = (e, req, hot) => { e.value = 1; hot.accept(); };
    for (let i = 0; i < count; i++) {
      rt.register(String(i), factory);
      rt.require(String(i));
    }
    return {
      step: i => rt.applyPatch({
        type: 'update', baseEpoch: i, epoch: i + 1,
        boundaries: [{ file: '0', acceptedTargets: ['0'] }],
        updates: [{ id: '0', factory(e) { e.value = i + 2; } }],
      }),
      verify(i, result) {
        assert.equal(rt.require('0').value, i + 2);
        return result;
      },
    };
  });
}

// Analyze and compile real edits without executing any third-party code.
const root = process.argv[2] || 'build/benchmarks/realworld/hono/files';
if (existsSync(root)) {
  const files = {};
  for (const path of readdirSync(root, { recursive: true })) {
    if (/\.tsx?$/.test(path)) files[path.replaceAll('\\', '/')] = readFileSync(join(root, path), 'utf8');
  }
  const entry = 'src/index.ts';
  const src = files[entry] + '\nif (import.meta.hot) import.meta.hot.accept();\n';
  files[entry] = src;
  measure('Hono graph + compile', ({ createBundler }) => {
    const ctx = createBundler({ entry, files });
    return {
      step: i => ctx.update(entry, { files: { [entry]: src + 'export const edit = ' + i + ';' } }),
      verify(i, result) {
        assert.equal(result.updates.length, 1);
        return [result.updates, result.boundaries, result.affectedModules];
      },
      dispose: () => ctx.dispose(),
    };
  });
}
