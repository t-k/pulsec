import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compile } from '../src/compiler.mjs';

const ts = createRequire(import.meta.url)('typescript');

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
// operand. Node.js 26.14 rejects them with the message of a relaxation that then let them through.
const operatorWithoutOperand = [
  'var await; f(await, 0); export {};',
  'var await; const a = [await]; export {};',
  'var await: any; [await]; export {};',
  'var await: any; typeof await; export {};',
  'var await: any; g(1, await); export {};',
  'var await: any; if (await) {} export {};',
  'var await: any; const o = { ...await }; export {};',
  'var await: any; const v = a ? await : 1; export {};',
  // With another relaxation in front of the one for `await`.
  'var eval: any; var await: any; f(await, 0); export {};',
];

test('a module that uses await as a value without an operand is rejected, as TypeScript rejects it', {
  // Before Node.js 26.14, Node's erasure accepts some of these and the relaxations decide the rest
  // differently; those releases are covered by the conformance tables.
  skip: (() => {
    try {
      createRequire(import.meta.url)('node:module').stripTypeScriptTypes('var await; f(await, 0); export {};');
      return 'this Node.js erases the source without complaint';
    } catch {
      return false;
    }
  })(),
}, () => {
  for (const source of operatorWithoutOperand) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    const result = compile(Buffer.from(source + '\n'), { file: 'a.ts' });
    assert.equal(result.code, null, source);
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

// Found while the relaxation was examined, on every supported Node.js: TypeScript rejects these and
// this compiler accepts them through routes that the relaxation is no part of.
test('await without an operand is rejected on the other routes too', { todo: true }, () => {
  for (const source of [
    'export const x = await;',
    'class C { static { f(await, 0); } }\nexport {};',
    'import { x as await } from "./m"; const a = [await];',
    'import fs = require("fs"); var await: any; f(await, 0);',
  ]) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    assert.equal(compile(Buffer.from(source + '\n'), { file: 'a.ts' }).code, null, source);
  }
});
