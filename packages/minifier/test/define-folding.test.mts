import assert from 'node:assert/strict';
import test from 'node:test';
import { minifyCode } from '../dist/index.mjs';

const E = 'process.env.NODE_ENV';
const define = { [E]: '"production"', DEBUG: 'false', PROD: 'true' };
const minified = (source: string) => minifyCode(source, { define, identifiers: false });
const plain = (source: string) => minifyCode(source, { define, syntax: false, identifiers: false });

const removed: Record<string, string> = {
  '===': `if (${E} === "production") { keep() } else { drop() }`,
  '!==': `if (${E} !== "production") { drop() } else { keep() }`,
  '==': `if (${E} == 'production') { keep() } else { drop() }`,
  '!=': `if (${E} != 'production') { drop() } else { keep() }`,
  'constant on the left': `if ("production" === ${E}) { keep() } else { drop() }`,
  'no else': `keep(); if (${E} !== "production") { drop() } keep();`,
  'else if': `if (${E} === "test") { drop() } else if (${E} === "production") { keep() } else { drop() }`,
  'else if after a dynamic condition': `if (x) { keep() } else if (${E} !== "production") { drop() }`,
  boolean: 'if (DEBUG) { drop() } else { keep() }',
  negated: 'if (!PROD) { drop() } else { keep() }',
  ternary: `const r = ${E} === "production" ? keep() : drop();`,
  'ternary !==': `const r = ${E} !== "production" ? drop() : keep();`,
  'nested ternary': `use(${E} === "test" ? drop() : ${E} === "production" ? keep() : drop());`,
  'returned ternary': `function f() { return ${E} === "production" ?\n keep() : drop() }`,
  'ternary argument': `keep(1, ${E} === "production" ? 1 : drop());`,
  'nested if': `if (${E} === "production") { if (DEBUG) { drop() } keep() }`,
};

test('the branch that a define rules out is dropped, unless the syntax is to be kept', () => {
  for (const [name, source] of Object.entries(removed)) {
    const code = minified(source);
    assert.doesNotThrow(() => new Function(code), `${name}: ${code}`);
    assert.match(code, /keep/, `${name}: ${code}`);
    assert.doesNotMatch(code, /drop/, `${name}: ${code}`);
    assert.match(plain(source), /drop/, name);
  }
});

test('a comparison of two literals in the source is folded only when syntax is minified', () => {
  for (const source of ['if ("a" === "b") { drop() } else { keep() }', 'x = "a" === "a" ? keep() : drop();', 'if (false) { drop() } keep()']) {
    assert.doesNotMatch(minifyCode(source), /drop/);
    assert.match(minifyCode(source, { syntax: false }), /drop/);
  }
});

test('a condition that is not constant, or that does something, stays whole', () => {
  const both: Record<string, string> = {
    call: 'if (get() === "production") { a() } else { b() }',
    'call on the right': `if (${E} === get()) { a() } else { b() }`,
    variable: 'const m = mode; if (m === "production") { a() } else { b() }',
    'shadowed name': `function f(process) { if (${E} === "production") { a() } else { b() } }`,
    'part of an operand': `x = "x" + ${E} === "production" ? a() : b();`,
    'operand of typeof': `x = typeof ${E} === "production" ? a() : b();`,
    'chained comparison': `x = y === ${E} === "production" ? a() : b();`,
    'escaped string': String.raw`if ("\x61" === "a") { a() } else { b() }`,
    'loose comparison of a string and a boolean': 'if ("" == false) { a() } else { b() }',
    'assigned member': 'if (o.DEBUG) { a() } else { b() }',
  };
  for (const [name, source] of Object.entries(both)) {
    for (const code of [minified(source), plain(source)]) assert.ok(/\ba\(\)/.test(code) && /\bb\(\)/.test(code), `${name}: ${code}`);
  }
  const code = minified(`if (${E} === "production" && get()) { a() } else { b() }`);
  assert.ok(code.includes('get()') && code.includes('a()') && code.includes('b()'), code);
});

test('what a dropped branch means outside of it is kept', () => {
  const value = (source: string, options = {}) => new Function(minifyCode(source, { define, ...options }))();
  for (const options of [{}, { syntax: false }]) {
    // A `var` and a function belong to the function around the block.
    assert.equal(value('h = 1; return h; if (DEBUG) { var h }', options), 1);
    assert.equal(value('return typeof f; if (DEBUG) { function f() {} }', options), 'undefined');
    assert.equal(value('return typeof h + h; if (PROD) {} else { var h }', options), 'undefinedundefined');
    // Behind `case x:` an object literal would become a block.
    assert.equal(value('switch (1) { case 1: PROD ? { a: 1 }.a : 0 } return 1', options), 1);
    assert.equal(value('return (() => PROD ? { a: 1 } : 0)().a', options), 1);
    // The callee of `(c ? o.f : g)()` has no `this`.
    assert.equal(value('"use strict"; const o = { f() { return this === o } }; return (PROD ? o.f : 0)()', options), false);
    // An anonymous function gets no name through a conditional.
    assert.equal(value('const f = PROD ? function () {} : 0; return f.name', options), '');
    // Two statements that the dropped one separates do not become one.
    assert.equal(value('const f = (x) => x ?? "f"\nconst g = f\nif (DEBUG) { f() }\n(1, 2)\nreturn g === f', options), true);
    // A string behind a dropped statement does not become a directive.
    assert.equal(value('return (function () { if (DEBUG) { f() } "use strict"; return this === undefined })()', options), false);
  }
});

test('a legal comment inside a condition is not lost', () => {
  const code = minifyCode(`if (${E} === "production") /*! keep me */ { a() } else { b() }`, { define, keepLegalComments: true });
  assert.match(code, /keep me/);
});
