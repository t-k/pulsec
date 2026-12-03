import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { minify, minifyCode } from '../src/index.mjs';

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
