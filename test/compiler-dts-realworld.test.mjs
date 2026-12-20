import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { emitDeclaration } from '../dist/compiler.mjs';

function stmtShapes(code) {
  const sf = ts.createSourceFile('out.d.ts', code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  assert.equal(sf.parseDiagnostics?.length ?? 0, 0, code);
  const walk = node => {
    const out = [ts.SyntaxKind[node.kind]];
    if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) out.push(node.text);
    node.forEachChild(child => { out.push(walk(child)); });
    return out;
  };
  const shapes = [];
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause &&
        ts.isNamedExports(st.exportClause) && st.exportClause.elements.length === 0) continue;
    shapes.push(JSON.stringify(walk(st)));
  }
  return shapes.sort();
}

test('emitDeclaration PICT real-world matrix (40 combinations) matches ts.transpileDeclaration', () => {
  const rows = readFileSync(new URL('../verification/pict/compiler-dts-realworld.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  assert.equal(rows.length, 40);

  for (const row of rows) {
    const [semiStyle, localDecls, exportForm, bodyTrivia] = row.split('\t');
    const semi = semiStyle === 'ExplicitSemi' ? ';' : '';
    const lines = [];

    if (bodyTrivia === 'JSDocComment') {
      lines.push('/** @internal module doc */');
    }
    lines.push(`import type { Dep, Unused } from "@vue/shared"${semi}`);

    if (localDecls === 'UnreferencedLocal') {
      lines.push(`const hiddenVal = 123${semi}`);
      lines.push(`type UnusedLocal = string${semi}`);
    } else if (localDecls === 'ReferencedLocalType') {
      lines.push(`type LocalAlias = Dep | string${semi}`);
    } else if (localDecls === 'TransitiveLocalType') {
      lines.push(`type LeafType = Dep${semi}`);
      lines.push(`interface LocalAlias { leaf: LeafType }`);
    } else if (localDecls === 'ReferencedLocalValue') {
      lines.push(`const hiddenVal = 42${semi}`);
      lines.push(`export const refHidden: typeof hiddenVal = 42${semi}`);
    }

    const typeRef = (localDecls === 'ReferencedLocalType' || localDecls === 'TransitiveLocalType') ? 'LocalAlias' : 'Dep';
    const bodyExpr = bodyTrivia === 'TemplateInterpolation'
      ? '`${String(x)}/ok`'
      : bodyTrivia === 'RegexOrDiv'
        ? '/[a-z]+/g.test("a") ? 1 / 2 : 0'
        : 'x';

    if (exportForm === 'TypedVar') {
      if (semiStyle === 'AsiMultiline') {
        lines.push(`export const item:\n  | ${typeRef}\n  | null = null`);
      } else {
        lines.push(`export const item: ${typeRef} | null = null${semi}`);
      }
    } else if (exportForm === 'ArrowVar') {
      lines.push(`export const run = (x: ${typeRef}): ${typeRef} => {\n  const _t = ${bodyExpr}${semi}\n  return x${semi}\n}${semi}`);
    } else if (exportForm === 'AsExprVar') {
      lines.push(`export const castVal = (null as unknown) as ${typeRef}${semi}`);
    } else if (exportForm === 'LiteralConst') {
      lines.push(`export const flag = true${semi}`);
      lines.push(`export const anchor: ${typeRef} | null = null${semi}`);
    } else if (exportForm === 'LiteralLet') {
      lines.push(`export let count = 0${semi}`);
      lines.push(`export const anchor: ${typeRef} | null = null${semi}`);
    } else if (exportForm === 'FnOverload') {
      lines.push(`export function over(x: string): string${semi}`);
      lines.push(`export function over(x: ${typeRef}): ${typeRef}${semi}`);
      lines.push(`export function over(x: any) {\n  const _t = ${bodyExpr}${semi}\n  return x${semi}\n}`);
    } else if (exportForm === 'ClassDecl') {
      lines.push(`export class Box<T = ${typeRef}> {`);
      lines.push(`  readonly tag = "box"${semi}`);
      lines.push(`  private _v = 1${semi}`);
      lines.push(`  get value(): T {\n    const x: any = 0${semi}\n    const _t = ${bodyExpr}${semi}\n    return x${semi}\n  }`);
      lines.push(`  set value(v) {}`);
      lines.push(`}`);
    } else if (exportForm === 'ReExport') {
      lines.push(`export { something } from "./other"${semi}`);
      lines.push(`export const anchor: ${typeRef} | null = null${semi}`);
    }

    const src = lines.join('\n') + '\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, {
      fileName: 'mod.ts',
      reportDiagnostics: true,
      compilerOptions: { isolatedDeclarations: true, declaration: true },
    });
    assert.equal(ref.diagnostics.length, 0, `TS diag on ${row}:\n${src}`);
    assert.equal(r.diagnostics.length, 0, `pulsec diag on ${row}:\n${src}`);
    if (localDecls === 'ReferencedLocalValue') {
      assert.equal(r.backend, 'typescript', `ReferencedLocalValue must fall back: ${row}`);
    } else {
      assert.equal(r.backend, 'native', `Expected native on ${row}:\n${src}`);
    }
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `AST mismatch on ${row}\nOURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
});

test('Codex review regressions: arrow returning fn type, sub-expr as, async/ASI return inference, conditional comment, private export{}', () => {
  // 1. Arrow returning a function type must not truncate at the inner `=>`.
  for (const src of [
    'export const f = (): () => number => () => 1;\n',
    'export const g = (): () => () => string => () => () => "ok";\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(ref.diagnostics.length, 0);
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }

  // 2. Arrow returning `as T` is valid under isolatedDeclarations (`export declare const f: () => number;`),
  //    while a ternary sub-expression `as` must not be promoted to the whole variable type.
  {
    const src = 'export const f = () => 1 as number;\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(ref.diagnostics.length, 0);
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  {
    const src = 'export const x = true ? "str" : 1 as number;\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'typescript', src);
    assert.equal(r.diagnostics.length > 0, ref.diagnostics.length > 0, src);
  }

  // 3. `async` arrow/method without return type and `return\n1;` ASI must report TS diagnostics.
  for (const src of [
    'export const f = async () => 1;\n',
    'export class C { async m() { return 1; } }\n',
    'export function f() { return\n1; }\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.backend, 'typescript', src);
    assert.ok(r.diagnostics.length > 0, src);
  }

  // 4. Conditional type with block comment or newline before true-branch must retain referenced local type & import,
  //    while ASI-separated interface properties sharing a local function name must still be treated as property keys.
  for (const src of [
    'type T = string;\nexport type F<X> = X extends string ? /* test */ T : number;\n',
    'type T = string;\nexport type F<X> = X extends string ?\n  /* test */\n  T : number;\n',
    'import type { T } from "./dep";\nexport type F<X> = X extends string ? /* test */ T : number;\n',
    'function emit(x: any) { return x; }\nexport interface Hook {\n  enabled?: boolean\n  emit: () => void\n}\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'native', src);
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }

  // 5. Retained local declarations must emit trailing `export {};` so local types stay private.
  const privSrc = 'type X = number;\nexport const n: X = 1;\n';
  const priv = emitDeclaration(privSrc, { file: 'mod.ts' });
  assert.equal(priv.backend, 'native');
  assert.match(priv.code, /export \{\};\s*$/);
});

test('Correctness-reviewer regressions (DTS-1..DTS-8): regex, ASI, single-return, params, as-op, overload-obj, validators, static/tparam', () => {
  // DTS-1: division after member keyword `o.return / 2` must not swallow subsequent exports
  {
    const src = 'export function f(o: { return: number }): void { const x = o.return / 2; }\nexport function g(p) { return p / 2; }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.ok(r.diagnostics.length > 0, 'DTS-1 must report diagnostics for unannotated g(p)');
  }

  // DTS-2: `< ... >=`, trailing `++`, and `.type` must not swallow ASI-separated declarations
  for (const src of [
    'export const a: boolean = x < y\nexport function bad(p) { return p }\nexport const b: boolean = z >= 1;\n',
    'export class C { private x: number = a++\nbad(p) { return p }\nc: number = 1; }\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.ok(r.diagnostics.length > 0, `DTS-2 must report diagnostics:\n${src}`);
  }
  {
    const src = 'export type T = Bar.type\nexport const y: number = 1;\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText));
  }

  // DTS-3: nested returns in control flow / object methods must not be inferred as direct return
  for (const src of [
    'export function f(b: boolean) { if (b) { return "ok"; } }\n',
    'export function g() { const o = { m() { return "x"; } }; }\n',
    'export function h(b: boolean) { if (b) return "ok"; }\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'typescript', `DTS-3 must fall back:\n${src}`);
    assert.equal(r.diagnostics.length > 0, ref.diagnostics.length > 0, src);
  }

  // DTS-4: param line comment, destructuring default, illegal param grammar, optional param prop `() => undefined`
  for (const src of [
    'export function f(a: number // note\n): void {}\n',
    'export function f({ a = 1 }: { a?: number }): void {}\n',
    'export class C { constructor(public x?: () => undefined) {} }\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, 0, src);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  for (const src of [
    'export function f(...r?: number[]): void {}\n',
    'export function f(a?: number = 1): void {}\n',
    'export function f(...a: number[], b: string): void {}\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'typescript', `DTS-4 illegal param grammar must fall back:\n${src}`);
    assert.equal(r.diagnostics.length, ref.diagnostics.length, src);
  }

  // DTS-5: operators after `as Type` must not be absorbed into the type
  for (const src of [
    'export const x = a as number || 0;\n',
    'export const x = 1 as any + 2;\n',
    'export const x = 1 as string satisfies string;\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.backend, 'typescript', `DTS-5 must fall back:\n${src}`);
    assert.ok(r.diagnostics.length > 0, src);
  }

  // DTS-6: overload return type containing `{ ... }` must not be misparsed as function body
  {
    const src = 'export function f(a: number): number | { x: number };\nexport function f(a: any): any { return a; }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }

  // DTS-7: ASI unannotated interface member, unannotated object type on const, invalid extends expression
  for (const src of [
    'export interface I {\n  bad\n  good: number\n}\n',
    'export const x: { a; } = { a: 1 };\n',
    'export class C extends A || B {}\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.ok(r.diagnostics.length > 0, `DTS-7 must report diagnostics:\n${src}`);
  }

  // DTS-8: static/instance getter-setter mismatch & `=>` inside method type parameters
  {
    const src = 'export class C { static get x(): number { return 1; } set x(v) {} }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.ok(r.diagnostics.length > 0, 'DTS-8 static/instance getter-setter mismatch must report TS9009');
  }
  {
    const src = 'import type { T } from "./dep";\nexport interface I { m<U extends () => void, T>(u: U, t: T): void; }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
});

test('Real-world DTS regressions: banners, URL strings, private/# fields, namespaces, generators, destructured defaults', () => {
  for (const src of [
    '//// banner comment\nexport const url = "http://localhost" as const;\n',
    'export class C { private readonly a: number = 1; private b?: string; c!: boolean; #secret = 42; readonly f = (x: number): string => String(x); }\n',
    'export const gen = function* (x: number): Generator<number> { yield x; };\n',
    'export function fn({ a = 1 }: { a?: number }): number { return a; }\n',
    'import "./side-effect";\nexport const v: number = 1;\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(ref.diagnostics.length, 0, src);
    assert.equal(r.backend, 'native', src);
    assert.equal(r.diagnostics.length, 0, src);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  {
    const src = 'export namespace NS { export type A = number; export interface B { x: A; } }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    const sf = ts.createSourceFile('mod.d.ts', r.code, ts.ScriptTarget.Latest, true);
    assert.equal(sf.parseDiagnostics.length, 0, r.code);
  }
  // Sol R1 DTS regressions: nested destructuring default, sparse `as const` array, invalid trailing tokens on side-effect import
  for (const src of [
    'export function f({ a: { b = 1 } }: { a: { b?: number } }): number { return b; }\n',
    'export const x = [, 1] as const;\n',
  ]) {
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, ref.diagnostics.length, src);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  {
    const src = 'import "./setup" unexpected;\nexport const v: number = 1;\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.backend, 'typescript');
    assert.ok(r.diagnostics.length > 0, 'invalid side-effect import tail must report diagnostic');
  }
  // Sol R2 DTS regressions: generic type args in destructuring default, non-exported namespace members stay private
  {
    const src = 'export function f({ a = new Map<string, number>() }: { a?: Map<string, number> }): Map<string, number> { return a; }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  {
    const src = 'export namespace NS { type A = number; export interface B { x: A; } }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    assert.match(r.code, /export \{\};/);
    // Verify with TypeScript type-checker that NS.B is accessible while NS.A is private (TS2694)
    const files = new Map([
      ['/mod.d.ts', r.code],
      ['/use-ok.ts', 'import { NS } from "./mod"; export const ok: NS.B = { x: 1 };\n'],
      ['/use-bad.ts', 'import { NS } from "./mod"; export type Bad = NS.A;\n'],
    ]);
    const host = ts.createCompilerHost({ strict: true, noEmit: true, moduleResolution: ts.ModuleResolutionKind.Bundler });
    const origGetSourceFile = host.getSourceFile.bind(host);
    const origFileExists = host.fileExists.bind(host);
    const origReadFile = host.readFile.bind(host);
    host.fileExists = (f) => files.has(f) || origFileExists(f);
    host.readFile = (f) => files.get(f) ?? origReadFile(f);
    host.getSourceFile = (f, lang) => files.has(f) ? ts.createSourceFile(f, files.get(f), lang, true) : origGetSourceFile(f, lang);
    const progOk = ts.createProgram(['/use-ok.ts'], { strict: true, noEmit: true, moduleResolution: ts.ModuleResolutionKind.Bundler }, host);
    assert.equal(progOk.getSemanticDiagnostics(progOk.getSourceFile('/use-ok.ts')).length, 0, r.code);
    const progBad = ts.createProgram(['/use-bad.ts'], { strict: true, noEmit: true, moduleResolution: ts.ModuleResolutionKind.Bundler }, host);
    const badDiags = progBad.getSemanticDiagnostics(progBad.getSourceFile('/use-bad.ts'));
    assert.ok(badDiags.some((d) => d.code === 2694), `expected TS2694 for private NS.A, got: ${badDiags.map((d) => d.code).join(',')}\n${r.code}`);
  }
  // Sol R3 #4: comments containing `=` or `,` inside destructuring params must not corrupt .d.ts
  {
    const src = 'export function f({ a /* = comment, x */ = 1, b = 2 }: { a?: number; b?: number }): number { return a + b; }\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.diagnostics.length, 0);
    const sf = ts.createSourceFile('mod.d.ts', r.code, ts.ScriptTarget.Latest, true);
    assert.equal(sf.parseDiagnostics.length, 0, r.code);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
  // Sol R4 Should Fix: type argument `B<T>` on RHS must not be confused with type parameter declaration `<T>`
  {
    const src = 'import type { T } from "./dep";\nexport type B<T> = T;\nexport type A = B<T>;\n';
    const r = emitDeclaration(src, { file: 'mod.ts' });
    const ref = ts.transpileDeclaration(src, { fileName: 'mod.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });
    assert.equal(r.backend, 'native');
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(stmtShapes(r.code), stmtShapes(ref.outputText), `OURS:\n${r.code}\nTS:\n${ref.outputText}`);
  }
});
