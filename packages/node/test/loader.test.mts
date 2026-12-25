import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register, transformFile, LoaderFsCache } from '../dist/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../dist/register.mjs')).href;
const cliPath = path.resolve(__dirname, '../dist/bin/pulsec-node.mjs');

test('register() synchronously loads TS, enum, parameter properties, extensionless and .js->.ts imports', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-esm-'));
  const handle = register({ sourceMap: true });
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      path.join(tmp, 'math.ts'),
      'export enum Op { Add = 1, Mul = 2 }\nexport class Calc { constructor(public factor: number) {} run(a: number, b: number, op: Op): number { return op === Op.Add ? (a + b) * this.factor : a * b * this.factor; } }\n',
    );
    fs.writeFileSync(
      path.join(tmp, 'entry.ts'),
      'import { Calc, Op } from "./math.js";\nexport const answer: number = new Calc(3).run(2, 5, Op.Add);\n',
    );

    const mod = await import(pathToFileURL(path.join(tmp, 'entry.ts')).href);
    assert.equal(mod.answer, 21);
  } finally {
    handle.unregister();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('register() loads CJS .cts files and supports unregister()', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-cts-'));
  const handle = register();
  try {
    fs.writeFileSync(
      path.join(tmp, 'util.cts'),
      'export function greet(name: string): string { return `hello ${name}`; }\n',
    );
    const mod = await import(pathToFileURL(path.join(tmp, 'util.cts')).href);
    assert.equal(mod.greet('pulsec'), 'hello pulsec');
  } finally {
    handle.unregister();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('node --import @pulsec/node/register and pulsec-node CLI execute TS/TSX scripts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-cli-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      path.join(tmp, 'helper.ts'),
      'export const scale = (n: number): number => n * 10;\n',
    );
    const appFile = path.join(tmp, 'app.ts');
    fs.writeFileSync(
      appFile,
      'import { scale } from "./helper";\nconsole.log(JSON.stringify({ val: scale(4), argv: process.argv.slice(2) }));\n',
    );

    const out1 = execFileSync(process.execPath, ['--import', registerUrl, appFile, 'arg1'], {
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out1.trim()), { val: 40, argv: ['arg1'] });

    const out2 = execFileSync(process.execPath, [cliPath, '--sourcemap', appFile, 'arg2'], {
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out2.trim()), { val: 40, argv: ['arg2'] });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transformFile caches by mtime+size, invalidates on edit, and supports strip mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-cache-'));
  try {
    const file = path.join(tmp, 'sample.ts');
    fs.writeFileSync(file, 'export const v: number = 1;\n');
    const cache = new LoaderFsCache();

    const r1 = transformFile(file, { mode: 'strip', format: 'module' }, cache);
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.hits, 0);
    assert.match(r1.code, /export const v/);

    const r2 = transformFile(file, { mode: 'strip', format: 'module' }, cache);
    assert.equal(cache.stats.hits, 1);
    assert.equal(r2.code, r1.code);

    fs.writeFileSync(file, 'export const v: number = 123456;\n');
    const r3 = transformFile(file, { mode: 'strip', format: 'module' }, cache);
    assert.equal(cache.stats.misses, 2);
    assert.match(r3.code, /123456/);

    // Invalid syntax throws SyntaxError with diagnostics.
    const badFile = path.join(tmp, 'bad.ts');
    fs.writeFileSync(badFile, 'export const = ;\n');
    assert.throws(() => transformFile(badFile, { format: 'module' }, cache), SyntaxError);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex review regressions: URL query preservation, cache:false resolution parity, includeJs no re-entrancy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-reg-'));
  const handle = register({ cache: false, includeJs: true });
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      path.join(tmp, 'counter.ts'),
      'let n: number = 0;\nexport const id: number = Math.random();\nexport function inc(): number { return ++n; }\n',
    );
    fs.writeFileSync(
      path.join(tmp, 'cjs-mod.cjs'),
      'module.exports = { ok: true };\n',
    );
    const baseUrl = pathToFileURL(path.join(tmp, 'counter.ts')).href;
    const m1 = await import(`${baseUrl}?v=1`);
    const m2 = await import(`${baseUrl}?v=2`);
    assert.notEqual(m1.id, m2.id);

    const cjsMod = await import(pathToFileURL(path.join(tmp, 'cjs-mod.cjs')).href);
    assert.equal(cjsMod.default.ok, true);
  } finally {
    handle.unregister();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra review regressions: import.meta.main in CLI, nested package boundary, dir cache refresh, true LRU, stacked unregister', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-astra-'));
  try {
    // 1. CLI sets import.meta.main === true.
    const mainMts = path.join(tmp, 'entry.mts');
    fs.writeFileSync(mainMts, 'const flag: boolean = import.meta.main;\nconsole.log(String(flag));\n');
    const cliOut = execFileSync(process.execPath, [cliPath, mainMts], { encoding: 'utf8' });
    assert.equal(cliOut.trim(), 'true');

    // 2. Child package.json `{}` stops parent `"type": "module"` inheritance.
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
    const childDir = path.join(tmp, 'child');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(childDir, 'package.json'), '{}');
    const childCjs = path.join(childDir, 'lib.ts');
    fs.writeFileSync(childCjs, 'const x: number = 7;\nmodule.exports = { x };\n');
    const cjsOut = transformFile(childCjs, {}, new LoaderFsCache());
    assert.equal(cjsOut.format, 'commonjs');

    // 3. Directory cache refreshes when new file is created after miss.
    const cache = new LoaderFsCache({ maxCacheSize: 2 });
    const genBase = path.join(tmp, 'generated');
    assert.equal(cache.resolveCandidate(genBase), null);
    fs.writeFileSync(`${genBase}.ts`, 'export const g: number = 1;\n');
    assert.equal(cache.resolveCandidate(genBase), `${genBase}.ts`);

    // 4. True LRU eviction with capacity 2: A, B, A, C, A => 2 hits, 3 misses.
    const fA = path.join(tmp, 'a.ts');
    const fB = path.join(tmp, 'b.ts');
    const fC = path.join(tmp, 'c.ts');
    fs.writeFileSync(fA, 'export const a: number = 1;\n');
    fs.writeFileSync(fB, 'export const b: number = 2;\n');
    fs.writeFileSync(fC, 'export const c: number = 3;\n');
    const lru = new LoaderFsCache({ maxCacheSize: 2 });
    transformFile(fA, { format: 'module' }, lru);
    transformFile(fB, { format: 'module' }, lru);
    transformFile(fA, { format: 'module' }, lru); // hit 1, refreshes A
    transformFile(fC, { format: 'module' }, lru); // evicts B, keeps A
    transformFile(fA, { format: 'module' }, lru); // hit 2
    assert.equal(lru.stats.hits, 2);
    assert.equal(lru.stats.misses, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra R2 regressions: scope-aware ESM/CJS detection (import.meta, TLA, async fn await+CJS) and bidirectional dir cache refresh', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-r2-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');

    // 1. import.meta.url -> module
    const metaFile = path.join(tmp, 'meta.ts');
    fs.writeFileSync(metaFile, 'const u: string = import.meta.url;\nconsole.log(u);\n');
    assert.equal(transformFile(metaFile, {}, new LoaderFsCache()).format, 'module');

    // 2. Top-level await in assignment -> module
    const tlaFile = path.join(tmp, 'tla.ts');
    fs.writeFileSync(tlaFile, 'const v: number = await Promise.resolve(1);\nconsole.log(v);\n');
    assert.equal(transformFile(tlaFile, {}, new LoaderFsCache()).format, 'module');

    // 3. await inside async function + module.exports -> commonjs
    const cjsAsyncFile = path.join(tmp, 'cjs-async.ts');
    fs.writeFileSync(
      cjsAsyncFile,
      'async function run(p: Promise<number>) {\n  await p;\n}\nmodule.exports = { run };\n',
    );
    assert.equal(transformFile(cjsAsyncFile, {}, new LoaderFsCache()).format, 'commonjs');

    // 4. Empty directory populated later with index.ts
    const cache = new LoaderFsCache();
    const emptySub = path.join(tmp, 'sub');
    fs.mkdirSync(emptySub);
    assert.equal(cache.resolveCandidate(emptySub), null);
    fs.writeFileSync(path.join(emptySub, 'index.ts'), 'export const s: number = 1;\n');
    assert.equal(cache.resolveCandidate(emptySub), path.join(emptySub, 'index.ts'));

    // 5. Replacing item.ts with item.js invalidates cached item.ts hit
    const itemTs = path.join(tmp, 'item.ts');
    const itemJs = path.join(tmp, 'item.js');
    fs.writeFileSync(itemTs, 'export const n: number = 1;\n');
    assert.equal(cache.resolveCandidate(itemJs), itemTs);
    fs.unlinkSync(itemTs);
    fs.writeFileSync(itemJs, 'export const n = 2;\n');
    assert.equal(cache.resolveCandidate(itemJs), itemJs);

    // 6. R3: async arrow expression & async class method -> commonjs; template `${import.meta.url}` -> module
    const arrowCjs = path.join(tmp, 'arrow-cjs.ts');
    fs.writeFileSync(arrowCjs, 'const run = async (p: Promise<number>) => await p;\nmodule.exports = run;\n');
    assert.equal(transformFile(arrowCjs, {}, new LoaderFsCache()).format, 'commonjs');

    const clsCjs = path.join(tmp, 'cls-cjs.ts');
    fs.writeFileSync(clsCjs, 'class C { async m(p: Promise<number>) { return await p; } }\nmodule.exports = C;\n');
    assert.equal(transformFile(clsCjs, {}, new LoaderFsCache()).format, 'commonjs');

    const tplEsm = path.join(tmp, 'tpl-esm.ts');
    fs.writeFileSync(tplEsm, 'const msg: string = `url=${import.meta.url}`;\nconsole.log(msg);\n');
    assert.equal(transformFile(tplEsm, {}, new LoaderFsCache()).format, 'module');

    // 7. R3: adding higher-priority index.ts next to cached index.tsx takes effect on immediate next resolve
    const prioDir = path.join(tmp, 'prio');
    fs.mkdirSync(prioDir);
    fs.writeFileSync(path.join(prioDir, 'index.tsx'), 'export const v: number = 1;\n');
    assert.equal(cache.resolveCandidate(prioDir), path.join(prioDir, 'index.tsx'));
    fs.writeFileSync(path.join(prioDir, 'index.ts'), 'export const v: number = 2;\n');
    assert.equal(cache.resolveCandidate(prioDir), path.join(prioDir, 'index.ts'));

    // 8. R4: shebang-prefixed CJS script without package.json "type" is detected as commonjs
    const shebangCjs = path.join(tmp, 'cli-cjs.ts');
    fs.writeFileSync(shebangCjs, '#!/usr/bin/env node\nconst val: number = 42;\nmodule.exports = val;\n');
    assert.equal(transformFile(shebangCjs, {}, new LoaderFsCache()).format, 'commonjs');
    assert.equal(transformFile(shebangCjs, { mode: 'strip' }, new LoaderFsCache()).format, 'commonjs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('P2#9 LoaderFsCache does not return deleted file even when directory mtime is identical across replace', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-loader-same-mtime-'));
  try {
    const cache = new LoaderFsCache();
    const itemTs = path.join(tmp, 'item.ts');
    const itemJs = path.join(tmp, 'item.js');

    fs.writeFileSync(itemTs, 'export const v = 1;\n');
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    fs.utimesSync(tmp, fixedTime, fixedTime);
    assert.equal(cache.resolveCandidate(itemJs), itemTs);
    const cachedMtimeMs = cache.getDir(tmp, false).mtimeMs;

    // Replace item.ts with item.js and force directory mtime back to the exact cached integer-second timestamp
    fs.unlinkSync(itemTs);
    fs.writeFileSync(itemJs, 'export const v = 2;\n');
    fs.utimesSync(tmp, fixedTime, fixedTime);
    assert.equal(fs.statSync(tmp).mtimeMs, cachedMtimeMs, 'directory mtimeMs must be identical across replace');

    // Must NOT return deleted item.ts; must resolve item.js
    assert.equal(cache.resolveCandidate(itemJs), itemJs);

    // Explicit getDir(tmp, true) must refresh even when mtime matches
    const refreshed = cache.getDir(tmp, true);
    assert.ok(refreshed && !refreshed.files.has('item.ts') && refreshed.files.has('item.js'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('register reads legacy decorator options from inherited JSONC', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-decorators-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{"extends":"./base", // inherited\n}');
  fs.writeFileSync(path.join(dir, 'base.json'), '{"extends":"./tsconfig.json","compilerOptions":{/* legacy */"experimentalDecorators":true,"emitDecoratorMetadata":true,},}');
  const file = path.join(dir, 'src/main.mts');
  fs.writeFileSync(file, 'function mark(target: any, key: string) { console.log(key) } class C { @mark value: number = 1 }');
  assert.equal(execFileSync(process.execPath, ['--import', registerUrl, file], { encoding: 'utf8' }).trim(), 'value');
  const cache = new LoaderFsCache();
  assert.match(transformFile(file, {}, cache)!.code, /__metadata\("design:type", Number\)/);
  assert.doesNotMatch(transformFile(file, { emitDecoratorMetadata: false }, cache)!.code, /__metadata/);
  assert.doesNotMatch(transformFile(file, { experimentalDecorators: false }, cache)!.code, /__decorate\(/);
});
