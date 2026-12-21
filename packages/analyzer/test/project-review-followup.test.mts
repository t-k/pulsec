import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { analyzeModule } = require('../dist/index.cjs');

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

test('a long type argument list hides no effect and adds no export', () => {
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

// A stronger oracle for whole JavaScript modules: Node.js loads each one and reports, at once, how
// many stubbed calls ran while it loaded, which modules it actually loaded, and its export names.
// `DEP` in a source stands for a module specifier that records being loaded.
const PROPERTY_WORDS = [
  'function', 'class', 'async', 'get', 'set', 'static', 'new', 'delete', 'typeof', 'void', 'await', 'yield',
  'enum', 'interface', 'type', 'abstract', 'declare', 'namespace', 'module', 'of', 'in', 'as', 'satisfies',
  'let', 'import', 'export', 'default', 'return', 'this', 'super', 'null', 'true', 'var', 'const', 'if',
  'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
  'with', 'instanceof', 'debugger', 'extends', 'implements', 'require', 'exports',
];

// [source with W for the word, the row is skipped when Node.js rejects it]
const PROPERTY_WORD_SOURCES = [
  ['export const o = true ? {W: f()} : {};', false],
  ['export const o = !x0 ? {} : {W: f()}, p = 2;', false],
  ['export const o = {W /*c*/: f()};', false],
  ['export const o = {W\n: f()};', false],
  ['export const o = {W: 1}.W\nf();', false],
  ['export const o = {W: () => g()}, p = 1;', false],
  ['export const o = {W() { g(); }, z: 1}, p = 1;', false],
  ['export const o = {W() { g(); }, z: f()};', false],
  ['export const o = {get W() { return g(); }, set W(v) { g(); }}, p = 1;', false],
  ['export const o = {async W() { g(); }, *W() { g(); }}, p = f();', false],
  ['export const o = x0.W, p = f();', false],
  ['export const o = x0?.W, p = 2;', false],
  ['export const o = x0.W\nf();', false],
  ['export default () => x0.W //c\nf();', false],
  ['export default () => x0.W\nf();', false],
  ['export default () => x0?.W /*\n*/f();', false],
  ['export default () => x0.W\n(f)();', false],
  ['export default x0.W\nexport const z = f();', false],
  ['export default {W: 1}\nf();', false],
  ['export default class { W() { g(); } static W() { g(); } }\nf();', false],
  ['const W = 1; export const o = {W, z: f()};', true],
  ['const W = 1; export const o = {W}, p = 2;', true],
  ['var W; W = f();', true],
  ['var W = f; W(1);', true],
  ['var W = f; W\n(1);', true],
  ['var W = {}; W.x = f();', true],
  ['var W = 1; export default () => W\nf();', true],
  ['var W = 1; export const a = W, b = f();', true],
];

// [source, loading it is expected to be reported pure (checked only when true)]
const LS = String.fromCharCode(0x2028);

const JS_MODULES = [
  // A comparison chain is not a type argument list.
  ['export const a=1 < import(DEP) > 0;'],
  ['export const a=1 < x0 > /[/*]/; export const b=f();'],
  ['export const a = x0 < x0 > (f());'],
  ['export const a = x0 < typeof import(DEP) > (0);'],
  ['export const a = x0 < import(DEP).then > (0);'],
  ['export const a = x0 < x0 >\n/[/*]/.test(f()); export const b = 1;'],
  ['export const a = x0 < x0 > x0, b = f();'],
  ['export const a = [x0 < x0, x0 > (f())];'],
  ['export const a = x0 < x0, b = x0 > (1);'],
  ['export const a = x0 < x0 > {}, b = 2;'],
  ['export const a = x0 < x0 > [f()];'],
  ['export const a = x0 < x0 > [], b = f();'],
  ['export const a = x0 < x0 >= f();'],
  ['export const a = x0 < x0 >> f();'],
  ['export const a = x0 < x0 > -1, b = 2;'],
  ['export const a = x0 < x0 > (0), b = 2;'],
  ['export const a = x0 < (x0, x0) > (0), b = 2;'],
  ['export const a = x0 < x0 > x0 ? f() : 1;'],
  ['export const a = x0 < x0 > `${f()}`;'],
  ['export const a = x0 < new Foo > (0);'],
  ['export const a = x0 < x0 > /=/.test(f()), b = 1;'],
  ['export const a = x0 < x0 > x0\nf();'],
  ['export const a = x0 < x0 >\nx0\nf();'],
  ['export const a = () => x0 < x0 > /[/*]/; export const b=f();'],
  ['export default x0 < x0 > /[/*]/; export const b=f();'],
  ['export default (x0 < x0 > /[/*]/); export const b=f();'],
  ['export const a = x0 < x0, b = x0 < x0, c = x0 < x0 > x0, d = 1;', true],
  ['export const a = [x0 < x0, x0 < x0, x0 < x0], b = 1;', true],
  ['const lt = x0 < x0; export const a = lt, b = 2;', true],
  // Dynamic imports that run on load are run-time dependencies.
  ['export const a = x0 ? import(DEP) : 0;'],
  ['export default [import(DEP)];'],
  ['export const a = {k: import(DEP)};'],
  ['export const a = (0, import(DEP));'],
  ['export const a = !x0 || import(DEP);'],
  ['export const a = x0 < x0 ? 0 : import(DEP);'],
  ['export const a = 1; lbl: import(DEP);'],
  ['export const a = 1\nimport(DEP);'],
  ['export default () => import(DEP)\nexport const z = 1;'],
  ['export default () => import(DEP)\nf();'],
  // The `:` of a conditional is not a return type, and a `:` nested deeper does not close it.
  ['export const a = x0 ? {k: 1}.k + (f()) : x => x;'],
  ['export const a = x0 ? ({k: 1}, (f())) : x => x;'],
  ['export const a = x0 ? [{k: 1}, (f())] : x => x;'],
  ['export const a = x0 ?.5 + (f()) : x => x;'],
  ['export const a = x0 ? x0 ? {k: 1}.k : (f()) : x => x;'],
  ['export const a = x0 ? (f()) : x => x, b = 2;'],
  ['export const a = !x0 ? (f()) : x => x, b = 2;'],
  ['export const a = x0 ? x => x ? {k: g()} : (g()) : (f());'],
  // Automatic semicolon insertion after an operand, whatever token ends it.
  ['var of = 1; export default () => of\nf();'],
  ['export default () => sink++\nf();'],
  ['export const a = () => sink--\nf();'],
  ['export default () => import.meta\nf();'],
  ['export default () => this\nf();'],
  ['export default () => null\nf();'],
  ['export default () => /re/\nf();'],
  ['export default () => /re/g\nf();'],
  ['export default () => `t`\nf();'],
  ['export default () => x0.m\n(f)();', true],
  ['export default () => 1\n/2/g; f();'],
  ['export default () => x0\n!f();'],
  ['export const a = x0\n!f();'],
  ['export const a = x0 /*\n*/ !f();'],
  ['export const a = x0\n++sink;'],
  ['export const a = x0\n~f();'],
  ['export const a = x0\n-f();'],
  ['export default () => x0\n-f();', true],
  ['export default () => { g(); }\n-f();'],
  ['export default () => { g(); }\n(f)();'],
  ['export default () => { g(); }\n`${f()}`;'],
  ['export default function () { g(); }\n(f)();'],
  ['export default class {}\n(f)();'],
  ['export const a = function () { g(); }\n`${f()}`;'],
  ['export const a = class {}\nf();'],
  ['export const a = [() => x0.delete\n, f()];'],
  ['export const a = {k: () => x0.class}\nf();'],
  ['export const a = () => typeof x0\nf();'],
  ['export const a = () => void 0\nf();'],
  ['export const a = async () => await x0\nf();'],
  ['export const a = () => x0 in x0\nf();'],
  ['export const a = () => x0 instanceof Foo\nf();'],
  ['export const a = () => new Foo\nf();'],
  ['export const a = () => new Foo()\nf();'],
  ['export const a = () => x0.m``\nf();'],
  ['export const a = () => [x0]\nf();'],
  ['export const a = () => ({})\nf();'],
  ['export const a = () => x0\n;f();'],
  ['export const a = () => "s"\nf();'],
  ['export const a = () => 1.5e3\nf();'],
  ['export const a = () => 0x1fn\nf();'],
  ['export const a = () => x0?.[0]\nf();'],
  ['export const a = () => x0?.()\nf();'],
  // Assignments hidden in patterns and names that look like declaration keywords.
  ['export const {a = (sink = 1)} = {};'],
  ['export const [a = f()] = [];'],
  ['var type; type = f();'],
  ['var type = f; type\n(1);'],
  ['var declare = {}; declare.x = f();'],
  ['var async = f; async(1);'],
  ['var async = f; async\n(1);'],
  ['var abstract = 1; abstract\nf();'],
  ['var namespace = f; namespace(1);'],
  ['var module = f; module(1);'],
  ['var type = 1, interface_ = 2; export { type };', true],
  // Found by generating random modules and comparing with Node.js.
  ['export const a = () => { g(); }\n/[/*]/.test(f());'],
  ['export const a = () => sink++\n`${f()}`;'],
  ['export const a = () => x0 instanceof /[/*]/; export const b = f();'],
  [`export const a = /re/g${LS}f();`],
  [`export const a = function () { of / 2 }${LS}!f();`],
  ['/[/*]/.test(f()); export const z = 1;'],
  ['1..toString(f()); export const z = 1;'],
  ['"s".concat(f()); export const z = 1;'],
  ['.5.toString(f()); export const z = 1;'],
  ['"use strict";\nexport const z = 1;', true],
  ['export const {v = 1} = function (a = function (b = 1) {} / 0) {} /*\n*/ export const z = f;'],
  ['export const a = x0 < x0 >\nx0.m\n`${f()}`;'],
  ['var require; require = f();'],
  ['export const a = function () { return {k: 1} / /[/*]/.test(1); }; export const z = f();'],
  ['export const a = function () { (class { m() {} } / [], 0); }; export const z = f();'],
  ['export const a = class { x = class { m() {} } /**/ / 2 }\nexport const z = f();'],
  ['export const a = class { x = function () {} / 2 }\nexport const z = f();'],
  ['var type; type = {m() { g(); }} / x0\nexport const z = 1;'],
  ['var async = 1, of = 2; async\nof / 2; export const z = 1;'],
  ['export const a = 1 ? 0 : () => {}\n? 1 : 0\nvar u = f();'],
  // Found by the adversarial pass: a directive ended by a line break, and a postfix update before `/`.
  ['"s"\nf(); export const w = 1;'],
  ["'s' /*\n*/ f(); export const w = 1;"],
  ['"use strict"\n!f(); export const w = 1;'],
  ['export const w = 1;\n"s"\n\nf()'],
  ['"use strict"\nexport const w = 1;', true],
  ['if (x0) { sink++ / /[/*]/.test(f()) } export const w = 1;'],
  ['function q() { sink-- / /[/*]/ } export const w = f();'],
  ['export function q() { sink++ / /[/*]/; } export const w = 1;', true],
  // A function expression's `}` ends an operand inside a skipped body as well.
  ['export function q() { return function () { g(); } / 1 ? 1 : 0; } export const w = f();'],
  ['export function q() { return function* r(a) { g(); } / {} ? 1 : 0; } export const w = f();'],
  ['export function q() { x0.k = [function () {} / 2]; } export const w = f();'],
  ['export function q() { if (x0) { g(); } /[/*]/.test(1); function r() {} /[/*]/.test(1); } export const w = f();'],
  ['export function q() { return typeof function () {} / 2; } export const w = f();'],
  ['export function q() { return 1, //c\nfunction () { g(); }\n/ 2; }\nexport const w = f();'],
  ['export function q() { return x0 === { m() { return x0 >> {} / 2; } }; } export const w = f();'],
  ['export function q() { return x0 > {} / /[/*]/.test(1); } export const w = f();'],
  ['export function q() { return `${x0}`, //c\nfunction () { g(); }\n/ 2; }\nexport const w = f();'],
  ['export const a = () => /[/*]/\n.5, x0.m;'],
  ['export const a = x0\n.5, f();'],
  ['if (x0) { ({of: function () { g(); } / import(DEP)}); } export const w = 1;'],
  ['if (x0) { ({k: x0 ? 1 : function () {} / 2}); } export const w = f();'],
  ['switch (1) { default: function r() {}\n/[/*]/.test(f()); } export const w = 1;'],
  ['export function q() { switch (x0) { case 1: function r() {}\n/[/*]/.test(1); } } export const w = f();'],
  ['export default class {}\n/[/*]/.test(f()); export const w = 1;'],
  ['export default function () {}\n/[/*]/.test(f()); export const w = 1;'],
  // Unicode line terminators before a keyword are no part of a name.
  [`export function q() { return x0${LS}instanceof /}/g; } export const w = f();`],
  [`export function q() { return x0${LS}in /[/*]/; } export const w = f();`],
  [`export function q() { if (x0) {} else${LS}{ } /[/*]/.test(1); } export const w = f();`],
  [`if${LS}(x0) /[/*]/.test(f()); export const w = 1;`],
  [`export function q() { if${LS}(x0) /[/*]/.test(1); } export const w = f();`],
  ['export const a = x0\n? {} : {} /*c*/ /\n/[/*]/\nexport const z = f();'],
  ['var abstract = 1; abstract\nimport(DEP) >= (function (a = () => 1) {}\n/ {}, 1) /*\n*/export const z = f();'],
];

function installModuleOracle() {
  const state = installStubs();
  state.loaded = new Set();
  globalThis.__dep = (id) => { state.loaded.add(id); };
  return state;
}

let depCounter = 0;
function withDependency(source) {
  const id = ++depCounter;
  const specifier = `data:text/javascript,globalThis.__dep(${id})`;
  return { id, specifier, source: source.replaceAll('DEP', JSON.stringify(specifier)) };
}

function runtimeDependencies(analysis) {
  return [
    ...analysis.imports.filter((entry) => entry.kind !== 'type').map((entry) => entry.specifier),
    ...analysis.dynamicImports.map((entry) => entry.specifier),
  ];
}

async function compareWithNode(state, template, failures, { optional = false, expectPure = false } = {}) {
  const { id, specifier, source } = withDependency(template);
  state.effects = 0;
  let namespace;
  try {
    namespace = await importSource(source);
  } catch (error) {
    if (!optional) failures.push(`${JSON.stringify(source)}: the oracle rejected the row: ${error.message}`);
    return false;
  }
  await new Promise((resolve) => setImmediate(resolve)); // let a dynamic import finish loading
  await new Promise((resolve) => setImmediate(resolve));
  const expectedExports = Object.keys(namespace).sort();
  // Without a file name the context rules alone must keep JavaScript safe; a `.mjs` name also turns
  // off TypeScript type-argument reading. Both readings must agree with Node.js.
  for (const options of [undefined, { file: 'module.mjs' }]) {
    const label = options ? ' (as .mjs)' : '';
    const analysis = analyzeModule(source, options);
    checkAgainstNode(analysis, source + label);
  }
  return true;

  function checkAgainstNode(analysis, name) {
  const actualExports = exportNames(analysis);
  if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
    failures.push(`${JSON.stringify(name)}: exports ${JSON.stringify(actualExports)}, Node.js has ${JSON.stringify(expectedExports)}`);
  }
  const loaded = state.loaded.has(id);
  if (analysis.sideEffectStatus === 'pure' && (state.effects > 0 || loaded)) {
    failures.push(`${JSON.stringify(name)}: pure, Node.js saw ${state.effects} call(s)${loaded ? ' and loaded the dependency' : ''}`);
  }
  if (loaded && !runtimeDependencies(analysis).includes(specifier)) {
    failures.push(`${JSON.stringify(name)}: Node.js loaded the dependency, the analyzer has no run-time import of it`);
  }
  if (expectPure) {
    if (state.effects > 0 || loaded) failures.push(`${JSON.stringify(source)}: listed as pure, but Node.js saw an effect`);
    else if (analysis.sideEffectStatus !== 'pure') failures.push(`${JSON.stringify(name)}: ${analysis.sideEffectStatus}, expected pure`);
  }
  }
}

test('whole JavaScript modules agree with Node.js on load-time calls, loaded modules and exports', async () => {
  const state = installModuleOracle();
  const failures = [];
  for (const [template, expectPure] of JS_MODULES) {
    await compareWithNode(state, template, failures, { expectPure: expectPure === true });
  }
  assert.deepEqual(failures, []);
});

test('CommonJS export values are scanned like initializers', () => {
  for (const source of ['module.exports = f();', 'exports.x = f();', 'module.exports = {a: f()};', 'module.exports = 1\nf();']) {
    assert.notEqual(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
  for (const source of ['module.exports = {a: 1};', 'module.exports = value;', 'exports.x = function () { f(); };']) {
    assert.equal(analyzeModule(source).sideEffectStatus, 'pure', JSON.stringify(source));
  }
});

// Computed keys and defaults of a binding pattern are evaluated when the declaration runs.
// No row is expected to be pure: a pattern reads through the prototype chain of its value, even of a literal.
const PATTERN_MODULES = [
  ['export const { [f()]: a } = {};'],
  ['export const { [(await import(DEP)).key]: a } = {};'],
  ['export const { a = f() } = {};'],
  ['export const { a = import(DEP) } = {};'],
  ['export const { b: { [f()]: a } } = { b: {} };'],
  ['export const [{ [f()]: a }] = [{}];'],
  ['export const [[a = f()]] = [[]];'],
  ['export const { b: [a = import(DEP)] } = { b: [] };'],
  ['export const { [f() ? "a" : "b"]: a, [x0.m]: b = g() } = {};'],
  ['export const { [`${f()}`]: a } = {};'],
  ['export const { [tag`k`]: a } = {};'],
  ['export const { [new Foo()]: a } = {};'],
  ['export const { [sink = 1]: a } = {};'],
  ['export const { [/]/.test("]") ? f() : 0]: a, z } = {};'],
  ['export const { [/[/*]/.test("") ? 0 : f()]: a, z } = {};'],
  ['export const { a = /}/.test(f()), z } = {};'],
  ['export const { a = x0 < 1, z } = {};'],
  ['export const { a = x0 < 1, z = f() } = {};'],
  ['export const { a = "}" + f(), z } = {};'],
  ['export const { a = () => { g(); }, z = f() } = {};'],
  ['export const { a = function () { g(); }, z } = {};'],
  ['export const { a = (b, c) => [b, c], z } = {};'],
  ['export const { [x0 < x0 > (f())]: a } = {};'],
  ['export const { [(f(), "a")]: a, ...rest } = {};'],
  ['export const [a = sink = 1] = [];'],
  ['export const { a = (0, sink = 1), z } = {};'],
  ['export const { a = [sink = 1] } = {};'],
  ['export const { a = {k: sink = 1} } = {};'],
  ['export const { b: { c = 1 } = {}, d: { e = 2 } = {} } = {};'],
  // An array pattern iterates: the iterator comes from Array.prototype, which other code may have replaced.
  ['export const { b: [c = 1] = [], d = () => { g(); }, ...r } = {};'],
  ['export const { a = (x = 1) => x, z } = {};'],
  ['export const { ["k"]: a } = {};'],
  ['export const { 0: a, "b": c, d: { e }, ...rest } = { d: {} };'],
  ['export const [a, , b = 1, ...c] = [];'],
  ['export let { [f()]: a } = {}, b = 1;'],
  ['export var { a = 1 } = {}, [b = f()] = [];'],
  ['const { [f()]: a } = {}; export { a };'],
  ['const { [(await import(DEP)).key]: a } = {};'],
  ['let [a = f()] = []; export { a };'],
  ['var { b: [c = import(DEP)] } = { b: [] };'],
  ['const { a = f(), z } = {}; export const y = 1;'],
  ['const { a = 1, z } = {}; export const y = 1;'],
  ['for (const { [f()]: a } of [{}]) {}'],
  ['for (const { [(await import(DEP)).key]: a } of [{}]) {}'],
  ['for (var [a = import(DEP)] of [[]]) {}'],
  ['for (let { a = f() } = {}; false;) {}'],
  ['for (const { [f()]: a } in { k: 1 }) {}'],
  [`export const { [x0 >${LS}/}/g]: a, z } = {};`],
  [`export const { a = x0 >${LS}/}/g, z = f() } = {};`],
];

test('computed keys and defaults in binding patterns agree with Node.js', async () => {
  const state = installModuleOracle();
  const failures = [];
  for (const [template, expectPure] of PATTERN_MODULES) {
    await compareWithNode(state, template, failures, { expectPure: expectPure === true });
  }
  assert.deepEqual(failures, []);
});

test('reserved and contextual words as property names agree with Node.js', async () => {
  const state = installModuleOracle();
  const failures = [];
  let rows = 0;
  for (const word of PROPERTY_WORDS) {
    for (const [template, optional] of PROPERTY_WORD_SOURCES) {
      if (await compareWithNode(state, template.replaceAll('W', word), failures, { optional })) rows++;
    }
  }
  // Every row that needs no binding of the word must have been accepted by Node.js.
  const required = PROPERTY_WORD_SOURCES.filter(([, optional]) => !optional).length;
  assert.ok(rows >= PROPERTY_WORDS.length * required, `only ${rows} rows ran`);
  assert.deepEqual(failures, []);
});

test('round 3 review: type arguments, long type spans and negative literal types in TypeScript', () => {
  const names = (source, options) => exportNames(analyzeModule(source, options));
  const status = (source, options) => analyzeModule(source, options).sideEffectStatus;
  const long = 'T'.repeat(4100);
  // A real second declarator after a long type argument list is kept.
  assert.deepEqual(names(`export let a=g<${long}>(), b=2;`), ['a', 'b']);
  assert.notEqual(status(`export let a=g<${long}>(), b=2;`), 'pure');
  assert.deepEqual(names(`export let a=new Map<${long}, ${long}>(), b=2;`), ['a', 'b']);
  assert.deepEqual(names(`export let a=x as Foo<${long}, ${long}>, b=2;`), ['a', 'b']);
  assert.deepEqual(names(`export let a: Foo<${long}, ${long}> = g(), b=2;`), ['a', 'b']);
  assert.deepEqual(names(`export const a = <${long}, U>(x: U) => x, b = 2;`), ['a', 'b']);
  // Negative numeric literal types.
  assert.deepEqual(names('export const v=f<-1, number>();'), ['v']);
  assert.notEqual(status('export const v=f<-1, number>();'), 'pure');
  assert.deepEqual(names('export const v = x as Foo<-1, 2>, w = 1;'), ['v', 'w']);
  // Type argument lists are still skipped where TypeScript syntax marks them.
  for (const [source, expected] of [
    ['export const a = new Map<string, number>(), b = 1;', ['a', 'b']],
    ['export const a = f<A, B>(1), b = 1;', ['a', 'b']],
    ['export const a = tag<A, B>`x`, b = 1;', ['a', 'b']],
    ['export const a = x as Map<A, B>, b = 1;', ['a', 'b']],
    ['export const a = x satisfies Map<A, B>, b = 1;', ['a', 'b']],
    ['export const a = x as ns.Map<A, B> | undefined, b = 1;', ['a', 'b']],
    ['export const a = <A, B>(x: A, y: B) => x, b = 1;', ['a', 'b']],
    ['export const a = (x: Map<A, B>): Map<A, B> => x, b = 1;', ['a', 'b']],
    ['export const a = function (x: Map<A, B>): Map<A, B> { return x; }, b = 1;', ['a', 'b']],
    ['export const a = class extends Base<A, B> implements I<A, B> {}, b = 1;', ['a', 'b']],
    ['export const a: Map<A, B> = x, b: Set<A> = y;', ['a', 'b']],
    ['export const a = <Map<A, B>>x, b = 1;', ['a', 'b']],
    ['export const a = { m<A, B>(x: A): B { return x; } }, b = 1;', ['a', 'b']],
    ['export default <A, B>(x: A, y: B) => x;', ['default']],
    ['export default class extends Base<A, B> {}', ['default']],
    ['export const a = new Foo<A, B>, b = 1;', ['a', 'b']],
    ['export const a = new Foo<A, B>\nexport const b = 1;', ['a', 'b']],
  ]) {
    assert.deepEqual(names(source), expected, source);
  }
  // A type-only import inside type arguments is a type import only where the span is certainly types.
  const kinds = (source) => {
    const analysis = analyzeModule(source);
    return [analysis.imports.map((entry) => entry.kind).join(','), analysis.dynamicImports.length];
  };
  assert.deepEqual(kinds('export const a: Foo<import("x").T> = y;'), ['type', 0]);
  assert.deepEqual(kinds('export const a = y as Foo<import("x").T>;'), ['type', 0]);
  assert.deepEqual(kinds('export const a = <T extends import("x").T>(v: T) => v;'), ['type', 0]);
  assert.equal(analyzeModule('export const a = f<typeof import("x")>();').dynamicImports.length +
    analyzeModule('export const a = f<typeof import("x")>();').imports.length, 1);
  assert.notEqual(status('export const a = f<typeof import("x")>();'), 'pure');
  // A body after a TypeScript return type or heritage clause that ends in `>` is a block.
  for (const source of [
    'export function q(): Map<A, Set<B>> { return x; }\n/[/*]/.test(f()); export const w = 1;',
    'export function q() { function r(): ns.Foo<A>[] { return x; }\n/[/*]/.test(1); } export const w = f();',
    'export function q() { function r(): Foo<A> { return x; }\n/[/*]/.test(1); } export const w = f();',
    'export class C extends Base<A> implements I<B> { m(): Foo<T> { g(); } }\n/[/*]/.test(f()); export const w = 1;',
    'export function q() { class D extends Base<A> { } /[/*]/.test(1); } export const w = f();',
  ]) {
    assert.ok(names(source).includes('w'), source);
    assert.notEqual(status(source), 'pure', source);
  }
  // Line breaks after TypeScript-only operand ends.
  for (const source of [
    'let a: () => void\nf();', 'export let a: void\nf();', 'export const a = (): void => {}\nf();',
    'let a: Foo<void>\nf();', 'let a: string[]\nf();', 'let a: { x: 1 }\nf();', 'export const a = b!\nf();',
    'export const a = () => b!\nf();', 'export const a = () => x as Foo\nf();', 'export const a = () => <Foo>x\nf();',
    'type = f();', 'declare.x = f();', 'type\n(f)();', 'async(1);', 'async\nfunction g() {}\nf();',
  ]) {
    assert.notEqual(status(source), 'pure', JSON.stringify(source));
  }
  for (const source of [
    'let a: () => void', 'export let a: void, b: number', 'type A = number', 'declare const a: number',
    'async function g() { f(); }',
    'interface A { m?(): void }\nexport const z = c ? 1 : 2;',
  ]) {
    assert.equal(status(source), 'pure', JSON.stringify(source));
  }
});

test('a plain JavaScript file name turns off type-argument reading in every entry point', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { buildNativeOpts } = require('../dist/decode.cjs');
  const { analyzeBatch, analyzeFiles, buildDependencyGraph } = require('../dist/index.cjs');
  const JS_BIT = 1 << 4;
  for (const file of ['a.js', 'a.mjs', 'a.cjs', 'a.jsx', 'dir.ts/A.MJS']) {
    assert.equal(buildNativeOpts({ file }) & JS_BIT, JS_BIT, file);
  }
  for (const file of [undefined, 'a.ts', 'a.mts', 'a.cts', 'a.tsx', 'a.d.ts', 'a.json', 'js']) {
    assert.equal(buildNativeOpts(file === undefined ? undefined : { file }) & JS_BIT, 0, String(file));
  }
  // `x < import(...) > (0)` compares in JavaScript, and the import loads a module.
  const source = 'export const a = x < import("./dep.js") > (0);';
  for (const options of [undefined, { file: 'm.mjs' }]) {
    const analysis = analyzeModule(source, options);
    assert.deepEqual(analysis.dynamicImports.map((d) => d.specifier), ['./dep.js'], JSON.stringify(options));
    assert.notEqual(analysis.sideEffectStatus, 'pure');
  }
  // A TypeScript file keeps reading type arguments.
  assert.deepEqual(exportNames(analyzeModule('export const a = f<A, B>(1), b = 1;', { file: 'm.ts' })), ['a', 'b']);
  // Without a name `x0 < y >` + line break may be TypeScript type arguments before a new statement,
  // so the module is unknown; in a .mjs file it is a comparison, and the module is pure. That
  // difference shows which entry points pass the file name through.
  const probe = 'export const a = x0 < y >\nx0;';
  assert.equal(analyzeModule(probe).sideEffectStatus, 'unknown');
  assert.equal(analyzeModule(probe, { file: 'm.ts' }).sideEffectStatus, 'unknown');
  assert.equal(analyzeModule(probe, { file: 'm.mjs' }).sideEffectStatus, 'pure');
  const [batchJs, batchTs] = analyzeBatch([{ file: 'm.mjs', source: probe }, { file: 'm.ts', source: probe }]);
  assert.equal(batchJs.sideEffectStatus, 'pure');
  assert.equal(batchTs.sideEffectStatus, 'unknown');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-js-bit-')));
  try {
    const entry = path.join(dir, 'entry.mjs');
    fs.writeFileSync(entry, source);
    fs.writeFileSync(path.join(dir, 'dep.js'), probe);
    const [onDisk, depOnDisk] = analyzeFiles([entry, path.join(dir, 'dep.js')]);
    assert.deepEqual(onDisk.analysis.dynamicImports.map((d) => d.specifier), ['./dep.js']);
    assert.equal(depOnDisk.analysis.sideEffectStatus, 'pure');
    const graph = buildDependencyGraph({ entry });
    const posix = (p) => p.split(path.sep).join('/');
    const edges = graph.nodes.get(posix(entry)).edges;
    assert.ok(edges.some((e) => e.kind === 'dynamic-import' && e.to && e.to.endsWith('/dep.js')), JSON.stringify(edges));
    assert.equal(graph.nodes.get(posix(path.join(dir, 'dep.js'))).analysis.sideEffectStatus, 'pure');
    const memGraph = buildDependencyGraph({ entry: 'e.ts', files: { 'e.ts': "import './d.mjs'; import './t.ts';", 'd.mjs': probe, 't.ts': probe } });
    assert.equal(memGraph.nodes.get('d.mjs').analysis.sideEffectStatus, 'pure');
    assert.equal(memGraph.nodes.get('t.ts').analysis.sideEffectStatus, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a .mjs name hides no TypeScript reading that the context rules would also reject', () => {
  // Rows where the no-name answer relies on the context rules: with a .mjs name they must give the
  // same JavaScript-safe answer (no pure, no lost import, no lost export).
  for (const source of [
    'export const a=1 < import("./d.mjs") > 0;',
    'export const a=1 < x > /[/*]/; export const b=f();',
    'export const a = x0 < x0 >\nx0\nf();',
    'export const { [x0 < x0 > (f())]: a } = {};',
  ]) {
    const plain = analyzeModule(source);
    const asMjs = analyzeModule(source, { file: 'm.mjs' });
    assert.deepEqual(exportNames(asMjs), exportNames(plain), source);
    assert.notEqual(asMjs.sideEffectStatus, 'pure', source);
    assert.deepEqual(asMjs.dynamicImports.map((d) => d.specifier), plain.dynamicImports.map((d) => d.specifier), source);
  }
});

// Type parameter and type argument lists of real TypeScript code: parenthesized and bracketed types,
// function and constructor types, conditional and mapped types, template literal types, `typeof` /
// `keyof` / `infer`, and defaults. None of their names is an export.
const TYPE_LIST_SOURCES = [
  ['export const a = <S extends (keyof T) & (keyof U), D>(m: S) => m;', ['a']],
  ['export const a = <S extends M, Id extends (keyof S) & (keyof T), D extends keyof S = never>(m: S): E<{ x: 1 }, never, SqlClient> => g(m);', ['a']],
  ['export const a = <S extends (T), D>(m: S) => m, b = 1;', ['a', 'b']],
  ['export const a = <F extends (...args: Array<any>) => any, P>(f: F): F & Pick<P, "x"> => f, b = 1;', ['a', 'b']],
  ['export const a = <P extends { readonly "~R"?: (_: never) => unknown }, F extends (...args: A) => B>(p: P, f: F) => f, b = 1;', ['a', 'b']],
  ['export const a = <const A extends Iterable<any> | Record<string, any>>(r: A): R<[A] extends [ReadonlyArray<any>] ? { -readonly [K in keyof A]: A[K] } : never, A> => r, b = 1;', ['a', 'b']],
  ['export const a = (u: unknown): u is P<`${string}.${string}`, string, any> => h(u), b = 1;', ['a', 'b']],
  ['export const a = <S>(s: S) =>\n<IE = never, Done = unknown>(): C<A<S["E"]>, IE | X, Done> => g(s), b = 1;', ['a', 'b']],
  ['export const a = <R, K, E = unknown>(): F<<XE extends E, XA>(key: K, e: G<XA, XE, R>) => H<XA, XE>, never, S | R> => g(), b = 1;', ['a', 'b']],
  ['export const a = dual<<A, B, E = never>(f: (s: A) => R<B, E>) => (s: O<A>) => R<O<B>, E>, <A, B, E = never>(s: O<A>, f: (s: A) => R<B, E>) => R<O<B>, E>>(2, f), b = 1;', ['a', 'b']],
  ['export const a = class<in out T, E, RD = never, RE = never> extends B {}, b = 1;', ['a', 'b']],
  ['export const a = function <T, U = never>(x: T): U { return x; }, b = 1;', ['a', 'b']],
  ['export const a = <S>(m: S): E<{ readonly insert: (i: S) => E<S>; readonly delete: (id: S) => E<void>; new?: X }, never, SqlClient> => g(m), b = 1;', ['a', 'b']],
  // Type annotations: no expression has a `<` there.
  ['export const a: <R, const P extends E<R, P>, Ret, Fn extends (_: W<R, P>, ...args: Args) => Ret>(p: P, f: Fn) => M<R, Ret> = g, b = 1;', ['a', 'b']],
  ['export const a: E<((o: { readonly k?: "x" | "y" | undefined }) => <A, E, R>(e: F<A, E, R>) => F<A, E | X, R>), never, L> = g, b = 1;', ['a', 'b']],
  ['export const a: new<T, E, RD = never, RE = never>(d: G<T, E, RD>) => T<T, E, RD, RE> = g, b = 1;', ['a', 'b']],
  ['export const a: { <V, U extends V>(r: R<N<V>, U>): (s: T<V>) => E<T<U>>; <V>(p: P<V>): E<T<V>> } = g, b = 1;', ['a', 'b']],
  ['export let a: [I] extends [ReadonlyArray<R<any, any>>] ? R<{ -readonly [K in keyof I]: I[K] }, never> : R<Array<I>, I>, b = 1;', ['a', 'b']],
  ['export let a: T<`${P}${string}`, Q>, b: U<typeof x, keyof y>, c = 1;', ['a', 'b', 'c']],
];

test('type parameter and type argument lists register no declarators', () => {
  const failures = [];
  for (const [source, expected] of TYPE_LIST_SOURCES) {
    for (const file of [undefined, 'm.ts']) {
      const analysis = analyzeModule(source, file ? { file } : undefined);
      const names = exportNames(analysis);
      if (JSON.stringify(names) !== JSON.stringify(expected)) failures.push(`${file ?? 'no name'}: ${source} -> ${JSON.stringify(names)}`);
    }
  }
  assert.deepEqual(failures, []);
});

// The JavaScript reading of the same shapes: comparisons whose operands run code.
const TYPE_LIST_JS_MODULES = [
  ['export const a = x0 < (sink = 1) > (0), b = 2;'],
  ['export const a = x0 < x0, b = (sink = 1) > (0);'],
  ['var keyof = f; export const a = x0 < keyof (1) > (0);'],
  ['var keyof = f; export const a = x0 < keyof (1) > (0), b = 1;'],
  ['var infer = f; export const a = [x0 < infer (1) > (0)];'],
  ['export const a = x0 < `${f()}` > (0);'],
  ['export const a = x0 < `${x0.m}` > (0), b = 1;'],
  ['export const a = x0 < x0 < x0 > (f()) > (0);'],
  ['export const a = x0 < x0 < x0 > (sink = 1) > (0);'],
  ['export const a = x0 < (x0, sink = 1) > (0), b = 1;'],
  ['export const a = x0 < [sink = 1] > (0);'],
  ['export const a = x0 < {k: sink = 1} > (0);'],
  ['var as = f; export const a = x0 < as (1) > (0);'],
  ['export const a = x0 < typeof (f()) > (0);'],
  ['export const a = x0 < x0, b = x0 < x0 > (f());'],
  ['export const a = x0 < {delete: 1} > (f());'],
  ['export const a = x0 < delete x0.zz > (0), b = 1;'],
];

test('the JavaScript reading of type-list shapes agrees with Node.js', async () => {
  const state = installModuleOracle();
  const failures = [];
  for (const [template, expectPure] of TYPE_LIST_JS_MODULES) {
    await compareWithNode(state, template, failures, { expectPure: expectPure === true });
  }
  assert.deepEqual(failures, []);
});

// Round 4 review.
const ROUND4_JS_MODULES = [
  'export function q(){return\nfunction h(){} /[/*]/.test(1)} export const z=f();',
  'export function q(){return\nfunction h(){} /[/*]/g} export const z=f();',
  'export function q(){return /*c*/\nfunction h(){} /[/*]/.test(1)} export const z=f();',
  'export function q(){return\nasync function h(){} /[/*]/.test(1)} export const z=f();',
  'export function q(){return\nfunction* h(){} /[/*]/.test(1)} export const z=f();',
  'export function q(){return function h(){} /2/1} export const z=f();',
  'export const {a=function(){if(1) /}/.test(0);}, b}={};',
  'export const {a=function(){while(0) /}/.test(0);}, b=f()}={};',
  'export const {a=function(){for(;0;) /}/.test(0);}, b}={}; g();',
  'export const {a=function(){for(const k of []) /}/.test(0);}, b}={};',
  'export const [a=function(){if(1) /]/.test(0);}, b]=[];',
  'export const {a=(1) /2/1, b}={};',
  'export const {a=function(){if(1) /}/.test(0); else /{/.test(0);}, b=f()}={};',
  'export const {a=function(){{} /}/.test(0);}, b}={};',
  'export const {a=function(){x0; {} /}/.test(0);}, b}={};',
  'function q(){x0; {} /}/.test(0);} export const b = f();',
  'export const a=function(){x0; {} /}/.test(0);}, b=1;',
  'export const {a=()=>{if(1){} /]/.test(0);}, b=f()}={};',
  'export const {a={m(){do{}while(0); /}/.test(0);}}, b}={};',
  'export const {a=function(){x0.if(1) /2/1;}, b}={};',
  'export function* q(){yield\nfunction h(){} /[/*]/.test(1)} export const z=f();',
];

test('round 4 review: regex after a function declaration and after a control head, as Node.js reads them', async () => {
  const state = installModuleOracle();
  const failures = [];
  for (const template of ROUND4_JS_MODULES) await compareWithNode(state, template, failures);
  assert.deepEqual(failures, []);
});

test('round 4 review: import() in type arguments stays a type dependency where JavaScript cannot compare', () => {
  const rows = [
    // `>` and then `()`: no comparison has an empty pair of parentheses.
    ['export const v=f<import("./types").T>();', 'type'],
    ['export const v=f<import("./types").T>()\nexport const w=1;', 'type'],
    ['export const v=new C<import("./types").T>();', 'type'],
    ['export const {v=f<import("./types").T>(), w}={};', 'type'],
    // `>` and then an operand: a comparison after all, which loads the module.
    ['export const v=f<import("./types").T>(1);', 'dynamic'],
    ['export const v=f<import("./types").T>(x);', 'dynamic'],
    ['export const {v=f<import("./types").T>(x), w}={};', 'dynamic'],
  ];
  const failures = [];
  for (const [source, kind] of rows) {
    for (const file of [undefined, 'm.ts']) {
      const a = analyzeModule(source, file ? { file } : undefined);
      const dynamic = a.dynamicImports.some((d) => d.specifier === './types');
      const typeOnly = a.imports.some((i) => i.specifier === './types' && i.kind === 'type');
      const got = dynamic ? 'dynamic' : typeOnly ? 'type' : 'none';
      if (got !== kind) failures.push(`${file ?? 'no name'}: ${source} -> ${got}`);
    }
  }
  // As plain JavaScript the empty call is a syntax error: nothing to agree with, so only check
  // that the .mjs reading stays the JavaScript one.
  const js = analyzeModule('export const v=f<import("./types").T>(1);', { file: 'm.mjs' });
  if (!js.dynamicImports.some((d) => d.specifier === './types')) failures.push('m.mjs lost the dynamic import');
  assert.deepEqual(failures, []);
});

test('round 4 review: a comparison chain to the end of a TypeScript file scans in linear time', () => {
  const chain = (n) => 'export const a = x0' + ' < x0'.repeat(n);
  const time = (n) => {
    let best = Infinity;
    for (let r = 0; r < 3; r++) {
      const t = process.hrtime.bigint();
      analyzeModule(chain(n), { file: 'm.ts' });
      analyzeModule(chain(n));
      best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
    }
    return best;
  };
  time(1000);
  const small = time(2000);
  const large = time(16000);
  // Quadratic growth makes 8x the input about 64x slower; linear stays near 8x.
  assert.ok(large < 50 || large < small * 24, `2k: ${small.toFixed(2)} ms, 16k: ${large.toFixed(2)} ms`);
});

test('round 5: literal and comment contents do not close control heads or parameter lists', async () => {
  const bodies = [
    'if(")") /;/.test(0);',
    'while(`){/}`) /}/.test(0);',
    'for(; /[){/]/.test("");) /;/.test(0);',
    'if(0 /* ) } / */) /;/.test(0);',
    'if(0 // )\n) /;/.test(0);',
    'if(' + '('.repeat(100) + '")"' + ')'.repeat(100) + ') /;/.test(0);',
    'if("' + ')'.repeat(600) + '") /;/.test(0);',
    'const n = function(x=")"){} / 2; obj.if(")") / 2;',
  ];
  const failures = [];
  try {
    for (const body of bodies) {
      const source = 'export const {a=function(){' + body + '}, b}={};\nexport const z=++globalThis.calls;';
      globalThis.calls = 0;
      const namespace = await importSource(source);
      assert.equal(globalThis.calls, 1);
      for (const options of [undefined, { file: 'entry.mjs' }]) {
        const got = analyzeModule(source, options);
        if (got.sideEffectStatus !== 'effectful' || JSON.stringify(exportNames(got)) !== JSON.stringify(Object.keys(namespace))) {
          failures.push([body, got.sideEffectStatus, exportNames(got)]);
        }
      }
    }
  } finally {
    delete globalThis.calls;
  }
  assert.deepEqual(failures, []);
});

test('round 5: a function keyword inside a longer name is an operand before division', () => {
  for (const ident of ['somefunction', '長function']) {
    const source = 'function f(){' + ident + ' / import("real");} export const z=1;';
    const result = analyzeModule(source, { file: 'entry.mjs' });
    assert.deepEqual(result.dynamicImports.map((imp) => imp.specifier), ['real'], source);
    assert.deepEqual(exportNames(result), ['z'], source);
  }
});

test('round 5: async function parameters and for-await heads keep their lexical goal across trivia', () => {
  for (const [source, specifiers] of [
    ['async function f(){for /*x*/ await (const x of [")"]) /import("ghost")/.test(x)} export const z=1;', []],
    ['function f(){const n=async /*x*/ function(x=")"){} / import("real");} export const z=1;', ['real']],
    ['export const n=function(x=")")//hi\n{} / import("real"); export const z=1;', ['real']],
  ]) {
    const result = analyzeModule(source, {file: 'entry.mjs'});
    assert.deepEqual(result.dynamicImports.map((imp) => imp.specifier), specifiers, source);
    assert.ok(exportNames(result).includes('z'), source);
  }
});

test('an indexed read inside a function preserves the export after an as const initializer', () => {
  const source = [
    'function read(cases) { return cases[0] }',
    'const id = x => x',
    'const empty = {} as const',
    'export const scopeMake = 1',
  ].join('\n');
  for (const file of ['x.ts', 'x.tsx']) {
    const result = analyzeModule(source, { file });
    assert.deepEqual(result.exports.map(e => e.name), ['scopeMake']);
    assert.equal(result.sideEffectStatus, 'pure');
  }
});

test('an array inside an arrow body preserves the surrounding array initializer', () => {
  const source = 'export const list = [() => { return [cases] }, other], kept = 1';
  for (const file of ['x.ts', 'x.tsx']) {
    assert.deepEqual(analyzeModule(source, { file }).exports.map(e => e.name), ['list', 'kept']);
  }
});

async function checkRound6Module(source, expectedCalls = 1) {
  globalThis.calls = 0;
  try {
    const namespace = await importSource(source);
    assert.equal(globalThis.calls, expectedCalls, source);
    for (const options of [undefined, { file: 'entry.mjs' }]) {
      const result = analyzeModule(source, options);
      assert.deepEqual(exportNames(result), Object.keys(namespace), source);
      if (globalThis.calls) assert.equal(result.sideEffectStatus, 'effectful', source);
    }
  } finally {
    delete globalThis.calls;
  }
}

test('postfix updates before function declarations preserve the following regex and exports', async () => {
  for (const op of ['++', '--']) {
    for (const fn of ['function', 'async function']) {
      for (const separator of ['\n', '/*\n*/', ';']) {
        await checkRound6Module(`export function outer(n){n${op}${separator}${fn} f(){} /[/*]/.test(0)} globalThis.calls++; export const z=1;`);
      }
      for (const separator of ['', '\n']) {
        await checkRound6Module(`export function outer(n){n${op}${op[0]}${separator}${fn} f(){} / 2} globalThis.calls++; export const z=1;`);
      }
    }
  }
});

const dividedOperands = [
  'class C{} / 2', 'class {} / 2', '1 / function(){} / 2',
  '1 ? 0 : function(){} / 2', '1 ? 0 : function named(){} / 2',
  '1 / /* comment */ async function named(){} / 2', '1?.5:function(){} / 2',
  'class C\n{} / 2', 'class C\nextends Object\n{} / 2', 'class C extends Object{} / 2', 'class extends class extends Object{} {} / 2',
  'class C extends (class extends Object{}) {} / 2', 'class extends function(){} {} / 2',
];

test('division after an operand in a pattern default preserves every exported binding', async () => {
  for (const expr of dividedOperands) {
    await checkRound6Module(`export const {a=${expr},b}={}; export const z=1;`, 0);
    await checkRound6Module(`export const {a=${expr},b}={}; globalThis.calls++; export const z=1;`);
  }
});

test('division after the same operands in a function and at module scope preserves later exports', async () => {
  for (const expr of dividedOperands) {
    await checkRound6Module(`export function q(){const n=${expr}} export const z=1;`, 0);
    await checkRound6Module(`export function q(){const n=${expr}} globalThis.calls++; export const z=1;`);
    await checkRound6Module(`export const n=${expr}; globalThis.calls++; export const z=1;`);
  }
});

test('exports named with Unicode escapes match the names Node.js exposes', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'analyzer-escapes-'));
  const B = '\\';
  try {
    writeFileSync(join(dir, 'dep.mjs'), 'export const a = 1, b = 2;');
    const cases = [
      [`export const ${B}u0061 = 1;`, [['a', 'a']]],
      [`export function ${B}u0061(){}`, [['a', 'a']]],
      [`export async function ${B}u0061(){}`, [['a', 'a']]],
      [`export function* ${B}u0061(){}`, [['a', 'a']]],
      [`const ${B}u0061 = 1; export { ${B}u0061 as b };`, [['b', 'a']]],
      [`const a = 1; export { a as ${B}u0062 };`, [['b', 'a']]],
      [`const a = 1; export { a as "${B}u0062" };`, [['b', 'a']]],
      [`const a = 1; export { a as "${B}x62" };`, [['b', 'a']]],
      [`export const ${B}u{61}bc = 1;`, [['abc', 'abc']]],
      [`export let x${B}u0062 = 1, y = 2;`, [['xb', 'xb'], ['y', 'y']]],
      [`export class ${B}u0043 {}`, [['C', 'C']]],
      [`export const ${B}u{1D49C} = 1;`, [['\u{1D49C}', '\u{1D49C}']]],
      [`export var ${B}u0061, b;`, [['a', 'a'], ['b', 'b']]],
      [`export const { ${B}u0061 } = {a:1};`, [['a', 'a']]],
      [`export const [${B}u0061] = [1];`, [['a', 'a']]],
      [`export const { x: ${B}u0061 } = {x:1};`, [['a', 'a']]],
      [`export const const${B}u0061 = 1;`, [['consta', 'consta']]],
      [`export const ${B}u0066rom = 1, ${B}u0061s = 2;`, [['from', 'from'], ['as', 'as']]],
      [`export * as ${B}u006e from './dep.mjs';`, [['n', null]]],
      [`export { ${B}u0061 } from './dep.mjs';`, [['a', 'a']]],
      [`export { a as ${B}u0062, b as "${B}u0063" } from './dep.mjs';`, [['b', 'a'], ['c', 'b']]],
    ];
    for (const [i, [source, expected]] of cases.entries()) {
      const file = join(dir, `e${i}.mjs`);
      writeFileSync(file, source);
      const namespace = await import(pathToFileURL(file).href);
      const result = analyzeModule(source, { file: 'e.mjs' });
      const names = [
        ...result.exports.map(e => [e.name, e.local]),
        ...result.reexports.flatMap(r => r.namespaceAlias !== null ? [[r.namespaceAlias, null]] : r.bindings.map(b => [b.exported, b.imported])),
      ];
      assert.deepEqual(names.map(([name]) => name).sort(), Object.keys(namespace), source);
      assert.deepEqual(names, expected, source);
    }

    // Node's CommonJS lexer reads no escapes, so these name no export there or here.
    for (const source of [`exports.${B}u0061 = 1;`, `module.exports.${B}u0061 = 1;`, `exports.a${B}u0062 = 1;`]) {
      const file = join(dir, `c${source.length}.cjs`);
      writeFileSync(file, source);
      const namespace = await import(pathToFileURL(file).href);
      assert.deepEqual(Object.keys(namespace).filter(k => k !== 'default' && k !== 'module.exports'), [], source);
      assert.deepEqual(analyzeModule(source, { file: 'c.cjs' }).cjsExports.filter(e => !e.isModuleExports), [], source);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imports named with Unicode escapes report decoded names', () => {
  const B = '\\';
  const [imp] = analyzeModule(`import { ${B}u0061 as ${B}u0062, "${B}u0063" as d } from './dep.mjs';`, { file: 'e.mjs' }).imports;
  assert.deepEqual(imp.bindings.map(b => [b.imported, b.local]), [['a', 'b'], ['c', 'd']]);
});

test('identifiers spelled with Unicode escapes are read whole in every scan', async () => {
  const { default: ts } = await import('typescript');
  const B = '\\';
  const f = `${B}u0066`, x0 = `${B}u00780`, a = `${B}u0061`, braced = `${B}u{66}`;
  const cases = [
    // A type annotation, type arguments, a template literal type and an enum, in TypeScript.
    ['e.ts', `let x: ${a} = 1 as any; export const y = 2;`, false],
    ['e.ts', `declare const x0: any; export const a = ${x0}<${x0}>(0), b = 1;`],
    ['e.ts', `declare const x0: any; export const a = ${x0}<\`\${${x0}}\`>(0), b = 1;`],
    ['e.ts', `declare const x0: any; export const a = ${x0}<${x0}.${a}>(0), b = 1;`],
    ['e.ts', `enum E { A = 1, B = ${f}() } export const y = 2;`],
    ['e.ts', `export type ${a} = number; export const y = ${f}();`],
    // A statement that starts with an escaped name, and names around keywords and regular expressions.
    ['e.mjs', `"s"\n${f}(); export const w = 1;`],
    ['e.mjs', `export const w = 1;\n${braced}()`],
    ['e.mjs', `export default () => x0.function\n${f}()`],
    ['e.mjs', `export const r = ${braced} / 2 / ${f}();`],
    ['e.mjs', `var ${B}u{61}return = 4; export const r = ${B}u{61}return / 2 / ${f}();`],
    ['e.mjs', `import ${a} from 'data:text/javascript,export default 1'; export const r = ${a};`, false],
  ];
  for (const [index, [file, source, effect]] of cases.entries()) {
    const js = file.endsWith('.ts')
      ? ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
      : source;
    let calls = 0;
    globalThis.f = () => { calls++; return 1; };
    globalThis.x0 = () => { calls++; return 1; };
    try {
      // A distinct URL for every case: two cases can transpile to the same JavaScript.
      const namespace = await importSource(`${js}\n// ${index}`);
      const result = analyzeModule(source, { file });
      assert.deepEqual(exportNames(result).filter(name => !result.exports.find(e => e.name === name).isType), Object.keys(namespace), source);
      if (effect === false) continue;
      assert.ok(calls > 0, source);
      assert.equal(result.sideEffectStatus, 'effectful', source);
    } finally {
      delete globalThis.f;
      delete globalThis.x0;
    }
  }
});

test('every ECMAScript white space and line terminator separates tokens', async () => {
  const spaces = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (/\p{Zs}/u.test(String.fromCodePoint(cp))) spaces.push(cp);
  }
  // WhiteSpace is TAB, VT, FF, ZWNBSP and every Zs; LineTerminator is LF, CR, LS and PS.
  const separators = [0x09, 0x0b, 0x0c, 0xfeff, ...spaces, 0x0a, 0x0d, 0x2028, 0x2029];
  assert.ok(spaces.includes(0x1680) && spaces.includes(0x205f) && spaces.length >= 17, String(spaces));
  for (const cp of separators) {
    const ws = String.fromCodePoint(cp);
    for (const source of [`export${ws}const${ws}a${ws}=${ws}1;${ws}export${ws}function${ws}f(){}`, `export${ws}{${ws}b${ws}as${ws}c${ws}};const b=1;`]) {
      const namespace = await importSource(`${source}\n// ${cp}`);
      for (const input of [source, Buffer.from(source)]) {
        assert.deepEqual(exportNames(analyzeModule(input, { file: 'e.mjs' })), Object.keys(namespace), `U+${cp.toString(16)}`);
      }
    }
    const hot = analyzeModule(`import.meta.hot${ws}.${ws}accept${ws}(${ws}"./a.js"${ws})`, { file: 'e.mjs' }).importMeta.hmrAccept;
    assert.deepEqual(hot.acceptedSpecifiers, ['./a.js'], `U+${cp.toString(16)}`);
    // Scans that read ahead (enum members, `import()` types in type arguments) skip it too.
    assert.equal(analyzeModule(`enum E {${ws}A${ws}=${ws}1${ws}} export const y = 2;`, { file: 'e.ts' }).sideEffectStatus, 'pure', `U+${cp.toString(16)}`);
    const typeArgs = analyzeModule(`export const a = x0${ws}<${ws}import("./t.js").x${ws}>${ws}();`, { file: 'e.ts' });
    assert.deepEqual(typeArgs.imports.map(i => [i.specifier, i.kind]), [['./t.js', 'type']], `U+${cp.toString(16)}`);
  }
});

// Cases found by the three-way verification (Node.js, main, this branch), checked against Node.js.
test('an escaped member name ending an arrow body does not hide the call on the next line', async () => {
  for (const member of ['super', '\\u{73}uper', '\\u0073uper', 'm']) {
    for (const call of ['f()', '\\u0066()']) {
      const source = `export default () => x0.${member}\n;${call}\n`;
      let calls = 0;
      globalThis.f = () => { calls++; };
      globalThis.x0 = {};
      try {
        const namespace = await importSource(`${source}// ${member} ${call}`);
        const result = analyzeModule(source, { file: 'e.mjs' });
        assert.deepEqual(exportNames(result), Object.keys(namespace), source);
        assert.equal(calls, 1, source);
        assert.equal(result.sideEffectStatus, 'effectful', source);
      } finally {
        delete globalThis.f;
        delete globalThis.x0;
      }
    }
  }
});

test('a regular expression after Unicode white space in a destructuring default keeps the exports after it', async () => {
  for (const cp of [0x20, 0x09, 0xa0, 0x1680, 0x205f, 0x3000, 0xfeff, 0x2028]) {
    const ws = String.fromCodePoint(cp);
    const source = `export const [a=()=>{if(1)${ws}/}/.test(0);}, b=f()]=[];\n`;
    let calls = 0;
    globalThis.f = () => { calls++; };
    try {
      const namespace = await importSource(`${source}// ${cp}`);
      const result = analyzeModule(source, { file: 'e.mjs' });
      assert.deepEqual(exportNames(result), Object.keys(namespace), `U+${cp.toString(16)}`);
      assert.equal(calls, 1);
      assert.equal(result.sideEffectStatus, 'effectful', `U+${cp.toString(16)}`);
    } finally {
      delete globalThis.f;
    }
  }
});

test('a braced escape inside a block is part of a name, not a brace', async () => {
  // Inside `{ ... }` the fast body scan stopped at the `{` of `\u{30}` and counted it as a block, so
  // the `/` after the name started a regular expression and hid the rest of the module.
  const sources = [
    'if (x\\u0030) { x\\u{30} / /[/*]/.test(f()) } export const w = 1;',
    'export function e0() { return \\u{78}0.m() in \\u{79} / {}; }x\\u0030.o\\u{66};export const e2 = {};',
    '{ \\u{78}0 / /[/*]/.test(f()) } export const w = 1;',
    'function g() { return x\\u{30}\\u{30} / 2 / /[/*]/.test(f()); } export const w = 1;',
  ];
  for (const [index, source] of sources.entries()) {
    globalThis.f = () => {};
    globalThis.x0 = { m() {}, of: 1 };
    globalThis.x00 = 4;
    globalThis.y = {};
    try {
      const namespace = await importSource(`${source}\n// ${index}`);
      assert.deepEqual(exportNames(analyzeModule(source, { file: 'e.mjs' })), Object.keys(namespace), source);
    } finally {
      delete globalThis.f;
      delete globalThis.x0;
      delete globalThis.x00;
      delete globalThis.y;
    }
  }
});

test('looking for the nearest package.json does not list the directories above the project', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { buildDependencyGraph } = require('../dist/index.cjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-walk-')));
  const src = path.join(root, 'deep', 'src');
  try {
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{ "sideEffects": false }');
    fs.writeFileSync(path.join(src, 'entry.ts'), 'import { a } from "./a.js";\nexport const b = a;\n');
    fs.writeFileSync(path.join(src, 'a.ts'), 'export const a = 1;\n');
    const listed = [];
    const original = fs.readdirSync;
    fs.readdirSync = (dir, ...rest) => { listed.push(String(dir)); return original(dir, ...rest); };
    let graph;
    try {
      graph = buildDependencyGraph({ entry: path.join(src, 'entry.ts'), concurrency: 1 });
    } finally {
      fs.readdirSync = original;
    }
    // The package.json two levels up is still found.
    const text = JSON.stringify(graph);
    assert.ok(text.includes('a.ts'), 'the import is resolved');
    assert.deepEqual(listed.filter((dir) => !dir.startsWith(src)), [], 'only directories of the sources are listed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a binding pattern that reads a getter, a proxy or an iterator is never reported as pure', async () => {
  const status = (source) => analyzeModule(source, { file: 'e.mjs', cjs: false }).sideEffectStatus;
  // Each of these runs code when the module loads (checked below with Node.js).
  const running = [
    'export const { x } = { get x() { globalThis.__seen++; return 2; } };',
    'const { x } = { get x() { globalThis.__seen++; return 2; } }; export { x };',
    'export const y = 1, { x } = { get x() { globalThis.__seen++; return 2; } };',
    'export const [a] = { [Symbol.iterator]() { globalThis.__seen++; return [1][Symbol.iterator](); } };',
    'const o = new Proxy({}, { get() { globalThis.__seen++; return 1; } }); export const { x } = o;',
    'const o = { *[Symbol.iterator]() { globalThis.__seen++; yield 1; } }; export const [a] = o;',
  ];
  for (const source of running) {
    globalThis.__seen = 0;
    await import(`data:text/javascript,${encodeURIComponent(source)}`);
    assert.ok(globalThis.__seen > 0, `runs code: ${source}`);
    assert.notEqual(status(source), 'pure', source);
  }
  delete globalThis.__seen;
  for (const source of ['const o = { x: 1 }; export const { x }: { x: number } = o;', 'declare const o: any; export const [a]: any[] = o;']) {
    assert.notEqual(analyzeModule(source, { file: 'e.ts' }).sideEffectStatus, 'pure', source);
  }
  // The pattern is found whatever stands between it and the `=`.
  for (const source of ['export const { x } // comment\n= { get x() { return 2; } };', 'export const { x }\u00a0= { get x() { return 2; } };',
    'export const { x } /* a */ = /* b */ { get x() { return 2; } };', 'export const { x }\n\n=\n{ get x() { return 2; } };']) {
    assert.notEqual(status(source), 'pure', JSON.stringify(source));
  }
  // An array literal takes its iterator from Array.prototype, a string its properties from String.prototype.
  globalThis.__seen = 0;
  const original = Array.prototype[Symbol.iterator];
  try {
    Array.prototype[Symbol.iterator] = function* () { globalThis.__seen++; yield 2; };
    await import(`data:text/javascript,${encodeURIComponent('export const [x] = []; // inherited')}`);
  } finally {
    Array.prototype[Symbol.iterator] = original;
  }
  assert.equal(globalThis.__seen, 1);
  delete globalThis.__seen;
  for (const source of ['export const [x] = [];', 'export const [a, b] = [1, 2];', 'export const { a: [b] } = { a: [1] };', 'export const { length } = "abc";']) {
    assert.notEqual(status(source), 'pure', source);
  }
  // A literal reads through its prototype chain too: an inherited getter, or one on Object.prototype.
  for (const source of ['const proto = { get x() { globalThis.r = 1; return 2; } };\nexport const { x = /x/ } = { __proto__: proto };',
    'const proto = { get x() { return 2; } };\nexport const { x } = { __proto__: proto };', 'export const { x } = { x: 1 };',
    'export const { a: { b } } = { a: { b: 1 } };', 'export const { ["k"]: a } = {};', 'export const { x = [1] } = {};']) {
    assert.notEqual(status(source), 'pure', source);
  }
});

test('an object that defines valueOf or toString is never pure: an operator or a template calls it', async () => {
  const status = (source) => analyzeModule(source, { file: 'e.mjs', cjs: false }).sideEffectStatus;
  globalThis.__hook = 0;
  const n = (await import(`data:text/javascript,${encodeURIComponent('export const n = +{ valueOf() { globalThis.__hook++; return 2; } };')}`)).n;
  assert.deepEqual([n, globalThis.__hook], [2, 1]);
  delete globalThis.__hook;
  for (const source of ['export const n = +{ valueOf() { globalThis.r = 1; return 2; } };', 'export const n = ({ valueOf() { return 2; } }) + 1;',
    'export const n = `${{ toString() { return "ok"; } }}`;', 'export const n = +{ valueOf: function () { return 2; } };',
    'export const n = +{ valueOf: () => 2 };', 'export const n = +{ "valueOf"() { return 2; } };', 'export const n = +{ [Symbol.toPrimitive]() { return 2; } };']) {
    assert.notEqual(status(source), 'pure', source);
  }
  // Other methods are only defined.
  assert.equal(status('export const o = { render() { g(); }, a: 1 };'), 'pure');
});

test('converting an object literal is never pure, however its keys are written', () => {
  const status = (source) => analyzeModule(source, { file: 'e.mjs', cjs: false }).sideEffectStatus;
  for (const source of ['export const n = +{ \\u0076alueOf() { globalThis.hit = 1; return 2; } };', 'export const n = +{ "value\\u004ff"() { return 2; } };',
    'export const n = +{ valueOf /* note */ () { return 2; } };', 'export const n = +{ "valueOf": function () { return 2; } };',
    'function valueOf() { return 2; }\nexport const n = +{ valueOf };', 'function valueOf() { return 2; }\nexport const n = ({ valueOf }) == 1;',
    'function valueOf() { return 2; }\nexport const n = 1 - (({ valueOf }));', 'function toString() { return "a"; }\nexport const n = `${{ toString }}`;',
    'function valueOf() { return 2; }\nexport const n = { valueOf } /* c */ * 2;',
    // The operator reaches the literal through a comment or another expression.
    'export const n = +( // note\n  { \\u0076alueOf() { return 2; } }\n);', 'export const n = +(0, { \\u0076alueOf() { return 2; } });',
    'export const n = +(null ?? { \\u0076alueOf() { return 2; } });',
    // Operators that other branches of the scanner consume, `in`, and a template.
    'export const x = 1 / (0, { \\u0076alueOf() { return 2; } });', 'export const x = 1 << (0, { \\u0076alueOf() { return 2; } });',
    'export const x = (0, { \\u0074oString() { return "k"; } }) in { k: 1 };', 'export const x = `a${(0, { \\u0074oString() { return "x"; } })}`;', 'function valueOf() { return 2; }\nexport const n = (1 ? { valueOf } : 0) * 2;']) {
    assert.notEqual(status(source), 'pure', source);
  }
  // A comparison without spaces in TypeScript, and `in` after a no-break space.
  assert.notEqual(analyzeModule('export const x=1<(0,{\\u0076alueOf(){globalThis.hit=1;return 2}});', { file: 'e.ts', cjs: false }).sideEffectStatus, 'pure');
  assert.notEqual(status('export const x=(0,{\\u0074oString(){globalThis.hit=1;return "k"}})\u00a0in {k:1};'), 'pure');
  for (const gap of ['\t', '\n', '\u00a0']) {
    assert.notEqual(analyzeModule(`export const x=1<${gap}(0,{\\u0076alueOf(){globalThis.hit=1;return 2}});`, { file: 'e.ts', cjs: false }).sideEffectStatus, 'pure', JSON.stringify(gap));
  }
  // `>` and a `<` next to a comment, without spaces.
  for (const op of ['>', '/**/</**/']) {
    assert.notEqual(analyzeModule(`export let hit = 0;\nexport const x = 1${op}((true ? {\n  \\u0076alueOf() { hit = 1; return 2; }\n} : 2) as unknown as number);`, { file: 'e.ts', cjs: false }).sideEffectStatus, 'pure', op);
  }
  // After type arguments that the scanner reads whole, `>` and `>>` are operators again.
  for (const op of ['>', '>>']) {
    assert.notEqual(analyzeModule(`export let hit = 0;\nexport const x = [Array<number>, Array<string>, 8${op}((true ? {\n  \\u0076alueOf() { hit = 1; return 2; }\n} : 2) as unknown as number)];`, { file: 'e.ts', cjs: false }).sideEffectStatus, 'pure', op);
  }
  // Type arguments are not comparisons.
  assert.equal(analyzeModule('export default { a: 1 } as Record<string, number>;', { file: 'e.ts', cjs: false }).sideEffectStatus, 'pure');
  // A literal that no operator touches is only built.
  for (const source of ['export const o = { a: 1, b: [{ c: 2 }] };', 'export const p = 1 + 2, o = { a: -1, b: 1e-5 };', 'export const f = () => ({ a: 1 + 2 });',
    'export const o = { a: 1, f() { return 1 + 2; } };', 'export const o = { a: [1 + 2] }, n = 1 + 2;', 'export const f = () => { const o = { a: 1 }; return 1 + 2; };',
    'export const o = { inner: 1, min: 2 }, p = { a: /x/ };', 'export const o = { a: 1 }; // a - b\nexport const p = { b: 2 }; /* x*y */']) {
    assert.equal(status(source), 'pure', source);
  }
});

test('a line continuation is not part of a string export name', async () => {
  for (const nl of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    const source = `const x = 1; export { x as "ab\\${nl}cd" };`;
    const expected = Object.keys(await import(`data:text/javascript,${encodeURIComponent(source)}`));
    assert.deepEqual(analyzeModule(source, { file: 'e.mjs', cjs: false }).exports.map((e) => e.name ?? e), expected, JSON.stringify(nl));
  }
});
