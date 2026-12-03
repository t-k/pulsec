import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeModule,
  analyzeModuleSymbolUsage,
  buildDependencyGraph,
} from '../src/index.mjs';

test('P0: 3-state sideEffectStatus (pure / effectful / unknown) rejects unsafe tree-shaking candidates', () => {
  // Pure declarations
  const pureCases = [
    'export const n: number = 42;\nexport const s = "ok";\nexport const b = true;\nexport const z = null;\n',
    'export function add(a: number, b: number): number { return a + b; }\n',
    'export interface User { id: number; }\nexport type ID = string;\n',
    'export { foo } from "./foo";\n',
    'export class Plain { method() { return 1; } }\n',
  ];
  for (const src of pureCases) {
    const res = analyzeModule(src, { file: 'pure.ts' });
    assert.equal(res.sideEffectStatus, 'pure', `Expected pure for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, true);
  }

  // Unknown (must NOT be treated as pure for tree-shaking)
  const unknownCases = [
    'export const value = obj.property;\n',
    'export const data = { [key]: true };\n',
    'export class Derived extends Base {}\n',
    'export class WithStaticField { static x = 1; }\n',
    'export class WithComputed { [sym]() {} }\n',
  ];
  for (const src of unknownCases) {
    const res = analyzeModule(src, { file: 'unknown.ts' });
    assert.equal(res.sideEffectStatus, 'unknown', `Expected unknown for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, false);
  }

  // Effectful (explicit runtime side effects)
  const effectfulCases = [
    'export class Example { static { initialize(); } }\n',
    'export const data = { [register()]: true };\n',
    'export const xs = [register()];\n',
    'import "./polyfill";\n',
    '@Injectable()\nexport class Svc {}\n',
    'export const inst = new Service();\n',
  ];
  for (const src of effectfulCases) {
    const res = analyzeModule(src, { file: 'effectful.ts' });
    assert.equal(res.sideEffectStatus, 'effectful', `Expected effectful for:\n${src}`);
    assert.equal(res.sideEffectFreeHint, false);
  }
});

test('P0: opaque dynamic imports and requires are explicitly tracked in DependencyGraph', () => {
  const graph = buildDependencyGraph({
    entry: 'src/index.ts',
    files: {
      'src/index.ts': [
        'import { loadPlugin } from "./loader";',
        'import { pure } from "./pure";',
        'export const out = () => loadPlugin("a") + pure();',
      ].join('\n') + '\n',
      'src/loader.ts': [
        'export async function loadPlugin(name: string) {',
        '  const a = await import(`./plugins/${name}.js`);',
        '  const b = require(config.modulePath);',
        '  const c = await import("./static-dep");',
        '  return [a, b, c];',
        '}',
      ].join('\n') + '\n',
      'src/static-dep.ts': 'export const ok = 1;\n',
      'src/pure.ts': 'export const pure = () => 42;\n',
    },
  });

  assert.equal(graph.hasOpaqueDynamicDependencies(), true);
  assert.equal(graph.hasOpaqueDynamicDependencies('src/loader.ts'), true);
  assert.equal(graph.hasOpaqueDynamicDependencies('src/pure.ts'), false);
  assert.deepEqual(graph.getOpaqueDynamicModules(), ['src/loader.ts']);

  const loaderOpaque = graph.getOpaqueDynamicDependencies('src/loader.ts');
  assert.equal(loaderOpaque.length, 2);
  assert.equal(loaderOpaque[0].kind, 'dynamic-import');
  assert.equal(loaderOpaque[0].specifier, null);
  assert.equal(loaderOpaque[1].kind, 'require');
  assert.equal(loaderOpaque[1].specifier, null);

  // Static dynamic import still resolves as a normal graph edge and is not opaque.
  assert.ok(graph.nodes.has('src/static-dep.ts'));
  assert.equal(graph.toJSON().opaqueDynamicModules.includes('src/loader.ts'), true);
});

test('P1: symbol-level dependency analysis detects unused imports, shadowing, and symbol graph edges', () => {
  const graph = buildDependencyGraph({
    entry: 'src/entry.ts',
    files: {
      'src/entry.ts': [
        'import { a, b, shadowed, propOnly } from "./utils";',
        'export function run(obj: any) {',
        '  const x = obj.propOnly;',
        '  const o = { propOnly: 1 };',
        '  { const shadowed = 99; console.log(shadowed); }',
        '  return a() + x + o.propOnly;',
        '}',
      ].join('\n') + '\n',
      'src/utils.ts': [
        'export function a() { return 1; }',
        'export function b() { return 2; }',
        'export function shadowed() { return 3; }',
        'export function propOnly() { return 4; }',
      ].join('\n') + '\n',
    },
  });

  const unusedImports = graph.findUnusedImports();
  const unusedNames = unusedImports.map(u => u.local).sort();
  assert.deepEqual(unusedNames, ['b', 'propOnly', 'shadowed']);

  // File-level findUnusedExports sees all 4 as imported; symbol-level check sees 3 as unused!
  assert.equal(graph.findUnusedExports().length, 0);
  const symUnused = graph.findUnusedExports({ checkSymbolUsage: true });
  assert.deepEqual(symUnused.map(u => u.name).sort(), ['b', 'propOnly', 'shadowed']);

  // Symbol graph contains binding IDs, reference locations, and reference kinds.
  const symGraph = graph.getSymbolGraph();
  const edgeA = symGraph.edges.find(e => e.fromLocal === 'a');
  assert.ok(edgeA);
  assert.equal(edgeA.toFile, 'src/utils.ts');
  assert.equal(edgeA.toExport, 'a');
  assert.equal(edgeA.used, true);
  assert.equal(edgeA.references.length, 1);
  assert.equal(edgeA.references[0].kind, 'call');

  const edgeB = symGraph.edges.find(e => e.fromLocal === 'b');
  assert.ok(edgeB);
  assert.equal(edgeB.used, false);
  assert.equal(edgeB.references.length, 0);

  // Direct analyzeModuleSymbolUsage helper works standalone as well.
  const standaloneSrc = 'import { x, y } from "./m";\nexport { x };\n';
  const an = analyzeModule(standaloneSrc, { file: 's.ts' });
  const usage = analyzeModuleSymbolUsage('s.ts', standaloneSrc, an);
  assert.equal(usage.unusedImports.length, 1);
  assert.equal(usage.unusedImports[0].local, 'y');
  const xBind = usage.bindings.find(b => b.local === 'x');
  assert.equal(xBind.references[0].kind, 'reexport');
});
