import { SourceMap } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pulsec from '../dist/index.mjs';

const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-empty-'));
process.on('exit', () => {
  try { fs.rmSync(emptyRoot, { recursive: true, force: true }); } catch {}
});

test('@pulsec/vite configures enforce: pre and excludes TS/TSX/JSX from esbuild by default', () => {
  const plugin = pulsec();
  assert.equal(plugin.name, 'pulsec:vite');
  assert.equal(plugin.enforce, 'pre');
  const cfg = plugin.config({ root: emptyRoot });
  assert.ok(cfg && cfg.esbuild && cfg.esbuild.exclude instanceof RegExp);
  assert.equal(cfg.esbuild.exclude.test('/app/src/a.ts'), true);
  assert.equal(cfg.esbuild.exclude.test('/app/src/a.js'), false);

  const fullDisable = pulsec({ disableEsbuild: true });
  assert.deepEqual(fullDisable.config({ root: emptyRoot }), { esbuild: false });

  const keepEsbuild = pulsec({ disableEsbuild: false });
  assert.equal(keepEsbuild.config({ root: emptyRoot }), undefined);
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

test('delegated TSX uses the explicit tsconfig JSX runtime instead of the nearest one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, jsxImportSource] of [['tsconfig.json', 'react'], ['other.json', 'preact']] as const) {
    fs.writeFileSync(path.join(root, name), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource } }));
  }
  const plugin = pulsec({ tsconfig: 'other.json' });
  plugin.config({ root });
  const result = await plugin.transform('export const App = () => <div/>;', path.join(root, 'App.tsx'));
  assert.ok(result);
  assert.match(result.code, /['"]preact\/jsx(?:-dev)?-runtime['"]/);
  assert.doesNotMatch(result.code, /['"]react\/jsx(?:-dev)?-runtime['"]/);
});

test('Astra R2 regressions: custom jsxImportSource in config() and tsconfig.json keeps .tsx in esbuild pipeline', () => {
  const preactViaEsbuild = pulsec();
  const cfg1 = preactViaEsbuild.config({ root: emptyRoot, esbuild: { jsxImportSource: 'preact' } });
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
    const defCfg = defaultPlugin.config({ root: emptyRoot });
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
    assert.equal(preservePlugin.config({ root: emptyRoot }).esbuild.exclude.test('/app/src/App.tsx'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite switches natively between esbuild (Vite 5-7) and OXC (Vite 8+ / Rolldown)', () => {
  const plugin = pulsec();

  // Vite 7 -> esbuild
  const v7Cfg = plugin.config.call({ meta: { viteVersion: '7.2.0' } }, { root: emptyRoot });
  assert.ok(v7Cfg && v7Cfg.esbuild && v7Cfg.esbuild.exclude instanceof RegExp);
  assert.equal('oxc' in v7Cfg, false);

  // Vite 8 -> oxc
  const v8Cfg = plugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: emptyRoot });
  assert.ok(v8Cfg && v8Cfg.oxc && v8Cfg.oxc.exclude instanceof RegExp);
  assert.equal('esbuild' in v8Cfg, false);
  assert.equal(v8Cfg.oxc.exclude.test('/app/src/index.ts'), true);
  assert.equal(v8Cfg.oxc.exclude.test('/app/src/App.tsx'), false);

  // Rolldown meta -> oxc
  const rdCfg = plugin.config.call({ meta: { rolldownVersion: '1.0.0' } }, { root: emptyRoot });
  assert.ok(rdCfg && rdCfg.oxc && rdCfg.oxc.exclude instanceof RegExp);

  // UserConfig with oxc key -> oxc
  const oxcUserCfg = plugin.config({ root: emptyRoot, oxc: {} });
  assert.ok(oxcUserCfg && oxcUserCfg.oxc && oxcUserCfg.oxc.exclude instanceof RegExp);

  // disableBuiltinTransform: true on Vite 8 -> { oxc: false }
  const disPlugin = pulsec({ disableBuiltinTransform: true });
  assert.deepEqual(disPlugin.config.call({ meta: { viteVersion: '8.1.0' } }, { root: emptyRoot }), { oxc: false });
  assert.deepEqual(disPlugin.config.call({ meta: { viteVersion: '6.3.0' } }, { root: emptyRoot }), { esbuild: false });
});

test('@pulsec/vite honors tsconfig.json semantics (decorators, jsx modes, class fields, target, Vue SFC)', () => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-sem-'));
  try {
    // 1. NestJS-style experimentalDecorators + emitDecoratorMetadata
    const nestDir = path.join(tmp, 'nest');
    fs.mkdirSync(nestDir, { recursive: true });
    fs.writeFileSync(path.join(nestDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true },
    }));
    const nestPlugin = pulsec();
    nestPlugin.config({ root: nestDir });
    const nestOut = nestPlugin.transform(
      'function Injectable(): ClassDecorator { return () => {}; }\nclass Repo {}\n@Injectable()\nexport class Svc { constructor(public r: Repo) {} }\n',
      path.join(nestDir, 'svc.ts'),
    );
    assert.ok(nestOut && nestOut.code.includes('design:paramtypes'));

    // 2. jsx: "preserve" preserves JSX while stripping TS types
    const preserveDir = path.join(tmp, 'preserve');
    fs.mkdirSync(preserveDir, { recursive: true });
    fs.writeFileSync(path.join(preserveDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'preserve' },
    }));
    const preservePlugin = pulsec();
    preservePlugin.config({ root: preserveDir });
    const preserveOut = preservePlugin.transform(
      'export const Btn = (p: { label: string }) => <button>{p.label}</button>;\n',
      path.join(preserveDir, 'Btn.tsx'),
    );
    assert.ok(preserveOut);
    assert.match(preserveOut.code, /<button>\{p\.label\}<\/button>/);
    assert.doesNotMatch(preserveOut.code, /label: string/);

    // 3. SolidJS (jsx: "preserve" + jsxImportSource: "solid-js") delegates .tsx to Solid plugin
    const solidDir = path.join(tmp, 'solid');
    fs.mkdirSync(solidDir, { recursive: true });
    fs.writeFileSync(path.join(solidDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }));
    const solidPlugin = pulsec();
    solidPlugin.config({ root: solidDir });
    assert.equal(solidPlugin.transform('export const C = () => <div/>;\n', path.join(solidDir, 'C.tsx')), null);
    assert.ok(solidPlugin.transform('export const n: number = 1;\n', path.join(solidDir, 'util.ts')));

    // 4. Custom jsxFactory delegates .tsx
    const customFactDir = path.join(tmp, 'custom-factory');
    fs.mkdirSync(customFactDir, { recursive: true });
    fs.writeFileSync(path.join(customFactDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
    }));
    const customFactPlugin = pulsec();
    customFactPlugin.config({ root: customFactDir });
    assert.equal(customFactPlugin.transform('export const C = () => <div/>;\n', path.join(customFactDir, 'C.tsx')), null);

    // 5. useDefineForClassFields: false delegates class files and keeps built-in transpiler active
    const cfDir = path.join(tmp, 'class-fields');
    fs.mkdirSync(cfDir, { recursive: true });
    fs.writeFileSync(path.join(cfDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { useDefineForClassFields: false },
    }));
    const cfPlugin = pulsec();
    assert.equal(cfPlugin.config({ root: cfDir }), undefined);
    assert.equal(cfPlugin.transform('export class A { x = 1; }\n', path.join(cfDir, 'a.ts')), null);
    assert.ok(cfPlugin.transform('export const x: number = 1;\n', path.join(cfDir, 'b.ts')));

    // 6. Unsupported legacy target (es5) delegates cleanly; tsconfig: false disables auto-detection
    const es5Dir = path.join(tmp, 'es5');
    fs.mkdirSync(es5Dir, { recursive: true });
    fs.writeFileSync(path.join(es5Dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'es5' },
    }));
    const es5Plugin = pulsec();
    assert.equal(es5Plugin.config({ root: es5Dir }), undefined);
    assert.equal(es5Plugin.transform('export const x: number = 1;\n', path.join(es5Dir, 'a.ts')), null);

    const noTcPlugin = pulsec({ tsconfig: false });
    assert.ok(noTcPlugin.transform('export const x: number = 1;\n', path.join(es5Dir, 'a.ts')));

    // 7. Vue SFC script query (?vue&type=script&lang.ts) transforms TS while raw .vue and style/custom blocks are skipped
    const vuePlugin = pulsec();
    assert.equal(vuePlugin.transform('<template><div/></template>', '/app/src/App.vue'), null);
    assert.equal(vuePlugin.transform('.a { color: red; }', '/app/src/App.vue?vue&type=style&lang.ts'), null);
    assert.equal(vuePlugin.transform('custom-block', '/app/src/App.vue?vue&type=custom&lang.ts'), null);
    const vueScript = vuePlugin.transform(
      'export const count: number = 1;\n',
      '/app/src/App.vue?vue&type=script&setup=true&lang.ts',
    );
    assert.ok(vueScript && !vueScript.code.includes(': number') && vueScript.code.includes('count'));

    // 8. Sol R1 regressions:
    // 8a. Vite 8 with legacy esbuild config preserves esbuild translation; oxc: false is not overwritten.
    const compatPlugin = pulsec();
    const compatCfg = compatPlugin.config.call(
      { meta: { viteVersion: '8.4.1' } },
      { root: emptyRoot, esbuild: { jsx: 'automatic', jsxImportSource: 'preact' } },
    );
    assert.ok(compatCfg && compatCfg.esbuild && compatCfg.esbuild.exclude instanceof RegExp);
    assert.equal('oxc' in compatCfg, false);
    assert.equal(compatPlugin.config.call({ meta: { viteVersion: '8.4.1' } }, { root: emptyRoot, oxc: false }), undefined);

    // 8b. Nested child tsconfig with useDefineForClassFields: false keeps built-in transpiler active.
    const parentDir = path.join(tmp, 'nested-cf');
    const childDir = path.join(parentDir, 'sub');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(parentDir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(childDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { useDefineForClassFields: false },
    }));
    const nestedCfPlugin = pulsec();
    assert.equal(nestedCfPlugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: parentDir }), undefined);
    assert.equal(nestedCfPlugin.transform('export class Sub { x = 1; }\n', path.join(childDir, 'sub.ts')), null);

    // 8c. Diamond extends array preserves right-hand precedence (`b.json` inherits `base.json` after `a.json`).
    const diaDir = path.join(tmp, 'diamond');
    fs.mkdirSync(diaDir, { recursive: true });
    fs.writeFileSync(path.join(diaDir, 'base.json'), JSON.stringify({
      compilerOptions: { target: 'es2022', jsx: 'react-jsx' },
    }));
    fs.writeFileSync(path.join(diaDir, 'a.json'), JSON.stringify({
      extends: './base.json',
      compilerOptions: { target: 'es5', jsx: 'react' },
    }));
    fs.writeFileSync(path.join(diaDir, 'b.json'), JSON.stringify({
      extends: './base.json',
    }));
    fs.writeFileSync(path.join(diaDir, 'tsconfig.json'), JSON.stringify({
      extends: ['./a.json', './b.json'],
    }));
    const diaPlugin = pulsec();
    diaPlugin.config({ root: diaDir });
    const diaOut = diaPlugin.transform('export const C = () => <div/>;\n', path.join(diaDir, 'C.tsx'));
    assert.ok(diaOut && diaOut.code.includes('react/jsx-runtime'));

    // 8d. Explicit tsconfig path overrides root tsconfig's Preact jsxImportSource.
    const expDir = path.join(tmp, 'explicit-tc');
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(expDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
    }));
    fs.writeFileSync(path.join(expDir, 'other.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'react' },
    }));
    const expPlugin = pulsec({ tsconfig: 'other.json' });
    expPlugin.config({ root: expDir });
    const expOut = expPlugin.transform('export const C = () => <div/>;\n', path.join(expDir, 'C.tsx'));
    assert.ok(expOut && expOut.code.includes('react/jsx-runtime'));

    // 8e. The output is always ESNext, so useDefineForClassFields: true keeps native fields on a pre-ES2022 target.
    const pre22Dir = path.join(tmp, 'pre22-define');
    fs.mkdirSync(pre22Dir, { recursive: true });
    fs.writeFileSync(path.join(pre22Dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'es2020', useDefineForClassFields: true },
    }));
    const pre22Plugin = pulsec();
    assert.ok(pre22Plugin.config({ root: pre22Dir }).esbuild.exclude instanceof RegExp);
    assert.match(pre22Plugin.transform('export class Base { x = 1; }\n', path.join(pre22Dir, 'base.ts')).code, /class Base \{ x = 1; \}/);

    // 8f. jsx: "react-jsxdev" delegates .tsx so jsxDEV + source locations are preserved.
    const devJsxDir = path.join(tmp, 'jsxdev');
    fs.mkdirSync(devJsxDir, { recursive: true });
    fs.writeFileSync(path.join(devJsxDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsxdev' },
    }));
    const devJsxPlugin = pulsec();
    devJsxPlugin.config({ root: devJsxDir });
    assert.equal(devJsxPlugin.transform('export const App = () => <div/>;\n', path.join(devJsxDir, 'App.tsx')), null);

    // 9. Sol R2 regressions:
    // 9a. disableBuiltinTransform: true on Vite 8 with legacy esbuild disables both oxc and esbuild.
    const disBoth = pulsec({ disableBuiltinTransform: true });
    assert.deepEqual(
      disBoth.config.call({ meta: { viteVersion: '8.4.1' } }, { esbuild: { jsxImportSource: 'preact' } }),
      { oxc: false, esbuild: false },
    );

    // 9b. Existing esbuild.exclude / oxc.exclude is preserved as an array rather than overwritten.
    const mergePlugin = pulsec();
    const mergedEsbuild = mergePlugin.config({ root: emptyRoot, esbuild: { exclude: /vendor/ } });
    assert.ok(Array.isArray(mergedEsbuild.esbuild.exclude) && mergedEsbuild.esbuild.exclude.length === 2);
    const mergedOxc = mergePlugin.config.call({ meta: { viteVersion: '8.4.1' } }, { root: emptyRoot, oxc: { exclude: /vendor/ } });
    assert.ok(Array.isArray(mergedOxc.oxc.exclude) && mergedOxc.oxc.exclude.length === 2);

    // 9c. Relative root path resolves tsconfig properly, and .cts is never delegated to Vite 8 OXC.
    const relRoot = path.relative(process.cwd(), cfDir);
    const relPlugin = pulsec();
    assert.equal(relPlugin.config({ root: relRoot }), undefined);
    assert.ok(relPlugin.transform('export class CtsClass { x: number = 1; }\n', path.join(cfDir, 'mod.cts')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite scans nested tsconfigs under .claude and .claude/worktrees and enforces the scan cap', async () => {
  for (const rel of [
    path.join('.claude', 'feature'),
    path.join('.claude', 'worktrees', 'feature'),
    path.join('src', '.claude', 'worktrees', 'feature'),
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-claude-'));
    try {
      const sub = path.join(tmp, rel);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'tsconfig.json'), JSON.stringify({ compilerOptions: { useDefineForClassFields: false } }));
      const plugin = pulsec();
      // Built-in transpiler stays active so delegated class files under `.claude/**` are never left untransformed.
      assert.equal(plugin.config({ root: tmp }), undefined, rel);
      assert.equal(plugin.transform('export class Feature { value: number = 7; }\n', path.join(sub, 'feature.ts')), null, rel);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The scan cap still fails safe by keeping the built-in transpiler active.
  const big = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-cap-'));
  try {
    for (let i = 0; i < 520; i++) fs.mkdirSync(path.join(big, 'src', `d${i}`), { recursive: true });
    assert.equal(pulsec().config({ root: big }), undefined);
  } finally {
    fs.rmSync(big, { recursive: true, force: true });
  }
});


test('P2#7 @pulsec/vite preserves useDefineForClassFields: false semantics on .cts files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-cts-fields-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ESNext', useDefineForClassFields: false } }),
    );
    const plugin = pulsec();
    plugin.config({ root: tmp });
    const src = [
      'class Base { value: number = 1; }',
      'class Derived extends Base { value!: number; }',
      'export const result = new Derived().value;',
    ].join('\n') + '\n';
    const out = plugin.transform(src, path.join(tmp, 'mod.cts'));
    assert.ok(out && typeof out.code === 'string', '.cts must be transformed, not delegated to null');
    const mod = { exports: {} };
    new Function('exports', 'module', out.code)(mod.exports, mod);
    assert.equal(mod.exports.result, 1, `useDefineForClassFields: false must preserve Base.value=1 on .cts:\n${out.code}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Sol R1 P3: @pulsec/vite strip mode ignores "class" inside strings/comments on .cts files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-cts-strip-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ESNext', useDefineForClassFields: false } }),
    );
    const plugin = pulsec({ mode: 'strip' });
    plugin.config({ root: tmp });
    const out = plugin.transform('/* class Foo {} */\nexport const kind: string = "class";\n', path.join(tmp, 'mod.cts'));
    assert.ok(out && typeof out.code === 'string');
    assert.match(out.code, /"class"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Sol R2 #4 & P3: @pulsec/vite detects classes inside template expressions and after regexes, and ignores /class/ regex in strip mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-class-scan-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ESNext', useDefineForClassFields: false } }),
    );
    const plugin = pulsec();
    plugin.config({ root: tmp });

    // 1. Class after regex containing a quote `/'/`
    const reSrc = [
      "const q = /'/;",
      'class Base { value: number = 1; }',
      'class Derived extends Base { value!: number; }',
      'export const result = q.test("\'") ? new Derived().value : -1;',
    ].join('\n') + '\n';
    assert.equal(plugin.transform(reSrc, path.join(tmp, 'after-re.ts')), null, '.ts with class after /\'/ must delegate');
    const reCts = plugin.transform(reSrc, path.join(tmp, 'after-re.cts'));
    assert.ok(reCts && typeof reCts.code === 'string');
    const m1 = { exports: {} };
    new Function('exports', 'module', reCts.code)(m1.exports, m1);
    assert.equal(m1.exports.result, 1);

    // 2. Class ONLY inside template literal expression `${...}` (no outer `class` keyword)
    const tplSrc = [
      'function Base(this: any) { this.value = 1; }',
      'export const result = `${new (class Derived extends (Base as any) { value!: number; })().value}`;',
    ].join('\n') + '\n';
    assert.equal(plugin.transform(tplSrc, path.join(tmp, 'in-tpl.ts')), null, '.ts with class inside ${...} must delegate');
    const tplCts = plugin.transform(tplSrc, path.join(tmp, 'in-tpl.cts'));
    assert.ok(tplCts && typeof tplCts.code === 'string');
    const m2 = { exports: {} };
    new Function('exports', 'module', tplCts.code)(m2.exports, m2);
    assert.equal(m2.exports.result, '1');

    // 3. Unicode NBSP adjacent to `class` (`class\u00A0Base`)
    const nbspSrc = [
      'class\u00A0Base { value: number = 1; }',
      'class\u00A0Derived extends Base { value!: number; }',
      'export const result = new Derived().value;',
    ].join('\n') + '\n';
    const nbspCts = plugin.transform(nbspSrc, path.join(tmp, 'nbsp.cts'));
    assert.ok(nbspCts && typeof nbspCts.code === 'string');
    const m3 = { exports: {} };
    new Function('exports', 'module', nbspCts.code)(m3.exports, m3);
    assert.equal(m3.exports.result, 1);

    // 4. Strip mode on .cts with `/class/` regex or `{ class: "foo" }` property key must NOT error
    const stripPlugin = pulsec({ mode: 'strip' });
    stripPlugin.config({ root: tmp });
    const stripOut = stripPlugin.transform('export const tag: RegExp = /class/;\nexport const options = { class: "foo" };\n', path.join(tmp, 're-only.cts'));
    assert.ok(stripOut && typeof stripOut.code === 'string');
    assert.match(stripOut.code, /\/class\//);
    assert.match(stripOut.code, /class:\s*"foo"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('Sol R4 #3 & P3: @pulsec/vite detects class after object-literal division on .cts and allows `{ class() {} }` in strip mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-obj-div-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ESNext', useDefineForClassFields: false } }),
    );
    const plugin = pulsec();
    plugin.config({ root: tmp });
    const src = [
      'function Base(this: any) { this.value = 2; }',
      'export const result = { valueOf() { return 8; } } / new (class extends (Base as any) { value!: number; })().value;',
    ].join('\n') + '\n';
    const out = plugin.transform(src, path.join(tmp, 'obj-div.cts'));
    assert.ok(out && typeof out.code === 'string');
    const mod = { exports: {} };
    new Function('exports', 'module', out.code)(mod.exports, mod);
    assert.equal(mod.exports.result, 4);

    const nonNullUpdate = [
      'function Base(this: any) { this.value = 2; }',
      'let n: number | undefined = 8;',
      'export const result = n!++ / new (class extends (Base as any) { value!: number; })().value;',
    ].join('\n');
    assert.equal(plugin.transform(nonNullUpdate, path.join(tmp, 'non-null-update.ts')), null);
    const updateOut = plugin.transform(nonNullUpdate, path.join(tmp, 'non-null-update.cts'));
    new Function('exports', 'module', updateOut.code)(mod.exports, mod);
    assert.equal(mod.exports.result, 4);

    const stripPlugin = pulsec({ mode: 'strip' });
    stripPlugin.config({ root: tmp });
    const stripOut = stripPlugin.transform('export const x = { class() { return 1; } };\n', path.join(tmp, 'method-class.cts'));
    assert.ok(stripOut && typeof stripOut.code === 'string');
    assert.match(stripOut.code, /class\(\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const CLASS_SCANNER_ROWS = [
  ['ts', false, 'postfix', 'inc', 'none'],
  ['cts', false, 'postfix', 'dec', 'none'],
  ['cts', false, 'before_class', 'none', 'LS'],
  ['ts', false, 'before_class', 'none', 'PS'],
  ['cts', false, 'after_class_key', 'none', 'LS'],
  ['cts', false, 'after_class_key', 'none', 'PS'],
  ['ts', true, 'after_class_key', 'none', 'LS'],
  ['cts', true, 'before_class', 'none', 'CRLF'],
  ['ts', true, 'before_class', 'none', 'PS'],
  ['ts', false, 'after_class_key', 'none', 'CRLF'],
  ['cts', false, 'after_class_key', 'none', 'LF'],
  ['ts', true, 'after_class_key', 'none', 'CR'],
  ['cts', false, 'before_class', 'none', 'CR'],
  ['ts', true, 'postfix', 'dec', 'none'],
  ['ts', true, 'before_class', 'none', 'LF'],
  ['cts', true, 'postfix', 'inc', 'none'],
];

test('PICT: Vite class detection handles postfix division and all comment terminators', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-class-trivia-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ESNext', useDefineForClassFields: false },
    }));
    const lineEnds = { LF: '\n', CRLF: '\r\n', CR: '\r', LS: '\u2028', PS: '\u2029' };
    for (const [ext, sourceMap, placement, operator, lineEnd] of CLASS_SCANNER_ROWS) {
      await t.test([ext, sourceMap, placement, operator, lineEnd].join(' '), () => {
        const isMethod = placement === 'after_class_key';
        const plugin = pulsec({ sourceMap, ...(isMethod ? { mode: 'strip' } : {}) });
        plugin.config({ root: tmp });
        const eol = lineEnds[lineEnd];
        const classExpr = 'new (class extends (Base as any) { value!: number; })().value';
        const base = 'function Base(this: any) { this.value = 2; }\n';
        const src = isMethod
          ? `export const x = { class // method${eol}() { return 1; } };`
          : placement === 'postfix'
            ? `${base}let n = 8;\nexport const result = n${operator === 'inc' ? '++' : '--'} / ${classExpr};`
            : `${base}// before class${eol}export const result = 8 / ${classExpr};`;
        const out = plugin.transform(src, path.join(tmp, `mod.${ext}`));
        if (isMethod) {
          assert.ok(out && typeof out.code === 'string');
        } else if (ext === 'ts') {
          assert.equal(out, null);
        } else {
          assert.ok(out && typeof out.code === 'string');
          const mod = { exports: {} };
          new Function('exports', 'module', out.code)(mod.exports, mod);
          assert.equal(mod.exports.result, 4);
        }
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Vite keeps regex after a prefix update beginning on a new line in strip mode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-prefix-update-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ESNext', useDefineForClassFields: false },
    }));
    const plugin = pulsec({ mode: 'strip', sourceMap: false });
    plugin.config({ root: tmp });
    const sources = ['\n', ' // comment\u2028', ' /* comment\n*/ ']
      .map(trivia => 'let n = 8; n' + trivia + '++ /class/.lastIndex;');
    sources.push(
      'export async function run() { for await (const x of []) ++/class/.lastIndex; }',
      'export const n: number = 8; // class at end of file',
    );
    for (const source of sources) {
      const out = plugin.transform(source, path.join(tmp, 'mod.cts'));
      assert.ok(out && typeof out.code === 'string', source);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite Solid mode configures browser resolve.conditions, resolve.dedupe, configEnvironment, and defaults target to esnext', () => {
  const SOLID_DEDUPE = ['solid-js', 'solid-js/web', 'solid-js/store', 'solid-js/html', 'solid-js/h'];
  const solidPlugin = pulsec({ jsx: 'solid' });
  assert.equal(typeof solidPlugin.configEnvironment, 'function');

  // Omitted resolve.conditions: preserve Vite's default client conditions with Solid's conditions first.
  // Serve / dev mode gets ['solid', 'development', 'browser', 'module'].
  const serveCfg = solidPlugin.config({ root: emptyRoot }, { command: 'serve', mode: 'development' });
  assert.deepEqual(serveCfg.resolve, {
    dedupe: SOLID_DEDUPE,
    conditions: ['solid', 'development', 'browser', 'module'],
  });

  // Vitest / test mode gets ['solid', 'development', 'browser', 'module'].
  const testCfg = solidPlugin.config({ root: emptyRoot }, { command: 'serve', mode: 'test' });
  assert.deepEqual(testCfg.resolve, {
    dedupe: SOLID_DEDUPE,
    conditions: ['solid', 'development', 'browser', 'module'],
  });

  // Serve with mode: 'production' gets ['solid', 'browser', 'module', 'production'].
  const serveProdCfg = solidPlugin.config({ root: emptyRoot }, { command: 'serve', mode: 'production' });
  assert.deepEqual(serveProdCfg.resolve, {
    dedupe: SOLID_DEDUPE,
    conditions: ['solid', 'browser', 'module', 'production'],
  });

  // Client build gets ['solid', 'browser', 'module', 'production'].
  const buildCfg = solidPlugin.config({ root: emptyRoot }, { command: 'build', mode: 'production', isSsrBuild: false });
  assert.deepEqual(buildCfg.resolve, {
    dedupe: SOLID_DEDUPE,
    conditions: ['solid', 'browser', 'module', 'production'],
  });

  // SSR build does not add resolve.conditions override (still provides resolve.dedupe).
  const ssrCfg = solidPlugin.config({ root: emptyRoot }, { command: 'build', mode: 'production', isSsrBuild: true });
  assert.equal(ssrCfg.resolve.conditions, undefined);
  assert.deepEqual(ssrCfg.resolve.dedupe, SOLID_DEDUPE);

  // Existing resolve.conditions array: prepends missing Solid conditions without duplicates,
  // and ensures 'solid' and 'browser' come BEFORE 'node'.
  const nodeFirstCfg = solidPlugin.config(
    { root: emptyRoot, resolve: { conditions: ['node', 'import'] } },
    { command: 'serve', mode: 'development' },
  );
  assert.deepEqual(nodeFirstCfg.resolve.conditions, ['solid', 'development', 'browser', 'node', 'import']);
  assert.ok(nodeFirstCfg.resolve.conditions.indexOf('browser') < nodeFirstCfg.resolve.conditions.indexOf('node'));
  assert.ok(nodeFirstCfg.resolve.conditions.indexOf('solid') < nodeFirstCfg.resolve.conditions.indexOf('node'));

  const partialInput = { root: emptyRoot, resolve: { conditions: ['browser'] } };
  const partialDup = solidPlugin.config(
    partialInput,
    { command: 'serve', mode: 'development' },
  );
  assert.deepEqual(partialDup.resolve.conditions, ['solid', 'development']);
  assert.deepEqual(partialInput.resolve.conditions, ['browser']);

  const fullDup = solidPlugin.config(
    { root: emptyRoot, resolve: { conditions: ['solid', 'development', 'browser'], dedupe: [...SOLID_DEDUPE] } },
    { command: 'serve', mode: 'development' },
  );
  assert.equal(fullDup.resolve, undefined);

  const buildExistingInput = { root: emptyRoot, resolve: { conditions: ['custom'], dedupe: ['solid-js', 'solid-js/web'] } };
  const buildExisting = solidPlugin.config(
    buildExistingInput,
    { command: 'build', mode: 'production', isSsrBuild: false },
  );
  assert.deepEqual(buildExisting.resolve, {
    dedupe: ['solid-js/store', 'solid-js/html', 'solid-js/h'],
    conditions: ['solid', 'browser'],
  });
  assert.deepEqual(buildExistingInput.resolve.conditions, ['custom']);

  const buildFullDup = solidPlugin.config(
    { root: emptyRoot, resolve: { conditions: ['solid', 'browser'], dedupe: [...SOLID_DEDUPE] } },
    { command: 'build', mode: 'production', isSsrBuild: false },
  );
  assert.equal(buildFullDup.resolve, undefined);

  // Still contributes resolve.conditions and resolve.dedupe even when built-in transform patch is skipped.
  const noDisablePatch = pulsec({ jsx: 'solid', disableBuiltinTransform: false });
  assert.deepEqual(
    noDisablePatch.config({ root: emptyRoot }, { command: 'serve' }),
    { resolve: { dedupe: SOLID_DEDUPE, conditions: ['solid', 'development', 'browser', 'module'] } },
  );

  // configEnvironment('client', {}) respects serve vs build vs mode: 'production'.
  const envServe = pulsec({ jsx: 'solid' });
  envServe.config({ root: emptyRoot }, { command: 'serve', mode: 'development' });
  assert.deepEqual(
    envServe.configEnvironment('client', {}),
    { resolve: { conditions: ['solid', 'development', 'browser', 'module'] } },
  );

  const envBuild = pulsec({ jsx: 'solid' });
  envBuild.config({ root: emptyRoot }, { command: 'build', mode: 'production' });
  assert.deepEqual(
    envBuild.configEnvironment('client', {}),
    { resolve: { conditions: ['solid', 'browser', 'module', 'production'] } },
  );

  const envServeProd = pulsec({ jsx: 'solid' });
  envServeProd.config({ root: emptyRoot }, { command: 'serve', mode: 'production' });
  assert.deepEqual(
    envServeProd.configEnvironment('client', {}),
    { resolve: { conditions: ['solid', 'browser', 'module', 'production'] } },
  );
  assert.deepEqual(
    envServe.configEnvironment('client', { mode: 'production' }),
    { resolve: { conditions: ['solid', 'browser', 'module', 'production'] } },
  );

  // Non-test SSR environment does NOT inject 'browser' and leaves existing conditions untouched.
  const prevVitest = process.env.VITEST;
  delete process.env.VITEST;
  try {
    const ssrEnvConfig = { resolve: { conditions: ['node'] } };
    assert.equal(envBuild.configEnvironment('ssr', ssrEnvConfig, { command: 'build', mode: 'production', isSsrBuild: true }), undefined);
    assert.deepEqual(ssrEnvConfig.resolve.conditions, ['node']);
    assert.equal(envServe.configEnvironment('ssr', ssrEnvConfig), undefined);
    assert.deepEqual(ssrEnvConfig.resolve.conditions, ['node']);

    // Custom server environment (`consumer: 'server'`) does NOT get 'browser' injected.
    const workerEnvConfig = { consumer: 'server', resolve: { conditions: ['node'] } };
    assert.equal(envServe.configEnvironment('worker', workerEnvConfig), undefined);
    assert.deepEqual(workerEnvConfig.resolve.conditions, ['node']);
    assert.equal(envBuild.configEnvironment('worker', workerEnvConfig), undefined);
    assert.deepEqual(workerEnvConfig.resolve.conditions, ['node']);

    // `vite build --mode development`: config() and configEnvironment('client', ...) agree on 'development'
    // and never emit both 'development' and 'production'.
    const envBuildDev = pulsec({ jsx: 'solid' });
    const buildDevCfg = envBuildDev.config({ root: emptyRoot }, { command: 'build', mode: 'development', isSsrBuild: false });
    const buildDevEnv = envBuildDev.configEnvironment('client', {});
    assert.deepEqual(buildDevCfg.resolve.conditions, ['solid', 'development', 'browser', 'module']);
    assert.deepEqual(buildDevEnv, { resolve: { conditions: ['solid', 'development', 'browser', 'module'] } });
    assert.equal(buildDevCfg.resolve.conditions.includes('production'), false);
    assert.equal(buildDevEnv.resolve.conditions.includes('production'), false);

    // Already-ordered conditions in configEnvironment return undefined without mutating config.resolve.conditions.
    const orderedEnvConfig = { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } };
    assert.equal(envServe.configEnvironment('client', orderedEnvConfig), undefined);
    assert.deepEqual(orderedEnvConfig.resolve.conditions, ['solid', 'development', 'browser', 'node']);

    // Frozen resolve object and getter-only conditions must NOT throw TypeError.
    const frozenResolve = Object.freeze({ conditions: ['node'] });
    const frozenCfg = envServe.config({ root: emptyRoot, resolve: frozenResolve }, { command: 'serve', mode: 'development' });
    assert.deepEqual(frozenCfg.resolve.conditions, ['solid', 'development', 'browser', 'node']);
    assert.deepEqual(frozenResolve.conditions, ['node']);
    const frozenEnvRes = envServe.configEnvironment('client', { resolve: frozenResolve });
    assert.deepEqual(frozenEnvRes, { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } });
    assert.deepEqual(frozenResolve.conditions, ['node']);

    const getterResolve = {};
    Object.defineProperty(getterResolve, 'conditions', {
      get() { return ['node']; },
      enumerable: true,
    });
    const getterCfg = envServe.config({ root: emptyRoot, resolve: getterResolve }, { command: 'serve', mode: 'development' });
    assert.deepEqual(getterCfg.resolve.conditions, ['solid', 'development', 'browser', 'node']);
    const getterEnvRes = envServe.configEnvironment('client', { resolve: getterResolve });
    assert.deepEqual(getterEnvRes, { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } });

    // Test mode (via config/opts mode: 'test' or process.env.VITEST) DOES inject 'browser' before 'node' in 'ssr'.
    const testSsrCfg = { resolve: { conditions: ['node', 'import'] } };
    const testSsrRes = envServe.configEnvironment('ssr', testSsrCfg, { command: 'serve', mode: 'test' });
    assert.deepEqual(testSsrRes, { resolve: { conditions: ['solid', 'development', 'browser', 'node', 'import'] } });
    assert.ok(testSsrRes.resolve.conditions.indexOf('browser') < testSsrRes.resolve.conditions.indexOf('node'));

    process.env.VITEST = 'true';
    const vitestEnvRes = envBuild.configEnvironment('ssr', { resolve: { conditions: ['node'] } });
    assert.deepEqual(vitestEnvRes, { resolve: { conditions: ['solid', 'browser', 'node'] } });
  } finally {
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
  }

  // Non-solid modes have NO configEnvironment hook and do not touch resolve.conditions / resolve.dedupe.
  for (const opts of [{}, { jsx: 'automatic' }, { jsx: 'react-jsx' }, { jsx: 'preserve' }]) {
    const p = pulsec(opts);
    assert.equal(p.configEnvironment, undefined);
    const cfg = p.config({ root: emptyRoot }, { command: 'serve' });
    assert.equal(cfg && cfg.resolve, undefined);
  }

  // Defaults target to esnext when tsconfig.json specifies target: "ES2022".
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-solid-target-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', jsx: 'preserve', jsxImportSource: 'solid-js' },
    }));
    const p = pulsec({ jsx: 'solid' });
    p.config({ root: tmp }, { command: 'serve' });
    const out = p.transform('export const App = () => <main>Hello</main>;\n', path.join(tmp, 'App.tsx'));
    assert.ok(out);
    assert.match(out.code, /solid-js\/web/);

    // Explicit target: 'es2022' is respected and reports the clear SOLID_JSX_UNSUPPORTED error.
    const explicitBad = pulsec({ jsx: 'solid', target: 'es2022' });
    explicitBad.config({ root: tmp }, { command: 'serve' });
    assert.throws(
      () => explicitBad.transform('export const App = () => <main>Hello</main>;\n', path.join(tmp, 'App.tsx')),
      /SOLID_JSX_UNSUPPORTED.*target: "esnext"/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite Solid mode detects Solid JSX node_modules packages (standard and pnpm), transforms them, excludes from oxc/esbuild, and configures optimizeDeps/ssr', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-solid-nm-'));
  const prevVitest = process.env.VITEST;
  delete process.env.VITEST;
  try {
    // Root package.json with @solidjs/router, solid-js, react-pkg, nested-solid-wrapper, and a regex-special pkg name
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'demo-app',
      dependencies: {
        '@solidjs/router': '1.0.0',
        'solid-js': '1.9.0',
        'some-react-pkg': '1.0.0',
        'solid-wrapper': '1.0.0',
        'top-level-solid.ui+pkg': '1.0.0',
      },
      devDependencies: {
        '@solidjs/dev-jsx': '1.0.0',
      },
    }));

    // Standard layout: @solidjs/router with exports["."].solid -> .jsx
    const routerDir = path.join(tmp, 'node_modules', '@solidjs', 'router');
    const routerDist = path.join(routerDir, 'dist');
    fs.mkdirSync(routerDist, { recursive: true });
    fs.writeFileSync(path.join(routerDir, 'package.json'), JSON.stringify({
      name: '@solidjs/router',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          solid: './dist/index.jsx',
          default: './dist/index.js',
        },
      },
    }));
    // Bare {"type":"module"} marker inside dist/ must NOT hide parent package.json!
    fs.writeFileSync(path.join(routerDist, 'package.json'), JSON.stringify({ type: 'module' }));
    const routerFile = path.join(routerDist, 'components.jsx');
    const routerCode = 'export const Link = (props) => <a class="link">{props.label}</a>;\n';
    fs.writeFileSync(routerFile, routerCode);

    // pnpm layout: node_modules/.pnpm/@solidjs+router@1.0.0/node_modules/@solidjs/router/dist/routers/components.jsx
    const pnpmRouterDir = path.join(tmp, 'node_modules', '.pnpm', '@solidjs+router@1.0.0', 'node_modules', '@solidjs', 'router');
    const pnpmRouterSub = path.join(pnpmRouterDir, 'dist', 'routers');
    fs.mkdirSync(pnpmRouterSub, { recursive: true });
    fs.writeFileSync(path.join(pnpmRouterDir, 'package.json'), JSON.stringify({
      name: '@solidjs/router',
      exports: {
        '.': {
          solid: {
            import: './dist/index.jsx',
            types: './dist/index.d.ts',
          },
        },
      },
    }));
    const pnpmRouterFile = path.join(pnpmRouterSub, 'components.jsx');
    fs.writeFileSync(pnpmRouterFile, routerCode);

    // solid-js itself uses .js (NOT .jsx) and must NOT be classified as a Solid JSX package
    const solidJsDir = path.join(tmp, 'node_modules', 'solid-js');
    fs.mkdirSync(path.join(solidJsDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(solidJsDir, 'package.json'), JSON.stringify({
      name: 'solid-js',
      exports: {
        '.': { solid: './dist/solid.js', default: './dist/solid.js' },
      },
    }));
    const solidJsFile = path.join(solidJsDir, 'dist', 'solid.js');
    const solidJsFakeJsx = path.join(solidJsDir, 'dist', 'fake.jsx');

    // Non-Solid React package in node_modules must stay skipped
    const reactPkgDir = path.join(tmp, 'node_modules', 'some-react-pkg');
    fs.mkdirSync(reactPkgDir, { recursive: true });
    fs.writeFileSync(path.join(reactPkgDir, 'package.json'), JSON.stringify({
      name: 'some-react-pkg',
      exports: { '.': { import: './index.jsx', default: './index.jsx' } },
    }));
    const reactPkgFile = path.join(reactPkgDir, 'index.jsx');
    fs.writeFileSync(reactPkgFile, 'export const Card = () => <div>react</div>;\n');

    // Transitive Solid JSX package via solid-wrapper -> transitive-solid-ui
    const wrapperDir = path.join(tmp, 'node_modules', 'solid-wrapper');
    fs.mkdirSync(path.join(wrapperDir, 'node_modules', 'transitive-solid-ui'), { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, 'package.json'), JSON.stringify({
      name: 'solid-wrapper',
      dependencies: { 'transitive-solid-ui': '1.0.0' },
    }));
    const transitiveDir = path.join(wrapperDir, 'node_modules', 'transitive-solid-ui');
    fs.writeFileSync(path.join(transitiveDir, 'package.json'), JSON.stringify({
      name: 'transitive-solid-ui',
      exports: { './widget': { solid: './dist/widget.jsx' } },
    }));

    // Top-level "solid": "./dist/index.jsx" with regex metacharacters in name
    const topSolidDir = path.join(tmp, 'node_modules', 'top-level-solid.ui+pkg');
    fs.mkdirSync(topSolidDir, { recursive: true });
    fs.writeFileSync(path.join(topSolidDir, 'package.json'), JSON.stringify({
      name: 'top-level-solid.ui+pkg',
      solid: './dist/index.jsx',
    }));

    // devDependency Solid JSX package
    const devSolidDir = path.join(tmp, 'node_modules', '@solidjs', 'dev-jsx');
    fs.mkdirSync(devSolidDir, { recursive: true });
    fs.writeFileSync(path.join(devSolidDir, 'package.json'), JSON.stringify({
      name: '@solidjs/dev-jsx',
      exports: { '.': { solid: ['./dist/index.jsx', './dist/index.js'] } },
    }));

    // Deep package with a local tsconfig.json containing useDefineForClassFields: false must still transform
    const routerTcPath = path.join(routerDir, 'tsconfig.json');
    fs.writeFileSync(routerTcPath, JSON.stringify({ compilerOptions: { useDefineForClassFields: false } }));

    // Vite 8 config check
    const plugin = pulsec({ jsx: 'solid' });
    const v8Cfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );

    assert.ok(v8Cfg && v8Cfg.oxc && v8Cfg.oxc.exclude instanceof RegExp);
    assert.equal(v8Cfg.oxc.exclude.test(routerFile), true);
    assert.equal(v8Cfg.oxc.exclude.test(pnpmRouterFile), true);
    assert.equal(v8Cfg.oxc.exclude.test(path.join(topSolidDir, 'dist', 'index.jsx')), true);
    assert.equal(v8Cfg.oxc.exclude.test(path.join(tmp, 'node_modules', 'top-level-solidXui+pkg', 'dist', 'index.jsx')), false);
    assert.equal(v8Cfg.oxc.exclude.test(path.join(tmp, 'node_modules', '@solidjs', 'router-extra', 'dist', 'index.jsx')), false);
    assert.equal(v8Cfg.oxc.exclude.test(solidJsFile), false);
    assert.equal(v8Cfg.oxc.exclude.test(solidJsFakeJsx), false);
    assert.equal(v8Cfg.oxc.exclude.test(reactPkgFile), false);
    assert.equal(v8Cfg.oxc.exclude.test(path.join(routerDist, 'index.js')), false);

    assert.deepEqual(v8Cfg.optimizeDeps, {
      exclude: ['@solidjs/dev-jsx', '@solidjs/router', 'top-level-solid.ui+pkg', 'transitive-solid-ui'],
    });

    // Nested node_modules inside a Solid JSX package must NOT be excluded from oxc/esbuild or transformed
    const nestedReactDir = path.join(routerDir, 'node_modules', 'react-widget');
    fs.mkdirSync(nestedReactDir, { recursive: true });
    fs.writeFileSync(path.join(nestedReactDir, 'package.json'), JSON.stringify({
      name: 'react-widget',
      main: './index.jsx',
    }));
    const nestedReactFile = path.join(nestedReactDir, 'index.jsx');
    fs.writeFileSync(nestedReactFile, 'export const Widget = () => <div>react</div>;\n');
    const nestedDistReactFile = path.join(routerDist, 'node_modules', 'react-widget', 'index.jsx');
    assert.equal(v8Cfg.oxc.exclude.test(nestedReactFile), false);
    assert.equal(v8Cfg.oxc.exclude.test(nestedDistReactFile), false);
    assert.equal(v8Cfg.oxc.exclude.test(path.join(routerDist, 'my-node_modules-dir', 'index.jsx')), true);

    assert.deepEqual(v8Cfg.ssr, {
      noExternal: ['@solidjs/dev-jsx', '@solidjs/router', 'top-level-solid.ui+pkg', 'transitive-solid-ui'],
    });
    assert.equal(v8Cfg.ssr.noExternal.includes('solid-js'), false);
    assert.equal(v8Cfg.ssr.noExternal.includes('some-react-pkg'), false);

    // Non-test mode in @pulsec/vite does not inject test.server.deps.inline
    assert.equal(v8Cfg.test, undefined);

    // Empty root and disableBuiltinTransform: false must NOT inject optimizeDeps
    const emptySolidCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: emptyRoot },
      { command: 'build', mode: 'production' },
    );
    assert.equal(emptySolidCfg.optimizeDeps, undefined);
    const keepBuiltinPlugin = pulsec({ jsx: 'solid', disableBuiltinTransform: false });
    const keepBuiltinCfg = keepBuiltinPlugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.equal(keepBuiltinCfg.optimizeDeps, undefined);

    // Respects user optimizeDeps.exclude (only emits missing) and ssr.noExternal: true
    const respectCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      {
        root: tmp,
        optimizeDeps: { exclude: ['@solidjs/router', 'other-pkg'] },
        ssr: { noExternal: true },
      },
      { command: 'build', mode: 'production' },
    );
    assert.deepEqual(respectCfg.optimizeDeps, {
      exclude: ['@solidjs/dev-jsx', 'top-level-solid.ui+pkg', 'transitive-solid-ui'],
    });
    assert.equal(respectCfg.ssr, undefined);

    // Merges existing ssr.noExternal string, RegExp, and array without duplicating existing entries
    const mergeStrCfg = plugin.config(
      { root: tmp, ssr: { noExternal: 'custom-pkg' } },
      { command: 'build', mode: 'production' },
    );
    assert.deepEqual(mergeStrCfg.ssr.noExternal, ['@solidjs/dev-jsx', '@solidjs/router', 'top-level-solid.ui+pkg', 'transitive-solid-ui']);

    const mergeExactStrCfg = plugin.config(
      { root: tmp, ssr: { noExternal: '@solidjs/router' } },
      { command: 'build', mode: 'production' },
    );
    assert.equal(mergeExactStrCfg.ssr.noExternal.includes('@solidjs/router'), false);

    const stickyRe = /@solidjs\//g;
    stickyRe.lastIndex = 3;
    const mergeReCfg = plugin.config(
      { root: tmp, ssr: { noExternal: stickyRe } },
      { command: 'build', mode: 'production' },
    );
    assert.deepEqual(mergeReCfg.ssr.noExternal, ['top-level-solid.ui+pkg', 'transitive-solid-ui']);
    assert.equal(stickyRe.lastIndex, 3);

    const mergeArrCfg = plugin.config(
      { root: tmp, ssr: { noExternal: ['@solidjs/router', 'custom-pkg'] } },
      { command: 'build', mode: 'production' },
    );
    assert.deepEqual(mergeArrCfg.ssr.noExternal, ['@solidjs/dev-jsx', 'top-level-solid.ui+pkg', 'transitive-solid-ui']);

    // Vite 7 esbuild.exclude also matches Solid JSX packages and sets optimizeDeps.exclude (not rolldownOptions)
    const v7Cfg = plugin.config.call(
      { meta: { viteVersion: '7.2.0' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.ok(v7Cfg && v7Cfg.esbuild && v7Cfg.esbuild.exclude instanceof RegExp);
    assert.equal(v7Cfg.esbuild.exclude.test(routerFile), true);
    assert.equal(v7Cfg.esbuild.exclude.test(pnpmRouterFile), true);
    assert.equal(v7Cfg.esbuild.exclude.test(nestedReactFile), false);
    assert.equal(v7Cfg.esbuild.exclude.test(reactPkgFile), false);
    assert.deepEqual(v7Cfg.optimizeDeps, {
      exclude: ['@solidjs/dev-jsx', '@solidjs/router', 'top-level-solid.ui+pkg', 'transitive-solid-ui'],
    });

    // options.include / options.exclude skip optimizeDeps, ssr.noExternal, and test.server.deps.inline consistently
    for (const filterOpt of [{ include: /src/ }, { exclude: /vendor/ }]) {
      const filteredPlugin = pulsec({ jsx: 'solid', ...filterOpt });
      const filteredCfg = filteredPlugin.config.call(
        { meta: { viteVersion: '8.3.5' } },
        { root: tmp },
        { command: 'serve', mode: 'test' },
      );
      assert.equal(filteredCfg.oxc, undefined);
      assert.equal(filteredCfg.optimizeDeps, undefined);
      assert.equal(filteredCfg.ssr, undefined);
      assert.equal(filteredCfg.test, undefined);
      assert.ok(filteredCfg.resolve && filteredCfg.resolve.conditions);
    }

    // Incompatible root tsconfig still excludes Solid JSX packages from oxc so React JSX never leaks in
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { useDefineForClassFields: false },
    }));
    const incompatCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.ok(incompatCfg && incompatCfg.oxc && incompatCfg.oxc.exclude instanceof RegExp);
    assert.equal(incompatCfg.oxc.exclude.test(routerFile), true);
    assert.equal(incompatCfg.oxc.exclude.test(pnpmRouterFile), true);
    assert.equal(incompatCfg.oxc.exclude.test(nestedReactFile), false);
    assert.equal(incompatCfg.oxc.exclude.test(path.join(tmp, 'src', 'app.ts')), false);

    // Actual transform() compiles both standard and pnpm @solidjs/router .jsx files to Solid DOM output
    const routerOut = plugin.transform(routerCode, routerFile);
    assert.ok(routerOut, 'standard @solidjs/router/dist/components.jsx must be transformed');
    assert.match(routerOut.code, /solid-js\/web/);
    assert.doesNotMatch(routerOut.code, /react\/jsx-runtime/);

    const pnpmOut = plugin.transform(routerCode, pnpmRouterFile);
    assert.ok(pnpmOut, 'pnpm @solidjs/router/dist/routers/components.jsx must be transformed');
    assert.match(pnpmOut.code, /solid-js\/web/);
    assert.doesNotMatch(pnpmOut.code, /react\/jsx-runtime/);

    // Class inside Solid JSX node_modules file still transforms despite router's local tsconfig.json
    const routerClassOut = plugin.transform('export class Helper { x = 1; }\nexport const View = () => <div/>;\n', path.join(routerDist, 'helper.jsx'));
    assert.ok(routerClassOut);
    assert.match(routerClassOut.code, /solid-js\/web/);

    // solid-js, nested react-widget, and non-Solid React node_modules files remain skipped
    assert.equal(plugin.transform('export const x = 1;\n', solidJsFile), null);
    assert.equal(plugin.transform('export const x = () => <div/>;\n', solidJsFakeJsx), null);
    assert.equal(plugin.transform('export const Card = () => <div>react</div>;\n', reactPkgFile), null);
    assert.equal(plugin.transform('export const Widget = () => <div>react</div>;\n', nestedReactFile), null);

    // Non-solid plugin mode must NOT transform @solidjs/router/dist/components.jsx
    const reactPlugin = pulsec();
    assert.equal(reactPlugin.transform(routerCode, routerFile), null);

    // Test mode in @pulsec/vite also populates test.server.deps.inline
    const testModeCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(testModeCfg.test, {
      server: {
        deps: {
          inline: ['@solidjs/dev-jsx', '@solidjs/router', 'top-level-solid.ui+pkg', 'transitive-solid-ui'],
        },
      },
    });
  } finally {
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite Solid package detection rejects unsafe multi-segment names and prioritizes runtime deps over large devDependencies', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-solid-prio-'));
  try {
    const devDeps = {};
    for (let i = 0; i < 520; i++) {
      const name = `dev-noise-${i}`;
      devDeps[name] = '1.0.0';
      const dir = path.join(tmp, 'node_modules', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
    }
    // Unsafe multi-segment names that look like Solid JSX packages must be ignored.
    const unsafeDeps = {
      'foo/bar': '1.0.0',
      '@scope/pkg/sub': '1.0.0',
      '@scope': '1.0.0',
      '@/pkg': '1.0.0',
    };
    for (const rel of ['foo/bar', '@scope/pkg/sub', '@scope']) {
      const dir = path.join(tmp, 'node_modules', ...rel.split('/'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: rel,
        solid: './dist/index.jsx',
      }));
    }

    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'prio-app',
      dependencies: {
        'runtime-wrapper': '1.0.0',
        ...unsafeDeps,
      },
      devDependencies: devDeps,
    }));

    const wrapperDir = path.join(tmp, 'node_modules', 'runtime-wrapper');
    const transitiveDir = path.join(wrapperDir, 'node_modules', 'transitive-solid-runtime');
    fs.mkdirSync(transitiveDir, { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, 'package.json'), JSON.stringify({
      name: 'runtime-wrapper',
      dependencies: { 'transitive-solid-runtime': '1.0.0' },
    }));
    fs.writeFileSync(path.join(transitiveDir, 'package.json'), JSON.stringify({
      name: 'transitive-solid-runtime',
      exports: { '.': { solid: './dist/index.jsx' } },
    }));

    const plugin = pulsec({ jsx: 'solid' });
    const cfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.deepEqual(cfg.ssr, { noExternal: ['transitive-solid-runtime'] });
    assert.deepEqual(cfg.optimizeDeps, { exclude: ['transitive-solid-runtime'] });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite omits resolveId/load hooks when jsx !== solid and delegates Vite 8 production builds to Rolldown OXC', () => {
  const plugin = pulsec();
  assert.equal(plugin.resolveId, undefined);
  assert.equal(plugin.load, undefined);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite8-build-'));
  try {
    const buildCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.equal(buildCfg, undefined, 'Vite 8 production build must not disable Rolldown OXC');
    assert.equal(
      plugin.transform('export const x: number = 1;\n', path.join(tmp, 'src', 'index.ts')),
      null,
      'Vite 8 production build passthrough must skip JS transform hook',
    );

    // Dev serve still activates pulsec transform
    const serveCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp },
      { command: 'serve', mode: 'development' },
    );
    assert.ok(serveCfg && serveCfg.oxc && serveCfg.oxc.exclude instanceof RegExp);
    const out = plugin.transform('export const x: number = 1;\n', path.join(tmp, 'src', 'index.ts'));
    assert.ok(out && /export const x\s*=\s*1;/.test(out.code));

    // Re-calling config() with oxc: false resets passthrough state
    plugin.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    plugin.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp, oxc: false },
      { command: 'build', mode: 'production' },
    );
    const afterOxcFalse = plugin.transform('export const y: number = 2;\n', path.join(tmp, 'src', 'index.ts'));
    assert.ok(afterOxcFalse && /export const y\s*=\s*2;/.test(afterOxcFalse.code));

    // configResolved({ oxc: false }) also cancels passthrough
    plugin.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    plugin.configResolved({ command: 'build', oxc: false });
    const afterResolvedFalse = plugin.transform('export const z: number = 3;\n', path.join(tmp, 'src', 'index.ts'));
    assert.ok(afterResolvedFalse && /export const z\s*=\s*3;/.test(afterResolvedFalse.code));

    // Explicit tsconfig or includeNodeModules disables Vite 8 build passthrough
    const withTsconfig = pulsec({ tsconfig: false });
    const withTsconfigCfg = withTsconfig.config.call(
      { meta: { viteVersion: '8.3.5', rolldownVersion: '1.0.0' } },
      { root: tmp },
      { command: 'build', mode: 'production' },
    );
    assert.ok(withTsconfigCfg && withTsconfigCfg.oxc && withTsconfigCfg.oxc.exclude instanceof RegExp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('@pulsec/vite warns when jsx: solid is used with solid-js 2.x', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vite-solid2-'));
  const prevWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const solidDir = path.join(tmp, 'node_modules', 'solid-js');
    fs.mkdirSync(solidDir, { recursive: true });
    fs.writeFileSync(path.join(solidDir, 'package.json'), JSON.stringify({ name: 'solid-js', version: '2.0.0' }));
    const plugin = pulsec({ jsx: 'solid' });
    plugin.config({ root: tmp }, { command: 'build', mode: 'production' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /solid-js@2\.0\.0/);
    assert.match(warnings[0], /Solid 1\.x/);
  } finally {
    console.warn = prevWarn;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('explicit TSX delegates jsxInject only when the builtin handles the id', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-inject-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'other.json'), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
  for (const excluded of [false, true]) {
    const plugin = pulsec({ tsconfig: 'other.json' });
    plugin.configResolved({ root, oxc: { jsxInject: 'setup()', exclude: excluded ? /\.tsx$/ : /\.ts$/ } });
    const result = await plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
    assert.equal(result.code.match(/setup\(\)/g)?.length ?? 0, excluded ? 1 : 0);
  }
});

for (const relation of ['direct', 'extends', 'references']) {
  test(`explicit TSX reloads the runtime after editing ${relation}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-edit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const config = relation === 'direct' ? 'other.json' : 'base.json';
    if (relation !== 'direct') fs.writeFileSync(path.join(root, 'other.json'), JSON.stringify(
      relation === 'extends' ? { extends: './base' } : { files: [], references: [{ path: './base.json' }] }));
    const plugin = pulsec({ tsconfig: 'other.json' });
    for (const jsxImportSource of ['react', 'preact']) {
      fs.writeFileSync(path.join(root, config), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource } }));
      if (jsxImportSource === 'react') plugin.config({ root });
      const result = await plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
      assert.ok(result.code.includes(jsxImportSource + '/jsx'));
    }
  });
}

test('explicit false decorator options keep delegated JSX under plugin control in Vite 8 builds', async () => {
  for (const options of [{ experimentalDecorators: false }, { emitDecoratorMetadata: false }]) {
    const plugin = pulsec(options);
    plugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: emptyRoot, oxc: { jsx: { importSource: 'preact' } } }, { command: 'build' });
    assert.ok(await plugin.transform('export const app = <div/>', path.join(emptyRoot, 'app.tsx')));
  }
});

test('delegated TSX honors experimentalDecorators false over a legacy project', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-decorators-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"experimentalDecorators":true,"jsxImportSource":"preact","jsx":"react-jsx"}}');
  const plugin = pulsec({ experimentalDecorators: false });
  plugin.config({ root });
  const result = await plugin.transform('@dec export class App {}', path.join(root, 'app.tsx'));
  assert.match(result.code, /@dec\b/);
});

for (const filters of [{ include: '**/*.tsx' }, { include: /\.ts$/, jsxRefreshInclude: '**/*.tsx' }]) {
  test('Vite injects once with ' + Object.keys(filters).join('/'), async t => {
    const { resolveConfig } = await import('vite');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-filter-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'other.json'), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    const plugin = pulsec({ tsconfig: 'other.json' });
    const config = await resolveConfig({ root, configFile: false, oxc: { ...filters, jsxInject: 'setup()' } }, 'serve');
    plugin.configResolved(config);
    const id = path.join(root, 'app.tsx');
    const result = await plugin.transform('export const app = <div/>', id);
    const hook = config.plugins.find(p => p.name === 'vite:oxc').transform;
    const output = await (typeof hook === 'function' ? hook : hook.handler).call({ environment: { config: config.environments.client }, warn() {} }, result.code, id);
    assert.equal(output.code.match(/setup\(\)/g)?.length, 1);
  });
}

for (const [spec, base] of [['./base', 'base.json'], ['base-config', 'node_modules/base-config/tsconfig.json']]) {
  test('explicit config reloads newly created extends candidate ' + spec, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-base-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'other.json'), JSON.stringify({ extends: spec }));
    const plugin = pulsec({ tsconfig: 'other.json' });
    plugin.config({ root });
    const transform = () => plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
    assert.doesNotMatch((await transform()).code, /preact/);
    fs.mkdirSync(path.dirname(path.join(root, base)), { recursive: true });
    fs.writeFileSync(path.join(root, base), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    assert.match((await transform()).code, /preact\/jsx/);
  });
}

test('implicit config refreshes verbatim imports for identical source', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-implicit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = pulsec({ tsconfig: true });
  for (const verbatimModuleSyntax of [false, true]) {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { verbatimModuleSyntax } }));
    if (!verbatimModuleSyntax) plugin.config({ root });
    const result = await plugin.transform('import {A} from "./side"; export const v=1', path.join(root, 'app.ts'));
    assert.equal(result.code.includes('./side'), verbatimModuleSyntax);
  }
});

test('implicit config stops delegating JSX when the custom runtime is removed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = pulsec();
  const file = path.join(root, 'tsconfig.json');
  const transform = () => plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
  fs.writeFileSync(file, '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
  plugin.configResolved({ root, oxc: {} });
  assert.equal(await transform(), null);
  fs.writeFileSync(file, '{"compilerOptions":{"jsx":"react-jsx"}}');
  assert.match((await transform()).code, /react\/jsx/);
});

test('implicit config picks up a nearer tsconfig', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-nearer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
  const plugin = pulsec();
  plugin.config({ root });
  const transform = () => plugin.transform('import {A} from "./side"; export const v=1', path.join(root, 'src/app.ts'));
  assert.doesNotMatch((await transform()).code, /side/);
  fs.writeFileSync(path.join(root, 'src/tsconfig.json'), '{"compilerOptions":{"verbatimModuleSyntax":true}}');
  assert.match((await transform()).code, /side/);
});

test('classic TSX injects once when excluded from the builtin', async () => {
  for (const excluded of [true, false]) {
    const plugin = pulsec({ jsx: 'classic' });
    plugin.configResolved({ root: emptyRoot, oxc: { jsxInject: 'setup()', exclude: excluded ? /\.tsx$/ : /\.ts$/ } });
    const result = await plugin.transform('export const app = <div/>', path.join(emptyRoot, 'app.tsx'));
    assert.match(result.code, /React\.createElement/);
    assert.equal(result.code.split('setup()').length - 1, Number(excluded));
  }
});

test('standard decorators override inherited metadata', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-meta-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"experimentalDecorators":true,"emitDecoratorMetadata":true}}');
  const plugin = pulsec({ experimentalDecorators: false });
  plugin.config({ root });
  const result = await plugin.transform('@dec export class App {}', path.join(root, 'app.ts'));
  assert.match(result.code, /@dec\b/);
  assert.throws(() => pulsec({ experimentalDecorators: false, emitDecoratorMetadata: true }), /emitDecoratorMetadata/);
});

test('package extends prefers tsconfig field and default config over main', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-field-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'node_modules/base-config');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"extends":"base-config"}');
  fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = {}');
  for (const [name, jsxImportSource] of [['strict.json', 'preact'], ['tsconfig.json', 'fallback']]) {
    fs.writeFileSync(path.join(pkg, name), JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource } }));
  }
  const plugin = pulsec({ tsconfig: 'tsconfig.json' });
  plugin.config({ root });
  for (const [tsconfig, runtime] of [['./strict.json', 'preact'], [undefined, 'fallback']]) {
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ main: 'index.js', tsconfig }));
    const result = await plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
    assert.ok(result.code.includes(runtime + '/jsx'));
  }
});

for (const [name, manifest] of [
  ['exports before tsconfig defaults', { exports: './strict.json', tsconfig: './tsconfig.json' }],
  ['require over import', { exports: { import: './tsconfig.json', require: './strict.json' } }],
  ['strict.json before strict', { tsconfig: './strict' }],
] as const) test('package extends selects ' + name, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-exports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'node_modules/base');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"extends":"base"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(pkg, 'strict'), '{}');
  fs.writeFileSync(path.join(pkg, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(pkg, 'strict.json'), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
  const plugin = pulsec({ tsconfig: 'tsconfig.json' });
  plugin.config({ root });
  const result = await plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
  assert.match(result.code, /preact\/jsx/);
});

test('jsxInject preserves directives and original source positions', async () => {
  const plugin = pulsec({ sourceMap: true });
  plugin.configResolved({ root: emptyRoot, oxc: { jsxInject: 'setup();\nmore()', exclude: /\.tsx$/ } });
  const source = '"use client";"use strict";export const app = 1;';
  const result = await plugin.transform(source, path.join(emptyRoot, 'app.tsx'));
  assert.match(result.code, /^\s*"use client";\s*"use strict";\s*setup\(\)/);
  const lines = result.code.slice(0, result.code.indexOf('export')).split('\n');
  const entry = new SourceMap(result.map).findEntry(lines.length - 1, lines.at(-1).length);
  assert.equal(entry.originalLine, 0);
  assert.equal(entry.originalColumn, source.indexOf('export'));
});

for (const [name, target] of [
  ['missing target', './strict.json'],
  ['types first', { '.': { types: './strict.json', require: './fallback.json' } }],
  ['pattern', { './configs/*': { types: './*.json', require: './fallback.json' } }],
  ['require first', { require: './strict.json', types: './fallback.json' }],
] as const) {
  test('package config exports ' + name, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-exports-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pkg = path.join(root, 'node_modules/base');
    fs.mkdirSync(pkg, { recursive: true });
    const spec = name === 'pattern' ? 'base/configs/strict' : 'base';
    fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ extends: spec }));
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ exports: target }));
    fs.writeFileSync(path.join(pkg, 'fallback.json'), '{}');
    const plugin = pulsec({ tsconfig: 'tsconfig.json' });
    plugin.config({ root });
    const render = () => plugin.transform('export const app = <div/>', path.join(root, 'app.tsx'));
    if (name === 'missing target') assert.doesNotMatch((await render()).code, /preact\/jsx/);
    fs.writeFileSync(path.join(pkg, 'strict.json'), '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    assert.match((await render()).code, /preact\/jsx/);
  });
}
