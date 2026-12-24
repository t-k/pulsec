import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { emitDeclaration } from '../dist/compiler.mjs';
import { emitDeclarationsSync } from '../dist/dts-batch.cjs';

const compilerOptions = { isolatedDeclarations: true, declaration: true } as const;
const printer = ts.createPrinter({ removeComments: true });

/** The statements in a fixed order: the native emitter writes the retained local declarations first. */
function statements(code: string): string[] {
  const file = ts.createSourceFile('out.d.ts', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  assert.deepEqual((file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics, [], code);
  return file.statements
    .map(node => printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/[;,]?\s+/g, ' ').replace(/[;,]? ?\}/g, '}'))
    .sort();
}

function assertNative(source: string, file = 'mod.ts'): void {
  const expected = ts.transpileDeclaration(source, { fileName: file, reportDiagnostics: true, compilerOptions });
  assert.deepEqual(expected.diagnostics!.map(d => ts.flattenDiagnosticMessageText(d.messageText, '')), [], source);
  for (const input of [source, new TextEncoder().encode(source)]) {
    const actual = emitDeclaration(input, { file });
    assert.equal(actual.backend, 'native', source);
    assert.deepEqual(actual.diagnostics, []);
    assert.deepEqual(statements(actual.code!), statements(expected.outputText), source);
  }
}

test('top-level control statements are skipped natively wherever they stand', () => {
  const controls = [
    'for (let i = 0; i < 3; i++) { a; }', 'for (const k of [1]) console.log(k)', 'for (const k in {}) { continue }', 'for (;;) break',
    'while (a < 1) { break }', 'do { a } while (a < 0)', 'do a; while (a < 0);', 'try { a } catch { }', 'try { a } catch (e: unknown) { e } finally { a }',
    'try { a } finally { a! / 2; }', 'if (a) a; else if (a > 2) { a } else a', 'if (a) { a } else { a }', 'if (a) for (;;) { break } else while (a) a',
    'switch (a) { case 1: break; case 2: { a } default: a }', '{ const z = 1; z }', 'throw new Error("}")', 'debugger',
    'out: { if (a) break out; }', 'out: for (;;) { for (;;) continue out; }', '[1].forEach(x => x)', '!a', 'new Map()', '`x${a}`', '/[}]/.test("")',
    '({ q: a })', '"use strict"', 'if (a) await a', 'for await (const x of [a]) { x }', 'try { await a } catch { }', 'for (var i = 0; i < 1; i++) { }',
    'if (a) { "\\x41\\u0041\\0" }', 'if (a) { `\\x41${a}\\u0041` }', 'if (a) { const g = async () => { return import("x") } }',
  ];
  for (const control of controls) {
    for (const end of [';\n', '\n', ' // }\n', ' /* { */\n']) {
      assertNative(`declare const a: number;\n${control}${end}export const b: typeof a = 1;\n`);
      assertNative(`export type T = 1;\n${control}${end}`);
    }
  }
});

test('a script of control statements alone declares nothing', () => {
  for (const source of ['for (var i = 0; i < 1; i++) {}\n', '{ let x = 1; }\n', 'try { } catch {}\n', 'if (1) { } else if (2) { } else { }\n']) assertNative(source);
});

test('export default of a name keeps the declaration that it names', () => {
  for (const source of [
    'const x: number = 1;\nexport default x;\n', 'const x: number = 1;\nexport default x', 'import x from "x";\nexport default x;\n',
    'import type { X } from "x";\nexport default X;\n', 'function f(): void {}\nexport default f;\n', 'class C { x: number = 1 }\nexport default C\n',
    'interface I { a: 1 }\nexport default I;\n', 'type I = 1;\nexport default I;\n', 'enum E { A }\nexport default E;\n',
    'export const x: number = 1;\nexport default x;\n', 'export function f(): void {}\nexport default f;\n', 'export default undefinedName;\n',
    'export const a: number = 1;\nexport default x;\nconst x: 1 = 1;\nexport const b: number = 1;\n', 'const x: number = 1;\nexport default x;\nexport { x as y };\n',
  ]) assertNative(source);
  assert.equal(emitDeclaration('const x: number = 1;\nexport default x;\n', { file: 'mod.ts' }).code, 'declare const x: number;\nexport default x;\n');
  // The expression goes on after the line end, so these are not `export default <name>`.
  for (const source of ['const a: any = 1;\nexport default a\n(1);\n', 'const a: any = 1;\nexport default a\n.b;\n', 'export default null;\n']) {
    assert.notEqual(emitDeclaration(source, { file: 'mod.ts' }).backend, 'native', source);
  }
});

test('export default class is native with and without a name', () => {
  for (const head of ['class', 'class C', 'class C<T>', 'class<T>', 'class extends Base', 'class C extends Base<string>', 'class implements I', 'abstract class', 'abstract class C']) {
    assertNative(`import { Base, type I } from "x";\nexport default ${head} { x: number = 1; m(): void {} }\n`);
  }
  assertNative('type T = 1;\nexport default class { x: T = 1 }\n');
  assertNative('export default class Foo {}\nexport const z: Foo = null!;\n');
});

test('class overloads, declare fields and index signatures are native', () => {
  for (const source of [
    'export class C { m(a: string): string;\n m(a: number): number;\n m(a: any): any { return a } n(): void {} }\n',
    'export class C {\n  m(a: string): string\n  m(a: number): { x: 1 }\n  m(a: any): any {\n    return a\n  }\n}\n',
    'export class C { m(a: string): string; m(a) { return a } }\n',
    'export class C { constructor(a: string);\n constructor(a: number);\n constructor(a: any) { } }\n',
    'export class C { constructor(a: string);\n constructor(public x: any, private readonly y: number = 1) { } }\n',
    'export class C { protected constructor(a: string);\n protected constructor(a: any) { } }\n',
    'export class C { private m(a: string): string;\n private m(a: number): number;\n private m(a: any): any { return a } x: number = 1 }\n',
    'export class C { protected static m<T>(a: T): T\n protected static m(a?: any): any { return a } }\n',
    'export class C { static m(): void; static m(): void {} m(): number { return 1 } }\n',
    'export class C { m?(): void; n?(a: string): void\n o(): void {} }\n',
    'export class C { declare x: number; declare readonly y: string\n private declare z: 1; declare static s: 2; declare public t?: 3; }\n',
    'export class C { [x: string]: any; readonly [k: number]: string\n static [s: symbol]: 1; static readonly [s: string]: { a: 1 } }\n',
    'export class C { [x: string]: any\n m(): void {} }\n',
    'export class C { #a = 1; #b?: number; static #c: string = "x"; m(): number { return this.#a! / 2 } #d<T>(x: T): T { this.#a++; return x } }\n',
    'export class C { #a = 1\n #b\n m(o: C): boolean { return o.#a > 1 && o.#b } }\n',
  ]) assertNative(source);
  // The implementation must follow its signatures. What TypeScript then writes is left to it.
  for (const source of [
    'export class C { m(a: string): string }\n', 'export class C { m(a: string): string; x: number = 1; m(a: any): any {} }\n',
    'export class C { static m(a: string): string; m(a: any): any { return a } }\n', 'export class C { constructor(a: string) }\n',
    'export class C { ["a"]: number = 1 }\n', 'export class C { get a(): string; get a(): string { return "" } }\n',
  ]) assert.notEqual(emitDeclaration(source, { file: 'mod.ts' }).backend, 'native', source);
});

test('a default import beside named imports keeps the bindings in use', () => {
  const head = 'import d, { T, type U as V } from "x";\n';
  for (const [type, expected] of [
    ['T', 'import { T } from "x";'], ['d', 'import d from "x";'], ['V', 'import { type U as V } from "x";'], ['d<T, V>', 'import d, { T, type U as V } from "x";'], ['number', ''],
  ]) {
    const source = `${head}export const a: ${type} = 1 as any;\n`;
    assertNative(source);
    assert.ok(emitDeclaration(source, { file: 'mod.ts' }).code!.startsWith(expected || 'export declare'), type);
  }
  assertNative('import d, { T } from "x";\nexport { d, T };\n');
  assertNative('import d, { T } from "x";\nexport default d;\n');
  assertNative('import d, {} from "x";\nexport const a: d = 1 as any;\n');
});

test('every numeric literal types an unannotated default and field', () => {
  for (const literal of ['0x3d', '0XfF', '0b11', '0o17', '1e3', '1E-3', '1_000', '1.5e+3', '.5', '1.', '0', '1n', '0x1n', '"s"', "'\\x41'", '`t`', 'true', 'false']) {
    for (const sign of /^[\d.]/.test(literal) ? ['', '-'] : ['']) {
      for (const comment of ['', ' /* , */']) {
        assertNative(`export function f(a = ${sign}${literal}${comment}, b: number = 1): void {}\n`);
        assertNative(`export class C { a = ${sign}${literal}${comment}; private b = ${sign}${literal}; constructor(public c = ${sign}${literal}) {} }\n`);
      }
    }
  }
  for (const value of ['1.50', '0x10', '1_0']) {
    const source = `export class C { readonly a = ${value} }\n`;
    const actual = emitDeclaration(source, { file: 'mod.ts' });
    assert.deepEqual(statements(actual.code!), statements(ts.transpileDeclaration(source, { fileName: 'mod.ts', compilerOptions }).outputText));
  }
});

test('a `.tsx` file is emitted natively around its elements', () => {
  for (const source of [
    'export function C(): any { return <div>don\'t {"}"}</div>; }\nexport const x: number = 1;\n',
    '"use client";\nimport type { P } from "x";\nexport const C: (p: P) => any = p => <><a href="//x" {...p}>/* ) */ // `</a></>;\n',
    'import { type ReactNode, useState } from "react";\nexport default function App({ a = 1 }: { a?: number }): ReactNode {\n  const [s] = useState<number>(a);\n  return s > 1 ? <p>{[1].map(k => <b key={k}>{k}</b>)}</p> : null;\n}\n',
    'const el: any = <a/>;\nif (el) { <b>{"`"}</b> }\nexport type T = typeof el;\n', 'export type T = 1;\n', 'export const id = <T,>(x: T): T => x;\n',
    'export class C { r(): any { return <C.D<string> x={1}>日本</C.D> } }\n',
  ]) assertNative(source, 'mod.tsx');
  for (const source of ['export const a: any = <div>;\n', 'export const a: any = <a></b>;\n', 'export const a: number = <number>1;\n', 'export function f(): any { return <a>{let}</a> }\n']) {
    assert.notEqual(emitDeclaration(source, { file: 'mod.tsx' }).backend, 'native', source);
  }
  const batch = emitDeclarationsSync([{ file: 'a.tsx', source: 'export function C(): any { return <p/> }\n' }, { file: 'b.tsx', source: 'export const a: any = <p>;\n' }]);
  assert.deepEqual(batch.map((r: { backend: string }) => r.backend), ['native', 'typescript']);
});

test('non-ASCII text does not leave the native route', () => {
  for (const source of [
    'export const a: string = "日本";\nexport async function* g(): AsyncGenerator<string> { yield "語" }\n',
    'export class C { static { "日本" } constructor(private a: string = "é") {} }\n',
    '// 注\nconst { a: b, c = "日" } = x;\nexport const z: string = `${b}語`;\n',
  ]) assertNative(source);
});

test('invalid source is never accepted through the new forms', () => {
  for (const source of [
    'for (let i = 0; i < 3; i++!) { }', 'switch (1) { a; case 1: }', 'break;', 'for (;;) { break missing }', 'a: { () => { break a } }', 'if (1) { let x; let x }',
    'let x: number = 1; { var x = 1 }', '1 = 2', '({ a: 1 } = x)', '({ a, b } += x)', '[a]++', 'a b', 'if (1) { "\\x4" }', 'if (1) { `\\u12` }', 'try { }', 'else { }',
    'o.#x', 'class C { #a; m() { return this.#b } }', 'class C { #a; #a }', 'class C { #a; m() { delete this.#a } }', 'class C { #constructor }',
    'class C { #a; m(o) { return o?.#a } }', 'class C { #a; m(o) { return o?.p.#a } }', 'type I? = 1', 'type I => = 1', 'type for = 1', 'interface I : 1 { }', 'interface class { }', 'const q number = 1', 'const q: = 1', 'function f() void { }', 'function break() { }', 'enum if { A }',
    'import { , a } from "x"', 'import class, { a } from "x"', 'import a, { break } from "x"',
  ]) {
    const file = `export type T = 1;\n${source}\n`;
    assert.notEqual(emitDeclaration(file, { file: 'mod.ts' }).backend, 'native', source);
  }
  for (const source of [
    'export class C { m(break: string): void; m(a: any): any {} }', 'export class C { m(a: import): void; m(a: any): any {} }', 'export class C { [a: string]: }', 'export class C { [a: if]: 1 }',
    'export class C { declare x: number = 1 }', 'export class C { declare m(): void {} }', 'export function f(a, , b): void {}', 'export default class if {}', 'export default 1 2',
    'export function f(a = 1_): void {}', 'export function f(a = 0x): void {}', 'export function f(a = 01): void {}', 'const x: number = 1;\nexport default x y;',
  ]) assert.notEqual(emitDeclaration(`${source}\n`, { file: 'mod.ts' }).backend, 'native', source);
});

test('a mark or a comma that no declaration takes is left to the diagnostics of TypeScript', () => {
  for (const source of [
    'const { a, b! } = x;', 'const [c!, ...d] = y;', 'export const a: number = 1;\nfor (let! i = 0; i < 3; i++) { a; }',
    'export const a: number = 1;\nfor (const x! of y) { a; }', '{ let { a }! = x; }',
    'export function f(a = 1, // note\n, b = 2): void {}', 'export function f(a: number, /* note */, b: number): void {}',
  ]) assert.notEqual(emitDeclaration(`${source}\n`, { file: 'mod.ts' }).backend, 'native', source);
  for (const source of [
    '{ let x!: number; x = 1; }\n', 'const { a = !b, c = d! } = x;\nexport {};\n',
    'export function f(a = 1, // note\n b = 2, // note\n): void {}\n', 'for (const x of y!) { x; }\n',
  ]) assertNative(source);
});
