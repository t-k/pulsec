import assert from 'node:assert/strict';
import test from 'node:test';
import pulsec from '../src/index.mjs';

test('@pulsec/vite configures enforce: pre and excludes TS/TSX/JSX from esbuild by default', () => {
  const plugin = pulsec();
  assert.equal(plugin.name, 'pulsec:vite');
  assert.equal(plugin.enforce, 'pre');
  const cfg = plugin.config();
  assert.ok(cfg && cfg.esbuild && cfg.esbuild.exclude instanceof RegExp);
  assert.equal(cfg.esbuild.exclude.test('/app/src/a.ts'), true);
  assert.equal(cfg.esbuild.exclude.test('/app/src/a.js'), false);

  const fullDisable = pulsec({ disableEsbuild: true });
  assert.deepEqual(fullDisable.config(), { esbuild: false });

  const keepEsbuild = pulsec({ disableEsbuild: false });
  assert.equal(keepEsbuild.config(), undefined);
});

test('@pulsec/vite transforms TS/TSX/JSX, skips asset queries, plain JS, and node_modules', () => {
  const plugin = pulsec();
  plugin.configResolved({ command: 'serve' });

  const tsOut = plugin.transform('export const add = (a: number, b: number): number => a + b;\n', '/app/src/math.ts');
  assert.ok(tsOut);
  assert.match(tsOut.code, /export const add/);
  assert.doesNotMatch(tsOut.code, /: number/);
  assert.ok(tsOut.map && typeof tsOut.map === 'object');

  const tsxOut = plugin.transform('export const App = ({ name }: { name: string }) => <div>{name}</div>;\n', '/app/src/App.tsx');
  assert.ok(tsxOut);
  assert.match(tsxOut.code, /jsx/);

  assert.equal(plugin.transform('const x = 1;', '/app/src/plain.js'), null);
  assert.equal(plugin.transform('export const x: number = 1;', '/app/src/file.ts?raw'), null);
  assert.equal(plugin.transform('export const x: number = 1;', '/app/src/file.ts?url'), null);
  assert.equal(plugin.transform('export const x: number = 1;', '/app/node_modules/pkg/index.ts'), null);
  assert.equal(plugin.transform('export type T = number;', '/app/src/types.d.ts'), null);
});

test('@pulsec/vite caches identical transforms and adapts sourcemap to build config', () => {
  const plugin = pulsec();
  plugin.configResolved({ command: 'build', build: { sourcemap: false } });

  const src = 'export const n: number = 42;\n';
  const r1 = plugin.transform(src, '/app/src/a.ts');
  assert.deepEqual(r1.map, { mappings: '' });
  assert.equal(plugin.__pulsecStats.misses, 1);
  assert.equal(plugin.__pulsecStats.hits, 0);

  const r2 = plugin.transform(src, '/app/src/a.ts');
  assert.equal(r2.code, r1.code);
  assert.equal(plugin.__pulsecStats.hits, 1);

  // Mutating returned object must not corrupt cached entry.
  r2.code = 'MUTATED';
  const r3 = plugin.transform(src, '/app/src/a.ts');
  assert.equal(r3.code, r1.code);

  // Stateful /g RegExp include filter must match consistently across calls.
  const gPlugin = pulsec({ include: /\.ts$/g });
  assert.ok(gPlugin.transform(src, '/app/src/a.ts'));
  assert.ok(gPlugin.transform(src, '/app/src/a.ts'));
});

test('@pulsec/vite reports compile diagnostics via this.error with line/column location', () => {
  const plugin = pulsec();
  let captured = null;
  const ctx = {
    error(err) {
      captured = err;
    },
  };
  const out = plugin.transform.call(ctx, 'export const = ;\n', '/app/src/broken.ts');
  assert.equal(out, null);
  assert.ok(captured);
  assert.equal(captured.id, '/app/src/broken.ts');
  assert.ok(captured.loc && captured.loc.line >= 1);
});
