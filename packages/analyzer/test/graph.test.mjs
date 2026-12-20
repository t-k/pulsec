import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDependencyGraph,
  createAnalyzerCache,
  createResolver,
} from '../dist/index.mjs';

test('O7: resolver supports relative, .js->.ts remap, index, tsconfig paths/baseUrl, package.json exports/imports, external', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-resolver-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src/utils'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'node_modules/my-pkg/dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'export const root = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src/utils/index.ts'), 'export const u = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src/helper.tsx'), 'export const H = () => <div/>;\n');
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), `{
      // JSONC comment
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@/*": ["src/*"],
        },
      }
    }`);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      imports: { '#internal/*': './src/*' },
    }));
    fs.writeFileSync(path.join(tmp, 'node_modules/my-pkg/package.json'), JSON.stringify({
      name: 'my-pkg',
      exports: {
        '.': { import: './dist/index.mjs', require: './dist/index.cjs' },
        './sub': './dist/sub.mjs',
      },
    }));
    fs.writeFileSync(path.join(tmp, 'node_modules/my-pkg/dist/index.mjs'), 'export const p = 1;\n');
    fs.writeFileSync(path.join(tmp, 'node_modules/my-pkg/dist/sub.mjs'), 'export const s = 2;\n');

    const resolver = createResolver({
      tsconfig: path.join(tmp, 'tsconfig.json'),
      resolveNodeModules: true,
      external: ['react'],
    });
    const from = path.join(tmp, 'src/index.ts');

    // Relative directory index
    assert.ok(resolver.resolve(from, './utils').path.endsWith('/src/utils/index.ts'));
    // TS ESM .js -> .tsx remap
    assert.ok(resolver.resolve(from, './helper.js').path.endsWith('/src/helper.tsx'));
    // tsconfig paths
    assert.ok(resolver.resolve(from, '@/utils').path.endsWith('/src/utils/index.ts'));
    // package.json #imports
    assert.ok(resolver.resolve(from, '#internal/helper.js').path.endsWith('/src/helper.tsx'));
    // node_modules package.json exports
    assert.ok(resolver.resolve(from, 'my-pkg').path.endsWith('/node_modules/my-pkg/dist/index.mjs'));
    assert.ok(resolver.resolve(from, 'my-pkg/sub').path.endsWith('/node_modules/my-pkg/dist/sub.mjs'));
    // node builtin & external
    assert.deepEqual(resolver.resolve(from, 'node:fs'), { path: null, external: true, builtin: true });
    assert.deepEqual(resolver.resolve(from, 'react/jsx-runtime'), { path: null, external: true, builtin: false });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('O8: topologicalOrder, Tarjan findCycles, getAffectedModules, getReachableModules, findUnusedExports', () => {
  const files = {
    'src/entry.ts': `
      import { used } from './a.js';
      import type { OnlyType } from './types.js';
      export const main = used;
    `,
    'src/a.ts': `
      import { bVal } from './b.js';
      export const used = bVal + 1;
      export const deadExport = 42;
    `,
    'src/b.ts': `
      export const bVal = 10;
    `,
    'src/types.ts': `
      export interface OnlyType { id: string; }
      export type UnusedType = number;
    `,
  };

  const graph = buildDependencyGraph({ entry: 'src/entry.ts', files });
  assert.equal(graph.nodes.size, 4);
  assert.deepEqual(graph.findCycles(), []);

  // Topological order: b before a before entry
  const topo = graph.topologicalOrder();
  assert.ok(topo.indexOf('src/b.ts') < topo.indexOf('src/a.ts'));
  assert.ok(topo.indexOf('src/a.ts') < topo.indexOf('src/entry.ts'));

  // Affected modules from b.ts -> b, a, entry
  const affected = graph.getAffectedModules('src/b.ts');
  assert.deepEqual(new Set(affected), new Set(['src/b.ts', 'src/a.ts', 'src/entry.ts']));

  // Affected modules from types.ts: with vs without includeTypeOnly
  assert.deepEqual(
    new Set(graph.getAffectedModules('src/types.ts', { includeTypeOnly: true })),
    new Set(['src/types.ts', 'src/entry.ts'])
  );
  assert.deepEqual(
    new Set(graph.getAffectedModules('src/types.ts', { includeTypeOnly: false })),
    new Set(['src/types.ts'])
  );

  // Unused exports detection
  const unused = graph.findUnusedExports();
  const unusedNames = unused.map(u => `${u.file}:${u.name}`).sort();
  assert.deepEqual(unusedNames, ['src/a.ts:deadExport', 'src/types.ts:UnusedType']);

  // Cycle detection (including mutual cycle & self-loop)
  const cyclic = buildDependencyGraph({
    entry: 'a.ts',
    files: {
      'a.ts': `import { b } from './b.js'; export const a = b;`,
      'b.ts': `import { c } from './c.js'; export const b = c;`,
      'c.ts': `import { a } from './a.js'; import './self.js'; export const c = a;`,
      'self.ts': `import './self.js'; export const s = 1;`,
    },
  });
  const cycles = cyclic.findCycles();
  assert.equal(cycles.length, 2);
  const sizes = cycles.map(c => c.length).sort((x, y) => x - y);
  assert.deepEqual(sizes, [1, 3]);
});

test('O9: incremental update & cache coherence match full rebuild', () => {
  const files = {
    'entry.ts': `import { a } from './a.js'; export const main = a;`,
    'a.ts': `import { b } from './b.js'; export const a = b;`,
    'b.ts': `export const b = 1;`,
    'c.ts': `export const c = 2;`,
  };
  const cache = createAnalyzerCache();
  const graph = buildDependencyGraph({ entry: 'entry.ts', files, cache });
  assert.equal(graph.nodes.size, 3);
  assert.equal(graph.nodes.has('c.ts'), false);

  // Change a.ts to import c.ts instead of b.ts -> b.ts should be pruned, c.ts added!
  graph.update('a.ts', {
    files: {
      'a.ts': `import { c } from './c.js'; export const a = c;`,
    },
  });

  const fullRebuild = buildDependencyGraph({
    entry: 'entry.ts',
    files: {
      ...files,
      'a.ts': `import { c } from './c.js'; export const a = c;`,
    },
  });

  assert.deepEqual(new Set(graph.nodes.keys()), new Set(fullRebuild.nodes.keys()));
  assert.equal(graph.nodes.has('b.ts'), false);
  assert.equal(graph.nodes.has('c.ts'), true);
  assert.deepEqual(graph.getDependents('b.ts'), []);
  assert.deepEqual(graph.getDependents('c.ts'), ['a.ts']);
  assert.deepEqual(graph.getAffectedModules('c.ts'), ['c.ts', 'a.ts', 'entry.ts']);
});
