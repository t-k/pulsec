import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { analyzeModule } = require('../src/index.cjs');

test('export default expressions and tagged templates that run code are never reported as pure', () => {
  for (const source of [
    'export default f();',
    'export default (function () { g(); })();',
    'export default new Foo();',
    'export default tag`x`;',
    'export const t = tag`x`;',
    'const t = tag`x`;',
  ]) {
    assert.notEqual(analyzeModule(source).sideEffectStatus, 'pure', source);
  }
});

test('declarations and literal default exports stay pure', () => {
  for (const source of [
    'export default 1;',
    'export default "s";',
    'export default function f() { g(); }',
    'export default class C { m() { g(); } }',
    'export default () => { g(); };',
    'export default function () { g(); }\nexport const a = 1;',
    'export const t = `plain`;',
  ]) {
    assert.equal(analyzeModule(source).sideEffectStatus, 'pure', source);
  }
});

test('the statement after an export default expression is judged on its own, with or without a semicolon', () => {
  assert.notEqual(analyzeModule('export default () => 1\nf();').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default () => 1;\nf();').sideEffectStatus, 'pure');
  assert.equal(analyzeModule('export default () => 1\nexport const a = 2;').sideEffectStatus, 'pure');
});

test('calls inside an export default object are found regardless of what follows them', () => {
  assert.notEqual(analyzeModule('export default { x: f() };').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default { x: f(), padding: 123456789 };').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default { padding: 123456789, other: "abcdefghijklmnop", x: f() };').sideEffectStatus, 'pure');
  assert.equal(analyzeModule('export default { x: 1, padding: 123456789, other: "abcdefghijklmnop" };').sideEffectStatus, 'pure');
});
