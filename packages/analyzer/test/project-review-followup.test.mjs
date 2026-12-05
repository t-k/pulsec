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

// The matrix below pairs every initializer-like position with every way its expression can end and
// with the statement that follows. Node.js is the oracle for the JavaScript rows: each source is
// imported as a `data:` module with recording stubs, which gives the real export names and whether
// loading the module ran any code with an effect.
const TERMINATORS = [
  ['semicolon', ';'],
  ['line feed', '\n'],
  ['line comment', ' //c\n'],
  ['block comment with a line feed', ' /*\n*/'],
  ['U+2028', ' '],
  ['U+2029', ' '],
];

// [label, statement, loading it has no effect, its exports]
const FOLLOWERS = [
  ['a call', 'f();', false, []],
  ['a two-declarator const', 'const q=1,r=2;', true, []],
  ['an exported const', 'export const z = 1;', true, ['z']],
  ['nothing', '', true, []],
];

const HEADS = ['export default ', 'export const v = ', 'const v = '];

// [expression, loading it has an effect]
const JS_EXPRESSIONS = [
  ['f()', true],
  ['new Foo()', true],
  ['new Foo', true],
  ['tag`x`', true],
  ['{ x: f(), padding: 123456789, other: "abcdefghijklmnop" }', true],
  ['{ padding: 123456789, other: "abcdefghijklmnop", x: f() }', true],
  ['[1, f()]', true],
  ['(function () { g(); })()', true],
  ['(() => g())()', true],
  ['sink = 1', true],
  ['(sink = 1)', true],
  ['[sink = 1]', true],
  ['sink += 1', true],
  ['sink++', true],
  ['x0 ? f() : 2', true],
  ['function () { g(); }', false],
  ['function named(a, b) { g(a, b); }', false],
  ['class { m() { g(); } }', false],
  ['() => 1', false],
  ['() => g()', false],
  ['(a, b) => g(a, b)', false],
  ['() => { g(); }', false],
  ['(a = 1, b = 2) => a', false],
  ['({ a = 1 }, [b = 2]) => a', false],
  ['1', false],
  ['"s"', false],
  ['`t`', false],
  ['null', false],
  ['x0', false],
  ['{}', false],
  ['{ a: 1, b: { c: 2 }, c: "abcdefghijklmnopqrstuvwxyz" }', false],
  ['{ a: 1, b: [2, [3]], c: "abcdefghijklmnopqrstuvwxyz" }', false],
  ['{ m(a = g(), b = 2) { g(); }, get p() { return g(); }, async *q() { g(); } }', false],
  ['{ m: function (a = g()) { g(); }, n: () => g(), o: async (a = g()) => g() }', false],
  ['{ m() { g(); }, x: f() }', true],
  ['async () => g()', false],
  ['async (a, b = g()) => { g(); }', false],
  ['(a = g(), { b = 2 } = {}) => { g(); }', false],
  ['function (a = g()) { g(); }', false],
  ['(a) => a ? [] : [{ x: g(a) }]', false],
  ['(a) => a\n  ? g(a)\n  : g()', false],
  ['!x0 ? (a) => g(a) : f()', true],
  ['[(a) => a ? 1 : 2, f()]', true],
  ['[(a = 1) => a, (sink = 2)]', true],
  ['(sink = 1, () => 2)', true],
  ['[]', false],
  ['[1, 2]', false],
  ['(1)', false],
];

function installStubs() {
  const state = { effects: 0 };
  const bump = () => { state.effects++; };
  globalThis.f = bump;
  globalThis.g = bump;
  globalThis.tag = bump;
  globalThis.Foo = class Foo { constructor() { bump(); } };
  globalThis.x0 = { m: bump };
  Object.defineProperty(globalThis, 'sink', { configurable: true, get: () => 0, set: bump });
  return state;
}

function exportNames(analysis) {
  return analysis.exports.map((entry) => entry.name).sort();
}

function importSource(source) {
  return import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source));
}

test('JavaScript initializer matrix agrees with Node.js on exports and on whether loading has an effect', async () => {
  const state = installStubs();
  const failures = [];
  let rows = 0;
  for (const head of HEADS) {
    for (const [expression] of JS_EXPRESSIONS) {
      for (const [, terminator] of TERMINATORS) {
        for (const [, follower] of FOLLOWERS) {
          const source = head + expression + terminator + follower;
          state.effects = 0;
          let namespace;
          try {
            namespace = await importSource(source);
          } catch (error) {
            failures.push(`${JSON.stringify(source)}: the oracle rejected the row: ${error.message}`);
            continue;
          }
          rows++;
          const analysis = analyzeModule(source);
          const expectedExports = Object.keys(namespace).sort();
          const actualExports = exportNames(analysis);
          if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
            failures.push(`${JSON.stringify(source)}: exports ${JSON.stringify(actualExports)}, Node.js has ${JSON.stringify(expectedExports)}`);
          }
          const pure = analysis.sideEffectStatus === 'pure';
          if (pure !== (state.effects === 0)) {
            failures.push(`${JSON.stringify(source)}: ${analysis.sideEffectStatus}, Node.js saw ${state.effects} effect(s)`);
          }
        }
      }
    }
  }
  assert.equal(rows, HEADS.length * JS_EXPRESSIONS.length * TERMINATORS.length * FOLLOWERS.length);
  assert.deepEqual(failures, []);
});

test('the oracle marks exactly the expressions that are listed as having an effect', async () => {
  const state = installStubs();
  for (const [expression, effect] of JS_EXPRESSIONS) {
    state.effects = 0;
    await importSource('export default ' + expression + ';/*oracle*/');
    assert.equal(state.effects > 0, effect, expression);
  }
});

// [statement, options, its real exports, loading it has no effect]
const TS_STATEMENTS = [
  ['export default <T,U>(a:T,b:U)=>a', undefined, ['default'], true],
  ['export default <T, U = string>(a: T, b: U): Map<T, U> => new Map<T, U>()', undefined, ['default'], true],
  ['export default function <T, U>(a: T, b: U) { return a }', undefined, ['default'], true],
  ['export default class Foo<T, U> { x = 1 }', undefined, ['default'], true],
  ['export default new Map<string, number>()', undefined, ['default'], false],
  ['export default foo<A, B>(1)', undefined, ['default'], false],
  ['export default { a: 1 } as Record<string, number>', undefined, ['default'], true],
  ['export default [1, 2] as const', undefined, ['default'], true],
  ['export default (a: number = 1, b: string = "s"): number => a', undefined, ['default'], true],
  ['export default <T,>(a: T, b: T) => a', { tsx: true }, ['default'], true],
  ['export default <T, U>(a: T, b: U) => a', { tsx: true }, ['default'], true],
  ['export const cache = new Map<string, number>()', undefined, ['cache'], false],
  ['export const m = () => new Map<string, number>()', undefined, ['m'], true],
  ['export const f = <T, U>(a: T, b: U) => a', undefined, ['f'], true],
  ['export const f = <T, U>(a: T, b: U) => a', { tsx: true }, ['f'], true],
  ['export const x: Map<string, number> = new Map()', undefined, ['x'], false],
  ['export const x: Record<string, number> = {}, y = 2', undefined, ['x', 'y'], true],
  ['export const f: (x: number, y: string) => void = () => {}', undefined, ['f'], true],
  ['export const f: (x: number) => void = g()', undefined, ['f'], false],
  ['export const f = (a: number = 1): number => a', undefined, ['f'], true],
  ['export const g = foo<A, B>(1)', undefined, ['g'], false],
  ['export const a = 1, b: Array<number> = [], c = 3', undefined, ['a', 'b', 'c'], true],
  ['export let x: Array<number>', undefined, ['x'], true],
  ['export let x: Map<string, number>', undefined, ['x'], true],
  ['export const x = [1, 2] as Array<number>', undefined, ['x'], true],
  ['export const x = { a: 1 } satisfies Record<string, number>', undefined, ['x'], true],
  ['const local = new Map<string, number>()', undefined, [], false],
  ['const local: Map<string, number> = { a: 1 } as never', undefined, [], true],
];

test('TypeScript and TSX initializers report only real exports and judge the next statement on its own', () => {
  const failures = [];
  for (const [statement, options, exports, statementPure] of TS_STATEMENTS) {
    for (const [, terminator] of TERMINATORS) {
      for (const [, follower, followerPure, followerExports] of FOLLOWERS) {
        const source = statement + terminator + follower;
        const analysis = analyzeModule(source, options);
        const expectedExports = [...exports, ...followerExports].sort();
        const actualExports = exportNames(analysis);
        if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
          failures.push(`${JSON.stringify(source)}: exports ${JSON.stringify(actualExports)}, expected ${JSON.stringify(expectedExports)}`);
        }
        const pure = analysis.sideEffectStatus === 'pure';
        if (pure !== (statementPure && followerPure)) {
          failures.push(`${JSON.stringify(source)}: ${analysis.sideEffectStatus}, expected ${statementPure && followerPure ? 'pure' : 'not pure'}`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('review reproductions: phantom exports and comment or Unicode line breaks after export default', () => {
  assert.deepEqual(exportNames(analyzeModule('export default {}\nconst a=1,b=2;')), ['default']);
  assert.deepEqual(exportNames(analyzeModule('export default <T,U>(a:T,b:U)=>a;')), ['default']);
  for (const source of [
    'export default ()=>1 //c\nf();',
    'export default ()=>1 /*\n*/f();',
    'export default ()=>1 f();',
    'export default ()=>1 f();',
  ]) {
    assert.notEqual(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
});

test('a declaration list that continues on the next line keeps its declarators', () => {
  assert.deepEqual(exportNames(analyzeModule('export const a = 1\n  , b = 2\n  , c = 3;')), ['a', 'b', 'c']);
  assert.deepEqual(exportNames(analyzeModule('export const a = 1,\n  b = 2,\n  c = 3\nconst q = 1, r = 2')), ['a', 'b', 'c']);
  assert.deepEqual(exportNames(analyzeModule('export let a, b\nlet q, r;')), ['a', 'b']);
});

test('an expression that continues on the next line stays one statement, as Node.js reads it', async () => {
  const state = installStubs();
  for (const source of [
    'export default x0\n  .m();',
    'export const v = x0\n  .m();',
    'const v = x0\n  .m();',
    'export default x0\n  ? f()\n  : 2;',
    'export default !x0 ||\n  f();',
    'export default !x0\n  || f();',
    'export default function () {}\n(f)();',
    // No semicolon is inserted here: the function expression is called with `f`.
    'export const v = function () { return g; }\n(f)();',
    'export const v = 1\n++sink;',
    'export const v = 1\n-f();',
    'const v = 1\nsink = 2',
    'export default 1\nsink = 2',
    // The body of the arrow function is `1(f)()`: nothing runs when the module loads.
    'export default () => 1\n(f)();',
    'export default x0\n  ? 1\n  : 2;',
    'export const v = () =>\n  g();',
    'export default () =>\n  g()\nexport const z = 1',
    'export default {\n  a: 1,\n  b: 2,\n}\nexport const z = 1',
    'export const a = 1\n  , b = 2\n  , c = () => g()\nexport const z = 1',
    'export const a = x0 in x0\nexport const z = 1',
    'export const a = 1\nin x0\nexport const z = 1',
  ]) {
    state.effects = 0;
    const namespace = await importSource(source);
    const analysis = analyzeModule(source);
    assert.deepEqual(exportNames(analysis), Object.keys(namespace).sort(), JSON.stringify(source));
    assert.equal(analysis.sideEffectStatus === 'pure', state.effects === 0, JSON.stringify(source));
  }
});

test('function expressions in initializers are not calls, and property names are not keywords', () => {
  assert.equal(analyzeModule('export const v = function named(a, b) { g(); };').sideEffectStatus, 'pure');
  assert.equal(analyzeModule('export default { function: 1, class: 2, new: 3 };').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default { function: f() };').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default x0.function(1) || { z: f() };').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export const v = function () {}();').sideEffectStatus, 'pure');
  assert.notEqual(analyzeModule('export default { a: function () { return 1; }() };').sideEffectStatus, 'pure');
});

test('a type statement ends at a line break, also inside a comment or as U+2028/U+2029', () => {
  for (const head of ['type A = B', 'export type A = B', 'type A = Array<B>', 'declare const d: number']) {
    for (const [, terminator] of TERMINATORS) {
      const source = head + terminator + 'f();';
      assert.notEqual(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
    }
  }
  for (const source of [
    'type A = B\n  | C\nexport const z = 1',
    'type A =\n  | B\n  | C\nexport const z = 1',
    'export interface A\n  extends B,\n    C {\n  x: 1\n}\nexport const z = 1',
    'interface A\n{\n  x: 1\n}\nexport const z = 1',
    'declare module "m"\n{\n}\nexport const z = 1',
    'type A = B extends C\n  ? D\n  : E\nexport const z = 1',
  ]) {
    assert.equal(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
});

test('TypeScript-only syntax that runs code on load is never pure', () => {
  for (const source of [
    // Non-null assertion before a call, a member call or an index call.
    'const a = f!();', 'const a = f!.g();', 'const a = a!.b!();', 'const a = x![0]();', 'const a = new C!();',
    'export default f!();', 'export const a = f!()', 'const a = f!<string>();', 'const a = b!\nf();',
    // Enum member initializers.
    'enum E { A = f() }', 'export enum E { A = f() }', 'const enum E { A = f() }', 'export const enum E { A = f() }',
    'enum E { A = 1, B = "x".length, C = g() }', 'enum E { A = new X }', 'enum E { A = `${f()}` }',
    'enum E { A = /}/.test(x) ? 1 : 2, B = f() }', 'enum E { A = B.C }', 'enum E { A }\nf();', 'declare enum E { A }\nf();',
    // Abstract classes follow the rules of other classes.
    'abstract class Q { static x = f() }', 'export abstract class Q { static x = f() }',
    'export default abstract class Q { static x = f() }', 'export default abstract class { static x = f() }',
    'abstract class Q { static { f() } }', 'abstract class Q { [k()]() {} }', 'abstract class Q extends f() {}',
    'abstract class Q { abstract m(): void; static y = g() }', 'abstract class Q { private static readonly x: number = f() }',
    'abstract class Q { abstract m(): void }\nf();',
    // Namespaces and export assignment.
    'namespace N { f(); }', 'export namespace N { f(); }', 'module M { f(); }', 'namespace A.B { f(); }',
    'export = f();', 'export = { a: g() };', 'module.hot.accept();', 'module.exports.__defineGetter__("a", g);',
    'export enum E { A = 1, B = Other.A }',
    // Decorators, accessors, parameter properties, satisfies, overloads, declare forms before code.
    '@dec() class Q {}', '@dec(1) export class Q {}', 'class Q { @dec() m() {} }', 'class Q { static accessor x = f() }',
    'class Q { constructor(private a = 1) {} }\nf();', 'const a = f() satisfies Foo;', 'const a = x satisfies Foo<string>\nf();',
    'function over(a: number): void\nfunction over(a: any) {}\nf();', 'declare function d(a: number): void;\nf();',
    'declare class D { m(): void }\nf();', 'declare module "m" { export const x: number }\nf();',
    'const a = x as\nconst\nf();', 'const a = x as\nconst, b = f();',
  ]) {
    assert.notEqual(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
  for (const source of [
    'const a = b!;', 'export const a = b! as Foo;', 'const a = b != c;', 'const a = b !== c',
    'enum E { A, B = 2, C = 1 << 3, D = (A | B) + 1, S = "s" }', 'export enum E { A = 1, B = 2, C = E.A | E.B }',
    'exports["default"] = value;', 'module.exports = value;', 'exports.a = value;',
'export const enum E { A = -1, B = ~A }',
    'declare enum E { A = 1 }', 'export declare enum E { A }', 'declare const enum E { A }',
    'abstract class Q { abstract m(): void }', 'export abstract class Q { m() { f() } }',
    'export default abstract class Q { m(): void { f() } }',
    'declare namespace N { const x: number; function g(): void }', 'declare module "m" { export const x: number }',
    'declare function d(a: number): void;', 'declare class D { m(): void; static x: number }',
    'function over(a: number): void;\nfunction over(a: string): void;\nfunction over(a: any) { f() }',
    'class Q { constructor(private a: number, public readonly b = 1) { f() } }',
    'const a = { b: 1 } satisfies Foo;', 'const a = x as\nconst', 'const a = [1, 2] as\nconst\nexport const z = 1',
    'export = Foo;',
  ]) {
    assert.equal(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
  assert.deepEqual(exportNames(analyzeModule('export enum E { A = 1, B = 2 }\nconst a = 1, b = 2;')), ['E']);
});

test('a type argument list longer than the lookahead limit hides no effect and adds no export', () => {
  const long = Array.from({ length: 900 }, (_, i) => `T${i}`).join(', ');
  assert.ok(long.length > 4096);
  for (const source of [
    `export const m = new Map<${long}>();`,
    `export const m = make<${long}>();`,
    `export const m: Foo<${long}> = make();`,
    `export const m = x as Foo<${long}>\nf();`,
    `export default y as Foo<${long}>\nf();`,
    `export type A = Foo<${long}>\nf();`,
  ]) {
    const analysis = analyzeModule(source);
    assert.notEqual(analysis.sideEffectStatus, 'pure', source.slice(0, 40));
    assert.ok(exportNames(analysis).every((name) => ['m', 'default', 'A'].includes(name)), source.slice(0, 40) + ' ' + exportNames(analysis).slice(0, 5));
  }
});

test('TypeScript shapes found by comparing against real-world sources', () => {
  const status = (source, options) => analyzeModule(source, options).sideEffectStatus;
  const typeImports = (source) => analyzeModule(source).imports.map((entry) => entry.specifier ?? entry.source);
  assert.notEqual(status('export default tag<string>`x`;'), 'pure');
  assert.equal(status('export default "/home" as `/${string}`;'), 'pure');
  assert.notEqual(status('export const f: (x: number) => void = g()'), 'pure');
  assert.notEqual(status('export const m = new Map<string, number>()'), 'pure');
  assert.notEqual(status('export const a = atom<"x" | null>(null);'), 'pure');
  assert.equal(status('export const C = ({ a }: { theme: S["theme"]; b: X.Y }) => a;'), 'pure');
  assert.equal(status('export const C = <T extends any>({ o }: { o: { v: T }[] }) => { g(); };', { tsx: true }), 'pure');
  assert.equal(status('export const v = class { m() { f() } }'), 'pure');
  assert.notEqual(status('export const v = class extends Base {}'), 'pure');
  assert.notEqual(status('export default interface A { x: (a: number) => void }\nf();'), 'pure');
  assert.equal(status('export default interface A { x: (a: number) => void }'), 'pure');
  assert.deepEqual(exportNames(analyzeModule('export const m = new Map<string, number>()')), ['m']);
  assert.deepEqual(
    typeImports('export declare const p: import("a").X<import("b").Y<import("c").Z>>;').sort(),
    ['a', 'b', 'c'],
  );
});
