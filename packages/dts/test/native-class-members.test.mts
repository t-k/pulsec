import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { emitDeclaration } from '../dist/index.mjs';

// tscの`transpileDeclaration`（isolatedDeclarations）を正解として、ネイティブ出力のASTと診断を比べる。

type Shape = [string, ...(string | Shape)[]];

function astShape(code: string): Shape {
  const sf = ts.createSourceFile('out.d.ts', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const { parseDiagnostics } = sf as unknown as { parseDiagnostics?: unknown[] };
  assert.equal(parseDiagnostics?.length ?? 0, 0, code);
  const walk = (node: ts.Node): Shape => {
    const out: Shape = [ts.SyntaxKind[node.kind]!];
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) out.push(node.text);
    node.forEachChild(child => { out.push(walk(child)); });
    return out;
  };
  return walk(sf);
}

function tscDeclaration(source: string) {
  return ts.transpileDeclaration(source, {
    fileName: 'mod.ts',
    reportDiagnostics: true,
    compilerOptions: { isolatedDeclarations: true, declaration: true },
  });
}

function assertNativeMatchesTsc(source: string): string {
  const expected = tscDeclaration(source);
  assert.equal(expected.diagnostics?.length ?? 0, 0, source);
  const actual = emitDeclaration(source, { file: 'mod.ts' });
  assert.equal(actual.backend, 'native', source);
  assert.deepEqual(actual.diagnostics, [], source);
  const code = actual.code ?? '';
  assert.deepEqual(astShape(code), astShape(expected.outputText), `SOURCE:\n${source}\nOURS:\n${code}\nTS:\n${expected.outputText}`);
  return code;
}

// バックエンドを問わず、診断の有無と、診断がないときの出力がtscと一致することを確かめる。
function assertAgreesWithTsc(source: string, backend?: string): void {
  const expected = tscDeclaration(source);
  const actual = emitDeclaration(source, { file: 'mod.ts' });
  if (backend !== undefined) assert.equal(actual.backend, backend, source);
  assert.equal(actual.diagnostics.length > 0, (expected.diagnostics?.length ?? 0) > 0, source);
  if (actual.diagnostics.length === 0) {
    assert.deepEqual(astShape(actual.code ?? ''), astShape(expected.outputText), `SOURCE:\n${source}\nOURS:\n${actual.code}\nTS:\n${expected.outputText}`);
  }
}

test('private constructor drops its parameters but keeps parameter properties', () => {
  const plain = assertNativeMatchesTsc('export class C { private constructor(x: number, y: string = "a") {} }\n');
  assert.match(plain, /private constructor\(\);/);
  for (const source of [
    'export class C { private constructor() {} static create(): C { return new C(); } }\n',
    'export class C { private constructor(readonly id: string, private token: number, protected tag: string) {} }\n',
    'export class C<T> { private constructor(public value: T, other: T[]) {} }\n',
  ]) assertNativeMatchesTsc(source);
});

test('imports used only by dropped private signatures are pruned', () => {
  for (const source of [
    'import type { Dep } from "./dep";\nexport class C { private constructor(x: Dep) {} }\n',
    'import type { Dep } from "./dep";\nexport class C { private get x(): Dep { return null!; } }\n',
    'import type { Dep } from "./dep";\nexport class C { private set x(v: Dep) {} }\n',
    'import type { Dep } from "./dep";\nexport class C { private m(): { a: Dep } { return null!; } }\n',
  ]) assert.doesNotMatch(assertNativeMatchesTsc(source), /Dep/, source);

  assert.match(
    assertNativeMatchesTsc('import type { Dep } from "./dep";\nexport class C { private constructor(readonly d: Dep) {} }\n'),
    /import type \{ Dep \}/,
  );
});

test('private accessors are emitted without types', () => {
  const pair = assertNativeMatchesTsc('export class C { private get x(): number { return 1; } private set x(v: number) {} }\n');
  assert.match(pair, /private get x\(\);/);
  assert.match(pair, /private set x\(value\);/);
  for (const source of [
    'export class C { private static get x(): number { return 1; } private static set x(v: number) {} }\n',
    'export class C { private get x() { return Math.random(); } }\n',
    'export class C { private get x(): { a: number } { return { a: 1 }; } }\n',
    'export class C { get x(): number { return 1; } private set x(v: number) {} }\n',
    'export class C extends B { private override get x(): number { return 1; } }\n',
  ]) assertNativeMatchesTsc(source);
});

test('accessor names and the synthesized `value` parameter are not import references', () => {
  for (const source of [
    'import { value } from "./dep";\nexport class C { private set x(v: number) { void value; } }\n',
    'import { x } from "./dep";\nexport class C { private get x(): number { return 1; } private set x(v: number) {} }\n',
    'import { x } from "./dep";\nexport class C { get x(): number { return 1; } }\n',
  ]) assert.doesNotMatch(assertNativeMatchesTsc(source), /import/, source);

  // 括弧付きの型として現れる`value`は参照なので、importを残す。
  for (const source of [
    'import type { value } from "./dep";\nexport type K = keyof (value);\n',
    'import type { value } from "./dep";\nexport type K = keyof(value);\n',
  ]) assertAgreesWithTsc(source);
  assert.match(
    assertNativeMatchesTsc('import type { value } from "./dep";\nexport class C { private set x(v: number) {} y: value = null!; }\n'),
    /import type \{ value \}/,
  );
});

test('private methods may return object type literals', () => {
  for (const source of [
    'export class C { private m(): { a: number } { return { a: 1 }; } y: string = ""; }\n',
    'export class C { private m(): string | { a: number } { return ""; } }\n',
    'export class C { private async m(): Promise<{ a: number }> { return { a: 1 }; } }\n',
    'export class C { private static m(): {} { return {}; } }\n',
  ]) assertNativeMatchesTsc(source);

  // 本体のないシグネチャがASIで終わるとき、次のメンバーを落とさない。
  assertAgreesWithTsc('export class C { private m(): {}\n  g(): void {} }\n');
  assertAgreesWithTsc('export class C { private m(): { a: number }\n  g(): void {} }\n');
});

test('contextual keyword class members followed by comments before punctuation are preserved', () => {
  for (const source of [
    'export class A {\n  private a = 1\n  from /* c */ : number = 2;\n}\n',
    'export class B {\n  a: string = "";\n  from/* c */(): void { console.log(1); }\n}\n',
    'export class C {\n  a = 1\n  as /* c */ ? : string;\n  satisfies // comment\n  : boolean = true;\n}\n',
  ]) assertNativeMatchesTsc(source);
});

test('static initialization blocks are dropped', () => {
  for (const source of [
    'export class C { static x: number = 1; static { C.x = 2; } y: string = ""; }\n',
    'export class C { static { } static { const s = "}"; void s; } }\n',
  ]) assertAgreesWithTsc(source, 'native');
});

test('unsupported or invalid members still agree with tsc', () => {
  for (const source of [
    // コンストラクターのオーバーロードはネイティブの対象外。
    'export class C { private constructor(a: string); private constructor(a: any) {} }\n',
    // 公開アクセサと公開メソッドの型なしは、isolatedDeclarationsの診断になる。
    'export class C { get x() { return Math.random(); } }\n',
    'export class C { set x(v) {} }\n',
    'export class C { private get x(): number { return 1; } set x(v) {} }\n',
    'export class C { constructor(public x = Math.random()) {} }\n',
    'export class C { private constructor(public x = Math.random()) {} }\n',
  ]) assertAgreesWithTsc(source, 'typescript');

  // 修飾子付きのstaticブロックと壊れた本体は、ネイティブで受理しない。
  for (const source of [
    'export class C { private static { } }\n',
    'export class C { readonly static { } }\n',
    'export class C { static { const = ; } }\n',
    'export class C { static { return; } }\n',
    'export class C { private constructor() { const = ; } }\n',
    'export class C { private get x() { const = ; } }\n',
    'export class C { private set x(v: number) { const = ; } }\n',
  ]) assert.notEqual(emitDeclaration(source, { file: 'mod.ts' }).backend, 'native', source);
});

test('contextual keywords start class members after ASI', () => {
  for (const member of ['from: string', 'from = 2', 'from(): void {}', 'as(): void {}', 'as<T>(): void {}', 'as: number', 'satisfies: string']) {
    assertNativeMatchesTsc(`export class Example { x: number = 1\n${member}\n}`);
  }
  assertNativeMatchesTsc('export class Example { x = 1\nas(): void {} }');
  // Preserve the emitter's multiline continuation behavior outside a class.
  const multiline = emitDeclaration('type Foo = number; export const x: Foo = 1\n  as Foo;', { file: 'mod.ts' });
  assert.equal(multiline.backend, 'native');
  assert.match(multiline.code ?? '', /export declare const x: Foo;/);
  assertAgreesWithTsc('export class Example { x: number = 1\nfrom\n}');
  assertAgreesWithTsc("import { a }\n  from 'mod'; export const x: typeof a = a;");
});
