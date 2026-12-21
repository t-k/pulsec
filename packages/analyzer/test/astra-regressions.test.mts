import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeModule,
  analyzeBatch,
  buildDependencyGraph,
  createAnalyzerCache,
  createResolver,
} from '../dist/index.mjs';

test('Astra R1: regex after control header vs division after identifier inside SIMD body', () => {
  const src1 = `export function f(ok: boolean, s: string) { if (ok) /require("ghost")/.test(s); }`;
  const r1 = analyzeModule(src1, { file: 'a.ts' });
  assert.equal(r1.requires.length, 0);

  const src2 = `export function f(x: number) { return x / require("real-module"); }`;
  const r2 = analyzeModule(src2, { file: 'b.ts' });
  assert.equal(r2.requires.length, 1);
  assert.equal(r2.requires[0].specifier, 'real-module');
});

test('Astra R1: JSX attribute expressions detect deps and JSX child text ignores pseudo-requires', () => {
  const src = `
export function App() {
  return (
    <div>
      <Button onClick={() => import("./dialog.js")} />
      {1} require("ghost")
    </div>
  );
}
`;
  const res = analyzeModule(src, { file: 'App.tsx' });
  assert.deepEqual(res.dynamicImports.map(d => d.specifier), ['./dialog.js']);
  assert.deepEqual(res.requires, []);
});

test('Astra R1: nested deps inside dynamic import(), destructuring defaults, and multi-declarator exports', () => {
  const src1 = `export async function f() { return import(require("./name.cjs")); }`;
  const r1 = analyzeModule(src1, { file: 'a.ts' });
  assert.equal(r1.dynamicImports.length, 1);
  assert.equal(r1.dynamicImports[0].isDynamic, true);
  assert.equal(r1.requires.length, 1);
  assert.equal(r1.requires[0].specifier, './name.cjs');

  const src2 = `export async function g() { return import(\`./dir/\${await import("./inner.js")}\`); }`;
  const r2 = analyzeModule(src2, { file: 'b.ts' });
  assert.equal(r2.dynamicImports.length, 2);
  assert.ok(r2.dynamicImports.some(d => d.specifier === './inner.js'));

  const src3 = `export const { a = require("./dep.cjs") } = obj;\nexport const x = 1, y = 2;\n`;
  const r3 = analyzeModule(src3, { file: 'c.ts' });
  assert.deepEqual(r3.exports.map(e => e.name), ['a', 'x', 'y']);
  assert.deepEqual(r3.requires.map(r => r.specifier), ['./dep.cjs']);
});

test('Astra R1: deep malformed array destructuring terminates without hanging', () => {
  const deep = `export const ${'['.repeat(24)} a ${']'.repeat(24)} = x;\nexport const ok = 1;\n`;
  const res = analyzeModule(deep, { file: 'deep.ts' });
  assert.ok(res.exports.some(e => e.name === 'ok'));
});

test('Astra R1: TS type-position import() is classified as type import, and call initializer marks sideEffectFreeHint false', () => {
  const src = `
export type T = import("./types.js").T;
export const x = register();
`;
  const res = analyzeModule(src, { file: 't.ts' });
  assert.equal(res.dynamicImports.length, 0);
  assert.equal(res.imports.length, 1);
  assert.equal(res.imports[0].kind, 'type');
  assert.equal(res.imports[0].specifier, './types.js');
  assert.equal(res.sideEffectFreeHint, false);
});

test('Astra R1: Unicode NBSP keyword boundary and escaped string specifier unescaping', () => {
  const src = `import\u00A0{ a } from './\\u0061.js';\nexport const out = a;\n`;
  const res = analyzeModule(src, { file: 'u.ts' });
  assert.equal(res.imports.length, 1);
  assert.equal(res.imports[0].specifier, './a.js');
  assert.equal(res.imports[0].bindings[0].local, 'a');
});

test('Astra R1: conditional package exports (import vs require, manifest order, strict unexported blocking)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-exports-'));
  try {
    fs.mkdirSync(path.join(tmp, 'node_modules/dual-pkg/dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules/dual-pkg/package.json'), JSON.stringify({
      name: 'dual-pkg',
      exports: {
        '.': {
          import: './dist/index.mjs',
          require: './dist/index.cjs',
        },
      },
    }));
    fs.writeFileSync(path.join(tmp, 'node_modules/dual-pkg/dist/index.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmp, 'node_modules/dual-pkg/dist/index.cjs'), 'module.exports = { x: 1 };\n');
    fs.writeFileSync(path.join(tmp, 'node_modules/dual-pkg/dist/private.js'), 'export const secret = 1;\n');
    fs.writeFileSync(path.join(tmp, 'entry.ts'), `import 'dual-pkg';\nconst c = require('dual-pkg');\n`);

    const resolver = createResolver({ resolveNodeModules: true });
    const entry = path.join(tmp, 'entry.ts');
    assert.ok(resolver.resolve(entry, 'dual-pkg', 'import').path.endsWith('/dist/index.mjs'));
    assert.ok(resolver.resolve(entry, 'dual-pkg', 'require').path.endsWith('/dist/index.cjs'));
    // Unexported subpath must NOT resolve even though physical file exists
    assert.equal(resolver.resolve(entry, 'dual-pkg/dist/private.js', 'import').path, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra R1: cache isolates native analysis options (cjs:true vs cjs:false)', () => {
  const files = {
    'entry.ts': `const dep = require('./dep.cjs'); export const x = dep;`,
    'dep.cjs': `module.exports = 1;`,
  };
  const cache = createAnalyzerCache();
  const g1 = buildDependencyGraph({ entry: 'entry.ts', files, cache, cjs: true });
  assert.equal(g1.nodes.size, 2);

  const g2 = buildDependencyGraph({ entry: 'entry.ts', files, cache, cjs: false });
  assert.equal(g2.nodes.size, 1);
});

test('Astra R1: incremental update resolves newly created unresolved targets and cleans up deleted targets', () => {
  const files = {
    'entry.ts': `import { n } from './new.js'; export const main = n;`,
  };
  const graph = buildDependencyGraph({ entry: 'entry.ts', files });
  assert.equal(graph.nodes.size, 1);
  assert.equal(graph.edges[0].resolved, false);

  // Add new.ts without editing entry.ts -> entry.ts edge must re-resolve to new.ts!
  graph.update('new.ts', {
    files: { 'new.ts': `export const n = 42;` },
  });
  assert.equal(graph.nodes.size, 2);
  assert.equal(graph.nodes.has('new.ts'), true);
  assert.equal(graph.getDependents('new.ts')[0], 'entry.ts');

  // Delete new.ts without editing entry.ts -> entry.ts edge must become unresolved!
  graph.update('new.ts', {
    files: { 'new.ts': null },
  });
  assert.equal(graph.nodes.size, 1);
  assert.equal(graph.nodes.has('new.ts'), false);
  assert.equal(graph.edges[0].resolved, false);
});

test('Astra R1: export * does not mark default export as used', () => {
  const files = {
    'entry.ts': `export * from './child.js';`,
    'child.ts': `export const named = 1;\nexport default function def() {}\n`,
  };
  const graph = buildDependencyGraph({ entry: 'entry.ts', files });
  const unused = graph.findUnusedExports();
  assert.deepEqual(unused.map(u => `${u.file}:${u.name}`), ['child.ts:default']);
});

test('Astra R1: deep dependency chain (5000 nodes) topologicalOrder and findCycles do not overflow stack', () => {
  const N = 5000;
  const files = {};
  for (let i = 0; i < N; i++) {
    files[`m${i}.ts`] = i + 1 < N
      ? `import { v as v${i + 1} } from './m${i + 1}.js'; export const v = v${i + 1};`
      : `export const v = 1;`;
  }
  const graph = buildDependencyGraph({ entry: 'm0.ts', files });
  assert.equal(graph.nodes.size, N);
  const topo = graph.topologicalOrder();
  assert.equal(topo.length, N);
  assert.equal(topo[0], `m${N - 1}.ts`);
  assert.equal(topo[N - 1], 'm0.ts');
  assert.deepEqual(graph.findCycles(), []);
});

test('Astra R2: export const ASI, comparison <, regex, template, JSX, and sideEffectFreeHint', () => {
  // Semicolonless consecutive declarations + import
  const r1 = analyzeModule(`export const a = 1\nexport const b = 2\nimport "./setup.js"\n`, { file: 'a.ts' });
  assert.deepEqual(r1.exports.map(e => e.name), ['a', 'b']);
  assert.deepEqual(r1.imports.map(i => i.specifier), ['./setup.js']);

  // Comparison < inside initializer does not swallow following export
  const r2 = analyzeModule(`export const a = x < y; export const b = 2;\n`, { file: 'b.ts' });
  assert.deepEqual(r2.exports.map(e => e.name), ['a', 'b']);

  // Template interpolation, regex, and JSX inside export const initializers
  const r3 = analyzeModule(
    `export const t = \`\${require("real")}\`;\nexport const pat = /require("ghost")/;\nexport const el = <p>require("ghost")</p>;\n`,
    { file: 'c.tsx' }
  );
  assert.deepEqual(r3.requires.map(r => r.specifier), ['real']);

  // Side effects inside array literal and dynamic import initializer
  assert.equal(analyzeModule(`export const xs = [register()];\n`, { file: 'd.ts' }).sideEffectFreeHint, false);
  assert.equal(analyzeModule(`export const p = import("runtime");\n`, { file: 'e.ts' }).sideEffectFreeHint, false);
});

test('Astra R2: control header comment, obj.if(), throw /re/, JSX child self-closing & < comparison', () => {
  const r1 = analyzeModule(`export function f(ok: boolean, s: string) { if (ok) /* comment */ /require("ghost")/.test(s); }`, { file: 'a.ts' });
  assert.deepEqual(r1.requires, []);

  const r2 = analyzeModule(`export function f(obj: any, ok: boolean) { return obj.if(ok) / require("real"); }`, { file: 'b.ts' });
  assert.deepEqual(r2.requires.map(r => r.specifier), ['real']);

  const r3 = analyzeModule(`export function f() { const pad = 1234567890123456; throw /require("ghost")/; }`, { file: 'c.ts' });
  assert.deepEqual(r3.requires, []);

  const r4 = analyzeModule(`export function C(ok: boolean, a: number, b: number) { return <div>{ok ? <B/> : import("real")}{a<b ? import("x") : null}</div>; }`, { file: 'd.tsx' });
  assert.deepEqual(r4.dynamicImports.map(d => d.specifier), ['real', 'x']);
});

test('Astra R2: multiline export type import(), const type annotation import(), BOM/NBSP leading import, dynamic import end', () => {
  const r1 = analyzeModule(`export type T =\n  import("./types.js").T;\nconst x: import("./types2.js").T = value;\n`, { file: 'a.ts' });
  assert.equal(r1.dynamicImports.length, 0);
  assert.deepEqual(r1.imports.map(i => ({ s: i.specifier, k: i.kind })), [
    { s: './types.js', k: 'type' },
    { s: './types2.js', k: 'type' },
  ]);

  const bomSrc = `\uFEFFimport "./boot.js";\n`;
  assert.deepEqual(analyzeModule(bomSrc, { file: 'bom.ts' }).imports.map(i => i.specifier), ['./boot.js']);

  const nbspSrc = `\u00A0import "./boot2.js";\n`;
  assert.deepEqual(analyzeModule(nbspSrc, { file: 'nbsp.ts' }).imports.map(i => i.specifier), ['./boot2.js']);

  const dynSrc = `const p = import(pathVar);\n`;
  const dr = analyzeModule(dynSrc, { file: 'dyn.ts' });
  assert.equal(dynSrc.slice(dr.dynamicImports[0].start, dr.dynamicImports[0].end), 'import(pathVar)');
});

test('Astra R2: update() detects higher-priority pkg.ts over pkg/index.ts, reloads tsconfig, and exports wildcard specificity + default condition', () => {
  // Higher-priority file shadowing directory index
  const files = {
    'entry.ts': `import { v } from './pkg'; export const out = v;`,
    'pkg/index.ts': `export const v = 'dir';`,
  };
  const g = buildDependencyGraph({ entry: 'entry.ts', files });
  assert.equal(g.getDependencies('entry.ts')[0], 'pkg/index.ts');

  g.update('pkg.ts', { files: { 'pkg.ts': `export const v = 'file';` } });
  assert.equal(g.getDependencies('entry.ts')[0], 'pkg.ts');
  assert.equal(g.nodes.has('pkg/index.ts'), false);

  // Exports wildcard specificity (`./*.js` beats `./*`) & default fallback with custom conditions
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-r2-'));
  try {
    fs.mkdirSync(path.join(tmp, 'node_modules/p/dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules/p/package.json'), JSON.stringify({
      name: 'p',
      exports: {
        '.': { default: './dist/def.mjs' },
        './*': './dist/generic.mjs',
        './*.js': './dist/specific.mjs',
      },
    }));
    fs.writeFileSync(path.join(tmp, 'node_modules/p/dist/def.mjs'), 'export const d = 1;\n');
    fs.writeFileSync(path.join(tmp, 'node_modules/p/dist/generic.mjs'), 'export const g = 1;\n');
    fs.writeFileSync(path.join(tmp, 'node_modules/p/dist/specific.mjs'), 'export const s = 1;\n');

    const res = createResolver({ resolveNodeModules: true, conditions: ['browser'] });
    const entry = path.join(tmp, 'entry.ts');
    assert.ok(res.resolve(entry, 'p').path.endsWith('/dist/def.mjs'));
    assert.ok(res.resolve(entry, 'p/a.js').path.endsWith('/dist/specific.mjs'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
