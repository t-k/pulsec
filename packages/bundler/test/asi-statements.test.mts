// Code without semicolons. Every program is run as it is and from its bundle, and both must log the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

const CONFIGS = ['cjs', 'iife'].flatMap((format) => [false, true].flatMap((minify) => [true, false].map((treeshake) => ({ format, minify, treeshake }))));

function run(code: string): string[] {
  const out: string[] = [];
  const log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'function' ? 'function' : JSON.stringify(a) ?? 'undefined')).join(' ')); return args[0]; };
  vm.runInNewContext(code, { log, console: { log }, module: { exports: {} }, exports: {} });
  return out;
}

function assertSame(name: string, source: string): void {
  const expected = run(`'use strict';\n${source}`);
  assert.notDeepEqual(expected, [], `${name}: the program must log something`);
  for (const config of CONFIGS) {
    // The export makes the entry an ES module, where every statement can be dropped or kept on its own.
    const { code } = bundle({ entry: 'e.mjs', files: { 'e.mjs': `${source}\nexport {}\n` }, ...config });
    assert.deepEqual(run(code), expected, `${name} ${JSON.stringify(config)}:\n${code}`);
  }
}

// A declaration whose value has no effect, followed by a statement that has one. The declaration is not read.
const VALUES: Record<string, string> = {
  'arrow with a call': '() => log("never")',
  'arrow with a parameter': 'x => x + 1',
  'arrow with a block': '() => { log("never") }',
  'async arrow': 'async () => 1',
  'arrow returning an arrow': '() => () => 1',
  'arrow returning an object': '() => ({ a: 1 })',
  'function expression': 'function () { log("never") }',
  'class expression': 'class { m() {} }',
  'number': '1',
  'string': '"s"',
  'template': '`t`',
  'regular expression': '/r/g',
  'object': '{ a: 1 }',
  'array': '[1, 2]',
  'parenthesized': '(1)',
  'this': 'this',
  'null': 'null',
  'conditional': 'true ? 1 : 2',
};
const NEXT: Record<string, string> = {
  'a call': 'log("next")',
  'a member call': 'console.log("next")',
  'an assignment': 'shared = log("next")',
  'a prefix increment': '++shared\nlog(shared)',
  'new': 'new Tag()',
  'await-free block': '{ log("next") }',
  'if': 'if (true) log("next")',
  'for': 'for (const i of [1]) log(i)',
  'const': 'const after = log("next")',
  'let': 'let after = log("next")',
  'function': 'function after() { log("next") }\nafter()',
  'class': 'class After { static x = log("next") }',
  'try': 'try { log("next") } catch {}',
  'throw in try': 'label: { log("next"); break label }',
  'typeof': 'typeof log("next")',
  'void': 'void log("next")',
  'delete': 'delete globalThis[log("next")]',
  'not': '!log("next")',
  'string': '"next".at(log(0))',
  'comment first': '/* c */ log("next")',
  'line comment between': '// c\nlog("next")',
};

test('a statement after a declaration without a semicolon is kept', () => {
  const prelude = 'let shared = 0;\nclass Tag { constructor() { log("tag") } }\n';
  for (const [value, expr] of Object.entries(VALUES)) {
    for (const [next, stmt] of Object.entries(NEXT)) {
      for (const kind of ['const', 'let', 'var']) assertSame(`${kind} ${value}, then ${next}`, `${prelude}${kind} unused = ${expr}\n${stmt}`);
    }
  }
});

test('the reported program runs its entry point', () => {
  assertSame('report', 'const main = () => console.log("hi")\nmain()');
  assertSame('two', 'const a = () => log("a")\nconst b = () => log("b")\na()\nb()');
  assertSame('chain', 'const a = 1\nconst b = a\nlog(b)\nlet c\nc = 2\nlog(c)\nvar d, e\nlog(d, e)');
});

test('every line break style and CRLF ends a statement', () => {
  for (const nl of ['\n', '\r\n', '\r', '\u2028', '\u2029', '\n\n', ' /* a\n b */ ', ' // c\n']) {
    assertSame(JSON.stringify(nl), `const unused = () => log("never")${nl}log("next")`);
  }
});

test('an expression that goes on in the next line is not split', () => {
  const programs: Record<string, string> = {
    'member': 'const a = [3, 1, 2]\n  .map((x) => x + 1)\n  .sort()\nlog(a)',
    'optional member': 'const o = { f: () => 7 }\nconst a = o\n  ?.f()\nlog(a)',
    'call': 'const f = (x) => log(x)\nconst g = f\n("arg")\nlog(g)',
    'index': 'const o = { k: 5 }\nconst a = o\n["k"]\nlog(a)',
    'tagged template': 'const t = (s) => s[0]\nconst a = t\n`x`\nlog(a)',
    'plus before': 'const a = 1\n+ 2\nlog(a)',
    'plus after': 'const a = 1 +\n2\nlog(a)',
    'minus': 'const a = 5\n- 2\nlog(a)',
    'division, not a regular expression': 'const g = 2, a = 8\n/ 2 / g\nlog(a)',
    'and, or, nullish': 'const a = 0\n|| 3\nconst b = 1\n&& 4\nconst c = null\n?? 5\nlog(a, b, c)',
    'conditional': 'const a = true\n? 1\n: 2\nlog(a)',
    'comma': 'let a = 1\n, b = 2\nlog(a, b)',
    'comma after': 'let a = 1,\nb = 2\nlog(a, b)',
    'assignment': 'let a\n= 4\nlog(a)',
    'in and instanceof': 'const a = "k"\nin { k: 1 }\nconst b = []\ninstanceof Array\nlog(a, b)',
    'arrow body on the next line': 'const f = () =>\nlog("body")\nf()',
    'parenthesis after an arrow body': 'const f = () => log\nlog(typeof f)',
    'exponent': 'const a = 2\n** 3\nlog(a)',
    'comparison': 'const a = 2\n< 3\nconst b = 1\n=== 1\nlog(a, b)',
    'extends': 'class A {}\nclass B\nextends A {}\nlog(new B() instanceof A)',
    'else on its own line': 'if (false) log(1)\nelse log(2)',
    'while of do': 'let i = 0\ndo i++\nwhile (i < 3)\nlog(i)',
    'catch and finally': 'try { throw 1 }\ncatch (e) { log(e) }\nfinally { log("f") }',
    'function body on the next line': 'function f()\n{ return 3 }\nlog(f())',
  };
  for (const [name, source] of Object.entries(programs)) assertSame(name, source);
});

test('restricted productions end at the line break', () => {
  const programs: Record<string, string> = {
    'return': 'let x = 1\nfunction f() { return\nx }\nlog(f())',
    'postfix is prefix of the next line': 'let a = 1, b = 1\na\n++b\nlog(a, b)',
    'postfix on the line': 'let a = 1\na++\nlog(a)\na--\nlog(a)',
    'break': 'for (;;) { break\n}\nlog("out")',
    'continue': 'let n = 0\nfor (const i of [1, 2]) { if (i === 1) continue\nn += i }\nlog(n)',
    'let as a declaration': 'let a = 1\nlet b = 2\nlog(a + b)',
  };
  for (const [name, source] of Object.entries(programs)) assertSame(name, source);
});

test('module syntax without semicolons', () => {
  const files = {
    'e.mjs': "import { a } from './a.mjs'\nimport * as ns from './a.mjs'\nimport './effect.mjs'\nexport * from './a.mjs'\nexport { a as again } from './a.mjs'\nexport const own = () => a\nlog(a, ns.b, own())\nexport default own\nlog('after default')\n",
    'a.mjs': "export const a = 1\nexport let b = 2\nconst unused = () => log('never')\nlog('a runs')\n",
    'effect.mjs': "const quiet = x => x\nlog('effect')\n",
  };
  for (const config of CONFIGS) {
    const { code } = bundle({ entry: 'e.mjs', files, ...config });
    assert.deepEqual(run(code), ['"a runs"', '"effect"', '1 2 1', '"after default"'], JSON.stringify(config));
  }
});

test('a declaration that nothing reads is still dropped', () => {
  const source = 'const unused = () => "UNUSED_ARROW"\nconst alsoUnused = "UNUSED_VALUE"\nlog("kept")\nexport {}\n';
  const { code } = bundle({ entry: 'e.mjs', files: { 'e.mjs': source }, format: 'esm' });
  assert.doesNotMatch(code, /UNUSED/);
  assert.match(code, /kept/);
});

test('var redeclarations inside top-level blocks stay bound to the module variable and isolated across modules', () => {
  assertSame('block var redecl', 'var i = 7; { var i = 8; } log(i);');
  assertSame('if var redecl', 'var a = 1; if (true) { var a = 2; } log(a);');
  assertSame('try/for/switch var redecl', 'var x = 0; try { var x = 1; } catch {} for (var y = 0; y < 2; y++) { var x = x + 1; } switch (1) { case 1: var x = x + 10; } log(x, y);');
  assertSame('function/arrow/method var stays isolated', 'var f = 1; if (true) { (function() { var f = 99; })(); (() => { var f = 88; })(); ({ m() { var f = 77; } }).m(); } log(f);');
  for (const config of CONFIGS) {
    const exp = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import { v } from "./b.mjs"; log(v);',
        'b.mjs': 'export var v = 1; if (true) { var v = 2; }',
      },
      ...config,
    });
    assert.deepEqual(run(exp.code), ['2'], `export var in block: ${JSON.stringify(config)}`);

    const two = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import "./b.mjs"; if (true) { var cfg = 1; } log(cfg);',
        'b.mjs': 'if (true) { var cfg = 2; } log(cfg);',
      },
      ...config,
    });
    assert.deepEqual(run(two.code), ['2', '1'], `two modules block var: ${JSON.stringify(config)}`);

    // Must Fix 3: `in` operator and multiline initializers must not truncate multi-declarator block `var` collection.
    const multiIn = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import "./b.mjs"; if (true) { var hasA = "x" in globalThis, cfg = 1; } log(cfg);',
        'b.mjs': 'if (true) { var hasB = "x" in globalThis\n  || false, cfg = 2; } log(cfg);',
      },
      ...config,
    });
    assert.deepEqual(run(multiIn.code), ['2', '1'], `block var with in/newline: ${JSON.stringify(config)}`);

    // Should Fix: bare block after ASI call is a block, not a method body.
    const asiBlk = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import "./b.mjs"; log("a")\n{ var q = 1; } log(q);',
        'b.mjs': 'log("b")\n{ var q = 2; } log(q);',
      },
      ...config,
    });
    assert.deepEqual(run(asiBlk.code), ['"b"', '2', '"a"', '1'], `bare block after ASI: ${JSON.stringify(config)}`);

    // Round 3 Must Fix 1: block-bodied arrow followed by newline `var` in block must collect second `var`.
    const arrowVar = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import { getB } from "./b.mjs"; if (true) { var f1 = () => { return 1 }\nvar cfg = 1 } log(cfg, getB());',
        'b.mjs': 'if (true) { var f2 = async () => { return 1 }\nvar cfg = 2 } export const getB = () => cfg;',
      },
      ...config,
    });
    assert.deepEqual(run(arrowVar.code), ['1 2'], `block arrow then var: ${JSON.stringify(config)}`);

    // Round 4 Should Fix 1: function expression followed by newline `(), cfg = n` keeps collecting `cfg`.
    const fnExprCont = bundle({
      entry: 'e.mjs',
      files: {
        'e.mjs': 'import { getB } from "./b.mjs"; if (true) { var f1 = function () { return 1 }\n(), cfg = 1 } log(cfg, getB());',
        'b.mjs': 'if (true) { var f2 = function () { return 2 }\n(), cfg = 2 } export const getB = () => cfg;',
      },
      ...config,
    });
    assert.deepEqual(run(fnExprCont.code), ['1 2'], `fn expr newline call cont: ${JSON.stringify(config)}`);
  }

  // Must Fix 1: object methods named like control keywords (`catch`, `if`, etc.) keep their local `var` intact.
  assertSame('object method named catch/if', 'var me = 99; const D = { prototype: {} }; Object.assign(D.prototype, { catch(fn) { var me = this; return me.v; }, if() { var me = 5; return me; } }); log(D.prototype.catch.call({ v: 42 }), D.prototype.if(), me);');

  // Round 3 Should Fix 4: object method named `var` is not a var declaration.
  assertSame('object method named var', 'const o = { var(a) { return a + 1 }, c: 1 }; var c = 3; log(o.var(2), o.c, c);');

  // Should Fix: `catch (e) { var e = 2; }` and nested catch bind to catch parameter without clobbering outer `var e`.
  assertSame('catch param shadows var e', 'var e = 0; try { throw 1; } catch (e) { var e = 2; log(e); } log(e);');
  assertSame('nested catch keeps outer catch param', 'var e = 0; try { throw 1; } catch (e) { try { throw 3; } catch (f) { log(f); } var e = 2; log(e); } log(e);');

  // Round 3 Must Fix 2: hoisted TLA block destructuring `var` reports specific diagnostic + filename (not OOM).
  assert.throws(() => bundle({
    entry: 'e.mjs',
    files: {
      'e.mjs': 'export { v } from "./b.mjs";',
      'b.mjs': 'export var v = 1; await 0; if (true) { var v = 2; var { a } = { a: 3 }; log(a); }',
    },
    format: 'esm',
  }), /b\.mjs:.*Destructuring `var`/);

  // Must Fix 2: TLA module with `export var v = 1; await 0; if (flag) { var v = 2; }` re-exported.
  const tlaRes = bundle({
    entry: 'e.mjs',
    files: {
      'e.mjs': 'export { v } from "./b.mjs";',
      'b.mjs': 'export var v = 1; await 0; if (globalThis.__tlaFlag) { var v = 2; }',
    },
    format: 'esm',
  });
  assert.doesNotMatch(tlaRes.code, /if \(globalThis\.__tlaFlag\) \{\s*var\s+v/, 'hoisted block var must strip var keyword');
});

test('TLA module with export var redeclared in block preserves live re-export value and ASI safety', async () => {
  const res = bundle({
    entry: 'e.mjs',
    files: {
      'e.mjs': 'export { v } from "./b.mjs";',
      'b.mjs': 'export var v = 1; await 0; if (globalThis.__tlaFlag) { var v = 2; }\nif (true) { var v /* c */\n(globalThis.__tlaCalls ??= []).push("ok"); var v\u2028/a/.test("a"); }',
    },
    format: 'esm',
  });
  const g = globalThis as Record<string, unknown>;
  try {
    g.__tlaCalls = [];
    g.__tlaFlag = false;
    const m1 = await import(`data:text/javascript;base64,${Buffer.from(res.code).toString('base64')}`);
    assert.equal(m1.v, 1);
    g.__tlaFlag = true;
    const m2 = await import(`data:text/javascript;base64,${Buffer.from(`${res.code}\n//2`).toString('base64')}`);
    assert.equal(m2.v, 2);
    assert.deepEqual(g.__tlaCalls, ['ok', 'ok']);
  } finally {
    delete g.__tlaFlag;
    delete g.__tlaCalls;
  }
});
