import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  corpus: { type: 'string', multiple: true },
  rounds: { type: 'string', default: '7' },
  oxlint: { type: 'string' },
  'oxlint-typed': { type: 'boolean' },
  'eslint-dir': { type: 'string' },
  mode: { type: 'string', default: 'both' },
} });
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds > 0);
assert(['syntax', 'typed', 'both'].includes(values.mode));
const worker = fileURLToPath(new URL('./worker.mts', import.meta.url));

function prepare(corpus, cwd) {
  const files = [];
  if (corpus === 'synthetic') {
    for (let i = 0; i < 32; i++) {
      const file = `case-${i}.ts`;
      files.push(file);
      writeFileSync(join(cwd, file), `export function test(x: number) {
  debugger;
  Promise.resolve(x);
  void Promise.resolve(x);
  return x + ${i};
}
`);
    }
  } else {
    const root = resolve(corpus);
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.[cm]?[tj]sx?$/.test(entry.name) || /\.d\.[cm]?ts$/.test(entry.name)) continue;
      const source = join(entry.parentPath, entry.name);
      const name = relative(root, source);
      if (name.split(/[\\/]/).includes('node_modules')) continue;
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      copyFileSync(source, join(cwd, name));
      files.push(name);
    }
  }
  assert(files.length > 0, 'Empty corpus');
  const compilerOptions = { target: 'esnext', module: 'esnext', moduleResolution: 'bundler',
    allowJs: true, jsx: 'preserve', strict: true, types: [], noEmit: true };
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: files.sort() }));
  return files.length;
}

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(p * samples.length) - 1];
  return { median: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99) };
}

function measure(engine, mode, cwd, count, size) {
  const ox = engine === 'oxlint';
  const command = ox ? resolve(values.oxlint) : process.execPath;
  const oxRules = mode === 'typed' ? ['typescript/no-floating-promises', '--type-aware'] : ['no-debugger'];
  const args = ox ? ['-A', 'all', '-D', ...oxRules, '-f', 'json', '.']
    : [worker, engine, mode, String(count), resolve(values['eslint-dir'] ?? '.')];
  const start = performance.now();
  const child = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 128 << 20 });
  const elapsed = performance.now() - start;
  if (child.error) throw child.error;
  assert(child.status === 0 || (ox && child.status === 1), child.stderr || child.signal);
  const result = JSON.parse(child.stdout);
  if (!ox) return { ...result, elapsed };
  assert.equal(result.number_of_files, size);
  assert.equal(result.number_of_rules, 1);
  const positions = result.diagnostics.map(({ code, filename, labels }) => {
    assert.equal(code, mode === 'typed' ? 'typescript(no-floating-promises)' : 'eslint(no-debugger)');
    const { offset } = labels[0].span;
    const lines = readFileSync(resolve(cwd, filename)).subarray(0, offset).toString().split(/\r\n?|\n|\u2028|\u2029/);
    return JSON.stringify([relative(cwd, resolve(cwd, filename)), lines.length, lines.at(-1).length + 1]);
  }).sort();
  return { elapsed, positions };
}

function compare(corpus, mode, cwd, size) {
  const engines = ['pulsec', 'custom', 'reuse'];
  if (mode === 'syntax') engines.push('prevalidated');
  if (values['eslint-dir']) engines.push('eslint');
  if (values.oxlint && (mode === 'syntax' || values['oxlint-typed'])) engines.push('oxlint');
  const profiles = {};
  if(mode==='typed') engines.push('persisted');
  let baseline;
  for (const engine of engines) {
    const { positions, wall, cpu, peakKiB, version } = measure(engine, mode, cwd, rounds, size);
    baseline ??= positions;
    assert.deepEqual(positions, baseline, `${corpus} ${mode} ${engine} diagnostics differ`);
    if (corpus === 'synthetic') {
      const expected = Array.from({ length: size }, (_, i) =>
        JSON.stringify([`case-${i}.ts`, mode === 'syntax' ? 2 : 3, 3])).sort();
      assert.deepEqual(positions, expected);
    }
    profiles[engine] = { version, cold: [], ...(wall && {
      warmMs: summarize(wall), warmCpuMs: summarize(cpu), processPeakKiB: peakKiB,
    }) };
  }
  for (let i = 0; i < rounds; i++) {
    for (let j = 0; j < engines.length; j++) {
      const engine = engines[(i + j) % engines.length];
      const { positions, elapsed } = measure(engine, mode, cwd, 0, size);
      assert.deepEqual(positions, baseline);
      profiles[engine].cold.push(elapsed);
    }
  }
  for (const profile of Object.values(profiles)) {
    profile.coldMs = summarize(profile.cold);
    if (profile===profiles.persisted) { profile.restartMs=profile.coldMs; delete profile.coldMs; }
    delete profile.cold;
  }
  console.log(JSON.stringify({ node: process.version, corpus, mode, files: size, rounds, diagnostics: baseline.length, profiles }));
}

for (const corpus of values.corpus ?? ['synthetic']) {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-lint-'));
  try {
    const size = prepare(corpus, cwd);
    for (const mode of values.mode === 'both' ? ['syntax', 'typed'] : [values.mode]) compare(corpus, mode, cwd, size);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
