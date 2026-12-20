import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bundleDeclarations, bundleDeclarationsSync } from '../dist/dts.mjs';
import { typecheckSingleDts } from './typecheck-single-dts.mjs';

const cases = readFileSync(new URL('./compiler-dts-review.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const options = text => ({
  entry: 'index.d.ts',
  files: { 'index.d.ts': text, 'dep.d.ts': 'export type X = 1;' },
});

test('standalone import types preserve the dependency across trivia, attributes and local exports', async () => {
  const files = {};
  const consumer = [];
  const failures = [];
  for (const [i, row] of cases.entries()) {
    const [prefix, trivia, mode, api] = row.split('\t');
    const start = { none: '', semi: 'export {};\n', asi: 'export {}\n' }[prefix];
    const attrs = mode === 'none' ? '' : `, { with: { "resolution-mode": "${mode}" } }`;
    const query = {
      plain: `import("./dep.js"${attrs}).X`,
      block: `import( /* v */ "./dep.js"${attrs}).X`,
      line: `import(// specifier\n"./dep.js"${attrs} // close\n).X`,
      spaced: `import /* open */ (".\\x2fdep.js"${attrs}) /* next */ . /* member */ \\u0058`,
    }[trivia];
    const bundle = api === 'sync' ? bundleDeclarationsSync : bundleDeclarations;
    const result = await bundle(options(`${start}export type A = ${query};`));
    if (result.diagnostics.length || !/export type A = X;/.test(result.code)) {
      failures.push({ row, code: result.code, diagnostics: result.diagnostics });
      continue;
    }
    assert.deepEqual(result.files, ['dep.d.ts', 'index.d.ts'], row);
    files[`entry${i}.d.ts`] = result.code;
    consumer.push(`import type { A as T${i} } from "./entry${i}"; declare const x${i}: T${i}; const y${i}: 1 = x${i}; const z${i}: T${i} = 1;`);
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(typecheckSingleDts('export {};', { ...files, 'use.ts': consumer.join('\n') }).map(d => d.code), []);
});

test('local export boundary respects multiline from clauses and ignores literal text', () => {
  const result = bundleDeclarationsSync(options([
    'export type { X } /* comment */',
    'from "./dep.js"',
    'export type Label = \'import( /* v */ "./missing").X\';',
    'export type External = import( /* v */ "some-package").X;',
  ].join('\n')));
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.code, /export type X = 1;/);
  assert.match(result.code, /"\.\/missing"/);
  assert.match(result.code, /"some-package"/);
});

test('a local module type without a representable binding must not escape the bundle', () => {
  for (const suffix of ['', '[Key]']) {
    const input = options(`type Key = "X"; export type Whole = typeof import( /* v */ "./dep.js")${suffix};`);
    input.files['dep.d.ts'] = 'export declare const X: 1;';
    const result = bundleDeclarationsSync(input);
    assert.equal(result.code, null);
    assert.equal(result.diagnostics[0].code, 'UNSUPPORTED_IMPORT_TYPE');
  }
});
