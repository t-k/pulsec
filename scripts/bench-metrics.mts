import assert from 'node:assert/strict';
import { firstProcessEnvironment } from './bench-compiler.mts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

// Keep the upper median used by existing reports. Tails use nearest ranks.
export function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    p99: sorted[Math.ceil(sorted.length * 0.99) - 1],
  };
}

export async function measureInterleaved(engines, rounds) {
  const names = Object.keys(engines);
  const samples = Object.fromEntries(names.map(name => [name, { wall: [], cpu: [] }]));
  for (const name of names) await engines[name]();
  for (let r = 0; r < rounds; r++) {
    for (let k = 0; k < names.length; k++) {
      const name = names[(r + k) % names.length];
      const sample = samples[name];
      const cpu = process.cpuUsage();
      const start = performance.now();
      await engines[name]();
      const elapsed = performance.now() - start;
      const { user, system } = process.cpuUsage(cpu);
      sample.wall.push(elapsed);
      sample.cpu.push((user + system) / 1000);
      // Process lifetime high-water mark. Shared by all in-process engines.
      sample.peak = process.resourceUsage().maxRSS;
    }
  }
  const timings = {};
  const profiles = {};
  for (const [name, { wall, cpu, peak }] of Object.entries(samples)) {
    const wallMs = summarize(wall);
    timings[name] = wallMs.median;
    profiles[name] = { samples: wall.length, wallMs, processCpuMs: summarize(cpu), processPeakRssKiB: peak };
  }
  return { timings, profiles };
}

const cli = fileURLToPath(new URL('../dist/bin/pulsec.mjs', import.meta.url));
export function coldCompile(file, input, expected, rounds) {
  const times = [];
  const env = firstProcessEnvironment(process.env);
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    const child = spawnSync(process.execPath, [cli, '--file', file, '-'], {
      input, env, maxBuffer: Buffer.byteLength(expected) + 1024 * 1024,
    });
    times.push(performance.now() - start);
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr.toString());
    assert.ok(child.stdout.toString() === expected, `Cold compile output mismatch for ${file}`);
  }
  return summarize(times);
}

// Preflight outside the timed loop. Sizes are sums of individually compressed
// files, over the same inputs for every engine. Syntax checks do not run code.
export function inspectMinifiers(items, minifiers, validModule) {
  const names = Object.keys(minifiers);
  const accepted = Object.fromEntries(names.map(name => [name, 0]));
  const sizes = Object.fromEntries(names.map(name => [name, { raw: 0, gzip: 0, brotli: 0 }]));
  const common = [];
  const rejected = [];
  for (const item of items) {
    const outputs = {};
    for (const name of names) {
      try {
        const code = minifiers[name](item);
        if (typeof code !== 'string' || !validModule(code)) throw new Error('Invalid JavaScript module');
        outputs[name] = code;
        accepted[name]++;
      } catch (err) {
        rejected.push({ file: item.file, engine: name, reason: err.message });
      }
    }
    if (outputs.pulsecBuf !== undefined && outputs.pulsecStr !== undefined && outputs.pulsecBuf !== outputs.pulsecStr) {
      rejected.push({ file: item.file, engine: 'pulsec', reason: 'Buffer and string output mismatch' });
      continue;
    }
    if (Object.keys(outputs).length !== names.length) continue;
    common.push(item);
    for (const name of names) {
      const code = outputs[name];
      sizes[name].raw += Buffer.byteLength(code);
      sizes[name].gzip += gzipSync(code).length;
      sizes[name].brotli += brotliCompressSync(code).length;
    }
  }
  return { common, accepted, rejected, sizes };
}
