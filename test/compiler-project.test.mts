import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as api from '../dist/compiler.mjs';

const src = 'export const x: number = 1;\n';
function dir(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulsec-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const matrix = readFileSync(new URL('../verification/pict/project.tsv', import.meta.url), 'utf8');
for (const row of matrix.trim().split(/\r?\n/).slice(1)) {
  test('project cache ' + row, t => {
    const [kind, ext, map, validation] = row.split('\t');
    const text = ext === 'TS' ? src : 'export const x = 1;\n';
    const input = kind === 'Bytes' ? Buffer.from(text) : text;
    const options = { file: 'input.' + ext.toLowerCase(), sourceMap: map === 'On', details: true };
    const strict = validation === 'Strict';
    const expected = api.compile(input, strict ? { ...options, certification: 'required' } : options);
    const cacheDir = dir(t);
    if (strict) options.validation = 'strict';
    for (let i = 0; i < 2; i++) {
      const result = api.compile(input, { ...options, cacheDir });
      if (!strict) assert.equal(result.details.cache, i ? 'hit' : 'miss');
      delete result.details.cache;
      assert.deepEqual(result, expected);
    }
    if (strict) assert.deepEqual(readdirSync(cacheDir), []);
  });
}

test('cache distinguishes keys, repairs incomplete entries and survives process restart', t => {
  const cacheDir = dir(t);
  const opts = { details: true, cacheDir };
  api.compile(src, opts);
  const hit = spawnSync(process.execPath, ['-e', 'console.log(require("./dist/compiler.cjs").compile(' +
    JSON.stringify(src) + ',' + JSON.stringify(opts) + ').details.cache)'], { encoding: 'utf8' });
  assert.equal(hit.stdout.trim(), 'hit', hit.stderr);
  writeFileSync(join(cacheDir, readdirSync(cacheDir)[0]), 'partial');
  assert.equal(api.compile(src, opts).details.cache, 'miss');
  assert.equal(api.compile(src, opts).details.cache, 'hit');
  assert.equal(api.compile(src.replace('1', '2'), opts).details.cache, 'miss');
  assert.equal(api.compile(src, { ...opts, sourceMap: true }).details.cache, 'miss');
  assert.equal(api.compile(src, { ...opts, file: 'other.ts' }).details.cache, 'miss');
  assert.equal(api.compile(src, { validation: 'unknown' }).code, null);
  assert.equal(api.compile(src, { validation: 'strict', certification: 'none' }).code, null);
});

test('incremental project supports overrides, removals, disk changes and disposal', async t => {
  const cwd = dir(t);
  writeFileSync(join(cwd, 'a.ts'), src);
  writeFileSync(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"sourceMap":true},"include":["*.ts"]}');
  const p = await api.createProject({ cwd, tsconfig: 'tsconfig.json', cacheDir: 'cache' });
  const first = await p.build();
  assert.equal(first.length, 1);
  assert.ok(first[0].sourceMap);
  first[0].code = 'mutated';
  assert.match((await p.build())[0].code, /1/);
  assert.equal(p.stats.reused, 1);
  writeFileSync(join(cwd, 'a.ts'), src.replace('1','2'));
  assert.match((await p.build())[0].code, /2/);
  const bytes = Buffer.from(src.replace('1','3'));
  assert.match((await p.update('a.ts', bytes)).code, /3/);
  bytes.fill(0);
  assert.match((await p.build())[0].code, /3/);
  await p.update('b.ts', src);
  assert.equal((await p.build()).length, 2);
  await p.remove('b.ts');
  await p.remove('a.ts');
  assert.equal((await p.build()).length, 0);
  await p.dispose();
  await p.dispose();
  await assert.rejects(p.build(), /disposed/);
  await assert.rejects(p.update('a.ts', src), /disposed/);
});

test('CLI diagnostics, explanation and strict validation', t => {
  const cwd = dir(t);
  const run = (...args) => spawnSync(process.execPath, [resolve('dist/bin/pulsec.mjs'), ...args], { cwd, encoding: 'utf8' });
  writeFileSync(join(cwd,'a.ts'), src);
  writeFileSync(join(cwd,'tsconfig.json'), '{"files":["a.ts"],"compilerOptions":{"target":"ESNext","paths":{"foo":["./a"]}}}');
  const doctor = run('doctor','--json');
  assert.equal(doctor.status, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.files, 1);
  assert.ok(report.native);
  assert.equal(report.fallbackRate, 0);
  assert.ok(report.unsupportedOptions.includes('paths'));
  assert.ok(report.recommendedConcurrency >= 1);
  const explained = run('--explain','--validation','strict','a.ts');
  assert.equal(explained.status, 0, explained.stderr);
  assert.match(explained.stderr, /native-.*certified/);
  assert.equal(explained.stdout, api.compile(Buffer.from(src), { file:'a.ts' }).code);
  writeFileSync(join(cwd,'b.ts'), 'export function f() {}');
  assert.equal(run('--validation','strict','b.ts').status, 1);
});

test('Vite and Vitest share persistent results across plugin instances', async t => {
  const cacheDir = dir(t);
  const { default: vite } = await import('../packages/vite/dist/index.cjs');
  const { default: vitest } = await import('../packages/vitest/dist/index.cjs');
  const id = join(cacheDir, 'test.ts');
  function run(code, plugin = vite) {
    return plugin({ cacheDir, tsconfig: false }).transform(code, id);
  }
  assert.match(run(src).code, /1/);
  assert.equal(readdirSync(cacheDir).length, 1);
  assert.deepEqual(run(src), run(src, vitest));
  assert.match(run(src.replace('1','2'), vitest).code, /2/);
  assert.equal(readdirSync(cacheDir).length, 2);
});

test('disk cache verifies complete records and leaves failed compilations uncached', t => {
  const cacheDir = dir(t);
  const opts = { cacheDir };
  const plain = api.compile(src, opts);
  const [entry] = readdirSync(cacheDir);
  assert.match(entry, /^[a-f0-9]{64}\.bin$/);
  assert.deepEqual(api.compile(src, opts), plain);
  const file = join(cacheDir, entry);
  const original = readFileSync(file);
  const corrupt = Buffer.from(original);
  corrupt[0] ^= 1;
  writeFileSync(file, corrupt);
  assert.deepEqual(api.compile(src, opts), plain);
  assert.deepEqual(readFileSync(file), original);
  assert.equal(api.compile(src, { ...opts, file: 'a.d.ts' }).code, null);
  assert.deepEqual(readdirSync(cacheDir), [entry]);
  assert.deepEqual(api.compile(src, { ...opts, cacheDir: file }), plain);
});

test('incremental diagnostics invalidate old output and never become hits', async t => {
  const cwd = dir(t);
  const p = await api.createProject({ cwd, compilerOptions: { sourceMap: true } });
  const result = await p.update('a.ts', src);
  assert.equal(result.file, join(cwd, 'a.ts'));
  assert.ok(result.sourceMap.sources[0].endsWith('a.ts'));
  assert.deepEqual(p.stats, { compiled: 1, reused: 0 });
  p.stats.compiled = 9;
  assert.equal(p.stats.compiled, 1);
  assert.equal((await p.update('a.ts', 'const = ;')).code, null);
  assert.equal((await p.build())[0].code, null);
  assert.equal(p.stats.reused, 0);
  await p.update('a.ts', src);
  assert.equal(p.stats.compiled, 1);
  await p.dispose();
});

test('explain reports the fallback route without changing output', () => {
  const result = spawnSync(process.execPath, ['dist/bin/pulsec.mjs', '--explain', '--target', 'es2015', '-'],
    { encoding: 'utf8', input: 'export async function f() { await 1; }\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stderr).fallbackReason, /es2015/);
});

test('strict and disk cache honor inherited and non-enumerable options', t => {
  class Config { get module() { return 'cjs'; } }
  const config = new Config();
  Object.defineProperty(config, 'file', { value: 'mod.ts' });
  const expected = api.compile(src, config);
  config.cacheDir = dir(t);
  assert.deepEqual(api.compile(src, config), expected);
  config.validation = 'strict';
  assert.deepEqual(api.compile(src, config), api.compile(src, { file:'mod.ts', module:'cjs', certification:'required' }));
});

test('doctor without a config checks the installation and explicit missing configs fail', t => {
  const cwd = dir(t);
  const run = (...args) => spawnSync(process.execPath, [resolve('dist/bin/pulsec.mjs'), 'doctor', '--json', ...args], { cwd, encoding:'utf8' });
  const probe = run();
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(JSON.parse(probe.stdout).files, 0);
  assert.equal(run('--tsconfig','absent.json').status, 1);
});

test('cache stores only clean successful results, even if a backend emits with diagnostics', async t => {
  const { cachedCompile } = await import('../dist/compiler-cache.cjs');
  const cacheDir = dir(t);
  for (const result of [
    { code: null, diagnostics: [] },
    { code: 'ok', diagnostics: [{ severity: 'warning' }] },
  ]) {
    const stub = () => result;
    assert.equal(cachedCompile(src, { cacheDir }, stub), result);
    assert.deepEqual(readdirSync(cacheDir), []);
  }
  let calls = 0;
  const stub = () => ({ code: 'ok', diagnostics: [], calls: ++calls });
  assert.equal(cachedCompile(src, { cacheDir }, stub).calls, 1);
  assert.equal(cachedCompile(src, { cacheDir }, stub).calls, 1);
});

test('CommonJS retry preserves inherited options', () => {
  const options = Object.create({ module: 'cjs' });
  options.file = 'a.ts';
  const result = api.compile('import { f } from "./dep";\nexport default f?. /* gap */ ();', options);
  assert.match(result.code!, /require\(["']\.\/dep["']\)/);
  assert.match(result.code!, /exports\.default/);
});

test('batch and project preserve inherited and non-enumerable strict options', async t => {
  const options = Object.create({ module: 'cjs' });
  Object.defineProperty(options, 'validation', { value: 'strict' });
  const check = result => {
    assert.equal(result.code, null);
    assert.ok(result.diagnostics.some(d => d.code === 'CERTIFICATION_REQUIRED'));
  };
  check(api.compile(src, options));
  const project = await api.createProject({ cwd: dir(t), compilerOptions: options });
  t.after(() => project.dispose());
  check(await project.update('input.ts', src));
  t.after(() => api.disposeCompilePool());
  for (const concurrency of [1, 2]) {
    const source = src + ' '.repeat(40000);
    const shared = Object.create(options, { concurrency: { value: concurrency } });
    for (const result of await api.compileBatch([{ source }, { source }], shared)) check(result);
    for (const result of await api.compileBatch([{ source, options }, { source, options }], { concurrency })) check(result);
  }
});

test('batch options are read once, including inherited scheduling', async () => {
  const reads = { concurrency: 0, idleTimeout: 0, scheduling: 0 };
  const options = Object.create({ get scheduling() { reads.scheduling++; return 'history'; } }, {
    concurrency: { enumerable: true, get() { reads.concurrency++; return 1; } },
    idleTimeout: { enumerable: true, get() { reads.idleTimeout++; return 1000; } },
  });
  await api.compileBatch([], options);
  assert.deepEqual(reads, { concurrency: 1, idleTimeout: 1, scheduling: 1 });
  await assert.rejects(api.compileBatch([], Object.create({ scheduling: 'invalid' })), /scheduling/);
});
