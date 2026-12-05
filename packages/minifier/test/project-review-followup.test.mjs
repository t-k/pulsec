import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { minify } = require('../src/index.cjs');

function sameResult(source) {
  const expected = new Function(source)();
  const out = minify(source);
  let actual;
  try {
    actual = new Function(out.code)();
  } catch (err) {
    assert.fail(`${err.name}: ${err.message}\n${out.code}`);
  }
  assert.deepEqual(actual, expected, out.code);
  return out.code;
}

test('a label that shares a variable name is never renamed, wherever the labelled statement starts', () => {
  // After the `)` of an `if`/`for`/`while` head.
  sameResult('function f(lbl) { var n = 0; if (lbl) lbl: for (;;) { n++; break lbl; } return n; } return f(1);');
  sameResult('function f(lbl) { var n = 0; for (var i = 0; i < 2; i++) lbl: { n += lbl; if (i) break lbl; n += 10; } return n; } return f(1);');
  // After `else` and `do`.
  sameResult('function f(lbl) { var n = 0; if (!lbl) n = -1; else lbl: for (;;) { n++; break lbl; } return n; } return f(1);');
  sameResult('function f(lbl) { var n = 0; do lbl: { n += lbl; break lbl; } while (n < 3); return n; } return f(1);');
  // After another label and after a `case` clause.
  sameResult('function f(lbl) { var n = 0; outer: lbl: for (;;) { n++; break lbl; } return n; } return f(1);');
  sameResult('function f(lbl) { var n = 0; switch (lbl) { case 1: lbl: for (;;) { n++; break lbl; } } return n; } return f(1);');
  // A nested conditional operand that happens to be followed by `:` is still a variable reference.
  sameResult('function f(first, second, third) { return first ? second ? third : first : second; } return [f(1, 1, 5), f(1, 0, 5), f(0, 7, 5)];');
});

test('a function declared in a block does not capture or lose references to a same-named lexical binding', () => {
  sameResult('"use strict"; function f() { { let g = 1; { function g() { return 2; } return g(); } } } return f();');
  sameResult('"use strict"; function f() { let g = 1; { function g() { return 2; } g(); } return g; } return f();');
  // Sloppy code still sees the function after the block (Annex B).
  sameResult('function f(c) { if (c) { function inner() { return 5; } } return typeof inner === "function" ? inner() : 0; } return [f(1), f(0)];');
});

test('a named function expression binds its own name only inside itself', () => {
  sameResult('function f() { { let g = 1; var h = function g() { return g; }; return typeof h(); } } return f();');
  sameResult('function f() { let fact = 3; const r = (function fact(n) { return n ? n * fact(n - 1) : 1; })(4); return [r, fact]; } return f();');
  sameResult('function f() { const g = 1; return [function g() { return typeof g; }(), g]; } return f();');
  // A declaration keeps binding in the enclosing scope.
  sameResult('function f() { function g() { return 1; } return g() + (function () { return g(); })(); } return f();');
  // `return` followed by a line break ends the statement, so the function after it is a declaration.
  sameResult('function f() {\n  if (false) return\n  function later() { return 1; }\n  return later();\n}\nreturn f();');
  // Mangled names of the expression and of an outer binding it reads must not collide.
  const code = sameResult('function f() { const outerValue = 41; const h = function selfName(n) { return n ? selfName(0) + outerValue : 1; }; return h(1); } return f();');
  assert.ok(!code.includes('selfName') && !code.includes('outerValue'), code);
});

test('function declarations and expressions are told apart by what precedes the keyword', () => {
  // Declarations: after a call or an index on the previous line (ASI), a directive without `;`, and a `case` clause.
  sameResult('function f() { var calls = 0; function tick() { calls++; } tick()\nfunction later() { return calls + 1; }\nreturn later(); } return f();');
  sameResult('function f() { var list = [5]; var first = list[0]\nfunction later() { return first + 1; }\nreturn later(); } return f();');
  sameResult('function f() { "use strict"\nfunction later() { return 3; }\nreturn later(); } return f();');
  sameResult('function f(k) { switch (k) { case 1: function inCase() { return 4; } return inCase(); } return 0; } return f(1);');
  // Expressions: `async function`, and the branch of a conditional after `:`.
  sameResult('function f() { { let g = 1; var h = async function g() { return typeof g; }; return h().constructor === Promise; } } return f();');
  sameResult('function f(c) { { let g = 1; var h = c ? 0 : function g() { return typeof g; }; return [h(), g]; } } return f(0);');
  sameResult('function f() { { let g = 1; return function g() { return typeof g; }(); } } return f();');
  // After a block's `}` the keyword starts a declaration.
  sameResult('function f() { if (f) {}\n function later() { return 5; } return later(); } return f();');
  // `async function` expression: the name and the reference inside it are renamed together.
  const asyncCode = minify('function f() { { let g = 1; var h = async function g() { return g; }; return h; } } return f();').code;
  assert.match(asyncCode, /async function (\w+)\(\)\{return \1\}/, asyncCode);
  // A function expression inside a block is not a block-level declaration: its name is still mangled.
  for (const head of ['return function', 'return async function', 'var h = async function']) {
    const src = `function f(c) { if (c) { ${head} longSelfName(n) { return n ? longSelfName(0) : 1; }; } return 0; } return typeof f(1);`;
    const code = sameResult(src);
    assert.ok(!code.includes('longSelfName'), code);
  }
});
