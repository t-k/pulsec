import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle } from '../src/index.mjs';

async function evalEsm(code) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-esm-'));
  try {
    const file = path.join(tmpDir, 'out.mjs');
    fs.writeFileSync(file, code, 'utf8');
    return await import(`${pathToFileURL(file).href}?t=${Date.now()}_${Math.random()}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function evalCjs(code) {
  const mod = { exports: {} };
  const fn = new Function('exports', 'module', 'require', code);
  fn(mod.exports, mod, () => { throw new Error('unexpected require'); });
  return mod.exports;
}

test('TS bundling + Scope Hoisting + Tree Shaking removes unused pure exports', async () => {
  const res = bundle({
    entry: 'entry.ts',
    files: {
      'entry.ts': "import { used } from './lib.ts';\nexport const result: number = used(20);\n",
      'lib.ts': [
        'export const UNUSED_CONST: number = 999999;',
        'export function unusedHelper(n: number): number { return n * 100; }',
        'export function used(x: number): number { return x + 22; }',
      ].join('\n'),
    },
  });
  assert.ok(!res.code.includes('999999'));
  assert.ok(!res.code.includes('unusedHelper'));
  const mod = await evalEsm(res.code);
  assert.equal(mod.result, 42);
});

test('Astra Must Fix #2: original source order across mixed re-export & import is preserved', async () => {
  const res = bundle({
    entry: 'entry.js',
    files: {
      'entry.js': "export * from './a.js';\nimport './b.js';\nexport const done = true;\n",
      'a.js': "globalThis.__bndOrder = (globalThis.__bndOrder || []); globalThis.__bndOrder.push('a'); export const a = 1;\n",
      'b.js': "globalThis.__bndOrder = (globalThis.__bndOrder || []); globalThis.__bndOrder.push('b');\n",
    },
  });
  globalThis.__bndOrder = [];
  const mod = await evalEsm(res.code);
  assert.deepEqual(globalThis.__bndOrder, ['a', 'b']);
  assert.equal(mod.done, true);
});

test('Astra Must Fix #3: local parameter does not capture renamed import, shorthand expands, ns.f() keeps this', async () => {
  for (const minify of [false, true]) {
    const res = bundle({
      entry: 'entry.js',
      minify,
      files: {
        'a.js': 'export const x = 100;\nexport function getThis() { return this; }\nexport const tag = "nsTag";\n',
        'entry.js': [
          "import { x as y } from './a.js';",
          "import * as ns from './a.js';",
          'export function f(x) { return [x, y]; }',
          'export function obj() { return { y }; }',
          'export function callNs() { return ns.getThis().tag; }',
        ].join('\n'),
      },
    });
    const mod = await evalEsm(res.code);
    assert.deepEqual(mod.f(7), [7, 100], `minify=${minify}`);
    assert.deepEqual(mod.obj(), { y: 100 }, `minify=${minify}`);
    assert.equal(mod.callNs(), 'nsTag', `minify=${minify}`);
  }
});

test('Astra Must Fix #4: unused re-export keeps side-effecting module, PURE with impure arg is kept, ambiguous export* errors', async () => {
  // 1. Unused re-export from side-effecting module still executes its side effect
  const res1 = bundle({
    entry: 'entry.js',
    files: {
      'entry.js': "export { unused } from './register.js';\nexport const ok = 1;\n",
      'register.js': "globalThis.__regRan = (globalThis.__regRan || 0) + 1;\nexport const unused = 42;\n",
    },
  });
  globalThis.__regRan = 0;
  await evalEsm(res1.code);
  assert.equal(globalThis.__regRan, 1);

  // 2. /*#__PURE__*/ with impure argument keeps side effect; pure arg is eliminated
  const res2 = bundle({
    entry: 'entry.js',
    files: {
      'entry.js': [
        'function make(v) { return v; }',
        'function bump() { globalThis.__pureBump = (globalThis.__pureBump || 0) + 1; return 1; }',
        'const deadPure = /*#__PURE__*/ make(123456);',
        'const liveImpureArg = /*#__PURE__*/ make(bump());',
        'export const val = 9;',
      ].join('\n'),
    },
  });
  assert.ok(!res2.code.includes('123456'));
  globalThis.__pureBump = 0;
  await evalEsm(res2.code);
  assert.equal(globalThis.__pureBump, 1);

  // 3. Ambiguous `export *` diamond throws a link error before DCE
  assert.throws(() => {
    bundle({
      entry: 'entry.js',
      files: {
        'entry.js': "import { x } from './barrel.js';\nexport const out = x;\n",
        'barrel.js': "export * from './left.js';\nexport * from './right.js';\n",
        'left.js': 'export const x = 1;\n',
        'right.js': 'export const x = 2;\n',
      },
    });
  }, /Ambiguous export 'x'/);
});

test('ESM live bindings and top-level name collision renaming', async () => {
  const res = bundle({
    entry: 'entry.js',
    files: {
      'counter.js': 'export let count = 0;\nexport function inc() { count += 1; }\n',
      'other.js': 'export const count = 999;\n',
      'entry.js': "import { count, inc } from './counter.js';\nimport { count as otherCount } from './other.js';\ninc();\ninc();\nexport const result = [count, otherCount];\n",
    },
  });
  const mod = await evalEsm(res.code);
  assert.deepEqual(mod.result, [2, 999]);
});

test('Astra Must Fix #6: CJS interop and shadowed require parameter in ESM', async () => {
  const res = bundle({
    entry: 'entry.js',
    files: {
      'cjs-lib.cjs': 'exports.add = (a, b) => a + b;\n',
      'shadow.js': "export function run(require) { return require('virtual'); }\n",
      'entry.js': "import lib from './cjs-lib.cjs';\nimport { run } from './shadow.js';\nexport const out = [lib.add(20, 22), run((s) => s.toUpperCase())];\n",
    },
  });
  const mod = await evalEsm(res.code);
  assert.deepEqual(mod.out, [42, 'VIRTUAL']);
});

test('formats (cjs, iife with globalName), define, minify, and sourcemap', () => {
  const files = {
    'entry.ts': 'export const env: string = process.env.NODE_ENV;\nexport const calc = (a: number, b: number): number => a + b;\n',
  };
  const cjs = bundle({
    entry: 'entry.ts',
    files,
    format: 'cjs',
    minify: true,
    sourceMap: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const exportsObj = evalCjs(cjs.code);
  assert.equal(exportsObj.env, 'production');
  assert.equal(exportsObj.calc(19, 23), 42);
  assert.ok(cjs.map && JSON.parse(cjs.map).version === 3);

  const iife = bundle({
    entry: 'entry.ts',
    files,
    format: 'iife',
    globalName: 'MyLib',
    define: { 'process.env.NODE_ENV': '"prod"' },
  });
  const lib = new Function(`${iife.code}; return MyLib;`)();
  assert.equal(lib.env, 'prod');
  assert.equal(lib.calc(3, 4), 7);
});

test('Code Splitting: multi-entry shared chunk, dynamic import chunk, and non-ESM rejection', async () => {
  // Non-ESM splitting is rejected explicitly (Astra Must Fix #5)
  assert.throws(() => {
    bundle({
      entry: 'a.js',
      files: { 'a.js': 'export const a = 1;\n' },
      format: 'cjs',
      splitting: true,
    });
  }, /only supported for format 'esm'/);

  // Real execution of split ESM chunks on disk
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-split-'));
  try {
    const res = bundle({
      entries: ['a.js', 'b.js'],
      splitting: true,
      write: true,
      outDir: tmpDir,
      files: {
        'shared.js': 'export const sharedVal = 40;\n',
        'lazy.js': "import { sharedVal } from './shared.js';\nexport const lazyVal = sharedVal + 2;\n",
        'a.js': "import { sharedVal } from './shared.js';\nexport const a = sharedVal;\nexport const loadLazy = () => import('./lazy.js');\n",
        'b.js': "import { sharedVal } from './shared.js';\nexport const b = sharedVal * 2;\n",
      },
    });
    assert.ok(res.chunks.length >= 4); // a.js, b.js, lazy-*.js, shared chunk
    const modA = await import(pathToFileURL(path.join(tmpDir, 'a.js')).href);
    const modB = await import(pathToFileURL(path.join(tmpDir, 'b.js')).href);
    const modLazy = await modA.loadLazy();
    assert.equal(modA.a, 40);
    assert.equal(modB.b, 80);
    assert.equal(modLazy.lazyVal, 42);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra P3 R1: export * exposes named exports, external imports preserved, unresolved internal fails', async () => {
  const res = bundle({
    entry: 'entry.js',
    files: {
      'entry.js': "import { sep } from 'node:path';\nexport * from './lib.js';\nexport const p = sep;\n",
      'lib.js': 'export const a = 10, b = 20;\n',
    },
  });
  const mod = await evalEsm(res.code);
  assert.equal(mod.a, 10);
  assert.equal(mod.b, 20);
  assert.equal(mod.p, path.sep);

  assert.throws(() => {
    bundle({
      entry: 'entry.js',
      files: { 'entry.js': "import { x } from './missing.js';\nexport const out = x;\n" },
    });
  }, /Could not resolve '\.\/missing\.js'/);
});

test('Astra P3 R1: semicolon-less import, default param ref, anonymous default fn hoisting, CJS live getter', async () => {
  const res = bundle({
    entry: 'entry.js',
    files: {
      'dep.js': 'export const base = 40;\n',
      'fn.js': 'export default function(n) { return n + 2; }\n',
      'entry.js': [
        "import { base } from './dep.js'",
        "import addTwo from './fn.js'",
        'export function f(v = base) { return addTwo(v); }',
        'export let counter = 0;',
        'export function inc() { counter++; }',
      ].join('\n'),
    },
  });
  const mod = await evalEsm(res.code);
  assert.equal(mod.f(), 42);

  // CJS live getter test
  const cjsRes = bundle({
    entry: 'entry.js',
    format: 'cjs',
    files: {
      'entry.js': 'export let n = 1;\nexport function bump() { n += 10; }\n',
    },
  });
  const cjsMod = evalCjs(cjsRes.code);
  assert.equal(cjsMod.n, 1);
  cjsMod.bump();
  assert.equal(cjsMod.n, 11);
});

test('Astra P3 R1: duplicate entry basenames get unique output fileNames and sideEffects:false entry keeps own side effects', async () => {
  const res = bundle({
    entries: ['a/index.js', 'b/index.js'],
    splitting: true,
    files: {
      'package.json': JSON.stringify({ sideEffects: false }),
      'a/index.js': 'globalThis.__aRan = true; export const a = 1;\n',
      'b/index.js': 'export const b = 2;\n',
    },
  });
  const names = res.chunks.map(c => c.fileName);
  assert.equal(new Set(names).size, names.length);
  globalThis.__aRan = false;
  await evalEsm(res.chunks.find(c => c.entryPoint === 'a/index.js').code);
  assert.equal(globalThis.__aRan, true);
});
