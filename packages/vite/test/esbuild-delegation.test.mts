// A file of its own, because a process loads `vite` once and this test replaces it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { project } from './vite-project.mts';

const require = createRequire(import.meta.url);

test('Vite 5-7: esbuild gets the chosen tsconfig, and never silently loses decorator metadata', async () => {
  // A stub, because the repository installs Vite 8 only.
  const { createBuiltinDelegate } = require('../dist/delegate.cjs');
  const { createPulsecTransform } = require('../dist/transform.cjs');
  const { registerHooks } = require('node:module');
  const root = project('esbuild', {
    'tsconfig.json': { files: [], references: [{ path: './tsconfig.app.json' }] },
    'tsconfig.app.json': { compilerOptions: { target: 'ES2020', jsxImportSource: 'preact' } },
    'vite-stub.mjs': 'export const transformWithEsbuild = async (...args) => { globalThis.__pulsecEsbuildCalls.push(args); return { code: "ok", map: { version: 3, mappings: "" } }; };',
  });
  const calls = [];
  globalThis.__pulsecEsbuildCalls = calls;
  const hooks = registerHooks({
    resolve: (specifier, context, next) => (specifier === 'vite'
      ? { url: pathToFileURL(path.join(root, 'vite-stub.mjs')).href, format: 'module', shortCircuit: true }
      : next(specifier, context)),
  });
  try {
    const delegate = createBuiltinDelegate({}, () => assert.fail('no JSX to lower'), true);
    delegate.setResolvedConfig({ esbuild: { jsxDev: true, target: 'node18', exclude: /\.ts$/, include: /x/ } });
    const engine = createPulsecTransform({});
    const id = path.join(root, 'a.ts');
    assert.equal((await delegate.transform(engine, 'export class A { x = 1; }', id, undefined, true)).code, 'ok');
    const [code, filename, options] = calls[0];
    assert.equal(code, 'export class A { x = 1; }');
    assert.equal(filename, id);
    assert.equal(options.loader, 'ts');
    assert.equal(options.target, 'node18');
    assert.equal(options.jsxDev, true);
    assert.equal('exclude' in options || 'include' in options, false);
    // Only a string keeps Vite from looking the tsconfig up again.
    assert.deepEqual(JSON.parse(options.tsconfigRaw), {
      compilerOptions: { target: 'ES2020', jsxImportSource: 'preact', useDefineForClassFields: false },
    });

    const error = new Error('TYPESCRIPT_REQUIRED');
    const withMetadata = { ...engine, resolve: () => ({
      kind: 'delegate', reason: 'typescript', id, cleanId: id, virtualId: id, error, sem: { emitDecoratorMetadata: true },
    }) };
    await assert.rejects(delegate.transform(withMetadata, '', id, undefined, true), error);
  } finally {
    hooks.deregister();
    delete globalThis.__pulsecEsbuildCalls;
  }
});
