import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeModule,
  buildDependencyGraph,
  createResolver,
} from '../src/index.mjs';

test('static edges preserve original source order across mixed re-export and import', () => {
  const graph = buildDependencyGraph({
    entry: 'entry.js',
    files: {
      'entry.js': "export * from './a.js';\nimport './b.js';\nexport { c } from './c.js';\nimport './d.js';\n",
      'a.js': 'export const a = 1;\n',
      'b.js': 'export const b = 2;\n',
      'c.js': 'export const c = 3;\n',
      'd.js': 'export const d = 4;\n',
    },
  });
  const deps = graph.getDependencies('entry.js');
  assert.deepEqual(deps, ['a.js', 'b.js', 'c.js', 'd.js']);
  const topo = graph.topologicalOrder();
  assert.deepEqual(topo, ['a.js', 'b.js', 'c.js', 'd.js', 'entry.js']);
});

test('runtimeOnly resolver excludes .d.ts files from resolution', () => {
  const files = {
    'entry.ts': "import { x } from './types.js';\n",
    'types.d.ts': 'export declare const x: number;\n',
    'real.ts': 'export const y = 1;\n',
  };
  const typeResolver = createResolver({ fileMap: files });
  assert.equal(typeResolver.resolve('entry.ts', './types.js').path, 'types.d.ts');

  const runtimeResolver = createResolver({ fileMap: files, runtimeOnly: true });
  assert.equal(runtimeResolver.resolve('entry.ts', './types.js').path, null);
  assert.equal(runtimeResolver.resolve('entry.ts', './real.js').path, 'real.ts');
});

test('resolveSideEffects handles boolean and glob array patterns from nearest package.json', () => {
  const files = {
    'package.json': JSON.stringify({ sideEffects: false }),
    'src/pure.js': 'export const a = 1;\n',
    'pkg-glob/package.json': JSON.stringify({ sideEffects: ['*.css', './init/**/*.js'] }),
    'pkg-glob/a.js': 'export const a = 1;\n',
    'pkg-glob/style.css': 'body {}',
    'pkg-glob/init/sub/boot.js': 'globalThis.booted = true;\n',
    'pkg-true/package.json': JSON.stringify({ sideEffects: true }),
    'pkg-true/x.js': 'export const x = 1;\n',
  };
  const resolver = createResolver({ fileMap: files });
  assert.equal(resolver.resolveSideEffects('src/pure.js'), false);
  assert.equal(resolver.resolveSideEffects('pkg-glob/a.js'), false);
  assert.equal(resolver.resolveSideEffects('pkg-glob/style.css'), true);
  assert.equal(resolver.resolveSideEffects('pkg-glob/init/sub/boot.js'), true);
  assert.equal(resolver.resolveSideEffects('pkg-true/x.js'), true);
});

test('analyzeModule detects import.meta.hot and graph computes all-paths HMR boundaries', () => {
  const mod = analyzeModule("if (import.meta.hot) { import.meta.hot.accept(); }\nexport const x = 1;\n");
  assert.equal(mod.importMeta.hasImportMeta, true);
  assert.equal(mod.importMeta.usesHot, true);

  // Case 1: Self-accepting leaf -> update only that leaf
  const g1 = buildDependencyGraph({
    entry: 'main.js',
    files: {
      'main.js': "import { x } from './leaf.js';\nconsole.log(x);\n",
      'leaf.js': "export const x = 1;\nif (import.meta.hot) import.meta.hot.accept();\n",
    },
  });
  const u1 = g1.computeHmrUpdate('leaf.js');
  assert.equal(u1.type, 'update');
  assert.deepEqual(u1.boundaries, [{ file: 'leaf.js', acceptedTargets: ['leaf.js'] }]);

  // Case 2: Diamond where only one branch accepts -> must full-reload!
  const g2 = buildDependencyGraph({
    entry: 'main.js',
    files: {
      'main.js': "import './accepted.js';\nimport './unaccepted.js';\n",
      'accepted.js': "import { v } from './shared.js';\nif (import.meta.hot) import.meta.hot.accept('./shared.js', () => {});\nexport const a = v;\n",
      'unaccepted.js': "import { v } from './shared.js';\nexport const b = v;\n",
      'shared.js': 'export const v = 42;\n',
    },
  });
  const u2 = g2.computeHmrUpdate('shared.js');
  assert.equal(u2.type, 'full-reload');
  assert.equal(u2.boundaries.length, 0);
  assert.ok(u2.unacceptedPaths.length >= 1);

  // Case 3: Diamond where BOTH branches accept -> update with both boundaries!
  const g3 = buildDependencyGraph({
    entry: 'main.js',
    files: {
      'main.js': "import './a.js';\nimport './b.js';\n",
      'a.js': "import { v } from './shared.js';\nif (import.meta.hot) import.meta.hot.accept('./shared.js', () => {});\nexport const a = v;\n",
      'b.js': "import { v } from './shared.js';\nif (import.meta.hot) import.meta.hot.accept(['./shared.js'], () => {});\nexport const b = v;\n",
      'shared.js': 'export const v = 42;\n',
    },
  });
  const u3 = g3.computeHmrUpdate('shared.js');
  assert.equal(u3.type, 'update');
  assert.deepEqual(
    u3.boundaries.map(b => b.file).sort(),
    ['a.js', 'b.js']
  );
});

test('computeChunkGroups handles multi-entry, dynamic imports, and >64 roots via BigInt masks', () => {
  const files = {
    'a.js': "import { s } from './shared.js';\nexport const runA = () => import('./lazy.js').then(() => s);\n",
    'b.js': "import { s } from './shared.js';\nexport const b = s;\n",
    'shared.js': 'export const s = 1;\n',
    'lazy.js': "import { s } from './shared.js';\nexport const l = s + 1;\n",
  };
  const graph = buildDependencyGraph({ entries: ['a.js', 'b.js'], files });
  const cg = graph.computeChunkGroups();
  assert.equal(cg.roots.length, 3); // a.js, b.js, lazy.js
  assert.equal(cg.moduleMasks.get('a.js'), 1n);
  assert.equal(cg.moduleMasks.get('b.js'), 2n);
  assert.equal(cg.moduleMasks.get('lazy.js'), 4n);
  assert.equal(cg.moduleMasks.get('shared.js'), 7n); // reachable from all 3 roots

  // 66 roots (> 64-bit boundary)
  const bigFiles = { 'common.js': 'export const c = 1;\n' };
  const entries = [];
  for (let i = 0; i < 66; i++) {
    const f = `e${i}.js`;
    entries.push(f);
    bigFiles[f] = "import { c } from './common.js';\nexport const v = c;\n";
  }
  const bigGraph = buildDependencyGraph({ entries, files: bigFiles });
  const bigCg = bigGraph.computeChunkGroups();
  assert.equal(bigCg.roots.length, 66);
  const expectedCommonMask = (1n << 66n) - 1n;
  assert.equal(bigCg.moduleMasks.get('common.js'), expectedCommonMask);
});

test('require.resolve edge is distinguished from runtime require', () => {
  const graph = buildDependencyGraph({
    entry: 'entry.cjs',
    files: {
      'entry.cjs': "const p = require.resolve('./dep.cjs');\nconst d = require('./real.cjs');\nmodule.exports = { p, d };\n",
      'dep.cjs': 'module.exports = 1;\n',
      'real.cjs': 'module.exports = 2;\n',
    },
  });
  const node = graph.nodes.get('entry.cjs');
  const depEdge = node.edges.find(e => e.to === 'dep.cjs');
  const realEdge = node.edges.find(e => e.to === 'real.cjs');
  assert.equal(depEdge.isResolve, true);
  assert.equal(realEdge.isResolve, false);
});
