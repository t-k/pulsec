import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { minify } = require('../dist/index.cjs');

test('minifier M1-M7: switch case block, empty while, compound assign ASI, CRLF string, break label, labeled if, class method if, spread/template object', () => {
  // M1: case 1: { callback(x); }
  {
    const out = minify('function f(t, callback) { let x = 1; switch (t) { case 1: { callback(x); } break; } }');
    let got = 0;
    new Function(out.code + '; return f;')()(1, (v) => { got = v; });
    assert.equal(got, 1, out.code);
  }
  // M2: while (i--); }
  {
    const out = minify('function f(n) { let i = n; while (i--); }');
    assert.equal(new Function(out.code + '; return f(3);')(), undefined, out.code);
  }
  // M3: g(1)\na = a + 2
  {
    const out = minify('function f(g) { let a = 1; g(1)\na = a + 2; return a; }');
    const calls = [];
    const fn = new Function(out.code + '; return f;')();
    assert.equal(fn((v) => calls.push(v)), 3, out.code);
    assert.deepEqual(calls, [1]);
  }
  // M4: CRLF string continuation
  {
    const out = minify('const s = "hello\\\r\nworld";');
    assert.equal(new Function(out.code + '; return s;')(), 'helloworld', out.code);
  }
  // M5: break out label preservation
  {
    const out = minify('function f() { let out = 0; out: for (let i = 0; i < 3; i++) { out += 1; break out; } return out; }');
    assert.equal(new Function(out.code + '; return f();')(), 1, out.code);
  }
  // M6: labeled if inside braces + class method named if
  {
    const out1 = minify('function f(a, b) { let r = 0; if (a) { l: if (b) r = 1; } else r = 2; return r; }');
    const fn1 = new Function(out1.code + '; return f;')();
    assert.equal(fn1(true, false), 0, out1.code);
    assert.equal(fn1(false, true), 2, out1.code);

    const out2 = minify('class A { if(a) { return a; } }');
    const A = new Function(out2.code + '; return A;')();
    assert.equal(new A().if(42), 42, out2.code);
  }
  // M7: spread object literal & template interpolation object literal
  {
    const out1 = minify('function f(alpha, beta) { return { ...{ alpha, beta } }; }');
    assert.deepEqual(new Function(out1.code + '; return f;')()(1, 2), { alpha: 1, beta: 2 }, out1.code);

    const out2 = minify('function f() { return `${{ true: 1 }.true}`; }');
    assert.equal(new Function(out2.code + '; return f;')()(), '1', out2.code);
  }
});
