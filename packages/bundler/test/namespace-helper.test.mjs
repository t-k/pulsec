import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { bundle } from '../src/index.mjs';

test('ESM namespace output keeps live bindings without the external CommonJS adapter', async () => {
  const { chunks: [chunk] } = bundle({
    entry: 'entry.mjs',
    files: {
      'entry.mjs': "export * as state from './state.mjs';",
      'state.mjs': 'export let value = 1; export function increment() { value++; }',
    },
  });
  assert.doesNotMatch(chunk.code, /\.getBuiltinModule\(/);
  const { state } = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
  assert.equal(Object.getPrototypeOf(state), null);
  assert.deepEqual(Object.keys(state), ['increment', 'value']);
  state.increment();
  assert.equal(Object.getOwnPropertyDescriptor(state, 'value').value, 2);
});

test('CommonJS output still adapts external namespace re-exports', () => {
  const { chunks: [chunk] } = bundle({
    entry: 'entry.mjs',
    files: { 'entry.mjs': "export * as path from 'node:path';" },
    format: 'cjs',
    external: ['node:path'],
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', chunk.code)(module, module.exports, createRequire(import.meta.url));
  assert.equal(module.exports.path.join('a', 'b'), createRequire(import.meta.url)('node:path').join('a', 'b'));
});
