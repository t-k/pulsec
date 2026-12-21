import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { compile } from '../dist/compiler.mjs';

test('plain star re-exports preserve source and are valid ECMAScript modules', async () => {
  const first = "export * from 'data:text/javascript,export const first = 1';";
  const second = 'export * from "data:text/javascript,export const second = 2";';
  for (const code of [first, first + second, first + '\r\n' + second + '\n']) {
    for (const source of [code, Buffer.from(code), new Uint8Array(Buffer.from(code))]) {
      const result = compile(source, { file: 'barrel.ts' });
      assert.equal(result.code, code);
      assert.deepEqual(result.diagnostics, []);
      const exports = await import('data:text/javascript;base64,' + Buffer.from(result.code).toString('base64'));
      assert.equal(exports.first, 1);
      assert.equal(exports.second, code.includes(second) ? 2 : undefined);
    }
  }
});

test('star re-export fast path declines incomplete and mixed declarations', () => {
  for (const source of [
    'export * from "incomplete',
    "export * from './dep.js'; export * from ",
    "export * from './dep.js'; const value: = 1;",
  ]) {
    const result = compile(Buffer.from(source), { file: 'barrel.ts' });
    assert.equal(result.code, null);
    assert.ok(result.diagnostics.length > 0);
  }
  const mixed = compile(Buffer.from("export * from './dep.js';\nexport const value: number = 1;"), { file: 'barrel.ts' });
  assert.match(mixed.code, /export const value\s*=\s*1;/);
});

test('default compilation preserves line-comment boundaries in the fast-strip size range', () => {
  const declaration = 'export const value: number = 42;';
  for (const end of ['\n', '\r', '\r\n']) {
    for (const length of [15, 16, 17, 63]) {
      const header = ('//' + 'x'.repeat(length) + end).repeat(550);
      const source = Buffer.from(header + declaration);
      const result = compile(source, { file: 'comments.ts' });
      assert.equal(result.code.slice(0, header.length), header);
      assert.match(result.code.slice(header.length), /^export const value\s*=\s*42;$/);
      assert.doesNotThrow(() => new vm.Script(result.code.replace('export const', 'const')));
    }
  }
});

test('fast-strip preserves literal replacement characters and declines isolated surrogates', () => {
  const file = 'unicode.ts';
  const program = value => '/* ' + 'x'.repeat(8192) + ' */\nexport const value: string = "' + value + '";';
  const replacement = program('\uFFFD');
  const result = compile(replacement, { file, details: true });
  assert.equal(result.details.engine, 'native-fast-strip');
  assert.equal(result.code, compile(Buffer.from(replacement), { file }).code);
  for (const value of ['\uD800', '\uDC00']) {
    const withSurrogate = compile(program(value), { file, details: true });
    assert.notEqual(withSurrogate.details.engine, 'native-fast-strip');
  }
});
