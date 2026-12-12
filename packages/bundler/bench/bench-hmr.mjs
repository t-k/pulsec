// Run from the repository root after fetching the optional real-world corpus.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createBundler, createHmrRuntime } from '../src/index.mjs';

function measure(label, step) {
  const samples = [];
  const start = process.cpuUsage();
  for (let i = 0; i < 35; i++) {
    const t = performance.now();
    const result = step(i);
    if (i >= 5) samples.push(performance.now() - t);
    assert.equal(result.epoch, i + 1);
    assert.equal(result.type ?? result.action, result.type ? 'update' : 'updated');
  }
  const cpu = process.cpuUsage(start);
  samples.sort((a, b) => a - b);
  console.log({ label, medianMs: samples[15], p95Ms: samples[28], cpuUs: cpu.user + cpu.system, rss: process.memoryUsage().rss });
}

for (const count of [100, 1000, 10000, 50000]) {
  const rt = createHmrRuntime(0);
  const factory = (e, req, hot) => { e.value = 1; hot.accept(); };
  for (let i = 0; i < count; i++) {
    rt.register(String(i), factory);
    rt.require(String(i));
  }
  measure('runtime ' + count, i => rt.applyPatch({
    type: 'update', baseEpoch: i, epoch: i + 1,
    boundaries: [{ file: '0', acceptedTargets: ['0'] }],
    updates: [{ id: '0', factory }],
  }));
  assert.equal(rt.require('0').value, 1);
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
  const ctx = createBundler({ entry, files });
  measure('Hono graph + compile', i => ctx.update(entry, { files: { [entry]: src + 'export const edit = ' + i + ';' } }));
  ctx.dispose();
}
