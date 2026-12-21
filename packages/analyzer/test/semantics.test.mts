import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeModule,
  analyzeModuleSymbolUsage,
  buildDependencyGraph,
} from '../dist/index.mjs';

test('P0: 3-state sideEffectStatus (pure / effectful / unknown) rejects unsafe tree-shaking candidates', () => {
  // Pure declarations
  const pureCases = [
    'export const n: number = 42;\nexport const s = "ok";\nexport const b = true;\nexport const z = null;\n',
    'export function add(a: number, b: number): number { return a + b; }\n',
    'export const arrowBlock = () => { console.log(1); };\n',
    'export const arrowExpr = () => register();\n',
    'export const fnExpr = function() { initialize(); };\n',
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
    'export const opt = obj?.prop;\n',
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
    'export default class { static { initialize(); } }\n',
    'export default class extends factory({}) {}\n',
    'export default class extends class {} { static { init(); } }\n',
    'export class C extends factory({}) { static { init(); } }\n',
    'export class WithComment { static /* comment */ { init(); } }\n',
    'export const v = { a: register() };\n',
    'export const v2 = { f: () => 0, a: register() };\n',
    'export const arr = [() => 0, register()];\n',
    'export const cond = flag ? () => 0 : register();\n',
    'export const asi = () => 0\nregister();\n',
    'export const r = require("./m");\n',
    'export const iife = (() => register())();\n',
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

  // Boundary safety: truncated comments, templates, and class bodies must not crash
  const truncatedCases = [
    'export class C { static /*',
    'export const s = `hello ${',
    'export class C {',
    'export default class extends foo(',
  ];
  for (const src of truncatedCases) {
    const res = analyzeModule(src, { file: 'trunc.ts' });
    assert.ok(['pure', 'unknown', 'effectful'].includes(res.sideEffectStatus));
  }
});

test('P0: opaque dynamic imports and requires are explicitly tracked in DependencyGraph', () => {
  const destructSrc = 'export const { x = import(path) } = obj;\n';
  const graph = buildDependencyGraph({
    entry: 'src/index.ts',
    files: {
      'src/index.ts': [
        'import { loadPlugin } from "./loader";',
        'import { pure } from "./pure";',
        'import { x } from "./destruct";',
        'export const out = () => loadPlugin("a") + pure() + x;',
      ].join('\n') + '\n',
      'src/loader.ts': [
        'export async function loadPlugin(name: string) {',
        '  const a = await import(`./plugins/${name}.js`);',
        '  const b = require(config.modulePath);',
        '  const c = await import("./static-dep");',
        '  const d = await import("");',
        '  const e = require("");',
        '  return [a, b, c, d, e];',
        '}',
      ].join('\n') + '\n',
      'src/destruct.ts': destructSrc,
      'src/static-dep.ts': 'export const ok = 1;\n',
      'src/pure.ts': 'export const pure = () => 42;\n',
    },
  });

  assert.equal(graph.hasOpaqueDynamicDependencies(), true);
  assert.equal(graph.hasOpaqueDynamicDependencies('src/loader.ts'), true);
  assert.equal(graph.hasOpaqueDynamicDependencies('src/pure.ts'), false);
  assert.deepEqual(graph.getOpaqueDynamicModules().sort(), ['src/destruct.ts', 'src/loader.ts']);

  // Empty string literals `import("")` and `require("")` are static (isDynamic: false), NOT opaque.
  const loaderOpaque = graph.getOpaqueDynamicDependencies('src/loader.ts');
  assert.equal(loaderOpaque.length, 2);
  assert.equal(loaderOpaque[0].kind, 'dynamic-import');
  assert.equal(loaderOpaque[0].specifier, null);
  assert.equal(loaderOpaque[1].kind, 'require');
  assert.equal(loaderOpaque[1].specifier, null);

  // Destructuring default `import(path)` records the full call span including closing `)`.
  const destructOpaque = graph.getOpaqueDynamicDependencies('src/destruct.ts');
  assert.equal(destructOpaque.length, 1);
  assert.equal(destructSrc.slice(destructOpaque[0].start, destructOpaque[0].end), 'import(path)');

  // Static dynamic import still resolves as a normal graph edge and is not opaque.
  assert.ok(graph.nodes.has('src/static-dep.ts'));
  assert.equal(graph.toJSON().opaqueDynamicModules.includes('src/loader.ts'), true);
});

test('P1: symbol-level dependency analysis detects unused imports, shadowing, re-exports, and non-ASCII offsets', () => {
  const graph = buildDependencyGraph({
    entry: 'src/entry.ts',
    files: {
      'src/entry.ts': [
        'import { a, b, shadowed, propOnly, fnExprKeep, paramShadow, TypeOnlyRef, reexpAlias } from "./utils";',
        'import { fromStar, renamed } from "./barrel";',
        'export type T = TypeOnlyRef;',
        'const localVal = 1;',
        'export { localVal as reexpAlias };',
        'export function run(obj: any) {',
        '  const x = obj.propOnly;',
        '  const o = { propOnly: 1 };',
        '  { const shadowed = 99; console.log(shadowed); }',
        '  const g = function fnExprKeep() {};',
        '  return a() + x + o.propOnly + fnExprKeep() + fromStar() + renamed() + g.length;',
        '}',
        'export function withParam(paramShadow: () => number) {',
        '  return paramShadow();',
        '}',
      ].join('\n') + '\n',
      'src/barrel.ts': [
        'export * from "./leaf";',
        'export { orig as renamed } from "./leaf";',
      ].join('\n') + '\n',
      'src/leaf.ts': [
        'export function fromStar() { return 10; }',
        'export function orig() { return 20; }',
      ].join('\n') + '\n',
      'src/utils.ts': [
        'export function a() { return 1; }',
        'export function b() { return 2; }',
        'export function shadowed() { return 3; }',
        'export function propOnly() { return 4; }',
        'export function fnExprKeep() { return 5; }',
        'export function paramShadow() { return 6; }',
        'export class TypeOnlyRef {}',
        'export const reexpAlias = 7;',
      ].join('\n') + '\n',
    },
  });

  const unusedImports = graph.findUnusedImports();
  const unusedNames = unusedImports.map(u => u.local).sort();
  assert.deepEqual(unusedNames, ['b', 'paramShadow', 'propOnly', 'reexpAlias', 'shadowed']);

  // File-level findUnusedExports sees all as imported; symbol-level check sees only truly unused!
  assert.equal(graph.findUnusedExports().length, 0);
  const symUnused = graph.findUnusedExports({ checkSymbolUsage: true });
  assert.deepEqual(symUnused.map(u => u.name).sort(), ['b', 'paramShadow', 'propOnly', 'reexpAlias', 'shadowed']);

  // Symbol graph contains binding IDs, reference locations, reference kinds, and re-export chains.
  const symGraph = graph.getSymbolGraph();
  const edgeA = symGraph.edges.find(e => e.fromLocal === 'a');
  assert.ok(edgeA);
  assert.equal(edgeA.toFile, 'src/utils.ts');
  assert.equal(edgeA.toExport, 'a');
  assert.equal(edgeA.used, true);
  assert.equal(edgeA.references.length, 1);
  assert.equal(edgeA.references[0].kind, 'call');

  // Type position reference on a value import has kind === 'type'
  const edgeTypeRef = symGraph.edges.find(e => e.fromLocal === 'TypeOnlyRef');
  assert.ok(edgeTypeRef);
  assert.equal(edgeTypeRef.used, true);
  assert.equal(edgeTypeRef.references[0].kind, 'type');

  // Named function expression `const g = function fnExprKeep() {}` does NOT shadow outer `fnExprKeep()`
  const edgeFnKeep = symGraph.edges.find(e => e.fromLocal === 'fnExprKeep');
  assert.ok(edgeFnKeep);
  assert.equal(edgeFnKeep.used, true);

  // Star & named re-exports produce symbol nodes and edges in getSymbolGraph()
  assert.ok(symGraph.nodes.some(n => n.id === 'src/barrel.ts#fromStar'));
  assert.ok(symGraph.nodes.some(n => n.id === 'src/barrel.ts#renamed'));
  assert.ok(symGraph.edges.some(e => e.fromFile === 'src/barrel.ts' && e.fromLocal === 'fromStar' && e.toFile === 'src/leaf.ts' && e.toExport === 'fromStar'));
  assert.ok(symGraph.edges.some(e => e.fromFile === 'src/barrel.ts' && e.fromLocal === 'renamed' && e.toFile === 'src/leaf.ts' && e.toExport === 'orig'));

  // Non-ASCII sources work consistently for string, Uint8Array/Buffer, and disk-backed graphs!
  const nonAsciiSrc = '// 日本語コメント 🎉\nimport { x } from "./m";\nx();\n';
  const nonAsciiBuf = Buffer.from(nonAsciiSrc, 'utf8');

  const strAn = analyzeModule(nonAsciiSrc, { file: 'na.ts' });
  const strUsage = analyzeModuleSymbolUsage('na.ts', nonAsciiSrc, strAn);
  assert.equal(strUsage.bindings[0].used, true);
  assert.equal(nonAsciiSrc.slice(strUsage.bindings[0].references[0].start, strUsage.bindings[0].references[0].end), 'x');

  const bufAn = analyzeModule(nonAsciiBuf, { file: 'na.ts' });
  const bufUsage = analyzeModuleSymbolUsage('na.ts', nonAsciiBuf, bufAn);
  assert.equal(bufUsage.bindings[0].used, true);
  assert.equal(nonAsciiBuf.subarray(bufUsage.bindings[0].references[0].start, bufUsage.bindings[0].references[0].end).toString('utf8'), 'x');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-na-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'm.ts'), 'export function x() { return 1; }\n');
    const entryPath = path.join(tmpDir, 'entry.ts');
    fs.writeFileSync(entryPath, nonAsciiSrc);
    const diskGraph = buildDependencyGraph({ entry: entryPath });
    const diskUsage = diskGraph.getModuleSymbolUsage(entryPath);
    assert.equal(diskUsage.bindings[0].used, true);
    assert.equal(nonAsciiBuf.subarray(diskUsage.bindings[0].references[0].start, diskUsage.bindings[0].references[0].end).toString('utf8'), 'x');
    assert.equal(diskGraph.findUnusedExports({ checkSymbolUsage: true }).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Round 2 regressions: destructuring param default, var type annotation, re-export-from isolation, star precedence & ambiguity
  const r2Graph = buildDependencyGraph({
    entry: 'src/a.ts',
    files: {
      'src/a.ts': [
        'import { x, C, unusedRe } from "./m";',
        'export { unusedRe as aliased } from "./other";',
        'const v: C = 1 as any;',
        'export function f({ y } = x()) { return x() + v; }',
      ].join('\n') + '\n',
      'src/m.ts': [
        'export function x() { return { y: 1 }; }',
        'export type C = number;',
        'export const unusedRe = 0;',
      ].join('\n') + '\n',
      'src/other.ts': 'export const unusedRe = 9;\n',
      'src/barrel.ts': [
        'export * from "./one";',
        'export * from "./two";',
        'export { x } from "./two";',
      ].join('\n') + '\n',
      'src/one.ts': 'export const x = 1; export const ambig = 1; export const onlyOne = 1;\n',
      'src/two.ts': 'export const x = 2; export const ambig = 2;\n',
    },
    entries: ['src/a.ts', 'src/barrel.ts'],
  });
  const aUsage = r2Graph.getModuleSymbolUsage('src/a.ts');
  const xBind = aUsage.bindings.find(b => b.local === 'x');
  assert.equal(xBind.used, true);
  assert.equal(xBind.references.length, 2);
  assert.deepEqual(xBind.references.map(r => r.kind), ['call', 'call']);
  const cBind = aUsage.bindings.find(b => b.local === 'C');
  assert.equal(cBind.used, true);
  assert.equal(cBind.references[0].kind, 'type');
  const unusedReBind = aUsage.bindings.find(b => b.local === 'unusedRe');
  assert.equal(unusedReBind.used, false);
  assert.equal(r2Graph.findUnusedExports({ checkSymbolUsage: true }).some(u => u.name === 'x'), false);

  const r2Sym = r2Graph.getSymbolGraph();
  // Explicit `export { x } from "./two"` wins over `export * from "./one"`
  const barrelXEdges = r2Sym.edges.filter(e => e.fromFile === 'src/barrel.ts' && e.fromLocal === 'x');
  assert.equal(barrelXEdges.length, 1);
  assert.equal(barrelXEdges[0].toFile, 'src/two.ts');
  // Ambiguous `ambig` from both `./one` and `./two` is NOT emitted
  assert.equal(r2Sym.nodes.some(n => n.id === 'src/barrel.ts#ambig'), false);
  // Unambiguous `onlyOne` IS emitted
  assert.equal(r2Sym.nodes.some(n => n.id === 'src/barrel.ts#onlyOne'), true);

  // Round 3 regressions: generic type arg comma in params, diamond same-origin star re-export, external explicit re-export precedence
  const r3Graph = buildDependencyGraph({
    entry: 'src/use.ts',
    entries: ['src/use.ts', 'src/diamond.ts', 'src/ext-barrel.ts'],
    files: {
      'src/use.ts': [
        'import { C } from "./cls";',
        'export function f(y: Map<string, C>) { return new C(); }',
      ].join('\n') + '\n',
      'src/cls.ts': 'export class C {}\n',
      'src/leaf2.ts': 'export const shared = 1;\n',
      'src/left.ts': 'export { shared } from "./leaf2";\n',
      'src/right.ts': 'export { shared } from "./left";\n',
      'src/diamond.ts': 'export * from "./left";\nexport * from "./right";\n',
      'src/local-a.ts': 'export const x = 1;\n',
      'src/ext-barrel.ts': 'export * from "./local-a";\nexport { x } from "external-pkg";\n',
    },
  });
  const useUsage = r3Graph.getModuleSymbolUsage('src/use.ts');
  const clsBind = useUsage.bindings.find(b => b.local === 'C');
  assert.equal(clsBind.used, true);
  assert.equal(clsBind.references.length, 2);
  assert.deepEqual(clsBind.references.map(r => r.kind), ['type', 'call']);
  assert.equal(r3Graph.findUnusedExports({ checkSymbolUsage: true }).some(u => u.name === 'C'), false);

  const r3Sym = r3Graph.getSymbolGraph();
  // Same-origin diamond star re-export is NOT ambiguous
  assert.equal(r3Sym.nodes.some(n => n.id === 'src/diamond.ts#shared'), true);
  // External explicit `export { x } from "external-pkg"` shadows `export * from "./local-a"`
  assert.equal(r3Sym.edges.some(e => e.fromFile === 'src/ext-barrel.ts' && e.fromLocal === 'x' && e.toFile === 'src/local-a.ts'), false);

  // R3 review: ternary false branch keeps value ref & semicolonless overload does not leak type params into implementation
  const r3ReviewGraph = buildDependencyGraph({
    entry: 'src/tern.ts',
    entries: ['src/tern.ts', 'src/ovl.ts'],
    files: {
      'src/dep.ts': 'export const Dep = 1;\nexport type DepType = number;\n',
      'src/tern.ts': [
        'import { Dep } from "./dep";',
        'export function f() { type Dep = number; return true ? (1) : Dep; }',
      ].join('\n') + '\n',
      'src/ovl.ts': [
        'import type { DepType as Dep } from "./dep";',
        'export function f<Dep>(x: Dep): Dep',
        'export function f(x: unknown) { const y: Dep = null as any; return [x, y]; }',
      ].join('\n') + '\n',
    },
  });
  const ternBind = r3ReviewGraph.getModuleSymbolUsage('src/tern.ts').bindings.find(b => b.local === 'Dep');
  assert.equal(ternBind.used, true);
  assert.equal(ternBind.references.length, 1);
  assert.equal(ternBind.references[0].kind, 'value');

  const ovlBind = r3ReviewGraph.getModuleSymbolUsage('src/ovl.ts').bindings.find(b => b.local === 'Dep');
  assert.equal(ovlBind.used, true);
  assert.equal(ovlBind.references.length, 1);
  assert.equal(ovlBind.references[0].kind, 'type');

  // R4 review: `{ type: Dep }`, `type A = { type: Dep }`, `<Dep extends () => number>`, semicolonless local `type X<Dep> = Dep`, and `function f(Dep = class {})`
  const r4ReviewGraph = buildDependencyGraph({
    entry: 'src/obj-type.ts',
    entries: ['src/obj-type.ts', 'src/type-lit.ts', 'src/fn-arrow-tp.ts', 'src/semi-alias.ts', 'src/param-cls.ts'],
    files: {
      'src/dep.ts': 'export const Dep = 1;\nexport type DepT = number;\n',
      'src/obj-type.ts': 'import { Dep } from "./dep";\nexport const a = { type: Dep };\n',
      'src/type-lit.ts': 'import type { DepT as Dep } from "./dep";\nexport type A = { type: Dep };\n',
      'src/fn-arrow-tp.ts': 'import type { DepT as Dep } from "./dep";\nexport function f<Dep extends () => number>(x: Dep): Dep { return x; }\n',
      'src/semi-alias.ts': 'import type { DepT as Dep } from "./dep";\nexport function f() {\n  type X<Dep> = Dep\n  return 0 as Dep;\n}\n',
      'src/param-cls.ts': 'import { Dep } from "./dep";\nexport function f(Dep = class {}) { return Dep; }\n',
    },
  });
  assert.equal(r4ReviewGraph.getModuleSymbolUsage('src/obj-type.ts').bindings.find(b => b.local === 'Dep').used, true);
  assert.equal(r4ReviewGraph.getModuleSymbolUsage('src/type-lit.ts').bindings.find(b => b.local === 'Dep').used, true);
  assert.equal(r4ReviewGraph.getModuleSymbolUsage('src/fn-arrow-tp.ts').bindings.find(b => b.local === 'Dep').used, false);
  const semiBind = r4ReviewGraph.getModuleSymbolUsage('src/semi-alias.ts').bindings.find(b => b.local === 'Dep');
  assert.equal(semiBind.used, true);
  assert.equal(semiBind.references.length, 1);
  assert.equal(r4ReviewGraph.getModuleSymbolUsage('src/param-cls.ts').bindings.find(b => b.local === 'Dep').used, false);

  // f29ad65 follow-up (F8): semicolonless type aliases (`{}`, `[]`, `[dep]`), semicolonless `declare function`,
  // generic class field, object-type constraint/return/interface, class/object generic methods, default-param function expression
  const f8Graph = buildDependencyGraph({
    entry: 'src/t-obj.ts',
    entries: [
      'src/t-obj.ts', 'src/t-arr.ts', 'src/t-tup.ts', 'src/decl-fn.ts',
      'src/cls-field.ts', 'src/obj-constr.ts', 'src/obj-ret.ts', 'src/cls-meth.ts',
      'src/obj-meth.ts', 'src/iface-constr.ts', 'src/def-fn-expr.ts',
    ],
    files: {
      'src/dep.ts': 'export type dep = number;\nexport const depVal = 1;\n',
      'src/t-obj.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  type A<dep> = { value: dep }\n  let y: dep | undefined;\n  return [0, y];\n}\n',
      'src/t-arr.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  type A<dep> = dep[]\n  let y: dep | undefined;\n  return [0, y];\n}\n',
      'src/t-tup.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  type A<dep> = [dep]\n  let y: dep | undefined;\n  return [0, y];\n}\n',
      'src/decl-fn.ts': 'import type { dep } from "./dep";\ndeclare function f<dep>(): dep\nexport const y: dep | null = null;\n',
      'src/cls-field.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  class C<dep> { value!: dep }\n  return C;\n}\n',
      'src/obj-constr.ts': 'import type { dep } from "./dep";\nexport function f<dep extends { a: number }>(x: dep): dep { return x; }\n',
      'src/obj-ret.ts': 'import type { dep } from "./dep";\nexport function f<dep>(x: dep): { v: dep } { const y: dep = x; return { v: y }; }\n',
      'src/cls-meth.ts': 'import type { dep } from "./dep";\nexport class C { m<dep>(x: dep): dep { const y: dep = x; return y; } }\n',
      'src/obj-meth.ts': 'import type { dep } from "./dep";\nexport const o = { m<dep>(x: dep): dep { const y: dep = x; return y; } };\n',
      'src/iface-constr.ts': 'import type { dep } from "./dep";\nexport interface I<dep extends { a: number }> { v: dep }\n',
      'src/def-fn-expr.ts': 'import { depVal as a } from "./dep";\nexport function f(a = function(b: number) { return b; }, c = a) { return [a, c]; }\n',
    },
  });
  for (const usedFile of ['src/t-obj.ts', 'src/t-arr.ts', 'src/t-tup.ts', 'src/decl-fn.ts']) {
    const b = f8Graph.getModuleSymbolUsage(usedFile).bindings.find(x => x.local === 'dep');
    assert.equal(b.used, true, `${usedFile} must keep dep used`);
    assert.equal(b.references.length, 1, `${usedFile} must have 1 ref`);
  }
  for (const shadowedFile of ['src/cls-field.ts', 'src/obj-constr.ts', 'src/obj-ret.ts', 'src/cls-meth.ts', 'src/obj-meth.ts', 'src/iface-constr.ts']) {
    const b = f8Graph.getModuleSymbolUsage(shadowedFile).bindings.find(x => x.local === 'dep');
    assert.equal(b.used, false, `${shadowedFile} must shadow dep`);
  }
  assert.equal(f8Graph.getModuleSymbolUsage('src/def-fn-expr.ts').bindings.find(x => x.local === 'a').used, false, 'def-fn-expr must shadow outer param a');

  // R1 review: generic call followed by standalone block keeps value ref; multiline ternary in class field init keeps value ref
  const r1Graph = buildDependencyGraph({
    entry: 'src/call-blk.ts',
    entries: ['src/call-blk.ts', 'src/cls-tern.ts'],
    files: {
      'src/dep.ts': 'export const dep = 1;\n',
      'src/call-blk.ts': 'import { dep } from "./dep";\nexport function run(fn: any, use: any) {\n  fn<number>(dep)\n  { use(); }\n}\n',
      'src/cls-tern.ts': 'import { dep } from "./dep";\nexport class C {\n  field = true ? 1\n    : dep;\n}\n',
    },
  });
  const cb = r1Graph.getModuleSymbolUsage('src/call-blk.ts').bindings.find(x => x.local === 'dep');
  assert.equal(cb.used, true);
  assert.equal(cb.references.length, 1);
  assert.equal(cb.references[0].kind, 'value');
  const ct = r1Graph.getModuleSymbolUsage('src/cls-tern.ts').bindings.find(x => x.local === 'dep');
  assert.equal(ct.used, true);
  assert.equal(ct.references.length, 1);
  assert.equal(ct.references[0].kind, 'value');

  // R2 review: class field initializer newlines after `=` and `?` keep ternary branch as value reference
  const r2ClsGraph = buildDependencyGraph({
    entry: 'src/cls-tern-q.ts',
    entries: ['src/cls-tern-q.ts', 'src/cls-tern-eq.ts'],
    files: {
      'src/dep.ts': 'export const dep = 1;\n',
      'src/cls-tern-q.ts': 'import { dep } from "./dep";\nexport class C {\n  field = false ?\n    1 : dep;\n}\n',
      'src/cls-tern-eq.ts': 'import { dep } from "./dep";\nexport class C {\n  field =\n    false ? 1 : dep;\n}\n',
    },
  });
  for (const f of ['src/cls-tern-q.ts', 'src/cls-tern-eq.ts']) {
    const b = r2ClsGraph.getModuleSymbolUsage(f).bindings.find(x => x.local === 'dep');
    assert.equal(b.used, true, f);
    assert.equal(b.references.length, 1, f);
    assert.equal(b.references[0].kind, 'value', f);
  }

  // R3 review: class field multiline generic type annotation keeps kind === 'type'
  const r3ClsGraph = buildDependencyGraph({
    entry: 'src/cls-gen-nl.ts',
    files: {
      'src/dep.ts': 'export class Dep {}\n',
      'src/cls-gen-nl.ts': 'import { Dep } from "./dep";\nexport class C {\n  field: Promise<\n    Dep>;\n}\n',
    },
  });
  const gn = r3ClsGraph.getModuleSymbolUsage('src/cls-gen-nl.ts').bindings.find(x => x.local === 'Dep');
  assert.equal(gn.used, true);
  assert.equal(gn.references.length, 1);
  assert.equal(gn.references[0].kind, 'type');

  // R4 review: generic call inside object literal ternary + class field binary op newline keep value ref
  const r4FinalGraph = buildDependencyGraph({
    entry: 'src/obj-tern-call.ts',
    entries: ['src/obj-tern-call.ts', 'src/cls-bin-nl.ts'],
    files: {
      'src/dep.ts': 'export const dep = 1;\n',
      'src/obj-tern-call.ts': 'import { dep } from "./dep";\nexport const o = { value: true ? fn<number>(dep) : 0 };\n',
      'src/cls-bin-nl.ts': 'import { dep } from "./dep";\nexport class C {\n  field = false ? 1 +\n    2 : dep;\n}\n',
    },
  });
  for (const f of ['src/obj-tern-call.ts', 'src/cls-bin-nl.ts']) {
    const b = r4FinalGraph.getModuleSymbolUsage(f).bindings.find(x => x.local === 'dep');
    assert.equal(b.used, true, f);
    assert.equal(b.references.length, 1, f);
    assert.equal(b.references[0].kind, 'value', f);
  }

  // eb1c1e8 follow-up (Reg #6 + F8 remaining): named class expression self type, string-literal ASI alias,
  // generic class normal method param type, intersection object return type
  const ebF8Graph = buildDependencyGraph({
    entry: 'src/cls-expr.ts',
    entries: ['src/cls-expr.ts', 'src/str-asi.ts', 'src/cls-norm-meth.ts', 'src/isect-ret.ts'],
    files: {
      'src/dep.ts': 'export type dep = number;\n',
      'src/cls-expr.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  const C = class dep { value!: dep; };\n  return C;\n}\n',
      'src/str-asi.ts': 'import type { dep } from "./dep";\nexport async function run() {\n  type A<dep> = "ok"\n  let y: dep | undefined;\n  return y;\n}\n',
      'src/cls-norm-meth.ts': 'import type { dep } from "./dep";\nexport class C<dep> { m(x: dep) { return x; } }\n',
      'src/isect-ret.ts': 'import type { dep } from "./dep";\nexport function f<dep>(x: dep): { a: 1 } & { v: dep } { const y: dep = x; return { a: 1, v: y }; }\n',
    },
  });
  assert.equal(ebF8Graph.getModuleSymbolUsage('src/cls-expr.ts').bindings.find(x => x.local === 'dep').used, false, 'Reg #6 named class expression self type');
  assert.equal(ebF8Graph.getModuleSymbolUsage('src/str-asi.ts').bindings.find(x => x.local === 'dep').used, true, 'F8 string-literal ASI type alias');
  assert.equal(ebF8Graph.getModuleSymbolUsage('src/cls-norm-meth.ts').bindings.find(x => x.local === 'dep').used, false, 'F8 generic class normal method param');
  assert.equal(ebF8Graph.getModuleSymbolUsage('src/isect-ret.ts').bindings.find(x => x.local === 'dep').used, false, 'F8 intersection object return type');

  // R1 review (against eb1c1e8): multiline tuple type with string/number/template literal stays inside typeStmtTypeParams
  const r1TupGraph = buildDependencyGraph({
    entry: 'src/tup-str.ts',
    entries: ['src/tup-str.ts', 'src/tup-num.ts', 'src/tup-tpl.ts'],
    files: {
      'src/dep.ts': 'export const dep = 1;\n',
      'src/tup-str.ts': 'import { dep } from "./dep";\nexport type A<dep> = ["x"\n, dep];\n',
      'src/tup-num.ts': 'import { dep } from "./dep";\nexport type A<dep> = [1\n, dep];\n',
      'src/tup-tpl.ts': 'import { dep } from "./dep";\nexport type A<dep> = [`x`\n, dep];\n',
    },
  });
  for (const f of ['src/tup-str.ts', 'src/tup-num.ts', 'src/tup-tpl.ts']) {
    assert.equal(r1TupGraph.getModuleSymbolUsage(f).bindings.find(x => x.local === 'dep').used, false, f);
  }

  // R3 review: semicolonless type alias inside callback argument or array element ends on newline
  const r3CbGraph = buildDependencyGraph({
    entry: 'src/cb-call.ts',
    entries: ['src/cb-call.ts', 'src/cb-arr.ts'],
    files: {
      'src/dep.ts': 'export type dep = number;\n',
      'src/cb-call.ts': 'import type { dep } from "./dep";\nexport const x = sink(() => {\n  type A<dep> = number\n  return 1 as dep;\n});\n',
      'src/cb-arr.ts': 'import type { dep } from "./dep";\nexport const x = [() => {\n  type A<dep> = number\n  return 1 as dep;\n}];\n',
    },
  });
  for (const f of ['src/cb-call.ts', 'src/cb-arr.ts']) {
    const b = r3CbGraph.getModuleSymbolUsage(f).bindings.find(x => x.local === 'dep');
    assert.equal(b.used, true, f);
    assert.equal(b.references.length, 1, f);
  }

  // R4 review: multiline conditional type ending line with string/number literal followed by `: dep;` stays in typeStmtTypeParams
  const r4CondGraph = buildDependencyGraph({
    entry: 'src/cond-str.ts',
    entries: ['src/cond-str.ts', 'src/cond-num.ts'],
    files: {
      'src/dep.ts': 'export const dep = 1;\n',
      'src/cond-str.ts': 'import { dep } from "./dep";\nexport type A<dep> = 0 extends 0 ? "ok"\n  : dep;\n',
      'src/cond-num.ts': 'import { dep } from "./dep";\nexport type A<dep> = 0 extends 0 ? 1\n  : dep;\n',
    },
  });
  for (const f of ['src/cond-str.ts', 'src/cond-num.ts']) {
    assert.equal(r4CondGraph.getModuleSymbolUsage(f).bindings.find(x => x.local === 'dep').used, false, f);
  }
});
