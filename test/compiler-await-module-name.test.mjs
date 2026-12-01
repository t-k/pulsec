import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compile } from '../src/compiler.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { awaitWithoutOperandInModule } = require('../src/compiler-ts-lower.cjs');

// TypeScript's own answer for a module, which is the reference.
function typescriptAccepts(source) {
  const result = ts.transpileModule(source, {
    fileName: 'a.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, verbatimModuleSyntax: true },
  });
  return !(result.diagnostics ?? []).some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error);
}

// `await` is the operator wherever an expression may start in a module, so each of these lacks an
// operand. They were accepted through several routes: a relaxation of Node's rejections that Node.js
// 26.14 newly reaches, the route for sources that are plain JavaScript, and the one for `import =`.
const operatorWithoutOperand = [
  'var await; f(await, 0); export {};',
  'var await; const a = [await]; export {};',
  'var await: any; [await]; export {};',
  'var await: any; g(1, await); export {};',
  'var await: any; if (await) {} export {};',
  'var await: any; const v = a ? await : 1; export {};',
  'var eval: any; var await: any; f(await, 0); export {};',
  'export const x = await;',
  'class C { static { f(await, 0); } }\nexport {};',
  'class C { static { [await]; } }\nexport {};',
  'import { x as await } from "./m"; const a = [await];',
  'import await from "./m"; f(await, 0);',
  'import fs = require("fs"); var await: any; f(await, 0);',
  'var await: any; f(await, 0); export = 1;',
];

test('a module that uses await as a value without an operand is rejected, as TypeScript rejects it', () => {
  for (const source of operatorWithoutOperand) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    for (const input of [Buffer.from(source + '\n'), source + '\n']) {
      for (const file of ['a.ts', 'a.mts', 'a.tsx']) {
        const result = compile(input, { file });
        assert.equal(result.code, null, file + ': ' + source);
        assert.equal(result.backend, 'typescript', file + ': ' + source);
      }
    }
  }
});

// Where `await` is the operator depends on the function around it: an async function and a static
// block make it the operator, also inside a function that is not async. Each of these lacks an operand.
const operatorInScope = [
  'function f() { async function g() { h(await, 0); } }\nexport {};',
  'function f() { return async () => (await); }\nexport {};',
  'function f() { return async x => [await]; }\nexport {};',
  'function f() { return async x => x + g(await, 0); }\nexport {};',
  'function f() { return async (x = [await]) => x; }\nexport {};',
  'function f() { return async (x) => (a)(await, 0); }\nexport {};',
  'function f() { return async (x): Promise<{ a: 1 }> => g(await, 0); }\nexport {};',
  'function f() { return async <T,>(x: T) => g(await, 0); }\nexport {};',
  'function f() { return { async m() { g(await, 0); } }; }\nexport {};',
  'function f() { class C { async *m(): AsyncGenerator<number> { g(await, 0); } } }\nexport {};',
  'function f() { class C { static { g(await, 0); } } }\nexport {};',
  'function f() { class C { static { (() => { class D { static { [await]; } } }); } } }\nexport {};',
  'function f() { return async () => `${await}`; }\nexport {};',
  'function f(a = async () => (await)) {}\nexport {};',
  'function f() { [await]; } [await];\nexport {};',
  'async function f(x = await) {}\nexport {};',
  'class C { static { { [await]; } } }\nexport {};',
  'class C { static { class D extends f(await, 0) {} } }\nexport {};',
  'class C { static { (async () => (await)); } }\nexport {};',
  'class C { [await]() {} }\nexport {};',
  'const f = () => (1), g = [await];\nexport {};',
  'f(() => (await), await);\nexport {};',
  'const f: () => void = g(await, 0);\nexport {};',
  'var { a = [await] } = {};\nexport {};',
  'var { [await]: x } = {};\nexport {};',
  'const s = `${await}`;\nexport {};',
];

test('await without an operand in an async function or a static block is rejected, whatever is around it', () => {
  for (const source of operatorInScope) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    assert.equal(awaitWithoutOperandInModule(source), true, source);
    for (const input of [Buffer.from(source + '\n'), source + '\n']) {
      for (const file of ['a.ts', 'a.mts', 'a.tsx']) {
        const result = compile(input, { file });
        assert.equal(result.code, null, file + ': ' + source);
      }
    }
  }
});

// In a function that is not async `await` is a name, also inside a static block or an async function,
// and so is a binding in a pattern. TypeScript accepts these, and they are not handed to it.
const nameInFunction = [
  'class C { static { (() => ({ await })); } }\nexport {};',
  'var await = 0;\nclass C { static { (function (x = await) { return await; })(); } }\nexport {};',
  'class C { static { var { await } = {}; } }\nexport {};',
  'class C { static { function f() { g(await, 0); } } }\nexport {};',
  'class C { static { const f = (x = [await]) => x; } }\nexport {};',
  'function f() { g(await, 0); }\nexport {};',
  'function f(x = [await]) { return a ? await : 1; }\nexport {};',
  'function f() { class C { static { (() => ({ await })); } } }\nexport {};',
  'function f() { return async () => { return () => (await); }; }\nexport {};',
  'function f() { const o = { async: 1, b: [await] }; }\nexport {};',
  'function f() { return `${await}`; }\nexport {};',
  'function f() { const g = [async x => x + 1]; return (await); }\nexport {};',
  'async function f() { function g() { h(await, 0); } }\nexport {};',
  'async function f() { return () => { g(await, 0); }; }\nexport {};',
  'const f = (x = await) => { g(await, 0); };\nexport {};',
  'const f = () => (await);\nexport {};',
  'const f = x => [await];\nexport {};',
  'export default function (a = [await]) { }',
  'var [a, { b: [await] }] = [];\nexport {};',
  'for (const { await } of x) {}\nexport {};',
];

test('await in a function that is not async is a name, and is not handed to TypeScript', () => {
  for (const source of nameInFunction) {
    assert.equal(typescriptAccepts(source), true, 'TypeScript must accept: ' + source);
    assert.equal(awaitWithoutOperandInModule(source), false, source);
    for (const file of ['a.ts', 'a.mts']) {
      const result = compile(source + '\n', { file });
      assert.notEqual(result.code, null, file + ': ' + source);
    }
  }
});

// Whatever this compiler does with await in a module, the answer is TypeScript's.
test('a module with await in other places is accepted or rejected as TypeScript does', () => {
  for (const source of [
    'var await: any; typeof await; export {};',
    'var await: any; const o = { ...await }; export {};',
    'var await: any; export { await };',
    'const o = { await: 1 }; export { o };',
    'function f() { await; } export {};',
    'function g(await: any) { return await } export { g };',
    'export const value = (await: number) => await;',
    'export async function f() { return await g(); }',
    'export const v = await fetch("x");',
    'await: for (;;) break await; export {};',
    'export const o = { a: x.await, b: y?.await };',
    'class C { m() { g(await, 0); } }\nexport {};',
    'class C { x = [await]; }\nexport {};',
    'async function f() { class C { x = [await]; } }\nexport {};',
    'const f = () => g(await, 0);\nexport {};',
    'function f<T>(a: T) { g(await, 0); }\nexport {};',
    'function f() { return c ? async (x) : y => (await); }\nexport {};',
    'namespace N { g(await, 0); }\nexport {};',
    'const o = { await };\nexport {};',
    'class C { static { ({ await }); } }\nexport {};',
    'var a = 1, { await } = {};\nexport {};',
  ]) {
    const result = compile(source + '\n', { file: 'a.ts' });
    assert.equal(result.code !== null, typescriptAccepts(source), source);
  }
});

test('await as the name of an import or export specifier is compiled as TypeScript compiles it', () => {
  for (const source of [
    'import * as await from "./m";\nexport { await as x };',
    'import await, { y } from "./m";\nexport { await as z, y };',
    'import { a as await } from "./m";\nexport { await };',
  ]) {
    assert.equal(typescriptAccepts(source), true, 'TypeScript must accept: ' + source);
    const result = compile(Buffer.from(source + '\n'), { file: 'a.ts' });
    assert.notEqual(result.code, null, source);
    assert.match(result.code, /\bawait\b/, source);
  }
});

test('a script may name a binding await', () => {
  for (const source of ['var await; f(await, 0);', 'var await = 1; const a = [await];']) {
    const result = compile(Buffer.from(source + '\n'), { file: 'a.ts' });
    assert.notEqual(result.code, null, source);
  }
});
