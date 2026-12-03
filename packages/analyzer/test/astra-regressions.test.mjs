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
} from '../src/index.mjs';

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
