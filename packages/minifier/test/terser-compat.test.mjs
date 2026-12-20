import test from 'node:test';
import assert from 'node:assert/strict';
import { minify } from '../dist/index.mjs';

function runJs(code) {
  return new Function(code)();
}

/* Terser / Test262 representative compression semantics suite */
const CASES = [
  ['labeled break/continue', 'let out = 0; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue outer; out += 1; } } return out;'],
  ['switch fallthrough & default', 'let r = []; for (const x of [1, 2, 3]) { switch (x) { case 1: r.push("a"); case 2: r.push("b"); break; default: r.push("c"); } } return r.join(",");'],
  ['try/catch/finally override', 'function f() { try { throw new Error("e"); } catch (e) { return e.message; } finally { /* keep */ } } return f();'],
  ['hoisted var in dead if(false)', 'function f() { if (false) { var x = 1; } return typeof x; } return f();'],
  ['regex vs division after block', 'let a = 10, b = 2; if (true) { a = 8; } /foo/.test("foo"); return a / b;'],
  ['template literal nested expressions', 'const n = 3; return `v=${`inner-${n + 1}`}`;'],
  ['optional chaining & nullish coalescing', 'const o = { a: { b: 0 } }; return [o?.a?.b ?? 9, o?.x?.y ?? 7];'],
  ['generator & yield*', 'function* g1() { yield 1; yield 2; } function* g2() { yield* g1(); yield 3; } return [...g2()];'],
  ['class static block & getter/setter', 'class C { static v = 1; static { this.v += 2; } get x() { return C.v; } } return new C().x;'],
  ['computed property & shorthand mix', 'const k = "id", val = 9; const o = { [k]: val, val }; return [o.id, o.val];'],
  ['ternary precedence with assign', 'let a = 0; const r = true ? (a = 5) : (a = 9); return [a, r];'],
  ['postfix increment ASI boundary', 'let a = 1, b = 2;\na\n++b;\nreturn [a, b];'],
];

for (const [name, src] of CASES) {
  test(`Terser/Test262 compat: ${name}`, () => {
    const expected = runJs(src);
    const min = minify(src).code;
    const actual = runJs(min);
    assert.deepEqual(actual, expected, `minified code diverged:\n${min}`);
  });
}

test('Differential regression: inner local const never shadows later-declared hoisted outer sibling function', () => {
  const src = `
    (function outer() {
      function first() {
        const res = second();
        const localAfter = 10;
        return res + localAfter;
      }
      function second() {
        return 32;
      }
      return first();
    })();
  `;
  const min = minify(src, { whitespace: true, syntax: true, identifiers: true });
  assert.equal(runJs('return ' + min.code), 42);
});
