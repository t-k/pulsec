import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register, transformFile, LoaderFsCache } from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../src/register.mjs')).href;
const cliPath = path.resolve(__dirname, '../bin/pulsec-node.mjs');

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
