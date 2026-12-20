import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeModule,
  analyzeModuleSymbolUsage,
} from '../dist/index.mjs';

test('Track C-1 AST: TypeScript type operators and non-coerced composite literals stay pure', () => {
  const pureCases = [
    'type A = { a?: number };\nexport const v = { b: 1 } as A & { b: 1 };\n',
    'export const v = { b: 1 } satisfies Record<string, number> & { b: number };\n',
    'export const arr = [1 + 2, { a: 1 }, { b: 2 * 3 }];\n',
    'export const pair = [1 << 2, { nested: [3 - 1] }] as const;\n',
    'export class Service { static helper() { return sideEffect(); } instance() { return 1; } }\n',
    'class Internal { static create() { return new Internal(); } }\nexport { Internal };\n',
  ];
  for (const src of pureCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.equal(res.sideEffectStatus, 'pure', `Expected pure for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, true);
  }
});

test('Track C-1 AST: conversion hooks with Unicode/string escapes and local variable propagation are never pure', () => {
  const B = '\\';
  const nonPureCases = [
    `const o = { ${B}u0076alueOf() { globalThis.__hit = 1; return 2; } };\nexport const n = +o;\n`,
    `const o = { "value${B}u004ff"() { return 2; } };\nexport const n = o + 1;\n`,
    `const o = { "to${B}x53tring"() { return "x"; } };\nexport const s = \`\${o}\`;\n`,
    'const plain = { a: 1 };\nexport const coerced = +plain;\n',
    'const a = { x: 1 }, b = a * 2;\nexport { b };\n',
    'const fn = () => 1;\nexport const coercedFn = +fn;\n',
    'class Box {}\nexport const coercedCls = `${Box}`;\n',
  ];
  for (const src of nonPureCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.notEqual(res.sideEffectStatus, 'pure', `Expected non-pure for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, false);
  }
});

test('Track C-1 Scope: lexical, arrow, destructuring, and hoisted var/function shadowing of CJS bindings', () => {
  const B = '\\';

  // Shadowed `require`, `module`, `exports` must NOT emit CJS dependencies or CJS exports
  const shadowedCases = [
    'export function load(require: (id: string) => unknown) { return require("./not-cjs"); }\n',
    'export const fn = (require: any) => require("./not-cjs");\n',
    'export const fn = require => require("./not-cjs");\n',
    `export const fn = (${B}u0072equire: any) => require("./not-cjs");\n`,
    'export function unpack({ a: [require] }: any) { return require("./not-cjs"); }\n',
    'export function tryLoad() { try { work(); } catch (require: any) { return require("./not-cjs"); } }\n',
    'export function hoistedVar() { const x = require("./not-cjs"); var require = (s: string) => s; return x; }\n',
    'export function hoistedFn() { if (true) { require("./not-cjs"); } function require(_s: string) {} }\n',
    'export function localModule(module: any, exports: any) { module.exports = 1; exports.foo = 2; }\n',
    '{ const require = (s: string) => s; require("./block-local"); }\nexport const ok = 1;\n',
  ];
  for (const src of shadowedCases) {
    const res = analyzeModule(src, { file: 'mod.ts' });
    assert.deepEqual(res.requires, [], `Expected 0 CJS requires for:\n${src}`);
    assert.deepEqual(res.cjsExports, [], `Expected 0 CJS exports for:\n${src}`);
    assert.notEqual(res.moduleFormat, 'cjs', `Expected non-cjs format for:\n${src}`);
    assert.notEqual(res.moduleFormat, 'mixed', `Expected non-mixed format for:\n${src}`);
  }

  // Real CJS after an expired block or concise arrow scope MUST still be recorded
  {
    const src = [
      'const fake = require => require("./shadowed");',
      '{ const require = (id: string) => id; require("./block-shadowed"); }',
      'const real = require("./real-dep");',
      'module.exports.answer = real;',
    ].join('\n');
    const res = analyzeModule(src, { file: 'mixed.js' });
    assert.deepEqual(res.requires.map((r) => r.specifier), ['./real-dep']);
    assert.deepEqual(res.cjsExports.map((e) => e.name), ['answer']);
    assert.equal(res.moduleFormat, 'cjs');
  }

  // Ambient TypeScript `declare const require` and `import type { require }` must NOT shadow runtime CJS
  {
    const src = [
      'declare const require: (id: string) => any;',
      'import type { require as reqType } from "./types";',
      'export const loaded = require("./actual-runtime-dep");',
    ].join('\n');
    const res = analyzeModule(src, { file: 'ambient.ts' });
    assert.deepEqual(res.requires.map((r) => r.specifier), ['./actual-runtime-dep']);
    assert.equal(res.moduleFormat, 'mixed');
  }
});

test('Track C-1 Symbol Usage: regex literals, optional chaining, Unicode escapes, and arrow/destructuring shadowing', () => {
  const B = '\\';
  const shadowedOnlySrc = [
    'import { usedFn, unusedShadowed } from "./dep.js";',
    'export function run(obj) {',
    '  const re = /unusedShadowed/g;',
    '  const a = obj?.unusedShadowed;',
    '  const b = (unusedShadowed) => unusedShadowed();',
    '  const c = unusedShadowed => unusedShadowed();',
    '  const d = ({ x: [unusedShadowed] }) => unusedShadowed;',
    `  return [re, a, b, c, d, u${B}u0073edFn()];`,
    '}',
  ].join('\n');
  const analysis = analyzeModule(shadowedOnlySrc, { file: 'sym.js' });
  const usage = analyzeModuleSymbolUsage('sym.js', shadowedOnlySrc, analysis);
  const usedEntry = usage.bindings.find((b) => b.local === 'usedFn');
  const unusedEntry = usage.bindings.find((b) => b.local === 'unusedShadowed');
  assert.ok(usedEntry && usedEntry.used, 'Unicode-escaped reference marks usedFn as used');
  assert.ok(unusedEntry && !unusedEntry.used, 'regex/optional-chain/arrow-shadowed occurrences do not mark unusedShadowed as used');
  assert.deepEqual(usage.unusedImports.map((u) => u.local), ['unusedShadowed']);

  // Default async anonymous function parameter shadowing, return-regex vs member `.return` division, and braced/astral escapes
  const edgeSrc = [
    'import { usedDiv, unusedShadowed, 𐐷astral } from "./dep.js";',
    'export default async function (unusedShadowed) {',
    '  const o = { return: 8 };',
    '  const q = o.return / usedDiv / 2;',
    `  if (q > 0) return /unusedShadowed/.test(String(${B}u{10437}astral));`,
    '  return unusedShadowed;',
    '}',
  ].join('\n');
  const edgeAnalysis = analyzeModule(edgeSrc, { file: 'edge.js' });
  const edgeUsage = analyzeModuleSymbolUsage('edge.js', edgeSrc, edgeAnalysis);
  assert.deepEqual(edgeUsage.unusedImports.map((u) => u.local), ['unusedShadowed']);
  assert.ok(edgeUsage.bindings.find((b) => b.local === 'usedDiv')?.used);
  assert.ok(edgeUsage.bindings.find((b) => b.local === '𐐷astral')?.used);
});

test('Round 1 review fixes: for-loop lexical scope, strict vs sloppy block function hoisting, TDZ, computed pattern keys, and O(1) root bindings', () => {
  // 1. `for (let/const require ...)` does NOT leak past loop body (both `{ ... }` and single-statement body)
  assert.deepEqual(
    analyzeModule('for (let require of []) { require("./local"); }\nrequire("./real");\n', { file: 'loop1.js' }).requires.map(r => r.specifier),
    ['./real'],
  );
  assert.deepEqual(
    analyzeModule('for (const require of []) require("./local");\nrequire("./real-after-single");\n', { file: 'loop2.js' }).requires.map(r => r.specifier),
    ['./real-after-single'],
  );

  // 2. Strict mode / ES module block-scoped `function require() {}` does NOT hoist to enclosing function scope
  assert.deepEqual(
    analyzeModule('export function f() { { function require() {} } return require("./real-esm"); }\n', { file: 'mod.ts' }).requires.map(r => r.specifier),
    ['./real-esm'],
  );
  assert.deepEqual(
    analyzeModule('export function f() { require("./real-before"); { function require() {} } }\n', { file: 'mod.ts' }).requires.map(r => r.specifier),
    ['./real-before'],
  );
  assert.deepEqual(
    analyzeModule('"use strict";\nfunction f() { { function require() {} } return require("./real-strict"); }\n', { file: 'strict.js' }).requires.map(r => r.specifier),
    ['./real-strict'],
  );
  // Sloppy CommonJS (without ESM or `"use strict"`) hoists block `function require` to enclosing function
  assert.deepEqual(
    analyzeModule('function f() { if (true) { require("./shadowed-sloppy"); } { function require() {} } }\n', { file: 'sloppy.cjs' }).requires,
    [],
  );

  // 3. TDZ before `let` / `const` / `class` in the same scope shadows CJS `require` / `module` / `exports`
  assert.deepEqual(
    analyzeModule('function f() { require("ghost"); const require = x => x; return require; }\n', { file: 'tdz1.js' }).requires,
    [],
  );
  assert.deepEqual(
    analyzeModule('exports.x = 1;\nlet exports = {};\n', { file: 'tdz2.js' }).cjsExports,
    [],
  );
  assert.deepEqual(
    analyzeModule('module.exports = 1;\nclass module {}\n', { file: 'tdz3.js' }).cjsExports,
    [],
  );
  // Computed key `{ [require]: a }` in parameter destructuring does NOT shadow `require`
  assert.deepEqual(
    analyzeModule('function f({ [require]: a }) { return require("./not-shadowed"); }\n', { file: 'comp-key.js' }).requires.map(r => r.specifier),
    ['./not-shadowed'],
  );

  // 4. Type alias ASI before side-effect statements (`type A = "x"\nfoo()`, `[1]\nfoo()`, `B\n(foo())`)
  for (const src of [
    'type A = "x"\nfoo()\n',
    'type A = 1\nfoo()\n',
    'type A = `a`\nfoo()\n',
    'type A = [1]\nfoo()\n',
    'type A = -1\nfoo()\n',
    'type A = 1n\nfoo()\n',
    'type A = B\n(foo())\n',
    'type A = B\n[foo()]\n',
    'type A = B\nnew Foo()\n',
  ]) {
    const r = analyzeModule(src, { file: 'asi.ts' });
    assert.equal(r.sideEffectStatus, 'effectful', `Expected effectful for:\n${src}`);
    assert.equal(r.sideEffectFreeHint, false);
  }

  // 5. O(1) root binding hash table: 16,000 top-level `const nameN = 1;` declarations analyze well under 100ms
  const lines = [];
  for (let i = 0; i < 16000; i++) lines.push(`const name${i} = 1;`);
  const bigSrc = lines.join('\n');
  const t0 = performance.now();
  const bigRes = analyzeModule(bigSrc, { file: 'big.js' });
  const elapsed = performance.now() - t0;
  assert.equal(bigRes.sideEffectStatus, 'pure');
  assert.ok(elapsed < 100, `Expected 16k declarations in <100ms, got ${elapsed.toFixed(1)}ms`);
});

test('Round 1 review fixes: symbol usage for ?.5 ternary division, computed destructuring keys, and spread operators', () => {
  // `?.5 / x / 2` ternary division
  {
    const src = 'import { x } from "./dep";\nexport const f = a => a ?.5 / x / 2 : 0;\n';
    const usage = analyzeModuleSymbolUsage('ternary.js', src, analyzeModule(src, { file: 'ternary.js' }));
    assert.equal(usage.bindings.find(b => b.local === 'x')?.used, true);
  }

  // Computed destructuring keys `{ [x]: a }` across function, arrow, catch, nested, and default value
  for (const body of [
    'export function f({ [x]: a }) { return a; }',
    'export const f = ({ [x]: a }) => a;',
    'export const f = ({ [x + 1]: a = 1 }) => a;',
    'export const f = ({ nested: { [x.k]: a } }) => a;',
    'export function f() { try {} catch ({ [x]: a }) { return a; } }',
    'export async function* f({ [x]: a }) { yield a; }',
  ]) {
    const src = `import { x } from "./dep.js";\n${body}\n`;
    const usage = analyzeModuleSymbolUsage('comp.js', src, analyzeModule(src, { file: 'comp.js' }));
    assert.equal(usage.bindings.find(b => b.local === 'x')?.used, true, body);
  }

  // Spread `...x` in object, array, and call arguments
  for (const body of [
    'export const a = { ...x };',
    'export const a = [...x];',
    'export const a = fn(...x);',
  ]) {
    const src = `import { x } from "./dep.js";\n${body}\n`;
    const usage = analyzeModuleSymbolUsage('spread.js', src, analyzeModule(src, { file: 'spread.js' }));
    assert.equal(usage.bindings.find(b => b.local === 'x')?.used, true, body);
  }
});

test('Round 2 review fixes: for-loop ASI/nested/if-else/destructuring scopes, object destructuring CJS shadowing, arrow ASI & object division usage, and BigInt throwing expressions', () => {
  // 1. Single-statement `for` body with `if ... else ...` (unbraced & braced)
  for (const src of [
    'for (let require of []) if (true) require("./shadow1"); else require("./shadow2"); require("./real");\n',
    'for (let require of []) if (true) { require("./shadow1"); } else { require("./shadow2"); } require("./real");\n',
  ]) {
    const r = analyzeModule(src, { file: 'for-if.cjs' });
    assert.deepEqual(r.requires.map(x => x.specifier), ['./real'], src);
  }

  // 2. Braceless ASI `for` body, nested `for`, and `for` header object destructuring
  {
    const r1 = analyzeModule('for (const module of mods) use(module)\nmodule.exports = require("./real")\n', { file: 'for-asi.cjs' });
    assert.deepEqual(r1.cjsExports.map(x => x.name), ['default']);
    assert.deepEqual(r1.requires.map(x => x.specifier), ['./real']);

    const r2 = analyzeModule('for (const module of mods) for (const d of module.deps) { use(d); }\nmodule.exports = require("./real");\n', { file: 'for-nested-mod.cjs' });
    assert.deepEqual(r2.cjsExports.map(x => x.name), ['default']);
    assert.deepEqual(r2.requires.map(x => x.specifier), ['./real']);

    const r3 = analyzeModule('for (const require of fns) for (const d of ds) { require(d); }\nconst x = require("./real");\n', { file: 'for-nested-req.cjs' });
    assert.deepEqual(r3.requires.map(x => x.specifier), ['./real']);

    const r4 = analyzeModule('for (const { require } of fns) { require("./shadow"); }\nrequire("./real");\n', { file: 'for-destr.cjs' });
    assert.deepEqual(r4.requires.map(x => x.specifier), ['./real']);
  }

  // 3. Declaration object destructuring: `const { [require("./real")]: a } = o`, `const { require } = o`, `const { a: require } = o`
  {
    const rc = analyzeModule('const { [require("./real")]: a } = o;\n', { file: 'comp-key.cjs' });
    assert.deepEqual(rc.requires.map(x => x.specifier), ['./real']);

    const rs1 = analyzeModule('const { require } = o;\nrequire("./shadow");\n', { file: 'obj-shorthand.cjs' });
    assert.deepEqual(rs1.requires, []);

    const rs2 = analyzeModule('const { a: require } = o;\nrequire("./shadow");\n', { file: 'obj-renamed.cjs' });
    assert.deepEqual(rs2.requires, []);
  }

  // 4. `symbols.cjs`: ASI concise arrow body `const f = dep => dep\ndep();` and object literal division `{ valueOf(){ return 12 } } / dep / 2`
  for (const src of [
    'import { dep } from "./dep.js";\nconst f = dep => dep\ndep();\nexport { f };\n',
    'import { dep } from "./dep.js";\nexport const r = { valueOf(){ return 12 } } / dep / 2;\n',
  ]) {
    const usage = analyzeModuleSymbolUsage('sym-r2.js', src, analyzeModule(src, { file: 'sym-r2.js' }));
    assert.equal(usage.bindings.find(b => b.local === 'dep')?.used, true, src);
  }

  // 5. BigInt throwing expressions are not marked pure / `sideEffectFreeHint: true`
  for (const throwingSrc of [
    'export const x = 1n + 1;\n',
    'export const x = 1n / 0n;\n',
    'export const x = 1n % 0n;\n',
    'export const x = 2n ** -1n;\n',
    'export const x = 1n >>> 1n;\n',
    'export const x = +1n;\n',
  ]) {
    const r = analyzeModule(throwingSrc, { file: 'bi-throw.js' });
    assert.notEqual(r.sideEffectStatus, 'pure', throwingSrc);
    assert.equal(r.sideEffectFreeHint, false, throwingSrc);
  }
  for (const pureBiSrc of [
    'export const x = 6n / 2n + 1n;\n',
    'export const x = 1n + "ok";\n',
    'export const x = 2n ** 0n;\n',
  ]) {
    const r = analyzeModule(pureBiSrc, { file: 'bi-pure.js' });
    assert.equal(r.sideEffectStatus, 'pure', pureBiSrc);
    assert.equal(r.sideEffectFreeHint, true, pureBiSrc);
  }

  // 6. Round 3 fixes: nested array-object destructuring (`const [{ b: require }] = p`, `const a = 1, { b: require } = p`, `for (const [{ require }] of xs)`),
  //    arrow postfix ASI (`dep => dep++\n[dep]`), function expression with default param object division (`function(x = {}) {} / dep / 2`),
  //    and BigInt `1n in 1n` / `2n ** 1073741824n` throwing expressions
  {
    assert.deepEqual(analyzeModule('const [{ b: require }] = p;\nrequire("./shadow");\n', { file: 'arr-obj.cjs' }).requires, []);
    assert.deepEqual(analyzeModule('const a = 1, { b: require } = p;\nrequire("./shadow");\n', { file: 'multi-obj.cjs' }).requires, []);
    assert.deepEqual(
      analyzeModule('for (const [{ require }] of xs) require("./shadow");\nrequire("./real");\n', { file: 'for-arr-obj.cjs' }).requires.map(x => x.specifier),
      ['./real'],
    );
    assert.deepEqual(
      analyzeModule('const o = { a, require, b };\nconst r = foo(a, { require });\nconst { a: x = [{ require }] } = src;\nmodule.exports = require("./real");\n', { file: 'obj-val.cjs' }).requires.map(x => x.specifier),
      ['./real'],
    );
    assert.deepEqual(
      analyzeModule('let value;\nconst arr = [0, { require }, value = 3];\nconst arr2 = [0, require, value = 4];\nmodule.exports = require("./dep.cjs");\n', { file: 'arr-lit-assign.cjs' }).requires.map(x => x.specifier),
      ['./dep.cjs'],
    );
  }
  for (const src of [
    'import { dep } from "./dep.js";\nconst f = dep => dep++\n[dep];\nexport { f };\n',
    'import { dep } from "./dep.js";\nexport const f = function(x = {}) {} / dep / 2;\n',
  ]) {
    const usage = analyzeModuleSymbolUsage('sym-r3.js', src, analyzeModule(src, { file: 'sym-r3.js' }));
    assert.equal(usage.bindings.find(b => b.local === 'dep')?.used, true, src);
  }
  for (const throwingSrc of [
    'export const x = 1n in 1n;\n',
    'export const x = 2n ** 1073741824n;\n',
  ]) {
    const r = analyzeModule(throwingSrc, { file: 'bi-r3.js' });
    assert.notEqual(r.sideEffectStatus, 'pure', throwingSrc);
    assert.equal(r.sideEffectFreeHint, false, throwingSrc);
  }
});

test('Round 5 review fixes: static block var require isolation, for-loop lexical scope & block var hoist, and local undefined / CJS +this impurity', () => {
  // #5: static block `var require` is scoped to the static block and must not shadow outer `require`
  {
    const r = analyzeModule('class C { static { var require; } }\nrequire("./real.cjs");\n', { file: 'static-blk.cjs' });
    assert.deepEqual(r.requires.map(x => x.specifier), ['./real.cjs']);
  }

  // #6: for-loop lexical declarations (destructuring and simple) must not shadow post-loop import usage,
  // while block-scoped `var` hoists to enclosing function scope and shadows the import
  for (const [src, expectedUsed] of [
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const { dep } of []) {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (let dep = 0; dep < 1; dep++) {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { if (false) { var dep = 1; } return dep; }\n', false],
  ]) {
    const usage = analyzeModuleSymbolUsage('for-r5.mjs', src, analyzeModule(src, { file: 'for-r5.mjs' }));
    assert.equal(usage.bindings.find(b => b.local === 'dep')?.used, expectedUsed, src);
  }

  // #7: locally bound `undefined` (including forward TDZ binding) and CJS `+this` coercion must not be classified as pure
  for (const [file, src] of [
    ['local-undef.mjs', 'const undefined = 1n;\nexport const x = +undefined;\n'],
    ['local-undef-tdz.mjs', 'export const x = +undefined;\nconst undefined = 1n;\n'],
    ['cjs-this.cjs', 'exports.valueOf = function () { globalThis.observed = 1; return 2; };\nexports.x = +this;\n'],
  ]) {
    const r = analyzeModule(src, { file });
    assert.notEqual(r.sideEffectStatus, 'pure', file);
    assert.equal(r.sideEffectFreeHint, false, file);
  }

  // R1 review fixes:
  // 1) dynamic import with options object inside function body keeps exact end offset
  {
    const src = 'export function f() { return import("./x.mjs", { with: { type: "json" } }); }\n';
    const r = analyzeModule(src, { file: 'dyn-opt.mjs' });
    assert.equal(r.dynamicImports.length, 1);
    assert.equal(r.dynamicImports[0].specifier, './x.mjs');
    assert.equal(src.slice(r.dynamicImports[0].start, r.dynamicImports[0].end), 'import("./x.mjs", { with: { type: "json" } })');
  }
  // 2) an_fast_body_skip edge cases: NBSP before import, U+2028 in // comment, and member o./**/import()
  {
    const rNbsp = analyzeModule('export function f() { return\u00A0import("./nbsp.mjs"); }\n', { file: 'nbsp.mjs' });
    assert.deepEqual(rNbsp.dynamicImports.map(d => d.specifier), ['./nbsp.mjs']);
    const rLs = analyzeModule('export function f() { // c\u2028return import("./ls.mjs"); }\n', { file: 'ls.mjs' });
    assert.deepEqual(rLs.dynamicImports.map(d => d.specifier), ['./ls.mjs']);
    const rMem = analyzeModule('export function f(o) { return o./**/import("./fake.mjs"); }\n', { file: 'mem.mjs' });
    assert.deepEqual(rMem.dynamicImports, []);
  }
  // 3) static /* comment */ { var require; } and non-class `static\n{ var require; }`
  {
    const r1 = analyzeModule('class C { static /* c */ { var require; } }\nrequire("./real1.cjs");\n', { file: 'st-c1.cjs' });
    assert.deepEqual(r1.requires.map(x => x.specifier), ['./real1.cjs']);
    const r2 = analyzeModule('function f() { class C { static /* c */ { var require; } } require("./real2.cjs"); }\n', { file: 'st-c2.cjs' });
    assert.deepEqual(r2.requires.map(x => x.specifier), ['./real2.cjs']);
    const r3 = analyzeModule('function f() { static\n{ var require; } require("./fake3.cjs"); }\n', { file: 'st-c3.cjs' });
    assert.deepEqual(r3.requires, []);
  }
  // 4) symbols.cjs: single-stmt for ASI, nested for, for + if/else, and object/class method var isolation
  for (const [src, expectedUsed] of [
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) console.log(dep)\nreturn dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of [1]) "text"\nreturn dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of [1]) `text`\nreturn dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of [1]) /re/\nreturn dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (let dep of []) for (let x of []) {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run(c) { for (const dep of []) if (c) {} else console.log(dep); }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run(c, f) { for (const dep of []) if (c) f(); else f(dep); }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run(c) { for (const dep of []) if (c) {} while (dep) break; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run(f) { for (const dep of []) do f(dep); while (dep); }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (let dep of []) do {} while (false)\nreturn dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) void {}, dep; }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { const o = { m() { var dep = 1; } }; return [o, dep]; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { class C { m() { var dep = 1; } } return [C, dep]; }\n', true],
  ]) {
    const usage = analyzeModuleSymbolUsage('for-r5-r1.mjs', src, analyzeModule(src, { file: 'for-r5-r1.mjs' }));
    assert.equal(usage.bindings.find(b => b.local === 'dep')?.used, expectedUsed, src);
  }
});

test('Follow-up 9-category fixes (#7, #8): for-await, labeled for body, same-line do-while ASI, and hoisted var/function shadowing', () => {
  for (const [src, expectedUsed] of [
    // #7: for-await, labeled block body, same-line do-while ASI
    ['import { dep } from "./dep.mjs";\nexport async function run() { for await (const dep of []) {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) label: {} return dep; }\n', true],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) do {} while (false) return dep; }\n', true],
    // #8: hoisted var / function declarations after earlier references in the same function
    ['import { dep } from "./dep.mjs";\nexport function run() { return dep; var dep = 1; }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { const r = dep(); function dep() { return 1; } return r; }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { { return dep; } var dep = 1; }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { return dep; if (false) { var dep = 1; } }\n', false],
    // Negative check: top-level usage is NOT shadowed by inner function var
    ['import { dep } from "./dep.mjs";\nexport const x = dep;\nexport function run() { var dep = 1; return dep; }\n', true],
    // R1/R2 review fixes: value `var` vs type-space symmetry (before & after), class type shadowing, and `do {} while (false); else dep();`
    ['import type { dep } from "./dep.ts";\nexport function run() { const a: dep = 1 as any; var dep = 1; return [a, dep]; }\n', true],
    ['import type { dep } from "./dep.ts";\nexport function run() { var dep = 1; const a: dep = 1 as any; return [a, dep]; }\n', true],
    ['import type { dep } from "./dep.ts";\nexport function run() { const a: dep = 1 as any; class dep {} return [a, dep]; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport function run() { class dep {} const a: dep = 1 as any; return [a, dep]; }\n', false],
    ['import { dep } from "./dep.mjs";\nexport function run() { for (const dep of []) if (true) do {} while (false); else dep(); }\n', false],
    // R3/R4 review fixes: `typeof dep` and value-position call `dep()` resolve in value space even for `import type { dep }`
    ['import { dep } from "./dep.ts";\nexport function run() { const dep = 1; const x: typeof dep = 1; return [dep, x]; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport function run() { const dep = () => 1; return dep(); }\n', false],
    // F8 follow-up: hoisted function/var after value-position call of `import type`, plus local type/interface/type-param shadowing
    ['import type { dep } from "./dep.ts";\nexport async function run() { return dep(); function dep() { return 7; } }\n', false],
    ['import type { dep } from "./dep.ts";\nexport function run() { type dep = number; const a: dep = 1; return a; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport function run() { interface dep { x: number } const a: dep = { x: 1 }; return a; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport function run<dep>(x: dep) { return x; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport type Box<dep> = { v: dep };\n', false],
    // Round 1 review: type parameter constraints (`extends dep`) and defaults (`= dep`) MUST keep `dep` used
    ['import type { dep } from "./dep.ts";\nexport type Box<T extends dep = dep> = T;\n', true],
    ['import type { dep } from "./dep.ts";\nexport interface IBox<T extends dep> { v: T }\n', true],
    ['import type { dep } from "./dep.ts";\nexport function run<T extends dep>(x: T) { return x; }\n', true],
    // Round 2 review: angle-bracket type assertion, semicolon-less type alias, generic return type & generic arrow
    ['import type { dep } from "./dep.ts";\nexport const x = <dep>(1 as unknown);\n', true],
    ['import type { dep } from "./dep.ts";\nexport type A<dep> = dep\nexport const x: dep = 1 as any;\n', true],
    ['import type { dep } from "./dep.ts";\nexport function f<dep>(): dep { return 1 as any; }\n', false],
    ['import type { dep } from "./dep.ts";\nexport const f = <dep,>(x: dep) => x;\n', false],
  ]) {
    const fname = (src.includes('import type') || src.includes('./dep.ts')) ? 'followup-7-8.ts' : 'followup-7-8.mjs';
    const usage = analyzeModuleSymbolUsage(fname, src, analyzeModule(src, { file: fname }));
    assert.equal(usage.bindings.find(b => b.local === 'dep')?.used, expectedUsed, src);
  }
});

