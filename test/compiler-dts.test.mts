import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { emitDeclaration } from '../dist/compiler.mjs';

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

  // Class declaration with explicit types -> handled natively by C11+SIMD emitter.
  const clsSrc = 'export class Counter { count: number = 0; inc(): void { this.count++; } }\n';
  const cls = emitDeclaration(clsSrc, { file: 'a.ts' });
  assert.equal(cls.backend, 'native');
  assert.equal(cls.diagnostics.length, 0);
  const clsRef = ts.transpileDeclaration(clsSrc, {
    fileName: 'a.ts', reportDiagnostics: true,
    compilerOptions: { isolatedDeclarations: true, declaration: true },
  });
  assert.deepEqual(astShape(cls.code), astShape(clsRef.outputText));

  // Namespace declaration -> falls back cleanly to TypeScript.
  const nsDecl = emitDeclaration('export namespace Util { export const ver: string = "1"; }\n', { file: 'a.ts' });
  assert.equal(nsDecl.backend, 'typescript');
  assert.equal(nsDecl.diagnostics.length, 0);
  assert.match(nsDecl.code, /export declare namespace Util/);

  // Local type referenced in export -> retained natively and matches TypeScript AST.
  const localRefSrc = 'type Local = number;\nexport const x: Local = 1;\n';
  const localRef = emitDeclaration(localRefSrc, { file: 'a.ts' });
  assert.equal(localRef.backend, 'native');
  assert.equal(localRef.diagnostics.length, 0);
  const localRefTs = ts.transpileDeclaration(localRefSrc, {
    fileName: 'a.ts', reportDiagnostics: true,
    compilerOptions: { isolatedDeclarations: true, declaration: true },
  });
  assert.deepEqual(astShape(localRef.code), astShape(localRefTs.outputText));

  // Review round 43 regressions: unsafe/ambiguous cases must still fall back to TypeScript,
  // while newly-supported native forms (ASI, comments, regex bodies, auto enums) must match TS AST.
  for (const [src, file = 'a.ts', expectDiag = false, expectBackend = 'typescript'] of [
    ['export function f(a: number = 1, b: string): void {}\n'],
    ['const a = 1, b = 2;\nexport { b };\n'],
    ['const x$ = 1;\nexport { x$ };\n'],
    ['export const x: number = 1\nexport const y: number = 2;\n', 'a.ts', false, 'native'],
    ['export const x: number = ;\n', 'a.ts', true],
    ['export const x: number = <number>1;\n', 'a.tsx', true],
    ['/// <reference types="node" preserve="true" />\nexport const x: number = 1;\n'],
    ['import type { T } from "./x";\nexport interface Box<T> { item: T; }\n'],
    ['export const x: number = 1 // first\nexport const y: number = 2;\n', 'a.ts', false, 'native'],
    ['export const a: RegExp = /"/; export const hidden: number = 1; export const b: RegExp = /"/;\n', 'a.ts', false, 'native'],
    ['export function f(): RegExp { return /"/; } export function hidden(): number { return 1; } export function g(): RegExp { return /"/; }\n', 'a.ts', false, 'native'],
    ['export enum Flag { A, B }\n', 'a.ts', false, 'native'],
    ['export const a: any = f(")"), b: any = g("(");\n'],
    ['const Foo: number = 1;\nexport type Foo = string;\nexport const x: typeof Foo = 2;\n', 'a.ts', false, 'native'],
    ['export function C(): any { return <div>don\'t</div>; } export function D(): number { // \'\nreturn 1; }\n', 'a.tsx', false, 'native'],
    ['export function f(a: number): number // note\n{ return 1; }\n', 'a.ts', false, 'native'],
    ['export enum Zero { A = -0 }\n'],
    ['import type { X } from "./x";\nexport const fn: (X: number) => void = () => {};\n', 'a.ts', false, 'native'],
  ]) {
    const r = emitDeclaration(src, { file });
    assert.equal(r.backend, expectBackend, src);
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

function typecheckDeclarations(files) {
  const options = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, skipDefaultLibCheck: true };
  const host = ts.createCompilerHost(options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.getSourceFile = (name, lang) => {
    const key = name.replace(/^.*\//, '');
    if (Object.hasOwn(files, key)) return ts.createSourceFile(name, files[key], lang, true);
    return origGetSourceFile(name, lang);
  };
  host.fileExists = name => Object.hasOwn(files, name.replace(/^.*\//, '')) || origFileExists(name);
  host.readFile = name => Object.hasOwn(files, name.replace(/^.*\//, '')) ? files[name.replace(/^.*\//, '')] : origReadFile(name);
  const program = ts.createProgram(Object.keys(files), options, host);
  return ts.getPreEmitDiagnostics(program);
}

test('emitDeclaration keeps tuple-spread type imports while pruning member-only names', () => {
  const depDts = 'export type Parts = [string, number];\nexport namespace ns { export type Parts = boolean; }\n';
  for (const [src, expectImport] of [
    ['import type { Parts } from "./dep"; export type Args = [...Parts];\n', true],
    ['import type { Parts } from "./dep"; export type Args = [0, ...Parts];\n', true],
    ['import type { Parts, ns } from "./dep"; export type Args = [ns.Parts];\n', false],
  ]) {
    const r = emitDeclaration(src, { file: 'entry.ts' });
    assert.equal(r.backend, 'native', src);
    assert.equal(r.diagnostics.length, 0, src);
    const ref = ts.transpileDeclaration(src, {
      fileName: 'entry.ts', reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(ref.diagnostics.length, 0, src);
    assert.deepEqual(astShape(r.code), astShape(ref.outputText), src);
    assert.equal(/\bimport\s+type\s*\{[^}]*\bParts\b/.test(r.code), expectImport, r.code);
    const diags = typecheckDeclarations({ 'dep.d.ts': depDts, 'entry.d.ts': r.code });
    assert.equal(diags.length, 0, diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  }

  // Nested generic type arguments and arrow return types keep native import retention without TypeScript.
  for (const src of [
    'import type { Parts } from "./dep"; export type X = Map<Promise<string>, Parts>;\n',
    'import type { Parts } from "./dep"; export type X = Promise<(p: number) => Parts>;\n',
  ]) {
    const r = emitDeclaration(src, { file: 'entry.ts' });
    assert.equal(r.backend, 'native', src);
    assert.equal(r.diagnostics.length, 0, src);
    assert.match(r.code, /import type \{ Parts \} from "\.\/dep";/, r.code);
  }
});

test('emitDeclaration handles multiline block comments and template literal types accurately', () => {
  for (const src of [
    'export const x: number = 1 /*\n*/ export const y: number = 2;\n',
    'export const x: number = 1 /*\r\n*/ export interface Config { enabled: boolean };\n',
    'const a = 1 /*\n*/ export const y: number = 2;\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.diagnostics.length, 0, src);
    const ref = ts.transpileDeclaration(src, {
      fileName: 'mod.ts', reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.deepEqual(astShape(r.code), astShape(ref.outputText), src);
  }

  // Single-line block comments stay on the native path.
  const inline = emitDeclaration('export const x: number = 1 /* ok */; export const y: number = 2;\n', { file: 'mod.ts' });
  assert.equal(inline.backend, 'native');
  assert.equal(inline.code, 'export declare const x: number;\nexport declare const y: number;\n');

  // Template literal types with `//`, quotes, or nested interpolations match TS without dropping imports/locals or fabricating exports.
  const depDts = 'export type T = string;\n';
  for (const [src, checkTypes] of [
    ['import type { T } from "./dep"; export type X = `http://x/${T}`;\n', true],
    ['const n = 1; export interface X { a: `"${typeof n}`; }\n', false],
    ['export const x: string = `${{a:1}.a + `; export const ghost: number = 2; // `}`;\nexport const y: number = 3;\n', false],
  ]) {
    const r = emitDeclaration(src, { file: 'tpl.ts' });
    assert.equal(r.diagnostics.length, 0, src);
    const ref = ts.transpileDeclaration(src, {
      fileName: 'tpl.ts', reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(ref.diagnostics.length, 0, src);
    assert.deepEqual(astShape(r.code), astShape(ref.outputText), src);
    if (checkTypes) {
      const diags = typecheckDeclarations({ 'dep.d.ts': depDts, 'tpl.d.ts': r.code });
      assert.equal(diags.length, 0, diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
    }
  }
});

test('emitDeclaration PICT scan combinations match ts.transpileDeclaration', () => {
  const rows = readFileSync(new URL('../verification/pict/compiler-dts-scan.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  for (const row of rows) {
    const [importUse, commentKind, privateDecls] = row.split('\t');
    const lines = ['import type { Parts, ns } from "./dep";'];
    if (privateDecls === 'Unreferenced') lines.push('const hidden = 1;');
    else if (privateDecls === 'Referenced') lines.push('const hidden = 1;', 'export const ref: typeof hidden = 1;');

    const tail = commentKind === 'None' ? 'export const tail: number = 1;' :
      commentKind === 'InlineBlock' ? 'export const tail: number = 1 /* ok */; export const after: number = 2;' :
      commentKind === 'MultilineBlock' ? 'export const tail: number = 1 /*\n*/ export const after: number = 2;' :
      'export const tail: number = 1 // note\nexport const after: number = 2;';
    lines.push(tail);

    if (importUse === 'SpreadOnly') lines.push('export type Args = [...Parts];');
    else if (importUse === 'SpreadWithHead') lines.push('export type Args = [0, ...Parts];');
    else if (importUse === 'QualifiedMember') lines.push('export type Args = [ns.Parts];');
    else if (importUse === 'Unused') lines.push('export type Args = [number];');
    else if (importUse === 'ShadowedGeneric') lines.push('export interface Box<Parts> { item: Parts; }');
    else if (importUse === 'PropKey') lines.push('export interface Box { Parts: number; }');

    const src = lines.join('\n') + '\n';
    const r = emitDeclaration(src, { file: 'pict.ts' });
    assert.equal(r.diagnostics.length, 0, row);
    const ref = ts.transpileDeclaration(src, {
      fileName: 'pict.ts', reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(ref.diagnostics.length, 0, row);
    assert.deepEqual(astShape(r.code), astShape(ref.outputText), `${row}\nOURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
});

test('emitDeclaration scales linearly with many unreferenced private declarations', () => {
  const make = n => Array.from({ length: n }, (_, i) => `const local${i} = ${i};\nexport const item${i}: number = ${i};`).join('\n') + '\n';
  const sSmall = make(128);
  const sLarge = make(1024);
  for (let i = 0; i < 2; i++) { emitDeclaration(sSmall); emitDeclaration(sLarge); }
  const measure = src => {
    const times = Array.from({ length: 5 }, () => {
      const t0 = performance.now();
      const r = emitDeclaration(src);
      const dt = performance.now() - t0;
      assert.equal(r.backend, 'native');
      assert.equal(r.diagnostics.length, 0);
      return dt;
    });
    return times.sort((a, b) => a - b)[2];
  };
  const tSmall = measure(sSmall);
  const tLarge = measure(sLarge);
  // 8x input size should stay well below quadratic (64x) scaling.
  assert.ok(tLarge < Math.max(tSmall * 24, 15), `expected linear scaling: 128=${tSmall.toFixed(2)}ms, 1024=${tLarge.toFixed(2)}ms`);
});

test('emitDeclaration handles classes, parameter properties, default/namespace imports, and non-ASCII strings natively', () => {
  const cases = [
    `import type Def from "./def";
import * as NS from "./ns";
import type UnusedDef from "./unused-def";
import * as UnusedNS from "./unused-ns";
export abstract class Service<T> {
  static readonly version: string = "1.0";
  protected label?: string;
  private secret: number = 42;
  constructor(public readonly id: string, private token: Def, protected retry: number = 3) {}
  abstract run(input: T): Promise<NS.Result>;
  async fetch<U>(key: string, fallback: U): Promise<U> { return fallback; }
  get current(): string { return this.id; }
  set current(v: string) {}
}
`,
    `export const greeting: string = "こんにちは🚀";\n/* 日本語コメント */\nexport function echo(msg: string = "既定"): string { return msg; }\n`,
  ];

  for (const src of cases) {
    const r = emitDeclaration(src, { file: 'ext.ts' });
    assert.equal(r.backend, 'native', src);
    assert.equal(r.diagnostics.length, 0, src);
    const ref = ts.transpileDeclaration(src, {
      fileName: 'ext.ts',
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(ref.diagnostics.length, 0, src);
    assert.deepEqual(astShape(r.code), astShape(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
});

test('emitDeclaration PICT native matrix (47 combinations) matches ts.transpileDeclaration', () => {
  const rows = readFileSync(new URL('../verification/pict/compiler-dts-native.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  assert.equal(rows.length, 47);

  for (const row of rows) {
    const [declKind, importKind, triviaKind, fallbackTrigger, inputKind] = row.split('\t');
    const lines = [];

    if (importKind === 'UsedType') lines.push('import type { Item } from "./dep";');
    else if (importKind === 'UnusedType') lines.push('import type { UnusedItem } from "./dep";');
    else if (importKind === 'SpreadType') lines.push('import type { Parts } from "./dep";');
    else if (importKind === 'QualifiedOnly') lines.push('import type { Parts, ns } from "./dep";');
    else if (importKind === 'DefaultAndNamespace') lines.push('import type Def from "./def";', 'import * as NS from "./ns";');

    if (fallbackTrigger === 'LocalTypeof') lines.push('const hiddenLocal = 1;');

    const typeRef =
      importKind === 'UsedType' ? 'Item' :
      importKind === 'SpreadType' ? '[...Parts]' :
      importKind === 'QualifiedOnly' ? 'ns.Parts' :
      importKind === 'DefaultAndNamespace' ? 'NS.Wrap<Def>' :
      'number';

    const initVal = triviaKind === 'NonAsciiString' ? '"日本語✨"' : '1';
    const triviaPrefix = triviaKind === 'JsDocComment' ? '/** JSDoc note */\n' : '';
    const triviaSuffix =
      triviaKind === 'InlineBlock' ? ' /* ok */' :
      triviaKind === 'MultilineBlock' ? ' /*\n*/' : '';

    if (fallbackTrigger === 'Decorator') {
      lines.push('@dec');
      lines.push(`export class Decorated { v: ${typeRef} = ${initVal} as any; }`);
    } else if (fallbackTrigger === 'MissingType') {
      lines.push(`export function missingRet(x: ${typeRef}) { return x; }`);
    } else if (fallbackTrigger === 'ShadowedGeneric') {
      const paramName = importKind === 'UsedType' ? 'Item' : importKind === 'SpreadType' ? 'Parts' : 'T';
      lines.push(`export interface Shadow<${paramName}> { value: ${paramName}; }`);
    } else if (fallbackTrigger === 'LocalTypeof') {
      lines.push(`export const refLocal: typeof hiddenLocal = 1;`);
    } else {
      if (declKind === 'Const') {
        lines.push(`${triviaPrefix}export const val: ${typeRef} = ${initVal} as any${triviaSuffix};`);
        if (triviaKind === 'MultilineBlock') lines.push('export const afterVal: number = 2;');
      } else if (declKind === 'Function') {
        lines.push(`${triviaPrefix}export function fn(a: ${typeRef}): ${typeRef} { return a; }`);
      } else if (declKind === 'Interface') {
        lines.push(`${triviaPrefix}export interface Box { value: ${typeRef}; }`);
      } else if (declKind === 'TypeAlias') {
        lines.push(`${triviaPrefix}export type Alias = ${typeRef};`);
      } else if (declKind === 'Enum') {
        lines.push(`${triviaPrefix}export enum Mode { A = 1, B = "ok" }`);
        if (importKind !== 'None' && importKind !== 'UnusedType') {
          lines.push(`export type UseMode = ${typeRef};`);
        }
      } else if (declKind === 'Class') {
        lines.push(`${triviaPrefix}export class Holder { value: ${typeRef}; constructor(v: ${typeRef}) { this.value = v; } get(): ${typeRef} { return this.value; } }`);
      } else if (declKind === 'ReExport') {
        lines.push(`${triviaPrefix}export * from "./re";`);
        if (importKind !== 'None' && importKind !== 'UnusedType') {
          lines.push(`export type UseRe = ${typeRef};`);
        }
      }
    }

    const src = lines.join('\n') + '\n';
    let input = src;
    if (inputKind === 'Buffer') input = Buffer.from(src, 'utf8');
    else if (inputKind === 'SharedArrayBuffer') {
      const b = Buffer.from(src, 'utf8');
      const sab = new SharedArrayBuffer(b.byteLength);
      const view = new Uint8Array(sab);
      view.set(b);
      input = view;
    }

    const r = emitDeclaration(input, { file: 'pict-native.ts' });
    const ref = ts.transpileDeclaration(src, {
      fileName: 'pict-native.ts',
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });

    if (ref.diagnostics.length > 0) {
      assert.equal(r.backend, 'typescript', row);
      assert.ok(r.diagnostics.length > 0, row);
    } else {
      assert.equal(r.diagnostics.length, 0, row);
      assert.deepEqual(astShape(r.code), astShape(ref.outputText), `${row}\nOURS:\n${r.code}\nTS:\n${ref.outputText}`);
    }
  }
});

test('emitDeclaration Astra Phase 1 review regressions: ASI private field, const enum, Unicode NL, unannotated interface/type/heritage, optional/private class members, nested tparams', () => {
  const cases = [
    // 1. ASI after private field must not swallow next public member
    ['export class C { private x: number\ny: string; }\n', false],
    // 2. Referenced local const enum must not be dropped
    ['const enum E { A = 1 }; export type Result = E;\n', false],
    // 3. Unicode line terminators U+2028 / U+2029
    ['export const a: number = 1\u2028export const b: number = 2;\n', false],
    ['import type { Dep } from "./dep"; export interface I { // doc\u2028x: Dep;\n}\n', false],
    ['export const a: number = 1\u2029export const b: number = 2;\n', false],
    // 4. isolatedDeclarations diagnostics on unannotated interface / type literal / complex heritage
    ['export interface I { x; f(y); }\n', true],
    ['export type T = { x; };\n', true],
    ['export class C extends factory() {}\n', true],
    // 6. Optional parameter property, private constructor, private readonly / optional field
    ['export class C { constructor(public x?: number) {} }\n', false],
    ['import type { Dep } from "./dep"; export class C { private constructor(x: Dep) {} }\n', false],
    ['export class C { private readonly x: number = 1; private p?: number; }\n', false],
    // 8. Nested method type parameters and conditional `infer T` shadowing imported types
    ['import type { T } from "./dep"; export interface I { f<T>(v: T): T; }\n', false],
    ['import type { T } from "./dep"; export type A<X> = X extends infer T ? [T] : never;\n', false],
    // 9. Flat private object literal fast path (strings with `};`, trailing comma, bool/null, nested, malformed)
    ['const h1 = { a: 1, b: "has }; inside", c: true, d: false, e: null, }; export const x: number = 1;\n', false],
    ['const h2 = { a: { nested: 1 } }; export const x: number = 2;\n', false],
    ['const h3 = { a: 1, b: "unclosed\n" }; export const x: number = 3;\n', true],
    ['const h4 = { a: 1 }\nexport const x: number = 4;\n', false],
    ['const h5 = { a: 1 } export const x: number = 5;\n', true],
    // 10. Flat interface body fast path (optional, readonly, generics, comma-sep unannotated, unannotated, missing brace)
    ['export interface Flat<T> { readonly id: number; label?: string; items: Array<T>; }\n', false],
    ['export interface CommaGood { a: number, b: string; }\n', false],
    ['export interface CommaBad { a: number, b; }\n', true],
    ['export interface BadProp { unannotated; }\n', true],
    ['export interface Unclosed { a: number;\n', true],
  ];

  for (const [src, expectDiag] of cases) {
    const r = emitDeclaration(src, { file: 'reg.ts' });
    const ref = ts.transpileDeclaration(src, {
      fileName: 'reg.ts',
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    if (expectDiag) {
      assert.equal(r.backend, 'typescript', src);
      assert.ok(r.diagnostics.length > 0, src);
      assert.equal(r.code, null, src);
    } else {
      assert.equal(r.diagnostics.length, 0, src);
      assert.equal(ref.diagnostics.length, 0, src);
      assert.deepEqual(astShape(r.code), astShape(ref.outputText), `SRC:\n${src}\nOURS:\n${r.code}\nTS:\n${ref.outputText}`);
    }
  }
});

function assertNativeMatchesTsc(source) {
  const r = emitDeclaration(source, { file: 'mod.ts' });
  assert.equal(r.backend, 'native', source);
  assert.deepEqual(r.diagnostics, [], source);
  const expected = ts.transpileDeclaration(source, {
    fileName: 'mod.ts',
    reportDiagnostics: true,
    compilerOptions: { isolatedDeclarations: true, declaration: true, noImplicitOverride: true },
  });
  assert.equal(expected.diagnostics.length, 0, source);
  assert.deepEqual(astShape(r.code), astShape(expected.outputText), `SOURCE:\n${source}\nOURS:\n${r.code}\nTS:\n${expected.outputText}`);
}

function assertNotNative(source) {
  assert.notEqual(emitDeclaration(source, { file: 'mod.ts' }).backend, 'native', source);
}

test('emitDeclaration emits `export default function` natively', () => {
  for (const source of [
    `export interface Emitter<Events extends Record<string, unknown>> {
  emit<Key extends keyof Events>(): void;
}
export default function mitt<Events extends Record<string, unknown>>(): Emitter<Events> {
  return { emit() {} };
}
`,
    'export default function (a: string): void {}\n',
    'export default function<T>(a: T): T { return a; }\n',
    'export default async function f(a?: string): Promise<void> {}\n',
    'export default function f(a: number) { return 1; }\n',
    'export default function* (): Generator<number> {}\n',
    'export default function f(): void {}\nexport { f };\n',
    'import type { A } from "a";\nexport default function (): { x: A } { return null!; }\n',
  ]) assertNativeMatchesTsc(source);

  for (const source of [
    'export default function (): void {}\nexport default function g(): void {}\n',
    'const a = 1;\nexport { a as default };\nexport default function (): void {}\n',
    'export default function f(): void;\nexport default function f(a?: any) {}\n',
    'export default function () {}\n',
  ]) assertNotNative(source);
});

test('emitDeclaration emits generator functions natively', () => {
  for (const source of [
    'export function* range<T = number>(): Generator<T> {\n  if (true) {}\n}\n',
    'export async function* r(a: number = 1): AsyncGenerator<number> { yield a; }\n',
    'export function *g(): Generator<number> { yield 1; }\n',
    'function* g(): Generator<number> {}\nexport const x: typeof g = g;\n',
    'async function* g(): AsyncGenerator<number> {}\nexport const x: typeof g = g;\n',
  ]) assertNativeMatchesTsc(source);

  for (const source of [
    'export function* f() {}\n',
    'export function* f(): Generator<number>;\nexport function* f(): Generator<number> {}\n',
    'export function* f(): Generator<number> { const = ; }\n',
  ]) assertNotNative(source);
});

test('emitDeclaration drops `override` from class members natively', () => {
  assertNativeMatchesTsc(`export class A extends B {
  override get supportsCreateIfNotExists(): boolean { return false; }
  override async releaseMigrationLock(): Promise<void> {}
  public override readonly a: number = 1;
  protected static override b(): void {}
  private override c(): void {}
}
`);
  assertNativeMatchesTsc('export abstract class A extends B { abstract override f(): void; override g: string; }\n');

  for (const source of [
    'export class A extends B { async override f(): void {} }\n',
    'export class A extends B { override static f(): void {} }\n',
    'export class A extends B { override override f(): void {} }\n',
    'export class A extends B { override constructor() {} }\n',
  ]) assertNotNative(source);
});

test('emitDeclaration handles files without any export natively', () => {
  for (const source of [
    'core.globalConfig.postProcessor = (inst: any) => {\n  const shim = (p: any, c: any): any => {\n    try {} finally {}\n  };\n};\n',
    'import * as core from "./core";\nlet compiling = false;\ncore.x = (i: any) => { try {} catch {} };\n',
    'import "x";\nconst a = 1;\n',
    'import "x";\nimport { a } from "y";\na();\n',
    'import { a } from "x";\nimport type { B } from "y";\na();\n',
    'foo();\nif (a) { b(); }\n',
    'console.log("import.meta");\n',
  ]) assertNativeMatchesTsc(source);

  // Scripts keep their declarations, and augmentations or import.meta/top-level await modules are left to TypeScript.
  for (const source of [
    'console.log(import.meta.url);\n',
    'if (import.meta.url) { foo(); }\n',
    'await Promise.resolve();\n',
    'const a = 1;\n',
    'x = 1\nclass C {}\n',
    'x = 1\ninterface I {}\n',
    'x()\ndeclare const y: number;\n',
    'x()\ndeclare namespace N { const a: 1 }\n',
    'x(); declare global { interface W {} }\n',
    'import "x";\ndeclare global { interface W { a: 1 } }\n',
    'import "x";\ndeclare module "y" { interface W { a: 1 } }\n',
    'foo(;\n',
  ]) assertNotNative(source);
});

test('emitDeclaration emits generator class methods natively', () => {
  assertNativeMatchesTsc(`export class A<O> {
  async *stream(size: number = 1): AsyncIterableIterator<O> {}
  *values(): Generator<O> { yield* []; }
  static *make<T>(): Generator<T> {}
  protected async * each(): AsyncGenerator<O> {}
  private *hidden() {}
}
`);
  for (const source of [
    'export class A { *f() {} }\n',
    'export class A { *f: number; }\n',
    'export class A { *f?(): Generator<number> {} }\n',
    'export class A { *constructor() {} }\n',
    'export abstract class A { abstract *f(): Generator<number>; }\n',
  ]) assertNotNative(source);
});

test('emitDeclaration skips regex literals in parameter defaults natively', () => {
  for (const source of [
    'export function template(str: string, regex: RegExp = /\\{\\{(.+?)\\}\\}/g): string { return str; }\n',
    'export function f(a: RegExp = /[/)}\\]]+,=/, b: number = 1): void {}\n',
    'export function f(a: RegExp = /\\)\\//g): void {}\n',
    'export class A { f(re: RegExp = /[({]/): void {} }\n',
    'export function f(a: number = 4 / 2): void {}\n',
    // A `!` right after an operand is a non-null assertion, so the `/` divides; elsewhere it negates a regex.
    'export function f(a: number = 4! / 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = 4! / 2, b: number = 6 / 3): void {} }\n',
    'export function f(a: number = x[0]! / 2, b: number = 6 / 3): void {}\n',
    'export function g(a: boolean = !/x/.test("x")): void {}\n',
    'export function g(a: boolean = !/[,)]/.test("x"), b: number = 6 / 3): void {}\n',
  ]) assertNativeMatchesTsc(source);

  // `!` separated from `/` by a comment, form-feed, or vertical-tab, or following `)`, must fall back safely.
  for (const source of [
    'export function f(a: number = (4)! / 2, b: number = 6 / 3): void {}\n',
    'export function f(a: number = 4! /* comment */ / 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = 4! /* comment */ / 2, b: number = 6 / 3): void {} }\n',
    'export function f(a: number = 4!\f/ 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = 4!\f/ 2, b: number = 6 / 3): void {} }\n',
    'export function f(a: number = 4!\v/ 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = 4!\v/ 2, b: number = 6 / 3): void {} }\n',
    'export function f(a: number = 4! // comment\n / 2, b: number = 6 / 3): void {}\n',
    'export function f(a: number = ({return: 4}). /* comment */ return / 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = ({return: 4}). /* comment */ return / 2, b: number = 6 / 3): void {} }\n',
    'export function f(a: number = 4 /* = /* */ / 2, b: number = 6 / 3): void {}\n',
    'export class A { f(a: number = 4 /* = /* */ / 2, b: number = 6 / 3): void {} }\n',
  ]) {
    assertNotNative(source);
    const out = emitDeclaration(source, { filename: 'test.ts', isolatedDeclarations: true });
    assert.equal(out.diagnostics.length, 0);
    if (source.includes('b: number')) assert.match(out.code, /\bb\?:/);
  }
});

test('emitDeclaration keeps object literal types in type predicates natively', () => {
  for (const source of [
    'export function isBuffer(obj: unknown): obj is { length: number } { return true; }\n',
    'export function check(obj: unknown): asserts obj is { a: string } {}\n',
    'function isObject(v: unknown): boolean { return !!v; }\nexport function isFoo(v: unknown): v is { foo: string } { return isObject(v); }\n',
  ]) assertNativeMatchesTsc(source);
});

test('emitDeclaration types arrow function properties of exported object literals natively', () => {
  for (const source of [
    'export const s = { cloneObject: <T extends object>(): T => { return null!; }, n: 1 };\n',
    'export const s = { f: (a: string, b?: number): void => {}, g: async (): Promise<void> => {} };\n',
  ]) assertNativeMatchesTsc(source);

  for (const source of [
    'export const s = { f: () => {} };\n',
    'export const s = { f: <T, U>(a: T): U => null! };\n',
    'export const s = { f: other };\n',
  ]) assertNotNative(source);
});

test('emitDeclaration keeps exported ambient classes and namespaces natively', () => {
  for (const source of [
    'export declare class TarnPool<R> {}\n',
    'export declare class P<R> {\n  readonly size: number;\n  constructor(max: number);\n  acquire<T extends R>(value?: T): Promise<R>;\n  static create(): P<string>;\n}\n',
    'export declare namespace N {\n  type A = string;\n  interface B { a: A }\n}\n',
    'export declare namespace N {\n  export type A = string;\n  interface B { a: A }\n}\n',
  ]) assertNativeMatchesTsc(source);

  for (const source of [
    'export declare class A { private f(): void; }\n',
    'export declare class A { f(a): void; }\n',
    'export declare class A { f(a: string = "x"): void; }\n',
    'export declare class A { f(); }\n',
    'export declare class A { readonly f(): void; }\n',
    'export declare class A { constructor(private a: string); }\n',
    'export declare namespace N { const a: 1; }\n',
  ]) assertNotNative(source);
});

test('emitDeclaration preserves `const` type parameters', () => {
  assertNativeMatchesTsc(`export class Foo<const N extends string = 'a'> {
  add<const NS extends string>(value: NS): Foo<N | NS> { return null!; }
}
`);
});
