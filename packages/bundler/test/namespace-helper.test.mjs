import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { bundle } from '../dist/index.mjs';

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

test('an unused namespace does not emit runtime code for a removed function', async () => {
  const { chunks: [chunk] } = bundle({
    entry: 'entry.mjs',
    files: {
      'entry.mjs': "import * as dep from './dep.mjs'; function unused() { return dep; } export const value = 42;",
      'dep.mjs': 'export const value = 41;',
    },
    treeshake: true,
  });
  assert.doesNotMatch(chunk.code, /__get_ns_m|new Proxy/);
  const module = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
  assert.equal(module.value, 42);
});

test('namespace property reads can be shortened while calls keep the receiver', async () => {
  const { chunks: [chunk] } = bundle({
    entry: 'entry.mjs',
    files: {
      'entry.mjs': [
        "import * as dep from './dep.mjs';",
        'export const read = () => dep.count;',
        'export const receiver = () => (dep.receiver)();',
        'export const update = () => dep.count++;',
        'export const increment = dep.increment;',
      ].join('\n'),
      'dep.mjs': 'export let count = 1; export const increment = () => count++; export function receiver() { return this; }',
    },
  });
  assert.match(chunk.code, /const read = \(\) => count;/);
  const module = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
  assert.equal(module.read(), 1);
  module.increment();
  assert.equal(module.read(), 2);
  assert.equal(module.receiver().count, 2);
  assert.throws(module.update, TypeError);
});

test('namespace reads resolve through the re-export rather than the intermediary module', async () => {
  const { chunks: [chunk] } = bundle({
    entry: 'entry.mjs',
    files: {
      'entry.mjs': [
        "import { ns } from './barrel.mjs';",
        "import * as barrel from './barrel.mjs';",
        'export const keys = Object.keys(ns);',
        'export const barrelKeys = Object.keys(barrel);',
        'export const result = ns.value;',
      ].join('\n'),
      'barrel.mjs': "export * as ns from './dep.mjs'; export const value = 'barrel';",
      'dep.mjs': "export const value = 'origin';",
    },
  });
  const module = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
  assert.deepEqual(module.keys, ['value']);
  assert.deepEqual(module.barrelKeys, ['ns', 'value']);
  assert.equal(module.result, 'origin');
});
