import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { emitDeclaration } from '../src/compiler.mjs';

function astShape(code) {
  const sf = ts.createSourceFile('out.d.ts', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  assert.equal(sf.parseDiagnostics?.length ?? 0, 0, code);
  const walk = node => {
    const out = [ts.SyntaxKind[node.kind]];
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) out.push(node.text);
    node.forEachChild(child => { out.push(walk(child)); });
    return out;
  };
  return walk(sf);
}

test('emitDeclaration produces isolatedDeclarations .d.ts natively matching ts.transpileDeclaration', () => {
  const cases = [
    `import type { Foo, Unused } from "./foo";
import { Bar } from "./bar";
const helper = 123;
function internal() { return helper; }
export const x: number = 1;
export let y: string = "hi";
export function add<T>(a: T, b: number = 0, ...rest: Foo[]): Promise<T> { return Promise.resolve(a); }
export interface Box<T> { value: T; }
export type Maybe<T> = T | null;
export enum Kind { A = 1, B = "b" }
export const enum Flags { None = 0, Read = 1 }
export { Bar };
export * from "./re";
`,
    `export async function fetchItem(id: string, retries: number = 3): Promise<string> { return id; }\n`,
    `export function cmp(a: number = 1 < 2 ? 3 : 4, b: number = 5): void {}\n`,
    `export type Pair = [number, string];\nexport const origin: Pair = [0, ""];\n`,
  ];

  for (const source of cases) {
    const r = emitDeclaration(source, { file: 'mod.ts' });
    assert.equal(r.backend, 'native', source);
    assert.equal(r.diagnostics.length, 0, source);
    const expected = ts.transpileDeclaration(source, {
      fileName: 'mod.ts',
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(expected.diagnostics.length, 0);
    assert.deepEqual(astShape(r.code), astShape(expected.outputText), `OURS:\n${r.code}\nTS:\n${expected.outputText}`);
  }
});

test('emitDeclaration falls back to TypeScript when inference, classes, or unsupported forms appear', () => {
  // Missing return type -> TypeScript reports isolatedDeclarations diagnostic.
  const missingRet = emitDeclaration('export function f(x: number) { return x + 1; }\n', { file: 'a.ts' });
  assert.equal(missingRet.backend, 'typescript');
  assert.ok(missingRet.diagnostics.length > 0);

  // Class declaration -> TypeScript emits declaration cleanly.
  const cls = emitDeclaration('export class Counter { count: number = 0; inc(): void { this.count++; } }\n', { file: 'a.ts' });
  assert.equal(cls.backend, 'typescript');
  assert.equal(cls.diagnostics.length, 0);
  assert.match(cls.code, /export declare class Counter/);

  // Local type referenced in export -> falls back cleanly.
  const localRef = emitDeclaration('type Local = number;\nexport const x: Local = 1;\n', { file: 'a.ts' });
  assert.equal(localRef.backend, 'typescript');
  assert.equal(localRef.diagnostics.length, 0);

  // Review round 43 regressions: defaulted-before-required param, multi-declarator local, `$` local,
  // omitted semicolon, `<` in default expr, syntax error, TSX angle assertion, reference directive, shadowed type param.
  for (const [src, file = 'a.ts', expectDiag = false] of [
    ['export function f(a: number = 1, b: string): void {}\n'],
    ['const a = 1, b = 2;\nexport { b };\n'],
    ['const x$ = 1;\nexport { x$ };\n'],
    ['export const x: number = 1\nexport const y: number = 2;\n'],
    ['export const x: number = ;\n', 'a.ts', true],
    ['export const x: number = <number>1;\n', 'a.tsx', true],
    ['/// <reference types="node" preserve="true" />\nexport const x: number = 1;\n'],
    ['import type { T } from "./x";\nexport interface Box<T> { item: T; }\n'],
    ['export const x: number = 1 // first\nexport const y: number = 2;\n'],
    ['export const a: RegExp = /"/; export const hidden: number = 1; export const b: RegExp = /"/;\n'],
    ['export function f(): RegExp { return /"/; } export function hidden(): number { return 1; } export function g(): RegExp { return /"/; }\n'],
    ['export enum Flag { A, B }\n'],
    ['export const a: any = f(")"), b: any = g("(");\n'],
    ['const Foo: number = 1;\nexport type Foo = string;\nexport const x: typeof Foo = 2;\n'],
    ['export function C(): any { return <div>don\'t</div>; } export function D(): number { // \'\nreturn 1; }\n', 'a.tsx'],
    ['export function f(a: number): number // note\n{ return 1; }\n'],
    ['export enum Zero { A = -0 }\n'],
    ['import type { X } from "./x";\nexport const fn: (X: number) => void = () => {};\n'],
  ]) {
    const r = emitDeclaration(src, { file });
    assert.equal(r.backend, 'typescript', src);
    if (expectDiag) assert.ok(r.diagnostics.length > 0, src);
    else {
      const ref = ts.transpileDeclaration(src, { fileName: file, reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
      assert.deepEqual(astShape(r.code), astShape(ref.outputText), src);
    }
  }
});

test('emitDeclaration accepts Uint8Array and rejects invalid UTF-8 with INVALID_ENCODING', () => {
  const bytes = new TextEncoder().encode('export const n: number = 42;\n');
  const ok = emitDeclaration(bytes, { file: 'mod.ts' });
  assert.equal(ok.backend, 'native');
  assert.equal(ok.code, 'export declare const n: number;\n');

  const badBytes = new Uint8Array([0x65, 0x78, 0xff, 0xfe]);
  const err = emitDeclaration(badBytes, { file: 'mod.ts' });
  assert.equal(err.backend, 'input');
  assert.equal(err.code, null);
  assert.equal(err.diagnostics[0].code, 'INVALID_ENCODING');

  const loneSurrogate = emitDeclaration('export const s: string = "\ud800";\n', { file: 'mod.ts' });
  assert.equal(loneSurrogate.backend, 'input');
  assert.equal(loneSurrogate.code, null);
  assert.equal(loneSurrogate.diagnostics[0].code, 'INVALID_ENCODING');

  const sab = new SharedArrayBuffer(bytes.byteLength);
  const sabView = new Uint8Array(sab);
  sabView.set(bytes);
  const sabOk = emitDeclaration(sabView, { file: 'mod.ts' });
  assert.equal(sabOk.backend, 'native');
  assert.equal(sabOk.code, 'export declare const n: number;\n');

  assert.throws(() => emitDeclaration('export const x: number = 1;\n', { file: 'a.mtsx' }), TypeError);
  assert.throws(() => emitDeclaration('export const x: number = 1;\n', { file: 'a.d.tsx' }), TypeError);
});
