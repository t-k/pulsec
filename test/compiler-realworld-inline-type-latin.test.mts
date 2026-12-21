import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { compile } from '../dist/compiler.mjs';

const run = (source: string) => compile(source, { file: 'input.ts', details: true, fallback: 'auto' });

test('named imports and exports whose specifiers are all types keep the module request', () => {
  for (const [source, kept] of [
    ["import {type A, type B} from './q.js';\nexport const x = 1;\n", /^import \{\s*\} from '\.\/q\.js';/],
    ["export {type A, type B} from './q.js';\nexport const x = 1;\n", /^export \{\s*\} from '\.\/q\.js';/],
    ["import D, {type A} from './q.js';\nexport const x = D;\n", /^import D, \{\s*\} from '\.\/q\.js';/],
  ] as const) {
    const result = run(source);
    assert.equal(result.backend, 'pulse', source);
    assert.match(result.code!, kept);
    assert.equal(result.code!.split('\n')[1], source.split('\n')[1]);
  }
});

test('a value named type is not erased', () => {
  const result = run("import {type, type as as} from './q.js';\nexport const x: number = type + as;\n");
  assert.match(result.code!, /import \{type, type as as\} from/);
});

test('Latin names outside ASCII are compiled natively beside generic type arguments', () => {
  // Like the real file: past the 1024 bytes from which the fast path takes a file, with escapes in strings.
  const source = '// ' + '-'.repeat(1100) + '\n' +
    "const M = new Map<string, string>(\n  Object.entries({ Æ: 'Ae', ß: 'ss', ſ: 's', Ðx: 'D', aʒ: 'z' }),\n);\n" +
    "export const mark: string = '\\u0300';\nexport default M;\n";
  const result = run(source);
  assert.equal(result.backend, 'pulse');
  const script = result.code!.replace('export const mark', 'const mark').replace('export default M;', 'JSON.stringify([...M]);');
  assert.equal(vm.runInNewContext(script), JSON.stringify([['Æ', 'Ae'], ['ß', 'ss'], ['ſ', 's'], ['Ðx', 'D'], ['aʒ', 'z']]));
});

test('text that is no name is not taken natively', () => {
  const pad = '// ' + '-'.repeat(1100) + '\n';
  for (const source of [
    'export const a = { ×: 1 };\n',
    'export const a = { ÷: 1 };\n',
    'export const a× = 1;\n',
    'export const a = 3Æ;\n',
    'export const a = 1nÆ;\n',
    'export const a = /x/Æ;\n',
  ]) {
    for (const input of [source, pad + source]) {
      const result = run(input);
      assert.notEqual(result.backend, 'pulse', input);
    }
  }
});
