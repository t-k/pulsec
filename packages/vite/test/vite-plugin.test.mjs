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

test('Astra review regressions: exclude preserves Vite esbuild, include skips CSS, custom jsxImportSource delegates TSX, map.sources isolation', () => {
  // 1. exclude/include must not disable esbuild for skipped TS files.
  const exPlugin = pulsec({ exclude: /legacy/ });
  assert.equal(exPlugin.config(), undefined);

  // 2. include filter must still check supported extensions (e.g. skip .css).
  const incPlugin = pulsec({ include: '/src/' });
  assert.equal(incPlugin.transform('body { color: red; }', '/app/src/a.css'), null);
  assert.ok(incPlugin.transform('export const x: number = 1;\n', '/app/src/a.ts'));

  // 3. Custom jsxImportSource delegates .tsx/.jsx while still transforming .ts.
  const preactPlugin = pulsec();
  preactPlugin.configResolved({ command: 'build', oxc: { jsx: { importSource: 'preact' } } });
  assert.equal(preactPlugin.transform('export const A = () => <div/>;\n', '/app/src/A.tsx'), null);
  assert.ok(preactPlugin.transform('export const n: number = 1;\n', '/app/src/a.ts'));

  // 4. Mutating map.sources must not poison LRU cache.
  const mapPlugin = pulsec({ sourceMap: true });
  const r1 = mapPlugin.transform('export const n: number = 1;\n', '/app/src/m.ts');
  const origSource = r1.map.sources[0];
  r1.map.sources[0] = 'POISONED';
  const r2 = mapPlugin.transform('export const n: number = 1;\n', '/app/src/m.ts');
  assert.equal(r2.map.sources[0], origSource);
});

test('Astra R2 regressions: custom jsxImportSource in config() and tsconfig.json keeps .tsx in esbuild pipeline', () => {
  const preactViaEsbuild = pulsec();
  const cfg1 = preactViaEsbuild.config({ esbuild: { jsxImportSource: 'preact' } });
  assert.equal(cfg1.esbuild.exclude.test('/app/src/a.ts'), true);
  assert.equal(cfg1.esbuild.exclude.test('/app/src/App.tsx'), false);
  assert.equal(preactViaEsbuild.transform('export const App = () => <div/>;\n', '/app/src/App.tsx'), null);

  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-tc-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
    }));
    const preactViaTsconfig = pulsec();
    const cfg2 = preactViaTsconfig.config({ root: tmp });
    assert.equal(cfg2.esbuild.exclude.test('/app/src/App.tsx'), false);
    assert.equal(preactViaTsconfig.transform('export const App = () => <div/>;\n', '/app/src/App.tsx'), null);

    // R3: node_modules TS is NOT excluded from esbuild by default; inherited tsconfig jsxImportSource is detected.
    const defaultPlugin = pulsec();
    const defCfg = defaultPlugin.config({});
    assert.equal(defCfg.esbuild.exclude.test('/app/node_modules/pkg/index.ts'), false);
    assert.equal(defCfg.esbuild.exclude.test('/app/src/App.tsx'), false);
    assert.equal(defCfg.esbuild.exclude.test('/app/src/index.ts'), true);

    const extDir = path.join(tmp, 'extended');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'base.json'), JSON.stringify({
      compilerOptions: { jsxImportSource: 'preact' },
    }));
    fs.writeFileSync(path.join(extDir, 'tsconfig.json'), JSON.stringify({
      extends: './base.json',
    }));
    const extPlugin = pulsec();
    extPlugin.config({ root: extDir });
    assert.equal(extPlugin.transform('export const App = () => <div/>;\n', path.join(extDir, 'App.tsx')), null);

    // R4: nested src/tsconfig.json with preact + JSONC comment in child tsconfig + jsx:'preserve' esbuild
    const nestedRoot = path.join(tmp, 'nested-root');
    const nestedSrc = path.join(nestedRoot, 'src');
    fs.mkdirSync(nestedSrc, { recursive: true });
    fs.writeFileSync(path.join(nestedRoot, 'tsconfig.json'), '{}');
    fs.writeFileSync(
      path.join(nestedSrc, 'tsconfig.json'),
      '{\n  // "jsxImportSource": "react"\n  "compilerOptions": { "jsxImportSource": "preact" }\n}\n',
    );
    const nestedPlugin = pulsec();
    nestedPlugin.config({ root: nestedRoot });
    assert.equal(nestedPlugin.transform('export const App = () => <div/>;\n', path.join(nestedSrc, 'App.tsx')), null);

    const preservePlugin = pulsec({ jsx: 'preserve' });
    assert.equal(preservePlugin.config({}).esbuild.exclude.test('/app/src/App.tsx'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
