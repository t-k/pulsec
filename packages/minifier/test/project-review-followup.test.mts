import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { minify } = require('../dist/index.cjs');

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

test('line breaks that end a statement are honoured before a function or a label', () => {
  sameResult('function f(n) { n++\nfunction g() { return n; }\nreturn g(); } return f(1);');
  sameResult('function f(n) { n--\nfunction g() { return n; }\nreturn g(); } return f(1);');
  sameResult('function f() { if (false) return\nasync function fx() {}\nreturn typeof fx; } return f();');
  sameResult('function f(lbl) { let n = 0; n++\nlbl: for (;;) { break lbl; } return n; } return f(1);');
  sameResult('function f(lbl) { let n = [0]; n[0]\nlbl: for (;;) { break lbl; } return lbl; } return f(1);');
  // An operand on a new line is still part of the conditional, not a label.
  sameResult('function f(cond, value, other) { return cond ? 1 +\n value : typeof\n other; } return [f(1, 2, 3), f(0, 2, 3)];');
});

test('a function expression named arguments keeps the arguments object', () => {
  sameResult('return (function arguments() { return arguments.length; })(1, 2);');
});

test('a block-level function in a strict inner function does not hide the outer binding it shadows only in sloppy code', () => {
  sameResult('function outer(shared) { return (function () { "use strict"; { function shared() {} } return shared; })(); } return outer(42);');
  sameResult('function outer(shared) { return (function () { { function shared() { return 7; } } return typeof shared; })(); } return outer(42);');
});

test('a comma inside a template substitution does not end a parameter default', () => {
  sameResult('function q() { const PI = 1; const mk = (a = PI, b = `${0, Math.PI}`) => [a, typeof b]; return mk(); } return q();');
  sameResult('function q(v = `${1, 2}-${[3, 4].length}`, w = v) { return [v, w]; } return q();');
});

test('an operand of a conditional or a case clause that starts on a new line is never taken for a label', () => {
  // Prefix `++` / `--` before a line break: the name after it is the operand, not a label.
  assert.equal(sameResult('function f(c, longName) { return c ? ++\nlongName : 0; } return f(true, 2);'), 'function f(e,t){return e?++t:0}return f(!0,2);');
  sameResult('function f(c, longName) { return c ? --\nlongName : 0; } return f(true, 2);');
  sameResult('function f(c, longName) { return c ? longName++ : 0; } return f(true, 2);');
  sameResult('function f(c, longName) { return c ? longName-- : 0; } return f(true, 2);');
  // Every other way the middle operand can reach a name on a new line.
  for (const middle of [
    'other\n+ longName', 'other +\nlongName', '(other,\nlongName)', '!\nlongName', '-\nlongName', 'typeof\nlongName',
    'void\nlongName', 'other ||\nlongName', 'other - -\nlongName', 'other++ +\nlongName', 'other ? 1 :\nlongName',
    '(other)\n? 1 : longName', '`${other}` +\nlongName', 'other[0] ??\nlongName', '[other][0] in\nlongName',
    '/x/.test(other) ||\nlongName', '"s" +\nlongName', '1 +\nlongName', 'other\n.x ||\nlongName',
  ]) {
    const code = sameResult(`function f(c, longName, other) { return c ? ${middle} : 0; } return [f(true, [2], [3]), f(false, [2], [3])];`);
    assert.ok(!code.includes('longName'), code);
  }
  // The same in a `case` clause, whose `:` is not a conditional's.
  for (const expr of ['++\nlongName', '--\nlongName', '1 +\nlongName', '\nlongName', 'longName', 'z ? 9 : longName', 'z ? 9 :\nlongName', '(z)\n|| longName']) {
    const code = sameResult(`function f(k, longName, z) { switch (k) { case 5: case ${expr}: return 1; default: return 7; } } return [f(1, 2, 0), f(2, 2, 0), f(3, 2, 0), f(5, 2, 0)];`);
    assert.ok(!code.includes('longName'), code);
  }
  // A label right after a `case` clause, and an object key after a method named `case`.
  sameResult('function f(k, lbl) { switch (k) { case 2: lbl: for (;;) { break lbl; } return lbl; } return 0; } return f(2, 8);');
  sameResult('function f(n, lbl) { var o = { case() { return n; },\nlbl: lbl, n: n }; return o.case() + o.lbl + o.n; } return f(1, 2);');
  // Statement position: postfix ends the statement, prefix on its own line applies to the next name.
  sameResult('function f(n, lbl) { n++\nlbl: for (;;) { break lbl; } return n + lbl; } return f(1, 2);');
  sameResult('function f(n, lbl) { n--\nlbl: for (;;) { break lbl; } return n + lbl; } return f(1, 2);');
  sameResult('function f(n, lbl) { n\n++\nlbl\nreturn [n, lbl]; } return f(1, 2);');
  sameResult('function f(n, lbl) { n\n--\nlbl\nreturn [n, lbl]; } return f(1, 2);');
});

test('a label after a statement closed by a line break keeps its name', () => {
  for (const before of [
    'if (false) return', 'var s = `a`', 'var s = `a${lbl}b`', 'var s = /x/', 'var s = {}', 'var s = lbl', 'var s = (lbl)',
    'var s = function () {}', 'var of = 1; of', 'var s = () => lbl', 'var s = 1', 'var s = "t"', 'var s = [lbl]', 's = lbl++',
    'var s = lbl ? 1 : 2', 'var s = this', 'var s = null', 'debugger',
  ]) {
    sameResult(`var s; function f(lbl) { ${before}\nlbl: for (;;) { break lbl; } return [1, lbl]; } return f(1);`);
  }
  sameResult('function f(lbl) { for (;;) { break\nlbl: for (;;) { break lbl; } } return lbl; } return f(1);');
  sameResult('function f(lbl) { var n = 0; lbl\nlbl: for (;;) { if (n++) break lbl; continue lbl; } return n; } return f(0);');
  // Labels inside a function that is itself an operand of a conditional.
  sameResult('function f(lbl, c) { return c ? () => { lbl: for (;;) { break lbl; } return lbl; } : lbl; } return [f(1, 1)(), f(2, 0)];');
  sameResult('function f(lbl, c) { return c ? function () { lbl: for (;;) { break lbl; } return lbl; } : lbl; } return [f(1, 1)(), f(2, 0)];');
  // Conditionals around templates, object literals and optional chaining still rename their operands.
  for (const body of [
    'c ? `${c ? lbl : 0}` : lbl', 'c ? `${lbl}` ? lbl : 0 : lbl', 'c ? { lbl: lbl } : { c: lbl }', 'c ? { ["k"]: lbl } : [lbl]',
    'c ?.5 + lbl:lbl', 'c?.x ? c ?? lbl : lbl',
  ]) {
    const code = sameResult(`function f(lbl, c) { return ${body}; } return [f(1, { x: 1 }), f(2, 0)];`);
    assert.match(code, /^function f\(e,t\)/, code);
    assert.ok(!/\blbl\b(?!:)/.test(code), code);
  }
});

test('a contextual keyword used as a variable does not turn the function declaration after it into an expression', () => {
  for (const name of ['of', 'await', 'yield', 'async', 'let', 'get', 'set', 'static', 'from', 'as', 'target', 'meta', 'accessor', 'using']) {
    sameResult(`function f(${name}) { ${name}\nfunction named() { return ${name}; } return named(); } return f(5);`);
    sameResult(`function f(${name}) { var x = ${name}\nfunction named() { return ${name} + x; } return named(); } return f(5);`);
    sameResult(`function f(${name}) { ${name}\nclass Named {} return [typeof Named, ${name}]; } return f(5);`);
    // `let` followed by a name on the next line is a declaration of that name, which is an error here.
    if (name !== 'let') {
      sameResult(`function f(${name}) { ${name}\nasync function named() {} return typeof named + ${name}; } return f(5);`);
      sameResult(`function f(${name}, other) { ${name}\nother++\nreturn ${name} + other; } return f(5, 1);`);
    }
    sameResult(`function f(${name}) { if (${name}) { ${name}\nfunction named() { return ${name}; } } return named(); } return f(5);`);
  }
  // `let` on its own line before a reserved word is an expression statement, not a declaration.
  sameResult('function f(let) { let\nif (let) return let + 1; } return f(5);');
  sameResult('function f(let) { let\nvar x = let\nreturn x; } return f(5);');
  sameResult('function f(let) { let\nnew Object\nreturn let; } return f(5);');
  sameResult('function f(let) { return let instanceof Object; } return f({});');
  sameResult('function f() { let\nfoo = 3\nreturn foo; } return f();');
  sameResult('function f() { let async = 1, get = 2, set = 3, of = 4, yield = 5, await = 6, static = 7; return async + get + set + of + yield + await + static; } return f();');
  // As operators these words still take a function expression, whose name stays inside it.
  sameResult('function f() { { let named = 7; for (var x of function named() { return [typeof named]; }()) return [x, named]; } } return f();');
  sameResult('function* f() { let named = 7; const r = yield function named() { return typeof named; }; return [r, named]; } const g = f(); const h = g.next().value; return [h(), g.next(3).value];');
  sameResult('function f() { { let named = 1; var r = "a" in function named() { return named; }; return [r, named]; } } return f();');
  // A function written directly in a template substitution is an expression as well.
  sameResult('function wrap() { var named = 4; function outer() { if (!named) return `${function named() {}}`; return named; } return outer(); } return wrap();');
  sameResult('function f(named) { var s = `a`\nfunction other() { return named; }\nreturn [s, other()]; } return f(5);');
  const code = minify('async function f() { { let named = 7; const r = await function longSelfName() { return typeof longSelfName; }(); return [r, named]; } }').code;
  assert.ok(!code.includes('longSelfName'), code);
});

test('the name arguments is never renamed or bound to an outer function', () => {
  const kinds = {
    'function expression': '(function () { return arguments.length; })(1, 2)',
    'named function expression': '(function arguments() { return arguments.length; })(1, 2)',
    'function declaration': '(function () { function inner() { return arguments.length; } return inner(1, 2, 3); })()',
    'method': '({ m() { return arguments.length; } }).m(1, 2)',
    'getter': '({ get m() { return arguments.length; } }).m',
    'class method': 'new (class { m() { return arguments.length; } })().m(1, 2)',
    'arrow': '(() => arguments)()',
    'arrow with a block': '(() => { return arguments; })()',
    'arrow in a function': '(function () { return (() => arguments.length)(); })(1, 2)',
    'default parameter': '(function (a = arguments.length) { return a; })(undefined, 2)',
    'arrow in a default parameter': '(function (a = () => arguments.length) { return a(); })(undefined, 2)',
  };
  for (const [kind, expr] of Object.entries(kinds)) {
    for (const outer of [
      `function outer(arguments) { return [${expr}, arguments]; }`,
      `function outer() { return [${expr}, arguments.length]; }`,
      `function outer() { var arguments; return [${expr}, arguments.length]; }`,
      `function outer() { var arguments = [7]; return [${expr}, arguments]; }`,
      `function outer() { let arguments = [7]; return [${expr}, arguments]; }`,
      `function outer() { try { throw [1, 2, 3]; } catch (arguments) { return [${expr}, arguments]; } }`,
      `function outer(longParam) { return [${expr}, longParam, arguments[0]]; }`,
    ]) {
      const code = sameResult(`${outer} return outer(42);`);
      assert.ok(code.includes('arguments'), `${kind}: ${code}`);
    }
  }
  sameResult('function outer() { function arguments() { return arguments.length; } return arguments(1, 2, 3); } return outer(1, 2);');
  sameResult('function outer() { var arguments; return arguments.length; } return outer(1, 2);');
  // Other names in the same functions are still shortened.
  assert.equal(minify('function outer(longParam) { return arguments[0] + longParam; }').code, 'function outer(e){return arguments[0]+e}');
});

test('a comma inside a template substitution does not end a declarator, an arrow body or a pattern default', () => {
  for (const body of [
    '{ const s = `${0, longParam}`; return s; }',
    'var s = `${0, longParam}`; return s;',
    'const f = (p) => `${0, p}${longParam}`; return f(3);',
    'const f = p => `${0, p}${longParam}`; return f(3);',
    'const f = p => `${0, p}${longParam}`, g = 2; return f(3) + g;',
    'const f = p => `${ `${0, p}` }${longParam}`; return f(3);',
    'for (let i = 0; i < 1; i++) var s = `${0, i}${longParam}`; return s;',
    'let a = 1, b = `${a, longParam}`, c = 3; return [a, b, c];',
    'let { a = `${0, longParam}`, b = 2 } = {}; return [a, b];',
    'let [a = `${0, longParam}`, b = 2] = []; return [a, b];',
    'const f = ({ a = `${0, longParam}`, b = 2 }) => [a, b]; return f({});',
    'function f({ a = `${0, longParam}`, b = 2 }) { return [a, b]; } return f({});',
    'const f = (a, b = `${0, longParam}`, c = b) => [a, b, c]; return f(0);',
    // An arrow body ends at the `}` that closes the substitution it is written in.
    'const p = 5, tag = (s, fn, v) => fn(2) + v; return tag`${p => p + longParam}${p}`;',
    'const p = 5, tag = (s, fn, v) => fn(2) + v; return tag`${p => `${0, p}`}${p + longParam}`;',
  ]) {
    const code = sameResult(`function q(longParam) { ${body} } return q(1);`);
    assert.ok(!code.includes('longParam'), code);
  }
});

test('of is a variable everywhere except between the two sides of a for-of head', () => {
  for (const body of [
    'for (var i = 0; i < 1; i++) of[0]++; return of;',
    'for (var i = 0; i < 1; i++) {}\nof[0]++; return of;',
    'other\nof[0]++\nreturn of;',
    'var x = [other]\nof[0] += x.length; return of;',
    'if (other) of = [other]; return of;',
    'for (const x of of) other += x; return other;',
    'for (var of of of) other += of; return other;',
    'for (const [x] of [of]) other += x; return other;',
    'for ((other) of of) {} return other;',
    'var o = { m() {} }\nof && (other = 9); return other;',
  ]) {
    const code = sameResult(`function f(of, other) { ${body} } return f([1], 2);`);
    assert.match(code, /^function f\(e,t\)/, code);
    assert.ok(!/\bof\b(?! ?[\[et(])/.test(code), code);
  }
});

test('a line break after a postfix update stays when a bracket follows', () => {
  sameResult('function f(n, g) { n++\n(g)()\nreturn n; } return f(1, function () {});');
  sameResult('function f(n, g) { n--\n[g].length\nreturn n; } return f(1, 2);');
  sameResult('function f(n, g) { n++\n;(g)()\nreturn n; } return f(1, function () {});');
  // A prefix update on the next line still binds to what follows it.
  sameResult('function f(n, g) { n\n++\ng\nreturn [n, g]; } return f(1, 2);');
});

test('a lexical binding that keeps a block-level function out of the function scope is not renamed', () => {
  // Renaming the loop's `shared` would let the sloppy function-scoped binding appear and hide the outer one.
  sameResult('function wrap() { var shared = function () { return 4; }; function outer() { for (const shared of [1]) { { function shared() { return 9; } } } return shared(); } return outer(); } return wrap();');
  sameResult('function wrap() { var shared = function () { return 4; }; function outer() { { let shared = 1; { function shared() { return 9; } } } return shared(); } return outer(); } return wrap();');
  sameResult('function wrap() { var shared = function () { return 4; }; function outer() { try { throw 1; } catch (shared) { { function shared() { return 9; } } } return shared(); } return outer(); } return wrap();');
  // Without such a binding the function is visible after its block.
  sameResult('function wrap() { var shared = function () { return 4; }; function outer() { for (const other of [1]) { { function shared() { return 9; } } } return shared(); } return outer(); } return wrap();');
});

test('a prefix update before a line break is not read as a postfix one', () => {
  for (const op of ['++', '--']) {
    // The body of a concise arrow goes on after the operator.
    sameResult(`function f(count) { var g = (count, other) => ${op}\ncount; return [g(5, 1), count]; } return f(9);`);
    sameResult(`function f(count) { var g = count => ${op} // c\ncount; return [g(5), count]; } return f(9);`);
    sameResult(`function f(count) { var g = count => count${op}\ncount += 10\nreturn [g(5), count]; } return f(9);`);
    // The operand of a class field initializer is not the name of the next field.
    sameResult(`function f(count) { class A { x = ${op}\ncount } return [new A().x, count]; } return f(1);`);
    sameResult(`function f(count) { class A { x = count${op}\ncount = 2 } var a = new A(); return [a.x, a.count, count]; } return f(1);`);
    sameResult(`function f(count) { class A { static x = ${op}\ncount\nstatic get = 3 } return [A.x, A.get, count]; } return f(1);`);
    // A block on the line after a postfix update is a block, not an object literal.
    const code = sameResult(`function f(count) { count${op}\n{ var first = 1, longName = count; }\nreturn [first, longName, count]; } return f(1);`);
    assert.ok(!code.includes('longName'), code);
  }
});

test('a line break after the block body of an arrow function stays when the next line could continue an expression', () => {
  // An arrow function cannot be called, indexed, tagged or used as an operand: the line break ends the statement.
  const nextLines = ['(f)()', '[f][0]()', '`${f()}`', '/x/.test(f()), f()', '+f()', '-f()', '(f)(), (f)()', ';(f)()'];
  for (const arrow of ['() => { r++; }', 'async () => { r++; }', 'x => { r++; }', 'async x => { r++; }', '(x, y = { k: 1 }) => { r++; }']) {
    for (const next of nextLines) {
      // In a declarator initializer, as an assignment right-hand side and as a plain expression statement.
      sameResult(`let r = 0; const f = ${arrow}\n${next}; return r;`);
      sameResult(`let r = 0, f; f = ${arrow}\n${next}; return r;`);
      sameResult(`let r = 0, f = () => { r += 10; }; ${arrow}\n${next}; return r;`);
      sameResult(`function g() { let r = 0; const longName = 1, f = ${arrow}\n${next}; return r + longName; } return g();`);
      sameResult(`function g() { let r = 0; const f = ${arrow}\n${next}\nreturn r; } return g();`);
    }
  }
  assert.equal(minify('let r=0;const f=()=>{r++}\n(f)();return r;').code, 'let r=0;const f=()=>{r++}\n(f)();return r;');
  // Real continuations keep behaving as the source does: these `}` are followed by a call or an index.
  for (const src of [
    'let r = 0; const v = function () { r++; return () => 7; }\n(1)(); return [r, v];',
    'let r = 0; const v = { k: () => 7 }\n["k"](); return [r, v];',
    'let r = 0; const v = { k: 5 }\n.k; return [r, v];',
    'let r = 0; const v = class { static k = 3 }\n["k"]; return [r, v];',
    'let r = 0; const v = (() => { r++; return 2; })\n(); return [r, v];',
    'let r = 0; const v = function () { return 5; }\n`t`; return [r, v];',
    'let r = 0; const v = { valueOf() { return 4; } }\n+ 1; return [r, v];',
    'let r = 0; if (!r) { r += 2; }\n(function () { r++; })(); return r;',
    'let r = 0; if (!r) r += 2\n;[1].forEach(() => { r++; }); return r;',
    'let r = 0; for (const x of [1]) { r += x; }\n[1].forEach(() => { r++; }); return r;',
    'let r = 0; const f = () => { r++; }, g = 2\nf(); return [r, g];',
  ]) {
    sameResult(src);
  }
});

function sameResultWith(options, source) {
  const expected = new Function(source)();
  const out = minify(source, options);
  let actual;
  try {
    actual = new Function(out.code)();
  } catch (err) {
    assert.fail(`${err.name}: ${err.message}\n${out.code}`);
  }
  assert.deepEqual(actual, expected, out.code);
  return out.code;
}

async function sameAsyncResult(source, options = {}) {
  const expected = await new Function(source)();
  const out = minify(source, options);
  let actual;
  try {
    actual = await new Function(out.code)();
  } catch (err) {
    assert.fail(`${err.name}: ${err.message}\n${out.code}`);
  }
  assert.deepEqual(actual, expected, out.code);
  return out.code;
}

test('the operand of a prefix update can be an object literal, whose property names stay', () => {
  for (const op of ['++', '--']) {
    sameResult(`function f(longValue) { return ${op}{ longValue }.longValue; } return f(3);`);
    sameResult(`function f(longValue) { return ${op}\n{ longValue }.longValue; } return f(3);`);
    sameResult(`function f(longValue) { var o = { longValue }; ${op}{ o }.o.longValue; return o; } return f(3);`);
    sameResult(`function f(longValue) { return typeof ${op}{ longValue, other: longValue }.other; } return f(3);`);
    sameResult(`function f(longValue) { return ${op}[longValue][0] + ${op}(longValue); } return f(3);`);
    // Right after the `${` of a template the operator is a prefix one as well.
    sameResult(`function f(longValue) { return \`t\${${op}{ longValue }.longValue}u\`; } return f(3);`);
    sameResult(`function f(longValue) { return \`t\${${op}\n{ longValue }.longValue}u\`; } return f(3);`);
    sameResult(`function f(longValue) { var g = longValue => \`t\${${op}\nlongValue}u\`; return [g(7), longValue]; } return f(3);`);
    // After a postfix update a line break ends the statement: the brace opens a block.
    sameResult(`function f(count) { count${op}\n{ var first = 1, longName = count; }\nreturn [first, longName, count]; } return f(1);`);
    sameResult(`function f(count, lbl) { count${op}\n{ lbl: for (;;) { break lbl; } }\nreturn [count, lbl]; } return f(1, 2);`);
  }
});

test('a line break hidden behind a kept legal comment still ends the statement', () => {
  const keep = { keepLegalComments: true };
  // The comment sits after the break, spans it, or comes before it.
  for (const gap of ['\n/*!keep*/', '\n/*!keep*/ /*!more*/', ' /*!ke\nep*/ ', ' /*!keep*/\n', '\n/*!keep*/\n', ' /*!a*/ /*!b\nc*/ /*!d*/ ']) {
    for (const src of [
      `function f() { if (false) return${gap}function named() { return 7; } return named(); } return f();`,
      `function f() { if (false) return${gap}async function named() { return 7; } return typeof named; } return f();`,
      `function f(n) { n++${gap}function named() { return n; } return named(); } return f(1);`,
      `function f(n, lbl) { n++${gap}lbl: for (;;) { break lbl; } return [n, lbl]; } return f(1, 2);`,
      `function f(n, m) { n${gap}++m\nreturn [n, m]; } return f(1, 2);`,
      `function f(n, m) { n = m${gap}m = 5\nreturn [n, m]; } return f(1, 2);`,
      `function f(n, m) { var g = n => n${gap}m++\nreturn [g(3), m]; } return f(1, 2);`,
      `function f(n, m) { var g = () => { n++; }${gap}(m)\nreturn [typeof g, n]; } return f(1, 2);`,
      `function f(n, m) { n++${gap}(m)\nreturn [n, m]; } return f(1, 2);`,
      `function f(n, m) { n++${gap}{ var first = 1, longName = m; }\nreturn [first, longName, n]; } return f(1, 2);`,
      `function f(n) { var of = n; of${gap}function named() { return of; } return named(); } return f(1);`,
      `function f(let) { let${gap}function named() { return let; } return named(); } return f(1);`,
      `function f(n) { n${gap}class Named {} return [typeof Named, n]; } return f(1);`,
      `function f(n) { if (n) return${gap}{ lab: function named() { return 7; } } return named(); } return f(0);`,
      `function f(n) { class A { x = n${gap}y = 2 } var a = new A(); return [a.x, a.y]; } return f(1);`,
      `function f(n) { const first = n${gap}let second = 2\nreturn [first, second]; } return f(1);`,
    ]) {
      const code = sameResultWith(keep, src);
      assert.ok(code.includes('/*!'), code);
      // The same source without the option must agree as well.
      sameResult(src);
    }
  }
  // A comment with no line break around it changes nothing.
  sameResultWith(keep, 'function f(n) { return /*!keep*/ function named() { return typeof named; }() + n; } return f(1);');
  sameResultWith(keep, 'function f(n, m) { return n /*!keep*/ ++ + m; } return f(1, 2);');
});

test('a brace on the line after return or yield opens a block', () => {
  sameResult('function f() { if (false) return\n{ lab: function named() { return 7; } } return named(); } return f();');
  sameResult('function f(lab) { if (!lab) return\n{ lab: for (;;) { break lab; } } return lab; } return f(3);');
  sameResult('function f(yield) { yield\n{ lab: function named() { return yield; } } return named(); } return f(3);');
  sameResult('function* g(longValue) { var r = yield\n{ lab: var later = longValue; }\nreturn [r, later]; } var it = g(4); it.next(); return it.next(9).value;');
  // On the same line it is an object literal.
  sameResult('function f(longValue) { return { longValue }; } return f(3);');
  sameResult('function* g(longValue) { var r = yield { longValue }; return r; } var it = g(4); return [it.next().value, it.next(9).value];');
});

test('await and of as operators take a named function expression on the next line', async () => {
  await sameAsyncResult('async function f() { const named = 7; const r = await\nfunction named() { return 2; }(); return [r, named]; } return f();');
  await sameAsyncResult('async function f() { { let named = 7; const r = await\nasync function named() { return typeof named; }(); return [r, named]; } } return f();');
  await sameAsyncResult('var named = 7; return (async () => { const r = await\nfunction named() { return 2; }(); return [r, named]; })();');
  await sameAsyncResult('async function f(named) { const g = async () => await\nfunction named() { return typeof named; }(); return [await g(), named]; } return f(7);');
  sameResult('function f() { const named = 7; let out; for (const x of\nfunction named() { return [typeof named]; }()) out = x; return [out, named]; } return f();');
  sameResult('function f(of) { const named = 7; let out; for (of of\nfunction named() { return [typeof named]; }()) out = of; return [out, named]; } return f();');
  // `await` as a plain variable: the function after the line break is a declaration, also next to an outer binding.
  sameResult('function wrap() { var named = 1; function f(await) { await\nfunction named() { return await; } return named(); } return [f(5), named]; } return wrap();');
  sameResult('function wrap() { var named = 1; function f(await) { if (await) { await\nfunction named() { return await; } } return named(); } return [f(5), named]; } return wrap();');
  // Other names around an ambiguous `await` are still shortened.
  const code = await sameAsyncResult('async function f(longValue) { const r = await\nfunction named() { return longValue; }(); return r; } return f(4);');
  assert.ok(!code.includes('longValue'), code);
  // Module code: `await` is always the operator, so the name is free to be shortened.
  const mod = minify('const named = 7; const r = await\nfunction named() { return typeof named; }(); export { r, named };', { module: true }).code;
  assert.match(mod, /function (\w+)\(\)\{return typeof \1\}/, mod);
});

test('the head of a for loop does not see what the loop body declares', () => {
  sameResult('function f(items) { let n = 0; for (const x of [items]) { const items = x; n += items.length; } return n; } return f([1, 2]);');
  sameResult('function f(items) { let n = 0; for (const x in items) { let items = x; n += items; } return n; } return f({ a: 1 });');
  sameResult('function f(limit) { let n = 0; for (let i = 0; i < limit; i++) { const limit = 10; n += limit; } return n; } return f(2);');
  sameResult('function f(helper) { let n = 0; for (const x of [helper()]) { class helper {} n += x; } return n; } return f(() => 3);');
  sameResult('function f(helper) { "use strict"; let n = 0; for (const x of [helper()]) { function helper() { return 9; } n += x + helper(); } return n; } return f(() => 3);');
  // The loop variable is still visible in the body, closures included, and still shortened.
  const code = sameResult('function f(list) { const fns = []; for (let index = 0; index < list.length; index++) { const item = list[index]; fns.push(() => item + index); } return fns.map(g => g()); } return f([5, 6]);');
  assert.ok(!code.includes('index') && !code.includes('item'), code);
  sameResult('function f(list) { let n = 0; for (const g of list) { { function g() { return 9; } } n += typeof g === "number" ? g : 100; } return n; } return f([1, 2]);');
});

test('a class or function header inside a concise arrow body is not ended by a line break before its body', () => {
  // `N` marks every token boundary of the header where the line break is tried.
  const headers = {
    'classN{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNKN{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNKNextendsNObjectN{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNextendsNObjectN{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNextendsN(0, Object)N{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNextendsNmix(longValue)N{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNextendsNclass {}N{ m() { return longValue; } }': 'new (g(5))().m()',
    'classNKNextendsNmix`t`N{ m() { return longValue; } }': 'new (g(5))().m()',
    'functionNinnerN(a)N{ return longValue; }': 'g(5)()',
    'functionN(a)N{ return longValue; }': 'g(5)()',
    'functionN*NinnerN()N{ yield longValue; }': 'g(5)().next().value',
    'async functionNinnerN()N{ return longValue; }': 'typeof g(5)',
    '(a) =>N{ return longValue; }': 'g(5)()',
    'a =>N{ return longValue; }': 'g(5)()',
    'async (a) =>N{ return longValue; }': 'typeof g(5)',
    '({ m()N{ return longValue; } })': 'g(5).m()',
    '({ get mN()N{ return longValue; } })': 'g(5).m',
    '({ set mN(v)N{ this.v = v + longValue; } })': '(o => (o.m = 1, o.v))(g(5))',
    '({ async mN()N{ return longValue; } })': 'typeof g(5).m',
    '(() => { if (longValue)N{ return longValue; } return 0; })': 'g(5)()',
    '(() => { for (;;)N{ return longValue; } })': 'g(5)()',
    '(() => { tryN{ return longValue; } finallyN{ } })': 'g(5)()',
  };
  for (const [header, use] of Object.entries(headers)) {
    const parts = header.split('N');
    for (let at = 0; at < parts.length; at++) {
      // One boundary broken at a time (`at === 0`: none), then all of them.
      const one = parts.map((part, i) => part + (i === parts.length - 1 ? '' : (i + 1 === at ? '\n' : ' '))).join('');
      const all = parts.join('\n');
      for (const expr of at === 0 ? [one, all] : [one]) {
        for (const src of [
          `function mix() { return Object; } const g = (longValue) => ${expr}; return ${use};`,
          `function mix() { return Object; } const g = longValue => ${expr}\nreturn ${use};`,
          `function f(mix) { const g = (longValue) => ${expr}, other = 1; return [${use}, other]; } return f(() => Object);`,
          `function f(mix) { class A { static g = (longValue) => ${expr}\nstatic other = 2 } const g = A.g; return [${use}, A.other]; } return f(() => Object);`,
          `function f(mix, longValue) { class A { static made = ${expr}\nstatic other = 2 } const g = () => A.made; return [${use}, A.other]; } return f(() => Object, 5);`,
          `function f(mix, longValue) { var made = ${expr}\nvar other = 2; const g = () => made; return [${use}, other]; } return f(() => Object, 5);`,
          `function f(mix) { let g; for (let i = 0; i < 1; i++) g = (longValue) => ${expr}\nreturn [${use}]; } return f(() => Object);`,
          `function f(mix) { let g; if (mix) { g = (longValue) => ${expr} } return [${use}]; } return f(() => Object);`,
          `function f(mix) { const g = [(longValue) => ${expr}][0], h = \`\${(longValue) => ${expr}}\`; return [${use}, typeof h]; } return f(() => Object);`,
        ]) {
          const code = sameResult(src);
          assert.ok(!code.includes('longValue'), code);
        }
      }
    }
  }
  // `extends` and a base class on their own lines in a field initializer are not field names.
  sameResult('function f(longBase) { class A { static made = class extends\nlongBase\n{ }\nstatic other = 2 } return [new A.made() instanceof longBase, A.other]; } return f(Object);');
  sameResult('function f(longBase) { class A { static made = class\nextends\nlongBase { }\nstatic other = 2 } return [new A.made() instanceof longBase, A.other]; } return f(Object);');
});

test('after a complete concise arrow body a brace on the next line starts a block', () => {
  for (const body of [
    '({ class: x }).class', 'x', 'x.function', '[x][0]', 'f2(x)', '`${x}`', 'x++', 'class { static v = x }.v',
    'function () { return x; }()', '(class {})', '(function () {})', 'x ? { class: x }.class : 0',
    'class K extends class {} {}', 'class extends {}.constructor {}', 'function* inner() {}', 'x.class', 'x?.extends',
    'async', 'x.async', 'x.of', 'x.new', 'of', 'yield', 'await', 'x + of', '[of][0]',
  ]) {
    sameResult(`function f2(v) { return v; } let r = 0; const x = 4, async = 1, of = 2, yield = 3, await = 5; const g = (x) => ${body}\n{ r = x; }\nreturn [typeof g(9), r];`);
    sameResult(`function w(f2) { let r = 0; const x = 4, async = 1, of = 2, yield = 3, await = 5; const g = x => ${body}\n{ r = x; }\nreturn [typeof g(9), r]; } return w(v => v);`);
    sameResult(`function w(f2, of, yield, await, async) { let r = 0; const x = 4; const g = x => ${body}\n{ r = x; }\nreturn [typeof g(9), r]; } return w(v => v, 2, 3, 5, 1);`);
  }
});

test('await on the line before an operand continues the body of an async concise arrow', async () => {
  for (const head of ['async (x) =>', 'async x =>', 'async (x, y = [1]) =>']) {
    const src = `return function w(x) { const g = ${head} await\n{ v: x }.v; return g(5); }(4);`;
    const out = minify(src).code;
    assert.equal(await new Function(out)(), await new Function(src)(), out);
  }
});

test('members spelled class, function or extends do not start a class or function head', () => {
  for (const src of [
    'const o = { class: x }; { r = x; } return [o.class, r];',
    'const o = { class() { r = x; return x; } }; return [o.class(), r];',
    'const o = { function: x, extends: x }; { r = x; } return [o.function, o.extends, r];',
    'const o = { async function() { r = x; }, get class() { return x; }, set extends(v) { r += v; } }; o.function(); o.extends = 7; return [o.class, r];',
    'class A { class() { r = x; return x; } } return [new A().class(), r];',
    'class A { static class() { r = x; return x; } } return [A.class(), r];',
    'class A { get class() { r = x; return x; } } return [new A().class, r];',
    'class A { static class\n= x; static { r = x; } } return [A.class, r];',
    'class A { function() { r = x; return x; } static extends() { return x; } } return [new A().function(), A.extends(), r];',
    'class A { function = x; extends = x; m() { r = x; return this.function + this.extends; } } return [new A().m(), r];',
  ]) {
    sameResult(`function w(longFn) { let r = 0; const x = 4; ${src} } return w(v => v);`);
  }
});

test('the body of a class is found behind a heritage that holds braces of its own', () => {
  // `static` is a variable of the enclosing sloppy function: renaming the modifier breaks the class.
  for (const heritage of [
    'class extends mix() {}', 'mix({ a: 1 })', 'mix(() => { return 1; })', 'function () {}', '{}.constructor',
    'mix`a${{}}b`', '(class { static t = get })', 'class extends class {} {}', 'new class { constructor() { return Object; } }()',
  ]) {
    for (const head of ['class extends', 'class K extends', 'class\nextends\n', 'class K\nextends\n']) {
      const cls = `${head} ${heritage} { static s = get; static get g() { return get; } get = 2 }`;
      sameResult(`function f(static, get, mix) { const made = ${cls}; return [static, made.s, made.g, new made().get]; } return f(3, 4, () => Object);`);
      sameResult(`function f(static, get, mix) { const g = (get) => ${cls}\nconst made = g(4); return [static, made.s, made.g, new made().get]; } return f(3, 4, () => Object);`);
    }
  }
  sameResult('function f(static, get) { class A { m() { class B { static s = get } return B.s } static t = get } return [static, new A().m(), A.t]; } return f(3, 4);');
});

test('a comma on the next line continues the body of a braceless statement', () => {
  for (const stmt of ['do o\n, o.x\n while (0)', 'for (let i = 0; i < 1; i++) o\n, o.x', 'if (o) o\n, o.x\nelse o\n, o.y', 'lbl: o\n, o.x']) {
    sameResult(`function f(let, o) { ${stmt}\nlet named = 2; return named; } return f(1, {});`);
  }
  sameResult('function f(longName) { const fns = []; for (let i = 0; i < 2; i++) longName++\n, fns.push(() => i)\nreturn [longName, fns.map(g => g())]; } return f(1);');
});

test('removing a leading dead branch never turns a later string statement into a directive', () => {
  const strictProbe = 'return (function () { return this; })() === undefined;';
  for (const dead of ['if (false) {}', 'if (false) { x = 1; }', 'if (false) {}\n', 'if (false) {} if (false) {}']) {
    for (const str of ['"use strict"', "'use strict'", '"use strict";', '"other"; "use strict"', '"use strict"\n']) {
      // A function body, both with a simple and with a non-simple parameter list (where a new directive is a SyntaxError).
      sameResult(`function f(x) { ${dead} ${str}; ${strictProbe} } return f(1);`);
      sameResult(`function f(x = 1) { ${dead} ${str}; return [x, (function () { return this; })() === undefined]; } return f();`);
      sameResult(`const f = (x = 1) => { ${dead} ${str}; return [x, (function () { return this; })() === undefined]; }; return f();`);
      sameResult(`const o = { m(x = 1) { ${dead} ${str}; return [x, (function () { return this; })() === undefined]; } }; return o.m();`);
      // The top of the script (here the body of the Function).
      sameResult(`${dead} ${str}; ${strictProbe}`);
      // A class static block is not a function body; the result must still parse and behave the same.
      sameResult(`let r; class A { static { ${dead} ${str}; r = 1; } } return r;`);
      // Indirect eval runs the output as a real script.
      const script = `var x = 1; ${dead} ${str}; (function () { return this; })() === undefined;`;
      const out = minify(script).code;
      assert.equal((0, eval)(out), (0, eval)(script), out);
    }
  }
  // An else branch survives as a block, which cannot hold a directive.
  sameResult(`function f(x = 1) { if (false) {} else { "use strict"; } return [x, (function () { return this; })() === undefined]; } return f();`);
  // A leading dead branch before something other than a string is still removed.
  const code = minify('function f(x) { if (false) { x++; } return x; }').code;
  assert.ok(!code.includes('if'), code);
});

test('a binding named __proto__ keeps its name, so a shorthand property stays an own property', () => {
  sameResult('function f(__proto__) { return {__proto__}; } const o = f(3); return [Object.keys(o), o.__proto__, Object.getPrototypeOf(o) === Object.prototype];');
  sameResult('const f = (__proto__) => ({ __proto__, a: 1 }); return Object.keys(f(3));');
  sameResult('function f(v) { let __proto__ = v; return Object.keys({ __proto__ }); } return f(3);');
  sameResult('function f(v) { var __proto__ = v; return [Object.keys({ __proto__ }), Object.keys({ ["__proto__"]: __proto__ })]; } return f(3);');
  sameResult('function f(v) { const p = {}; const o = { __proto__: p }; let __proto__ = v; return [Object.getPrototypeOf(o) === p, Object.keys({ __proto__ })]; } return f(3);');
  // Destructuring reads the property either way.
  sameResult('function f(obj) { var { __proto__ = 1 } = obj; return [__proto__ === Object.prototype, Object.keys({ __proto__ })]; } return f({});');
  sameResult('function f(obj) { let __proto__; ({ __proto__ = 1 } = obj); return Object.keys({ __proto__ }); } return f(Object.create(null));');
  sameResult('function f(obj) { const { __proto__: p } = obj; return p === Object.prototype; } return f({});');
  sameResult('function f([__proto__]) { return Object.keys({ __proto__ }); } return f([3]);');
  sameResult('function f() { try { throw 3; } catch (__proto__) { return Object.keys({ __proto__ }); } } return f();');
  // Other names are still shortened.
  const code = minify('function f(longName) { return { longName }; }').code;
  assert.ok(!code.includes('longName:longName') && code.includes('longName:'), code);
});

test('undefined inside a with body, or where eval may declare it, is not rewritten', () => {
  const obj = '({ undefined: 42, longName: 10, DEBUG: 7 })';
  for (const body of [
    'with (obj) { return undefined; }',
    'with (obj) return undefined;',
    'with (obj) { { return [undefined, typeof undefined]; } }',
    'with (obj) { return (function () { return undefined; })(); }',
    'with (obj) { return (() => undefined)(); }',
    'with (obj) { return function () { return () => { return undefined; }; }()(); }',
    'with (obj) { return { m() { return undefined; } }.m(); }',
    'with (obj) { return class { static v = undefined; }.v; }',
    'with (obj) { return undefined === void 0; }',
  ]) {
    sameResult(`function f(obj) { ${body} } return f(${obj});`);
    sameResult(`function f(obj) { var longName = 1; ${body} } return [f(${obj}), f({})];`);
  }
  // Renaming leaves the names a with body can see alone, at any depth.
  sameResult(`function f(obj) { var longName = 1; with (obj) { return [longName, (function () { return longName; })(), (() => longName)()]; } } return [f(${obj}), f({})];`);
  sameResult(`function f(obj) { var longName = 1; with (obj) { return function () { var inner = 2; return longName + inner; }(); } } return [f(${obj}), f({})];`);
  // A define replacement does not reach into a with body.
  const src = `function f(obj) { with (obj) { return [DEBUG, function () { return DEBUG; }()]; } } return f(${obj});`;
  const out = minify(src, { define: { DEBUG: 'false' } }).code;
  assert.deepEqual(new Function(out)(), new Function(src)(), out);
  // A label spelled undefined, and break or continue to it, stay as written.
  sameResult('function f() { let n = 0; undefined: for (;;) { n++; if (n > 2) break undefined; } return n; } return f();');
  sameResult('function f() { let n = 0; undefined:\n for (let i = 0; i < 3; i++) { if (i) continue undefined; n++; } return n; } return f();');
  sameResult('function f(c) { switch (c) { case undefined: return 1; default: return c ? undefined : 2; } } return [f(), f(0), f(1)];');
  // eval can declare a local named undefined in sloppy code.
  sameResult('function f() { eval("var undefined = 5"); return undefined; } return f();');
  sameResult('function f() { eval("var undefined = 5"); return (() => undefined)(); } return f();');
  // Without with or eval, undefined is still shortened.
  const plain = minify('function f(a) { return a === undefined ? undefined : a; }').code;
  assert.ok(!plain.includes('undefined'), plain);
});

test('a class field spelled like a keyword ends at a line break and declares nothing', () => {
  const kws = ['class', 'function', 'let', 'var', 'const', 'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'throw',
    'typeof', 'void', 'delete', 'await', 'yield', 'new', 'in', 'of', 'instanceof', 'case', 'else', 'do', 'try', 'finally',
    'import', 'export', 'async', 'extends', 'super', 'this', 'null', 'true'];
  for (const kw of kws) {
    for (const field of [`${kw}`, `static ${kw}`, `${kw} = longArg`, `static ${kw} = 1`]) {
      sameResult(`function w(longArg) { class A { ${field}\n foo() { var longVar = longArg; return longVar; } } const a = new A(); return [a.foo(), "${kw}" in a, "${kw}" in A]; } return w(3);`);
    }
  }
  // Module code declares a function in a block, so a field spelled `function` must not declare the method after it.
  for (const kw of ['function', 'class', 'let', 'var', 'const']) {
    const src = `function w(longArg) { return new (class { ${kw}\n foo() { return longArg; } })().foo(); } globalThis.R_ = w(3);`;
    const out = minify(src, { module: true }).code;
    globalThis.R_ = undefined;
    new Function(out)();
    assert.equal(globalThis.R_, 3, out);
  }
  delete globalThis.R_;
  // `in` and `instanceof` on the next line still continue a field initializer.
  sameResult('function w(longArg) { class A { x = "a"\n in longArg; y = longArg\n instanceof\n Object } const a = new A(); return [a.x, a.y]; } return w({ a: 1 });');
  // Names are still shortened around such fields.
  const code = minify('function w(longArg) { class A { typeof\n foo() { return longArg; } } return A; }').code;
  assert.ok(!code.includes('longArg') && code.includes('typeof\n'), code);
});

test('a class field keeps its boundary before a generator or computed method', async () => {
  for (const field of ['typeof', 'in', 'instanceof', 'x', '#private', '"s"', '0', '[k]']) {
    for (const modifier of ['', 'static ']) {
      for (const head of ['class A', 'const A = class']) {
        for (const [method, call] of [
          ['*g() { yield 1 }', 'A.prototype.g().next().value'],
          ['[k]() { return 2 }', 'A.prototype[k]()'],
          ['*[k]() { yield 3 }', 'A.prototype[k]().next().value'],
          ['["m"]() { return 2 }', 'A.prototype.m()'],
          ['async *g() { yield 4 }', '(await A.prototype.g().next()).value'],
        ]) {
          const probe = field === '#private' ? 'static has(o) { return #private in o }' : '';
          const brand = field === '#private' ? ', A.has(a), A.has(A)' : '';
          await sameAsyncResult(`async function run() {
            const k = "key";
            ${head} { ${modifier}${field}\n${method} ${probe} };
            const a = new A();
            return [Object.keys(a), Object.keys(A), ${call}${brand}];
          } return run();`);
        }
      }
    }
  }
});

test('line breaks preserve contextual class field names and method modifiers', () => {
  for (const field of ['get', 'set', 'async']) {
    sameResult(`class A { ${field}\n*g() { yield 1 } } const a = new A(); return [Object.keys(a), [...a.g()]];`);
  }
  sameResult('class A { async\n["m"]() { return 2 } } const a = new A(); return [Object.keys(a), a.m()];');
  sameResult('class A { get\n["m"]() { return 2 } set\n["m"](v) { this.x = v } } const a = new A(); a.m = 3; return [Object.keys(a), a.m, a.x];');
  sameResult('class A { static\n*g() { yield 1 } static\n["m"]() { return 2 } } return [Object.keys(new A()), [...A.g()], A.m()];');
  sameResult('class A { static static\n*g() { yield 1 } } return [Object.keys(A), [...new A().g()]];');
});

test('multiplication and indexing across a line break still continue an expression', () => {
  sameResult('class A { x = 2\n*3; y = [4]\n[0] } const a = new A(); return [a.x, a.y];');
  assert.equal(sameResult('return [2\n*3, [4]\n[0]];'), 'return[2*3,[4][0]];');
});

test('a name after a comma in a template substitution inside an object or class is not a member name', () => {
  const subs = [
    '${0, helper(() => x)}', '${`${0, helper(() => x)}`, x}', '${`${`${0, helper(x)}`}`}', '${0, helper(1) + 0}',
    '${1, helper(function () { return x; })}', '${`a${0, helper(x)}b`}', '${0, get(x)}', '${0, async(x)}', '${0, helper, x}',
  ];
  for (const sub of subs) {
    const t = '`' + sub + '`';
    const helpers = 'var helper = function (f) { return typeof f === "function" ? f() : f; }, get = helper, async = helper;';
    for (const site of [
      `((a = x, { b = ${t} } = {}) => [a, b])()`,
      `(({ b = ${t} } = {}) => [b])()`,
      `(function ({ b = ${t} } = {}) { return [b]; })()`,
      `((a = ${t}) => [a])()`,
      `(() => { const { b = ${t} } = {}; return [b]; })()`,
      `(() => { let [b = ${t}] = []; return [b]; })()`,
      `(() => { const o = { k: ${t}, m() { return ${t}; } }; return [o.k, o.m()]; })()`,
      `(() => { class C { f = ${t}; static s = ${t}; m() { return ${t}; } } return [new C().f, C.s, new C().m()]; })()`,
      `((v) => ${t})(0)`,
      `(() => ({ v: ${t} }).v)()`,
    ]) {
      // The helpers live in an outer function and in the enclosing scope of the site.
      sameResult(`return (() => { ${helpers} return (function () { const x = 1; return ${site}; })(); })();`);
      sameResult(`function outer(longParam) { ${helpers} const x = longParam; return ${site}; } return outer(1);`);
    }
  }
  // The outer helper is still shortened.
  const code = minify('(() => { var helper = (f) => f(); return (function () { const x = 1; return (({ b = `${`${0, helper(() => x)}`, x}` } = {}) => [b])(); })(); })();').code;
  assert.ok(!code.includes('helper'), code);
});

test('of inside a template substitution or a bracket in a for-of head is a variable', () => {
  for (const iter of [
    '[`t${of}u`]', '[`t${of--}u`]', '[`${`${of}`}`]', '[`a${0}b${of}c`]', '[`${[of][0]}`]', '[`${{ of }.of}`]',
    '[`${(of)}`]', '[`${`${`${of}`}`}`]', '[of]', '[[of][0]]', '[{ k: of }.k]', '[`${of\n}`]', '[`${of}`, of]',
  ]) {
    for (const head of ['const x', 'let x', 'var x', 'x']) {
      sameResult(`function w() { var of = 1, x, n = []; for (${head} of ${iter}) n.push(x); return [n, of]; } return w();`);
      sameResult(`function w(of, x) { const n = []; for (${head} of ${iter}) n.push(x, typeof of); return [n, of]; } return w(1);`);
    }
  }
  // A real for-of after a template in the head of another loop still works.
  sameResult('function w(of) { const n = []; for (const x of [`${of}`]) for (const y of [x, of]) n.push(y); return n; } return w(2);');
  sameResult('function w(of) { const n = []; for (const x of `${of}ab`) n.push(x); return n; } return w(2);');
  const code = minify('function w() { var longName = 1; for (const x of [`t${longName}u`]) {} return longName; }').code;
  assert.ok(!code.includes('longName'), code);
});

test('let before a reserved word on the next line is a variable, not a declaration', () => {
  for (const tail of ['in\n({})', 'in\n{ a: 1 }', 'instanceof\nObject', 'in ({ a: 1 })', 'instanceof Object']) {
    sameResult(`function w(let) { var f = function () { if (1) return\nlet\n${tail}; }; return [f(), let]; } return w("a");`);
    sameResult(`function w(let) { var r = [];\nlet\n${tail}\nr.push(let); return r; } return w("a");`);
    sameResult(`function w(let) { var r; r = 1\nlet\n${tail}\nreturn [r, let]; } return w("a");`);
  }
  // A declaration after let still declares.
  sameResult('function w() { let\nof = 1; let\nlongName = 2; return [of, longName]; } return w();');
  sameResult('function w(o, let) { const r = []; for (let in o) r.push(let); return r; } return w({ a: 1 });');
});

test('await before a line break in a braceless body of an async function takes the next line as its operand', async () => {
  const heads = [
    'for (let value = 0; value < 1; value++)', 'for (const value of [0])', 'for (let value in { 0: 1 })',
    'if (seen)', 'while (seen.length < 1)', 'if (!seen) ; else', 'lbl:', 'for (let value = 0; value < 1; value++) if (1)',
  ];
  for (const head of heads) {
    for (const op of ['await\n', 'await /*c*/\n', 'await\n\n']) {
      const body = `${head} ${op} seen.push(value)`;
      for (const fn of ['async function f()', 'async function* g()']) {
        const call = fn.includes('*') ? '(async () => { const it = g(); let r; while (!(r = await it.next()).done); return r.value; })()' : 'f()';
        await sameAsyncResult(`${fn} { let value = 9; const seen = []; ${body}; return seen; } return ${call};`);
      }
      await sameAsyncResult(`const f = async () => { let value = 9; const seen = []; ${body}; return seen; }; return f();`);
      await sameAsyncResult(`const o = { async m() { let value = 9; const seen = []; ${body}; return seen; } }; return o.m();`);
      await sameAsyncResult(`class C { static async m() { let value = 9; const seen = []; ${body}; return seen; } } return C.m();`);
      // In a non-async function, await is a variable and the line break ends the statement (a `while`
      // loop would then never end, so it is left out here).
      if (head.startsWith('while')) continue;
      await sameAsyncResult(`function f(await) { let value = 9; const seen = []; ${body}; return [seen, await]; } return f(1);`);
      await sameAsyncResult(`async function outer() { function f(await) { let value = 9; const seen = []; ${body}; return [seen, await]; } return f(1); } return outer();`);
    }
  }
  // do-while with an awaited body.
  await sameAsyncResult('async function f() { let value = 9; const seen = []; for (let value = 0; value < 2; value++) do await\n seen.push(value); while (0); return seen; } return f();');
  // yield before a line break ends the yield in a generator, so the next line is a separate statement.
  sameResult('function* g() { let value = 9; const seen = []; for (let value = 0; value < 1; value++) yield\n seen.push(value); return seen; } const it = g(); let r; while (!(r = it.next()).done); return r.value;');
  // return before a line break ends the statement as well.
  sameResult('function f() { let value = 9; const seen = []; for (let value = 0; value < 1; value++) return\n seen.push(value); return seen; } return f();');
  // Module code: top-level await.
  const mod = 'let value = 9; const seen = []; for (let value = 0; value < 1; value++) await\n seen.push(value); globalThis.R_ = seen;';
  const out = minify(mod, { module: true }).code;
  assert.match(out, /await[\s\S]*push\((\w+)\)/, out);
  const loopVar = /for\(let (\w+)=/.exec(out)?.[1];
  assert.equal(/push\((\w+)\)/.exec(out)?.[1], loopVar, out);
});

test('a direct eval taints the whole function scope, closures created before it included', () => {
  sameResult('function f() { const read = () => undefined; eval("var undefined = 7"); return read(); } return f();');
  sameResult('function f() { function read() { return undefined; } eval("var undefined = 7"); return read(); } return f();');
  sameResult('function f() { const read = () => () => undefined; { eval("var undefined = 7"); } return read()(); } return f();');
  sameResult('function f() { let longName = 1; const read = () => longName; eval("longName = 7"); return read(); } return f();');
  sameResult('function f() { const read = () => typeof longName; eval("var longName = 7"); return read(); } return f();');
});

test('a class field after a keyword-spelled field keeps its name', () => {
  for (const kw of ['typeof', 'void', 'delete', 'new', 'in', 'instanceof', 'class', 'var', 'let', 'const', 'function', 'async', 'await', 'yield', 'return', 'case']) {
    for (const second of ['longField = 42', 'longField', 'longField = longField', 'static longField = 42', 'longField() { return 42; }']) {
      sameResult(`function f(longField) { class A { ${kw}\n${second} } const a = new A(); return [Object.keys(a).sort(), typeof a.longField, typeof A.longField, "${kw}" in a]; } return f(1);`);
    }
  }
});

test('yield before a line break in a braceless body of a generator ends the statement, whatever the next line starts with', () => {
  const heads = ['for (let value = 0, n = 0; n < 1; n++)', 'for (const value of [5])', 'if (1)', 'lbl:', 'if (0) ; else'];
  const nexts = ['(seen.push(value))', '[seen.push(value)]', '+ seen.push(value)', '- seen.push(value)', '`${seen.push(value)}`', '++\nvalue'];
  for (const head of heads) {
    for (const next of nexts) {
      for (const gen of ['function* g()', '({ *g() {', 'class { static *g() {']) {
        const open = gen.startsWith('(') ? `const o = ${gen}` : gen.startsWith('class') ? `const o = ${gen}` : gen;
        const close = gen.startsWith('(') ? '} });' : gen.startsWith('class') ? '} };' : '';
        const body = ` let value = 9; const seen = []; ${head} yield\n${next}; return seen; }${close}`;
        const it = gen.startsWith('function*') ? 'g()' : 'o.g()';
        sameResult(`${open} {${body} const it = ${it}; let r; while (!(r = it.next()).done); return r.value;`);
      }
      // A function that is no generator reads yield as a name: the next line can continue it.
      if (!next.startsWith('++')) {
        sameResult(`function f(yield) { let value = 9; const seen = []; ${head} yield\n${next}; return seen; } return f(function () { return 1; });`);
      }
    }
  }
});

test('round 5: method keys preserve the enclosing async or generator context', async () => {
  for (const [key, access] of [
    ['if', 'if'], ['for', 'for'], ['while', 'while'], ['switch', 'switch'], ['catch', 'catch'],
    ['with', 'with'], ['function', 'function'], ['["if"]', 'if'], ['"for"', 'for'],
  ]) {
    for (const container of ['instance', 'static', 'object']) {
      const receiver = container === 'instance' ? '(new A())' : 'A';
      for (const kind of ['async', '*', 'async *']) {
        const loop = 'let value=9;const seen=[];for(let value=0;value<1;value++) ';
        const keyword = kind.includes('*') ? 'yield\n(seen.push(value))' : 'await\nseen.push(value)';
        const method = (container === 'static' ? 'static ' : '') + kind + ' ' + key + '(){' + loop + keyword + ';return seen}';
        const decl = container === 'object' ? 'const A={' + method + '};' : 'class A{' + method + '}';
        const call = receiver + '.' + access + '()';
        const run = kind.includes('*') ? 'const it=' + call + ';return (async()=>{await it.next();return (await it.next()).value})()' : 'return ' + call;
        await sameAsyncResult(decl + run);
      }
    }
    await sameAsyncResult('async function outer(){class A{v=1' + (key.startsWith('[') ? ';' : '') + '\n' + key + '(await){let value=9;const seen=[];for(let value=0;value<1;value++)await\n seen.push(value);return seen}}return new A().' + access + '(3)}return outer()');
    sameResult('const o={get ' + key + '(){return 3},set ' + key + '(v){this.v=v}};o.' + access + '=4;return [o.v,o.' + access + ']');
  }
});

const literalNames = ['true', 'false', 'null', 'undefined', 'Infinity'];

test('literal spellings in property and pattern names survive syntax compression', () => {
  for (const name of literalNames) {
    const sources = [
      `const {${name}:x}={${name}:1};return x`,
      `let x;({nested:{${name}:x}}={nested:{${name}:2}});return x`,
      `class C{static ${name}=3}return [Object.keys(C),C.${name}]`,
      `let n=1;class C{x=n++\n${name}=3}return new C().${name}`,
      `const o={get ${name}(){return 4}};return o?.${name}`,
    ];
    for (const source of sources) {
      for (const identifiers of [true, false]) {
        const { code } = minify(source, { identifiers });
        assert.deepEqual(new Function(code)(), new Function(source)(), code);
      }
    }
  }
});

test('literal spellings in import and export names match the original module namespace', async () => {
  const url = (source) => 'data:text/javascript,' + encodeURIComponent(source);
  for (const name of literalNames) {
    const source = `const x=1;export{x as ${name}}`;
    const dep = JSON.stringify(url(source));
    for (const input of [source, `import{${name} as local}from ${dep};export{local}`,
                         `export{${name} as published}from ${dep}`, `export * as ${name} from ${dep}`]) {
      const ns = await import(url(input));
      for (const module of [true, false]) {
        for (const identifiers of [true, false]) {
          const { code } = minify(input, { module, identifiers });
          assert.deepEqual(Object.entries(await import(url(code))), Object.entries(ns), code);
        }
      }
    }
  }
});

test('undefined stays a reference in writes, patterns, loop heads and constructor calls', () => {
  for (const statement of [
    'for(undefined of []){}', 'for(undefined in {k:1}){}', 'for((undefined) of [1]){}',
    'new undefined', 'new undefined()', 'undefined=1', '(undefined)=1',
    'undefined+=1', 'undefined??=1', '++undefined', '(undefined)--', '++(undefined)',
    '[undefined]=[1]', '[,undefined]=[1,2]', '({x:undefined}={x:1})',
    '({x:[undefined]}={x:[1]})', 'for({x:undefined} of [{x:1}]){}',
  ]) {
    for (const directive of ['', '"use strict";']) {
      sameResult(`${directive}try{${statement};return 1}catch(e){return e.name}`);
    }
  }
  sameResult('return delete (undefined)');
  sameResult('function f(undefined){[undefined]=[2];return undefined}return f(1)');
});
