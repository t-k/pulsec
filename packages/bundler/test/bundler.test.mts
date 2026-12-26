import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle } from '../dist/index.mjs';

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

test('Real-world bundler regressions: destructuring rename, for-of contextual keyword, =>\\nclass extends, computed method params, inner fn shadow, class field key', async () => {
  const res = bundle({
    entry: 'entry.js',
    format: 'esm',
    files: {
      'a.js': [
        'const { isArray } = Array;',
        'export const of = 10;',
        'export const fiber = 20;',
        'export function check(x) { return isArray(x); }',
        'export function sumIter(xs) { let s = 0; for (const x of xs) s += x; return s + of; }',
      ].join('\n') + '\n',
      'b.js': [
        'const { isArray } = Array;',
        'export const of = 100;',
        'export const fiber = 200;',
        'export const match = 7;',
        'export class Matcher { match = match; get size() { return this.match; } }',
        'const sym = Symbol("k");',
        'export const obj = { [sym](a, fiber) { return a + fiber; } };',
        'export const symKey = sym;',
        'export class Base {}',
        'export const makeSub = () =>\n  class extends Base { v = 9; };',
        'export const Class = (function() { function Class(x) { this.x = x; } Class.tag = "ok"; return Class; })();',
        'export function checkB(x) { return isArray(x); }',
      ].join('\n') + '\n',
      'entry.js': [
        'import { check, sumIter } from "./a.js";',
        'import { Matcher, obj, symKey, makeSub, Class, checkB } from "./b.js";',
        'const Sub = makeSub();',
        'export const out = {',
        '  arr: check([1]) && checkB([2]),',
        '  sum: sumIter([1, 2, 3]),',
        '  size: new Matcher().size,',
        '  meth: obj[symKey](3, 4),',
        '  sub: new Sub().v,',
        '  cls: [Class.tag, new Class(5).x],',
        '};',
      ].join('\n') + '\n',
    },
  });
  const mod = await evalEsm(res.code);
  assert.deepEqual(mod.out, {
    arr: true,
    sum: 16,
    size: 7,
    meth: 7,
    sub: 9,
    cls: ['ok', 5],
  });
});

test('Sol R1 bundler regressions: multiline class field init, method destructuring param, computed method TS assertion', async () => {
  for (const minify of [false, true]) {
    const res = bundle({
      entry: 'entry.ts',
      format: 'esm',
      minify,
      files: {
        'dep.ts': 'export const y = 40; export const dep = 99;\n',
        'entry.ts': [
          'import { y as x, dep } from "./dep.ts";',
          'const key = "m";',
          'class C {',
          '  value =',
          '    dep;',
          '  m({ x }: { x: number }): number { return x; }',
          '  [key as "m"](): number { return 2; }',
          '}',
          'const c = new C();',
          'export const out = [c.value, c.m({ x: 7 }), c.m(), x];',
        ].join('\n') + '\n',
      },
    });
    const mod = await evalEsm(res.code);
    assert.deepEqual(mod.out, [99, 2, 2, 40], `minify=${minify}`);
  }
});

test('Sol R2 bundler regressions: computed destructuring param key, param TDZ, and named function/class expression scope', async () => {
  for (const minify of [false, true]) {
    const res = bundle({
      entry: 'entry.js',
      format: 'esm',
      minify,
      files: {
        'dep.js': 'export const k = "a"; export const later = 99; export const x = 77;\n',
        'entry.js': [
          'import { k, later, x } from "./dep.js";',
          'const obj = {',
          '  m({ [k]: v }) { return v; },',
          '  tdz(a = later, later = 4) { return a + later; },',
          '};',
          'function fn({ [k]: v }) { return v; }',
          'function fnTdz(a = later, later = 4) { return a + later; }',
          'const fExpr = function x() { return typeof x; };',
          'const CExpr = class x { static self() { return x === CExpr; } };',
          'let mTdzErr = false;',
          'try { obj.tdz(); } catch (e) { mTdzErr = e instanceof ReferenceError; }',
          'let fTdzErr = false;',
          'try { fnTdz(); } catch (e) { fTdzErr = e instanceof ReferenceError; }',
          'export const out = {',
          '  m: obj.m({ a: 11 }),',
          '  fn: fn({ a: 22 }),',
          '  mTdzErr,',
          '  fTdzErr,',
          '  fExpr: fExpr(),',
          '  cExpr: CExpr.self(),',
          '  outerX: x,',
          '};',
        ].join('\n') + '\n',
      },
    });
    const mod = await evalEsm(res.code);
    assert.deepEqual(mod.out, {
      m: 11,
      fn: 22,
      mTdzErr: true,
      fTdzErr: true,
      fExpr: 'function',
      cExpr: true,
      outerX: 77,
    }, `minify=${minify}`);
  }
});

test('Sol R4 bundler regressions: shorthand property in method/fn default param, ASI return followed by local function decl', async () => {
  for (const minify of [false, true]) {
    const res = bundle({
      entry: 'entry.js',
      format: 'esm',
      minify,
      files: {
        'dep.js': 'export const actual = 55; export function dep() { return 2; }\n',
        'entry.js': [
          'import { actual as dep, dep as depFn } from "./dep.js";',
          'const obj = {',
          '  m(v = { dep }) { return v; },',
          '};',
          'function fn(v = { dep }) { return v; }',
          'function afterReturn() {',
          '  if (false) return',
          '  function depFn() { return 1; }',
          '  return depFn();',
          '}',
          'export const out = {',
          '  mKeys: Object.keys(obj.m()),',
          '  mVal: obj.m().dep,',
          '  fnKeys: Object.keys(fn()),',
          '  fnVal: fn().dep,',
          '  afterReturn: afterReturn(),',
          '  outerDepFn: depFn(),',
          '};',
        ].join('\n') + '\n',
      },
    });
    const mod = await evalEsm(res.code);
    assert.deepEqual(mod.out, {
      mKeys: ['dep'],
      mVal: 55,
      fnKeys: ['dep'],
      fnVal: 55,
      afterReturn: 1,
      outerDepFn: 2,
    }, `minify=${minify}`);
  }
});

test('Bundle size optimizations: pure async arrow, Symbol/PURE IIFE, and direct non-escaping namespace tree shaking', async () => {
  const res = bundle({
    entry: '/app/entry.js',
    format: 'esm',
    treeshake: true,
    minify: true,
    files: {
      '/app/lib.js': [
        'export const USED_SYM = /*#__PURE__*/ Symbol("used");',
        'export const UNUSED_SYM = /*#__PURE__*/ Symbol("unused_marker_xyz");',
        'export const unusedAsync = async (x) => "unused_async_marker_" + x;',
        'export const unusedPureIife = /*#__PURE__*/ (() => ({ tag: "unused_iife_marker" }))();',
        'export const add = (a, b) => a + b;',
        'export function unusedHelper() { return "unused_ns_export_marker"; }',
      ].join('\n') + '\n',
      '/app/entry.js': [
        'import * as Lib from "./lib.js";',
        'export const result = Lib.add(20, 22);',
        'export const symType = typeof Lib.USED_SYM;',
      ].join('\n') + '\n',
    },
  });
  assert.doesNotMatch(res.code, /unused_marker_xyz/);
  assert.doesNotMatch(res.code, /unused_async_marker_/);
  assert.doesNotMatch(res.code, /unused_iife_marker/);
  assert.doesNotMatch(res.code, /unused_ns_export_marker/);
  assert.doesNotMatch(res.code, /__esmNS/);
  const mod = await evalEsm(res.code);
  assert.equal(mod.result, 42);
  assert.equal(mod.symType, 'symbol');
});


test('P1#3 tree-shaking preserves PURE arg compound-assign/spread, BigInt division RangeError, and shadowed undefined valueOf()', async () => {
  // 1. /*#__PURE__*/ f(n += 1) must preserve argument side effect
  const r1 = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'let n = 0;',
        'function f(v) { return v; }',
        'const dead = /*#__PURE__*/ f(n += 1);',
        'export { n };',
      ].join('\n') + '\n',
    },
  });
  const m1 = await evalEsm(r1.code);
  assert.equal(m1.n, 1, `PURE arg compound assignment must not be dropped:\n${r1.code}`);

  // 2. const dead = 1n / 0n must preserve RangeError
  const r2 = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': 'const dead = 1n / 0n;\nexport const ok = true;\n',
    },
  });
  await assert.rejects(() => evalEsm(r2.code), RangeError, `1n / 0n RangeError must not be dropped:\n${r2.code}`);

  // 3. Shadowed local `undefined` with `const dead = +undefined` must preserve valueOf() side effect
  const r3 = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'let called = 0;',
        'const undefined = { valueOf() { called += 1; return 1; } };',
        'const dead = +undefined;',
        'export { called };',
      ].join('\n') + '\n',
    },
  });
  const m3 = await evalEsm(r3.code);
  assert.equal(m3.called, 1, `shadowed +undefined valueOf() must not be dropped:\n${r3.code}`);

  // 4. /*#__PURE__*/ f(...iter) must preserve iterator side effect
  const r4 = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'let ran = 0;',
        'const iter = { *[Symbol.iterator]() { ran += 1; yield 1; } };',
        'function f(x) { return x; }',
        'const dead = /*#__PURE__*/ f(...iter);',
        'export { ran };',
      ].join('\n') + '\n',
    },
  });
  const m4 = await evalEsm(r4.code);
  assert.equal(m4.ran, 1, `PURE spread arg iterator must not be dropped:\n${r4.code}`);

  // 5. Truly pure `1n`, `void 0`, and `/*#__PURE__*/ f(1, "x", [true, null])` are still eliminated
  const r5 = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'function f(a, b, c) { return "dead_pure_marker"; }',
        'const deadBig = 123456789n;',
        'const deadVoid = void 0;',
        'const deadCall = /*#__PURE__*/ f(1, "dead_arg_marker", [true, null]);',
        'export const live = 7;',
      ].join('\n') + '\n',
    },
  });
  assert.doesNotMatch(r5.code, /123456789n/);
  assert.doesNotMatch(r5.code, /dead_arg_marker/);
  assert.equal((await evalEsm(r5.code)).live, 7);
});


test('Terra R1: PURE member callee getter side effects inside arrays/objects are preserved', async () => {
  const res = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'let getterCalls = 0;',
        'const obj = { get method() { getterCalls += 1; return () => 1; } };',
        'const unused = [/*#__PURE__*/ obj.method()];',
        'export { getterCalls };',
      ].join('\n') + '\n',
    },
  });
  const mod = await evalEsm(res.code);
  assert.equal(mod.getterCalls, 1, `PURE obj.method() getter must not be dropped:\n${res.code}`);
});


test('Sol R1 #2: tree-shaking preserves RegExp coercion in void 0 + /probe/', async () => {
  const res = bundle({
    entry: '/app/entry.js',
    files: {
      '/app/entry.js': [
        'let hits = 0;',
        'const orig = RegExp.prototype.valueOf;',
        'RegExp.prototype.valueOf = function () { hits += 1; return 1; };',
        'const unused = void 0 + /probe/;',
        'RegExp.prototype.valueOf = orig;',
        'export { hits };',
      ].join('\n') + '\n',
    },
  });
  const mod = await evalEsm(res.code);
  assert.equal(mod.hits, 1, `void 0 + /probe/ coercion must not be dropped:\n${res.code}`);
});


test('Sol R2 #2: tree-shaking preserves TypeError in void (1()) and void ("x"())', async () => {
  for (const expr of ['void (1())', 'void ("x"())']) {
    const res = bundle({
      entry: '/app/entry.js',
      files: { '/app/entry.js': `const unused = ${expr};\nexport const live = 7;\n` },
    });
    await assert.rejects(() => evalEsm(res.code), TypeError, `${expr} TypeError must not be dropped:\n${res.code}`);
  }
});

test('minification keeps local names consistent across repeated bodies with different captures', async () => {
  const values = Array.from({ length: 80 }, (_, i) => i);
  const source = [
    ...values.map(i => `const value${i} = ${i};`),
    `export const functions = [${values.map(i => `function(input){return input * 3 + value${i}}`).join(',')}];`,
  ].join('\n');
  const { code } = bundle({ entry: 'entry.js', files: { 'entry.js': source }, format: 'esm', minify: true });
  const { functions } = await evalEsm(code);
  assert.deepEqual(functions.map(fn => fn(7)), values.map(i => 21 + i));
  const bodies = code.match(/return [\w$]+\*3\+/g) ?? [];
  assert.equal(bodies.length, values.length);
  assert.equal(new Set(bodies).size, 1);
});
