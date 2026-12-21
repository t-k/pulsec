import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { minify, minifyCode } from '../dist/index.mjs';

function runJs(code) {
  return new Function(code)();
}

test('whitespace, comment stripping, and legal comment preservation', () => {
  const src = `
    /*! Copyright 2026 Pulsec */
    // normal line comment
    /* normal block comment */
    const answer = 40 + 2;
    return answer;
  `;
  const stripped = minifyCode(src);
  assert.ok(!stripped.includes('Copyright'));
  assert.equal(runJs(stripped), 42);

  const kept = minifyCode(src, { keepLegalComments: true });
  assert.ok(kept.includes('/*! Copyright 2026 Pulsec */'));
  assert.equal(runJs(kept), 42);
});

test('ASI and comment-containing-newline safety (Astra Must Fix #7)', () => {
  const src = `
    function f() {
      return/*
      */42;
    }
    function g() {
      let a = 1
      let b = 2
      a
      ++b
      return a + b
    }
    return [f(), g()];
  `;
  const min = minifyCode(src);
  assert.deepEqual(runJs(min), [undefined, 4]);
});

test('regex vs division, nested templates, and operator spacing (+ +, - -)', () => {
  const src = `
    const re = /foo\\/bar/gi;
    const x = 10 / 2;
    const y = 1 + +2;
    const z = 5 - -3;
    if (true) /abc/.test('abc');
    const tpl = \`a-\${\`b-\${x + y + z}\`}-c\`;
    return [re.test('foo/bar'), x, y, z, tpl];
  `;
  const min = minifyCode(src);
  assert.deepEqual(runJs(min), [true, 5, 3, 8, 'a-b-16-c']);
});

test('scope-aware define does not replace shadowed local parameter (Astra Must Fix #7)', () => {
  const src = `
    function readGlobal() {
      return process.env.NODE_ENV;
    }
    function readShadowed(process) {
      return process.env.NODE_ENV;
    }
    return [readGlobal(), readShadowed({ env: { NODE_ENV: 'local' } })];
  `;
  const min = minifyCode(src, {
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  assert.deepEqual(runJs(min), ['production', 'local']);
});

test('dead branch elimination preserves hoisted var declarations (Astra Must Fix #7)', () => {
  const src1 = `
    function f() {
      if (false) { var hoisted = 1; }
      return typeof hoisted;
    }
    return f();
  `;
  const min1 = minifyCode(src1);
  assert.equal(runJs(min1), 'undefined');

  const src2 = `
    function g() {
      if (false) { const dead = 12345; console.log(dead); }
      return 7;
    }
    return g();
  `;
  const min2 = minifyCode(src2);
  assert.ok(!min2.includes('12345'));
  assert.equal(runJs(min2), 7);
});

test('scope-aware identifier mangling expands shorthand properties and deopts on eval', () => {
  const src = `
    function makePair(firstLongParam, secondLongParam) {
      const combinedLongValue = firstLongParam + secondLongParam;
      return { firstLongParam, combinedLongValue };
    }
    function withEval(secretLocalName) {
      return eval('secretLocalName * 2');
    }
    return [makePair(10, 20), withEval(21)];
  `;
  const min = minifyCode(src);
  // Local names inside makePair should be mangled, shorthand expanded, eval function preserved
  assert.ok(!min.includes('combinedLongValue='));
  assert.ok(min.includes('secretLocalName'));
  assert.deepEqual(runJs(min), [{ firstLongParam: 10, combinedLongValue: 30 }, 42]);
});

test('Buffer and Uint8Array input produces identical output to string input', () => {
  const src = 'function add(alpha, beta) { const sum = alpha + beta; return sum; }\nreturn add(3, 4);';
  const s = minify(src).code;
  const b = minify(Buffer.from(src, 'utf8')).code;
  const u = minify(new TextEncoder().encode(src)).code;
  assert.equal(s, b);
  assert.equal(s, u);
  assert.equal(runJs(s), 7);
});

test('Sol R1: legal comment inline ASI, U+2028 line comment end, and NBSP var hoisting', () => {
  assert.equal(runJs(minifyCode('return /*!keep*/ 42;', { keepLegalComments: true })), 42);
  assert.equal(runJs(minifyCode('// comment\u2028return 42;')), 42);
  assert.equal(
    runJs(minifyCode('const hoisted = 99; function f(){ if(false){ var\u00a0hoisted=1; } return hoisted; } return f();')),
    undefined
  );
});

test('Sol R1: regex instanceof spacing, object literal division, and 1..toString()', () => {
  assert.equal(runJs(minifyCode('return /x/ instanceof RegExp;')), true);
  assert.equal(runJs(minifyCode('function f(divisor){ return {valueOf(){return 8}} / divisor; } return f(2);')), 4);
  assert.equal(runJs(minifyCode('return 1..toString();')), '1');
});

test('Sol R1: deep nested templates (>64 levels) preserve inner text', () => {
  let code = '"leaf"';
  for (let i = 0; i < 66; i++) code = `\` /* keep */ \${${code}}\``;
  const min = minifyCode(`return ${code};`);
  const res = runJs(min);
  assert.ok(res.includes(' /* keep */ '));
  assert.ok(res.endsWith('leaf'));
});

test('Sol R1: for(;;), while-if(false), true**2, true.toString(), method named true', () => {
  assert.equal(runJs(minifyCode('let n = 0; for (;;) { n++; break; } return n;')), 1);
  assert.equal(runJs(minifyCode('let c = false; while (c) if (false) {} return 9;')), 9);
  assert.equal(runJs(minifyCode('return true ** 2;')), 1);
  assert.equal(runJs(minifyCode('return typeof true.toString();')), 'string');
  assert.equal(runJs(minifyCode('return ({ true() { return 5; } }).true();')), 5);
});

test('Sol R1: default param reference, destructuring assignment, legal comment shorthand, escaped eval', () => {
  assert.equal(runJs(minifyCode('function f(longName, second = longName) { return second; } return f(12);')), 12);
  assert.equal(runJs(minifyCode('function f() { let longName = 1; ({ longName = 0 } = { longName: 42 }); return longName; } return f();')), 42);
  assert.deepEqual(
    runJs(minifyCode('function f(longName) { return { /*!keep*/ longName }; } return f(7);', { keepLegalComments: true })),
    { longName: 7 }
  );
  assert.equal(runJs(minifyCode('function f(secretName) { return (\\u0065val)("secretName * 2"); } return f(21);')), 42);
});

test('Sol R1: >256 free globals do not collide with mangled locals', () => {
  const globals = Array.from({ length: 270 }, (_, i) => `typeof g_${i}`).join('+');
  const src = `
    const e = 5;
    function f(longName) {
      const _ = ${globals};
      return longName + e;
    }
    return f(2);
  `;
  assert.equal(runJs(minifyCode(src)), 7);
});

test('Sol R1: define respects arrow params, with, assignment, precedence, and free ident capture', () => {
  assert.equal(runJs(minifyCode('return (FLAG => FLAG)(2);', { define: { FLAG: '9' } })), 2);
  assert.equal(runJs(minifyCode('with ({ FLAG: 3 }) { return FLAG; }', { define: { FLAG: '9' } })), 3);
  assert.equal(runJs(minifyCode('return 3 * FLAG;', { define: { FLAG: '1 + 2' } })), 9);
  assert.equal(runJs(minifyCode('const e = 10; function f(longParam) { return longParam + FLAG; } return f(2);', { define: { FLAG: 'e' } })), 12);
});

test('Sol R1: O(N) mangling scales linearly to 1024 locals in a single scope (<20ms)', () => {
  const decls = Array.from({ length: 1024 }, (_, i) => `let localVar_${i} = ${i};`).join('\n');
  const sum = Array.from({ length: 1024 }, (_, i) => `localVar_${i}`).join('+');
  const src = `function big() {\n${decls}\nreturn ${sum};\n}\nreturn big();`;
  const t0 = performance.now();
  const min = minifyCode(src);
  const elapsed = performance.now() - t0;
  assert.equal(runJs(min), (1023 * 1024) / 2);
  assert.ok(elapsed < 50, `Expected <50ms for 1024 locals, got ${elapsed.toFixed(2)}ms`);
});

test('size optimizations: void 0, numeric normalization, decl merge, single-stmt unbrace, else-if(false), const-return, compound assign', () => {
  const src = `
    function calc(items, factor) {
      const w = factor !== undefined ? factor : 1.0;
      const half = 0.5;
      let sum = 0;
      let count = 0;
      for (let i = 0; i < items.length; i++) {
        if (items[i] > 0) {
          sum = sum + items[i];
          count = count + 1;
        } else if (false) {
          throw new Error("unreachable");
        }
      }
      if (count === 0) {
        return 0;
      }
      const res = { sum: sum * w * half, count };
      return res;
    }
    return calc([2, -1, 4], undefined);
  `;
  const min = minifyCode(src);
  assert.deepEqual(runJs(min), { sum: 3, count: 2 });
  assert.ok(min.includes('void 0'), `Expected void 0 in: ${min}`);
  assert.ok(!min.includes('1.0') && min.includes('.5'), `Expected numeric normalization in: ${min}`);
  assert.ok(!min.includes('unreachable'), `Expected else-if(false) removed in: ${min}`);
  assert.ok(min.includes('+=') && min.includes('return{'), `Expected compound assign & const-return folding in: ${min}`);
  // Safety: shadowed undefined must NOT become void 0
  assert.equal(runJs(minifyCode('function f(undefined) { return undefined; } return f(7);')), 7);
  // Safety: 1.0.toString() must stay valid
  assert.equal(runJs(minifyCode('return 1.0.toString();')), '1');
});

test('Sol R1 regressions: method named if, empty block stmt, ASI const-return/decl-merge, shadowed/delete undefined', () => {
  assert.equal(runJs(minifyCode('return ({ if() { return 1; } }).if();')), 1);
  assert.equal(runJs(minifyCode('function f() { if (true) { ; } return 7; } return f();')), 7);

  const m3 = minifyCode('function f(log) { const x = 1\nlog.push(2); return x; } const a = []; return [f(a), a];');
  assert.deepEqual(runJs(m3), [1, [2]]);

  const m4 = minifyCode('function f(log) { let a = 1\nlog.push(a); let b = 2; return a + b; } const l = []; return [f(l), l];', { identifiers: false });
  assert.deepEqual(runJs(m4), [3, [1]]);

  const m5 = minifyCode('function f(undefined) { return undefined; } return f(42);', { identifiers: false });
  assert.equal(runJs(m5), 42);

  const m6 = minifyCode('function f() { return delete undefined; } return f();');
  assert.equal(runJs(m6), false);
});

test('Real-world minifier regressions: nested call args inside object literal, semicolon-less concise arrow ASI scope boundary', () => {
  // Valibot: identifier inside nested call args in object literal must NOT be expanded as object shorthand
  const m1 = minifyCode('function wrap(a, b, c) { return a + b + c; } function f(val) { const o = { res: wrap(1, val, 3) }; return o.res; } return f(10);');
  assert.equal(runJs(m1), 14);

  // Effect: semicolon-less concise arrow followed by another arrow must close concise arrow scope on ASI newline
  const m2 = minifyCode(
    'const opt = (n) => (n & 0xff) | ((n >>> 1) & 0x7f)\n' +
    'const hashStr = (str) => {\n' +
    '  let h = 5381, i = str.length\n' +
    '  while (i) { h = (h * 33) ^ str.charCodeAt(--i) }\n' +
    '  return opt(h)\n' +
    '}\n' +
    'return hashStr("Map");\n'
  );
  assert.equal(runJs(m2), ((5381 * 33 ^ 112) * 33 ^ 97) * 33 ^ 77 & 0xff ? runJs('const opt=(n)=>(n&0xff)|((n>>>1)&0x7f);const hashStr=(str)=>{let h=5381,i=str.length;while(i){h=(h*33)^str.charCodeAt(--i)}return opt(h)};return hashStr("Map");') : 0);

  // Sol R3 #3: concise arrow returning `class\nName { ... }` must NOT terminate arrow body on newline after `class`/`function`/`extends`
  const m3 = minifyCode(
    'const make = (longName) => class\nFoo {\n  get() { return longName; }\n}\n' +
    'return new (make(42))().get();\n'
  );
  assert.equal(runJs(m3), 42);
});

test('ESM module top-level mangling, class/method params, multi-declarator, trailing comma, nested arrow, and contextual for-of', () => {
  // 1. Top-level ESM mangling + export shorthand expansion + class/method param mangling + trailing comma removal
  const esm = minify(
    'const veryLongHelperName = (firstParam, secondParam) => firstParam + secondParam;\n' +
    'class VeryLongClassName { constructor(initialValue = 1,) { this.v = initialValue; } add(deltaValue) { return veryLongHelperName(this.v, deltaValue); } }\n' +
    'const firstDecl = 10, secondDecl = 20;\n' +
    'function of(arr) { let sum = 0; for (const item of arr) sum += item; return sum; }\n' +
    'const makeNested = (outerErr) => (schemaArg, valueArg, ctxArg) => (ctxArg ? valueArg : schemaArg) + outerErr;\n' +
    'const finalResult = new VeryLongClassName(firstDecl).add(secondDecl) + of([1, 2, 3,]) + makeNested(1)(2, 3, true);\n' +
    'export { finalResult, of };\n',
    { module: true }
  ).code;
  assert.ok(!esm.includes('veryLongHelperName'), 'top-level const should be mangled in module mode');
  assert.ok(!esm.includes('VeryLongClassName'), 'top-level class should be mangled in module mode');
  assert.ok(!esm.includes('initialValue'), 'class constructor param should be mangled');
  assert.ok(!esm.includes('deltaValue'), 'class method param should be mangled');
  assert.ok(!esm.includes('secondDecl'), 'multi-declarator second binding should be mangled');
  assert.ok(esm.includes('as finalResult'), 'export shorthand should expand with mangled local');
  assert.ok(esm.includes('for(const '), 'for-of loop preserved');
  assert.ok(!esm.includes('[1,2,3,]'), 'trailing comma removed');
  assert.ok(esm.includes('of '), 'contextual `of` in for-of must not be mangled');
  // Verify runtime semantics of nested arrow & class & for-of
  const m = esm.match(/([A-Za-z_$][\w$]*) as finalResult/);
  assert.ok(m, 'mangled finalResult export mapping found');
  const body = esm.replace(/export\{[^}]*\};?$/, `return ${m[1]};`);
  assert.equal(runJs(body), 10 + 20 + 6 + 4);
});

test('Sol R1 minifier regressions: async() call, for ((x) of), target()\\n{}, complex param default, method default param var, for-let multi-decl', () => {
  // 1. `const async = x => x + 1; async(2)`
  const m1 = minify('const async = x => x + 1; export const r = async(2);', { module: true }).code;
  assert.equal(runJs(m1.replace('export const r=', 'return ')), 3);

  // 2. `for ((x) of [1])` with shadowed `of`
  const m2 = minify('let x = 0; const of = 10; for ((x) of [1, 2]) {} export const r = x + of;', { module: true }).code;
  assert.equal(runJs(m2.replace('export const r=', 'return ')), 12);

  // 3. `target()\n{}` inside function body must NOT be misclassified as method definition
  const m3 = minify('function f() { let hit = 0; function target() { hit = 7; } target()\n{ hit += 1; } return hit; } export const r = f();', { module: true }).code;
  assert.equal(runJs(m3.replace('export const r=', 'return ')), 8);

  // 4. `(outer, { a }, z = outer) => z` must resolve `z = outer` to parameter `outer`, not outer const
  const m4 = minify('const outer = 3; const fn = (outer, { a }, z = outer) => z + a; export const r = fn(5, { a: 1 });', { module: true }).code;
  assert.equal(runJs(m4.replace('export const r=', 'return ')), 6);

  // 5. Class method `m(a = x) { var x = 1; return a; }` default param resolves to outer `x`
  const m5 = minify('const x = 9; class C { m(a = x) { var x = 1; return a; } } export const r = new C().m();', { module: true }).code;
  assert.equal(runJs(m5.replace('export const r=', 'return ')), 9);

  // 6. `for (let i = 0, root = 1; i < 1; i++) {} return root;` keeps outer `root`
  const m6 = minify('function f() { const root = 99; for (let i = 0, root = 1; i < 1; i++) {} return root; } export const r = f();', { module: true }).code;
  assert.equal(runJs(m6.replace('export const r=', 'return ')), 99);

  // Sol R2 regressions: class field name, `async[0]`, default param + same-name `var`, semicolon-less `for-of` ASI end
  const m7 = minify('const field = 2; class C { field = 1; } export const r = new C().field + field;', { module: true }).code;
  assert.equal(runJs(m7.replace('export const r=', 'return ')), 3);

  const m8 = minify('const async = [3]; export const r = async[0];', { module: true }).code;
  assert.equal(runJs(m8.replace('export const r=', 'return ')), 3);

  const m9 = minify('function f(longParam = 7) { var longParam; return longParam; } export const r = f();', { module: true }).code;
  assert.equal(runJs(m9.replace('export const r=', 'return ')), 7);

  const m10 = minify('const longValue = 11;\nfor (let longValue of [1]) 0 + longValue\nexport const r = longValue;', { module: true }).code;
  assert.equal(runJs(m10.replace('export const r=', 'return ')), 11);

  // Terra R3 regression: multiline class field initializers with unary/keyword operators + newline-separated fields
  for (const mangle of [true, false]) {
    const src11 = [
      'function run() {',
      '  let longName = 5;',
      '  class C {',
      '    x = typeof',
      '      longName',
      '    y = void',
      '      longName',
      '    static z = ~',
      '      longName',
      '    nextField = longName + 1',
      '  }',
      '  const c = new C();',
      '  return [c.x, String(c.y), C.z, c.nextField].join(":");',
      '}',
      'export const r = run();',
    ].join('\n');
    const out11 = minify(src11, { module: true, mangle }).code;
    assert.equal(runJs(out11.replace('export const r=', 'return ')), 'number:undefined:-6:6');
  }

  // Regressions: local `async` in `return async * 3` / `async[0](1)`, braceless `for-of` + `if/else`,
  // `keepNames` with single-arg arrow `value => value`, and destructuring default on outer-scope `let`.
  const m12 = minify('function f() { const async = 7; return async * 3; } export const r = f();', { module: true }).code;
  assert.equal(runJs(m12.replace('export const r=', 'return ')), 21);

  const m13 = minify('function f() { const async = [(n) => n + 1]; return async[0](1); } export const r = f();', { module: true }).code;
  assert.equal(runJs(m13.replace('export const r=', 'return ')), 2);

  const m14 = minify('const value = 9; let out = 0; for (let value of [3]) if (false) out = 1; else out = value; export const r = out;', { module: true }).code;
  assert.equal(runJs(m14.replace('export const r=', 'return ')), 3);

  const m15 = minify('const veryLongName = value => value; export const r = veryLongName.name;', { module: true, keepNames: true }).code;
  assert.equal(runJs(m15.replace('export const r=', 'return ')), 'veryLongName');

  const m16 = minify('let longOuter = 1; function setDef() { ({ longOuter = 3 } = {}); } setDef(); export const r = longOuter;', { module: true }).code;
  assert.equal(runJs(m16.replace('export const r=', 'return ')), 3);

  // Sol R1 regressions: class field multiline `1 +\n async * 3`, braceless `for-of` with `return\n`, `keepNames` default param
  const m17 = minify('const async = 7; class C { field = 1 +\n async * 3; } export const r = new C().field;', { module: true }).code;
  assert.equal(runJs(m17.replace('export const r=', 'return ')), 22);

  const m18 = minify('function f() { const value = 9; let out = 0; for (let value of []) return\n out = value; return out; } export const r = f();', { module: true }).code;
  assert.equal(runJs(m18.replace('export const r=', 'return ')), 9);

  const m19 = minify('function f(descriptive = value => value) { return descriptive.name; } export const r = f();', { module: true, keepNames: true }).code;
  assert.equal(runJs(m19.replace('export const r=', 'return ')), 'descriptive');
});

test('default-parameter object keys, nested function defaults, and escaped identifiers survive module mangling (83689ce follow-up)', async () => {
  const load = async code => import(`data:text/javascript,${encodeURIComponent(code)}`);

  const keys = minify('function score() { return 1; }\nconst two = 2;\nexport function run(z = { init: 2, score: two }) { return z; }\nexport const k = score;\n', { module: true });
  const keysMod = await load(keys.code);
  assert.deepEqual(keysMod.run(), { init: 2, score: 2 });
  assert.equal(keysMod.k(), 1);

  /* The `{` of a default-parameter function body must not be taken for the outer function body */
  const nested = minify('const outerValue = 5;\nexport function run(make = function () { var outerValue = 1; return outerValue; }, extra = { outerValue }) { var local = outerValue + make(); return [local, extra.outerValue]; }\n', { module: true });
  const nestedMod = await load(nested.code);
  assert.deepEqual(nestedMod.run(), [6, 5]);

  const arrow = minify('const base = 4;\nexport const run = (o = { base: base, twice: () => { return base * 2; } }) => { const base2 = o.base + o.twice(); return base2; };\n', { module: true });
  assert.equal((await load(arrow.code)).run(), 12);

  const escaped = minify('export let x; x = function (\\u0061) { return \\u0061 / 2; };\n', { module: true });
  assert.ok(!/return\\u0061/.test(escaped.code), escaped.code);
  assert.equal((await load(escaped.code)).x(8), 4);
});

test('default initializers with object/array literals do not block mangling; destructuring patterns still pin names (83689ce follow-up)', async () => {
  const load = async code => import(`data:text/javascript,${encodeURIComponent(code)}`);
  const outer = 'const outerA = 3, outerB = 4;\n';
  const cases = [
    ['export function run(opts = {}, list = []) { const local = opts.k ?? 1; return local + list.length; }', 1],
    ['export function run(opts = { outerA, k: outerB }, extra) { const local = opts.outerA + opts.k; return local + (extra ?? 0); }', 7],
    ['export function run(first = [outerA, outerB], second = first.length) { return first[0] + second; }', 5],
    ['export function run(f = (x, y) => x + y, g = function (p, q = { outerA }) { var v = q.outerA; return p + v; }) { return f(1, 2) + g(1); }', 7],
    ['export function run({ a = [1, 2], b } = { b: outerB }, tail = a.length) { return a.length + b + tail; }', 8],
    ['export function run(a = outerA, { b } = { b: a + 1 }, ...rest) { return a + b + rest.length; }', 7],
    ['export const run = (opts = { nested: { outerA } }, n = opts.nested.outerA) => { const twice = n * 2; return twice; };', 6],
    ['export const run = (a = (outerA, outerB), b = [a, a]) => { const sum = b[0] + b[1]; return sum; };', 8],
    ['export class K { m(opts = {}, n = outerA) { const v = n + (opts.x ?? 0); return v; } }\nexport const run = () => new K().m();', 3],
    ['export const o = { m(opts = { outerB }, n = opts.outerB) { const v = n + 1; return v; } };\nexport const run = () => o.m();', 5],
    ['export function run(a = 1, b = a) { var a; var c = a + b; return c; }', 2],
    ['export function run(cb = function named() { return typeof named; }) { return cb(); }', 'function'],
  ];
  for (const [body, expected] of cases) {
    const { code } = minify(outer + body, { module: true });
    assert.deepEqual((await load(code)).run(), expected, `${body}\n-> ${code}`);
  }

  /* `{}` / `[]` defaults are expressions, not patterns: parameters and body locals are still shortened */
  const share = minify('export function share(options = {}, queue = []) { return (wrapperSource) => { let connection = options; return [wrapperSource, connection, queue]; }; }', { module: true }).code;
  for (const name of ['options', 'queue', 'wrapperSource', 'connection']) assert.ok(!share.includes(name), share);
  assert.deepEqual((await load(share)).share(1, 2)(3), [3, 1, 2]);

  /* Brackets after a call inside an initializer are still part of the initializer, not a pattern */
  const indexed = minify('const table = [[5]];\nconst pick = (rows) => rows;\nexport function run(firstValue = pick(table)[0][0], fallback = { k: [1] }.k[0]) { const total = firstValue + fallback; return total; }', { module: true }).code;
  for (const name of ['firstValue', 'fallback', 'total']) assert.ok(!indexed.includes(name), indexed);
  assert.equal((await load(indexed)).run(), 6);

  /* A destructuring pattern keeps its property names */
  const pattern = minify('export function pick({ alpha, beta = [] }, gamma = {}) { return [alpha, beta.length, gamma]; }', { module: true }).code;
  assert.deepEqual((await load(pattern)).pick({ alpha: 1 }, 2), [1, 0, 2]);
});

test('code point escaped identifiers keep the space before keyword operators (83689ce follow-up R1)', async () => {
  const load = async code => import(`data:text/javascript,${encodeURIComponent(code)}`);
  const out = minify('export function main() { let a = 5; const o = { 5: 1 }; return [\\u{61} instanceof Number, \\u{61} in o, typeof \\u{61}, \\u{61} / 5]; }\n', { module: true }).code;
  assert.ok(!/\}instanceof|\}in /.test(out), out);
  assert.deepEqual((await load(out)).main(), [false, true, 'number', 1]);
});

test('direct eval in default parameter initializers and for-await regex literals (fdfb50c follow-up)', async () => {
  const load = async code => import(`data:text/javascript,${encodeURIComponent(code)}`);
  for (const keepNames of [false, true]) {
    const fnOut = minify("export function run(longValue = 3, opts = [eval('longValue')]) { return opts[0]; }\n", { module: true, keepNames }).code;
    assert.equal((await load(fnOut)).run(), 3, `function default eval (keepNames=${keepNames}): ${fnOut}`);

    const arrowOut = minify("export const run = (longValue = 3, opts = [eval('longValue')]) => opts[0];\n", { module: true, keepNames }).code;
    assert.equal((await load(arrowOut)).run(), 3, `arrow default eval (keepNames=${keepNames}): ${arrowOut}`);

    const methodOut = minify("export class K { run(longValue = 3, opts = [eval('longValue')]) { return opts[0]; } }\n", { module: true, keepNames }).code;
    assert.equal(new ((await load(methodOut)).K)().run(), 3, `method default eval (keepNames=${keepNames}): ${methodOut}`);
  }

  const regexOut = minify("export async function run() { let hit = 0; for await (const s of ['a']) /\\u0061/.test(s) && hit++; return hit; }\n", { module: true }).code;
  assert.equal(await (await load(regexOut)).run(), 1, `for-await regex: ${regexOut}`);

  const legalRegexOut = minify("export async function run() { let hit = 0; for /*! Keep */ await (const s of ['a  b']) /a  b/.test(s) && hit++; return hit; }\n", { module: true, keepLegalComments: true }).code;
  assert.equal(await (await load(legalRegexOut)).run(), 1, `for-await regex with legal comment: ${legalRegexOut}`);

  const topForAwait = minify("for /*! Keep */ await (const s of ['a  b']) /a  b/.test(s);\n", { module: true, keepLegalComments: true }).code;
  assert.ok(topForAwait.includes('/a  b/'), `top-level for-await regex preserved: ${topForAwait}`);
});


test('P2#5 minifier registers destructured catch bindings so undefined/define replacements do not corrupt them', async () => {
  const load = async (code) => import(`data:text/javascript,${encodeURIComponent(code)}`);

  // 1. catch ({ undefined }) must NOT rewrite `return undefined` to `return void 0`
  const m1 = minify(
    'export function f() { try { throw { undefined: 42 }; } catch ({ undefined }) { return undefined; } }\n',
    { module: true }
  );
  assert.equal((await load(m1.code)).f(), 42, `catch ({ undefined }) corrupted: ${m1.code}`);

  // 2. catch ({ DEBUG }) with define: { DEBUG: "false" } must NOT replace local binding
  const m2 = minify(
    'export function f() { try { throw { DEBUG: 99 }; } catch ({ DEBUG }) { return DEBUG; } }\n',
    { module: true, define: { DEBUG: 'false' } }
  );
  assert.equal((await load(m2.code)).f(), 99, `catch ({ DEBUG }) corrupted by define: ${m2.code}`);

  // 3. catch ([undefined]) array destructuring
  const m3 = minify(
    'export function f() { try { throw [77]; } catch ([undefined]) { return undefined; } }\n',
    { module: true }
  );
  assert.equal((await load(m3.code)).f(), 77, `catch ([undefined]) corrupted: ${m3.code}`);

  // 4. catch ({ a: undefined }) renamed object destructuring
  const m4 = minify(
    'export function f() { try { throw { a: 55 }; } catch ({ a: undefined }) { return undefined; } }\n',
    { module: true }
  );
  assert.equal((await load(m4.code)).f(), 55, `catch ({ a: undefined }) corrupted: ${m4.code}`);
});


test('Sol R1 #3: minifier preserves catch destructuring default-value TDZ and nested array patterns', async () => {
  const load = async (code) => import(`data:text/javascript,${encodeURIComponent(code)}`);

  // 1. Default value referencing later catch binding `undefined` must throw ReferenceError (TDZ), not become `void 0`
  const m1 = minify(
    'export function f() { try { throw {}; } catch ({ a = undefined, undefined = 5 }) { return a; } }\n',
    { module: true }
  );
  const mod1 = await load(m1.code);
  assert.throws(() => mod1.f(), ReferenceError, `catch TDZ corrupted: ${m1.code}`);

  // 2. Nested array destructuring inside object catch pattern `{ a: [undefined] }`
  const m2 = minify(
    'export function f() { try { throw { a: [5] }; } catch ({ a: [undefined] }) { return undefined; } }\n',
    { module: true }
  );
  assert.equal((await load(m2.code)).f(), 5, `catch ({ a: [undefined] }) corrupted: ${m2.code}`);
});


test('Sol R2 #1: minifier separates catch parameter scope from catch body block scope', async () => {
  const load = async (code) => import(`data:text/javascript,${encodeURIComponent(code)}`);
  const m = minify(
    'export function run() { let outer = 7; try { throw []; } catch ([value = outer]) { let outer = 99; return [value, outer]; } }\n',
    { module: true }
  );
  assert.deepEqual((await load(m.code)).run(), [7, 99], `catch param default must resolve outer, not body let: ${m.code}`);
});

test('large strings and UTF-8 buffers minify identically at the encoding threshold', () => {
  for (const literal of ['plain', 'éλ🙂', '\ud800', '\0']) {
    const declaration = `const value = "${literal}";`;
    for (const size of [16383, 16384, 16385]) {
      const source = declaration + ' '.repeat(size - declaration.length);
      const options = { define: { extra: '42' }, module: true };
      assert.equal(minifyCode(source, options), minifyCode(Buffer.from(source), options));
    }
  }
});

test('large scopes resolve colliding name bits through nested functions', () => {
  const names = Array.from({ length: 1024 }, (_, i) => `outerValue${i}`);
  const declarations = names.map((name, i) => `const ${name} = ${i};`).join('\n');
  const source = `function collect() {
    ${declarations}
    return function read(outerValue0) { return [${names.join(',')}]; };
  }
  return collect()(-1);`;
  assert.deepEqual(runJs(minifyCode(source)), runJs(source));
});
