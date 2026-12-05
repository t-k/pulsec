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
