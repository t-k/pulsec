import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { analyzeModule } = require('../dist/index.cjs');

test('analyzer A1-A3: TSX generic arrows, ternary/label dynamic imports, and top-level side effects', () => {
  // A1: TSX generic arrow
  {
    const a1 = analyzeModule('export const id = <T,>(x: T) => x; import { y } from "./y"; export const z = y;', { tsx: true });
    assert.equal(a1.imports.length, 1);
    assert.equal(a1.imports[0].specifier, './y');

    const a2 = analyzeModule('export const id = <T extends unknown>(x: T) => x; import { y } from "./y2"; export const z = y;', { tsx: true });
    assert.equal(a2.imports.length, 1);
    assert.equal(a2.imports[0].specifier, './y2');
  }
  // A2: ternary and label colon before import()
  {
    const a1 = analyzeModule('export const p = cond ? 1 : import("./dyn");');
    assert.equal(a1.dynamicImports.length, 1);
    assert.equal(a1.dynamicImports[0].specifier, './dyn');

    const a2 = analyzeModule('lbl: import("./lbl");');
    assert.equal(a2.dynamicImports.length, 1);
    assert.equal(a2.dynamicImports[0].specifier, './lbl');
  }
  // A3: top-level side effects
  {
    assert.equal(analyzeModule('const x = f();').sideEffectStatus, 'effectful');
    assert.equal(analyzeModule('let y = new Foo();').sideEffectStatus, 'effectful');
    assert.equal(analyzeModule('(function(){ g() })();').sideEffectStatus, 'effectful');
    assert.equal(analyzeModule('!function(){ g() }();').sideEffectStatus, 'effectful');
    assert.equal(analyzeModule('{ f(); }').sideEffectStatus, 'effectful');
    assert.equal(analyzeModule('const x = 1;').sideEffectStatus, 'pure');
  }
});
