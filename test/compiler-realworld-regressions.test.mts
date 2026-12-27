import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile } = require('../dist/compiler.cjs');
const js = require('../build/compiler-js.node');

test('Real-world fast-strip regressions across date-fns, RxJS, Effect, Hono, Firebase, VS Code, Monaco', () => {
  const pad = '// ' + 'x'.repeat(8200) + '\n';
  const cases = [
    // date-fns: unary `!` after `return` must NOT be stripped as postfix `!`
    {
      name: 'unary bang after return',
      src: 'export function f(x: any): boolean { return !((!x)); }\n',
      expectContains: 'return !((!x))',
    },
    // RxJS: destructuring with postfix `!` and generic constructor
    {
      name: 'destructuring default with postfix bang and generic new',
      src: 'export function f(opts: any) { const { a = null!, b = () => new Set<number>() } = opts; return [a, b]; }\n',
      expectContains: 'a = null',
    },
    // Effect: TS 4.7+ instantiation expression followed by comma/paren
    {
      name: 'instantiation expression',
      src: 'export function g<T>(x: T): T { return x; }\nexport const obj = { f: g<number>, h: [g<string>] };\n',
      expectNotContains: '<number>',
    },
    // Effect: postfix `++`, postfix `!`, template literal tail, and `export { ... }` followed by ASI `const` / `interface`
    {
      name: 'ASI after ++, !, template tail, export list',
      src: [
        'export const a = 1',
        'export { a as b }',
        'export const c: number = 2',
        'export function f(x: number, m: Map<string, number>) {',
        '  x++',
        '  const s: number = m.get("a")!',
        '  const t: number = s',
        '  const u = `${t}%`',
        '  interface Local { v: number }',
        '  return u',
        '}',
      ].join('\n') + '\n',
      expectNotContains: 'interface Local',
    },
    // Effect: `for (let j = 0, posj: number; ...)` multi-declarator inside `for` header
    {
      name: 'for-header multi-declarator type annotation',
      src: 'export function loop(n: number) { for (let j = 0, posj: number; j < n; j++) { posj = j; } }\n',
      expectNotContains: ': number',
    },
    // Hono: class field ending with `as Type` followed by ASI next class field
    {
      name: 'class field as-cast followed by ASI class field',
      src: 'export class C {\n  a: any = (() => 1 as number)\n  b: number = 2\n}\n',
      expectNotContains: ': number',
    },
    // Firebase: derived class constructor parameter properties with `super(...)`
    {
      name: 'derived class parameter properties',
      src: 'class Base { constructor(x: number) {} }\nexport class Sub extends Base { constructor(protected x: number) { super(x); } }\n',
      expectContains: 'this.x = x;',
    },
    // VS Code & Monaco: angle-bracket assertion `<T>expr`, default param `as Type`, class+namespace merge, namespace class param props
    {
      name: 'angle-bracket cast, default param as, class+namespace merge, namespace class param props',
      src: [
        'export class Color { constructor(public v: number = 0 as number) {} }',
        'export namespace Color {',
        '  export const zero = <Color>{ v: 0 };',
        '  class Helper { constructor(readonly x: number) {} }',
        '  export function make(n: number) { return new Helper(n); }',
        '}',
      ].join('\n') + '\n',
      expectContains: '(function (Color)',
    },
  ];

  for (const tc of cases) {
    const full = pad + tc.src;
    const fastOut = js.emitFastTs(Buffer.from(full));
    assert.ok(typeof fastOut === 'string', `Expected emitFastTs native hit for: ${tc.name}`);
    if (tc.expectContains) assert.ok(fastOut.includes(tc.expectContains), `${tc.name}: expected ${tc.expectContains} in:\n${fastOut.slice(pad.length)}`);
    if (tc.expectNotContains) assert.ok(!fastOut.includes(tc.expectNotContains), `${tc.name}: unexpected ${tc.expectNotContains} in:\n${fastOut.slice(pad.length)}`);
    const res = compile(Buffer.from(full), { filename: 'mod.ts', sourcemap: false });
    assert.equal(res.backend, 'pulse', `${tc.name}: expected pulse backend`);
    assert.equal(res.diagnostics.length, 0, `${tc.name}: unexpected diagnostics`);
  }

  // Sol R3 #5: `super()\n+ "x"` in derived class with parameter properties must NOT be misparsed by fast-strip
  // as an ASI-terminated `super()` statement, while normal ASI `super()\nthis.y = 2` still hits fast-strip.
  {
    const srcCont = [
      'export class Base { [Symbol.toPrimitive]() { return "base"; } }',
      'export class Derived extends Base {',
      '  constructor(public x: number) {',
      '    super()',
      '    + "x";',
      '  }',
      '}',
    ].join('\n') + '\n';
    assert.equal(js.emitFastTs(Buffer.from(pad + srcCont)), undefined, 'fast-strip must fall back on super()\\n+ "x"');

    const srcAsi = [
      'export class Base {}',
      'export class Derived extends Base {',
      '  y = 0;',
      '  constructor(public x: number) {',
      '    super()',
      '    this.y = 2;',
      '  }',
      '}',
    ].join('\n') + '\n';
    const fastOut = js.emitFastTs(Buffer.from(pad + srcAsi));
    assert.ok(typeof fastOut === 'string', 'fast-strip should still handle ASI super() followed by statement');
    const runnable = fastOut.replace(/\bexport\s+/g, '') + '\nconst d = new Derived(7); return [d.x, d.y];';
    assert.deepEqual(new Function(runnable)(), [7, 2]);
  }

  // 100% Native Hit regressions across Effect, VS Code, Firebase, Monaco, Ajv:
  // triple-slash preserve="true", callback<A, B>((x) => ...), ASI instantiation expr, declare class destructured param,
  // computed numeric const enum, namespace export const with bare reference.
  {
    const srcRef = '/// <reference lib="esnext.disposable" preserve="true" />\n' + pad + 'export const x: number = 1;\n';
    const rRef = compile(Buffer.from(srcRef), { filename: 'mod.ts', sourcemap: false });
    assert.equal(rRef.backend, 'pulse');
    assert.equal(rRef.diagnostics.length, 0);
    assert.ok(rRef.code.includes('/// <reference lib="esnext.disposable" preserve="true" />'));

    const srcBadRef = '/// <reference />\n' + pad + 'export const x: number = 1;\n';
    assert.equal(js.emitFastTs(Buffer.from(srcBadRef)), undefined, 'malformed triple-slash must still decline fast-strip');

    const srcCb = pad + 'export const f = (<A>(fn: Function) => callback<A, globalThis.Error>((resume) => resume(fn))) as any;\n';
    assert.ok(typeof js.emitFastTs(Buffer.from(srcCb)) === 'string', 'callback<A, B>((x) => ...) must hit fast-strip');

    const srcInstAsi = pad + 'const a = make("x")<Foo>\nexport type T = number;\nexport const ok: T = 1;\n';
    assert.ok(typeof js.emitFastTs(Buffer.from(srcInstAsi)) === 'string', 'ASI instantiation expr before export type must hit fast-strip');

    const srcDeclCls = pad + 'export declare class Impl { m({ a, b }: { a: number; b: string }): void; }\nexport const ok: number = 1;\n';
    assert.ok(typeof js.emitFastTs(Buffer.from(srcDeclCls)) === 'string', 'declare class with destructured param must hit fast-strip');

    const srcEnum = pad + 'const enum Combo { a = 1, b = 2, ab = a << 8 | b }\nexport const v = Combo.ab;\n';
    const outEnum = js.emitFastTs(Buffer.from(srcEnum));
    assert.ok(typeof outEnum === 'string', 'same-enum numeric const expression must hit fast-strip');
    assert.equal(new Function(outEnum.replace(/\bexport\s+/g, '') + '\nreturn v;')(), (1 << 8) | 2);

    const srcQualifiedEnum = pad + 'const enum Base { a = 1, b = 2 }\nconst enum Combo { ab = Base.a << 8 | Base.b }\nexport const v = Combo.ab;\n';
    assert.equal(js.emitFastTs(Buffer.from(srcQualifiedEnum)), undefined);
    const qualifiedEnum = compile(Buffer.from(srcQualifiedEnum), { file: 'mod.ts', sourceMap: false });
    assert.deepEqual(qualifiedEnum.diagnostics, []);
    assert.equal(new Function(qualifiedEnum.code.replace(/\bexport\s+/g, '') + '\nreturn v;')(), (1 << 8) | 2);

    const srcNs = pad + 'export namespace NS { export const A = 41; export function get() { return A + 1; } }\nexport const v = [NS.A, NS.get()];\n';
    assert.equal(js.emitFastTs(Buffer.from(srcNs)), undefined);
    const outNs = compile(Buffer.from(srcNs), { file: 'mod.ts', sourceMap: false });
    assert.deepEqual(outNs.diagnostics, []);
    const { v, NS } = new Function(outNs.code.replace(/\bexport\s+/g, '') + '\nreturn { v, NS };')();
    assert.deepEqual(v, [41, 42]);
    NS.A = 100;
    assert.equal(NS.get(), 101);
  }
});
