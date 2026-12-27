import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { typecheckSingleDts } from './typecheck-single-dts.mts';
import {
  bundleDeclarations,
  bundleDeclarationsSync,
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
} from '../dist/dts.mjs';

const require = createRequire(import.meta.url);

test('pulsec/dts dual ESM/CJS subpath exports all APIs without loading dts-bundle on root import', () => {
  const cjs = require('../dist/dts.cjs');
  for (const fn of ['emitDeclaration', 'emitDeclarations', 'emitDeclarationsSync', 'bundleDeclarations', 'bundleDeclarationsSync']) {
    assert.equal(typeof cjs[fn], 'function', `cjs.${fn}`);
  }
  assert.equal(typeof emitDeclaration, 'function');
  assert.equal(typeof emitDeclarations, 'function');
  assert.equal(typeof emitDeclarationsSync, 'function');
  assert.equal(typeof bundleDeclarations, 'function');
  assert.equal(typeof bundleDeclarationsSync, 'function');
});

test('bundleDeclarations rolls up diamond graph, name collisions, cycles, namespace re-exports, and external imports', async () => {
  const files = {
    'src/types.ts': `import type { ExtA } from "ext-pkg";
export interface Internal { raw: ExtA; }
export interface Shared { id: number; }
`,
    'src/sub.ts': `export const subVal: number = 10;
export interface SubItem { label: string; }
`,
    'src/other.ts': `import type { ExtB } from "ext-pkg";
export interface Internal { other: ExtB; }
export function makeOther(x: Internal): Internal { return x; }
`,
    'src/index.ts': `import type { Internal, Shared } from "./types";
import { makeOther } from "./other";
export * from "./types";
export * as Sub from "./sub";
export { makeOther as buildOther } from "./other";
export function run(input: Shared, extra: Internal): ReturnType<typeof makeOther> { return makeOther({ other: extra as any }); }
`,
  };

  const res = await bundleDeclarations({ entry: 'src/index.ts', files, concurrency: 2 });
  assert.equal(res.diagnostics.length, 0);
  assert.ok(res.code !== null);
  assert.equal(res.files.length, 4);

  const syncRes = bundleDeclarationsSync({ entry: 'src/index.ts', files, concurrency: 2 });
  assert.deepEqual(syncRes, res);

  // External imports from "ext-pkg" should be merged into a single import.
  assert.match(res.code, /import type \{ ExtA, ExtB \} from "ext-pkg";/);
  assert.match(res.code, /export declare namespace Sub \{/);
  // Collision on `Internal` resolved via `$1` suffix.
  assert.match(res.code, /Internal\$1/);

  const extDts = 'declare module "ext-pkg" { export interface ExtA { a: string; } export interface ExtB { b: number; } }\n';
  const diags = typecheckSingleDts(res.code, { 'ext.d.ts': extDts });
  assert.equal(diags.length, 0, `${res.code}\nDIAGS:\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
});

test('bundleDeclarations PICT matrix (18 combinations) typechecks cleanly under TypeScript strict mode', async () => {
  const rows = readFileSync(new URL('../verification/pict/compiler-dts-bundle.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  assert.equal(rows.length, 18);

  const extDts = 'declare module "ext-a" { export interface ExtA { a: number; } export interface ExtB { b: string; } }\n';

  for (const row of rows) {
    const [graphShape, reExportKind, collision, externalImports, fallbackMix] = row.split('\t');
    const files = {};

    const extHeaderA = externalImports !== 'None' ? 'import type { ExtA } from "ext-a";\n' : '';
    const extHeaderB = externalImports === 'MergedExternal' ? 'import type { ExtB } from "ext-a";\n' : '';
    const extFieldA = externalImports !== 'None' ? 'a: ExtA;' : 'a: number;';
    const extFieldB = externalImports === 'MergedExternal' ? 'b: ExtB;' : 'b: string;';
    const fallbackDecl = fallbackMix === 'MixedWithTsFallback' ? 'export namespace ExtraNs { export const ver: number = 1; }\n' : '';

    if (graphShape === 'Single') {
      files['src/index.ts'] = `${extHeaderA}${extHeaderB}${fallbackDecl}export interface Root { ${extFieldA} ${extFieldB} }\n`;
    } else if (graphShape === 'Chain') {
      files['src/leaf.ts'] = `${extHeaderB}${fallbackDecl}export interface Leaf { ${extFieldB} }\n${collision === 'InternalNameCollision' ? 'export interface Dup { fromLeaf: boolean; }\n' : ''}`;
      if (reExportKind === 'NamespaceReExport') {
        files['src/index.ts'] = `${extHeaderA}export * as LeafNs from "./leaf";\nexport interface Root { ${extFieldA} }\n`;
      } else if (reExportKind === 'NamedReExport') {
        files['src/index.ts'] = `${extHeaderA}export { type Leaf as ExportedLeaf } from "./leaf";\nexport interface Root { ${extFieldA} }\n`;
      } else if (reExportKind === 'StarReExport') {
        files['src/index.ts'] = `${extHeaderA}export * from "./leaf";\nexport interface Root { ${extFieldA} }\n`;
      } else {
        files['src/index.ts'] = `${extHeaderA}import type { Leaf } from "./leaf";\n${collision === 'InternalNameCollision' ? 'export interface Dup { fromRoot: number; }\n' : ''}export interface Root { ${extFieldA} leaf: Leaf; }\n`;
      }
    } else if (graphShape === 'Diamond') {
      files['src/base.ts'] = `${extHeaderA}export interface Base { ${extFieldA} }\n`;
      files['src/left.ts'] = `${extHeaderB}import type { Base } from "./base";\nexport interface Helper { left: Base; ${extFieldB} }\nexport interface Left { h: Helper; }\n`;
      files['src/right.ts'] = `${fallbackDecl}import type { Base } from "./base";\n${collision !== 'None' ? 'export interface Helper { right: Base; }\nexport interface Right { h: Helper; }\n' : 'export interface Right { r: Base; }\n'}`;
      if (reExportKind === 'NamespaceReExport') {
        files['src/index.ts'] = `export * as LeftNs from "./left";\nexport * from "./right";\n`;
      } else if (reExportKind === 'NamedReExport') {
        files['src/index.ts'] = `export { type Left } from "./left";\nexport { type Right } from "./right";\n`;
      } else if (reExportKind === 'StarReExport') {
        files['src/index.ts'] = `export * from "./left";\nexport * from "./right";\n`;
      } else {
        files['src/index.ts'] = `import type { Left } from "./left";\nimport type { Right } from "./right";\nexport interface Both { l: Left; r: Right; }\n`;
      }
    } else if (graphShape === 'Cycle') {
      files['src/a.ts'] = `${extHeaderA}import type { B } from "./b";\nexport interface A { ${extFieldA} b?: B; }\n`;
      files['src/b.ts'] = `${extHeaderB}${fallbackDecl}import type { A } from "./a";\nexport interface B { ${extFieldB} a?: A; }\n`;
      if (reExportKind === 'NamedReExport') {
        files['src/index.ts'] = `export { type A } from "./a";\nexport { type B } from "./b";\n`;
      } else if (reExportKind === 'StarReExport') {
        files['src/index.ts'] = `export * from "./a";\nexport * from "./b";\n`;
      } else if (reExportKind === 'NamespaceReExport') {
        files['src/index.ts'] = `export * as ModA from "./a";\n`;
      } else {
        files['src/index.ts'] = `import type { A } from "./a";\nexport interface Root { a: A; }\n`;
      }
    }

    const res = await bundleDeclarations({ entry: 'src/index.ts', files, concurrency: 2 });
    assert.equal(res.diagnostics.length, 0, row);
    assert.ok(res.code !== null, row);

    const diags = typecheckSingleDts(res.code, { 'ext.d.ts': extDts });
    assert.equal(diags.length, 0, `${row}\nBUNDLE:\n${res.code}\nDIAGS:\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
  }
});

test('bundleDeclarations Astra Phase 2-3 review regressions', async () => {
  // 1. String literal `"./d"` in value initializer must not pull in `d.ts`; multiline `export *\n from` must work.
  {
    const files = {
      'src/d.ts': 'export interface Hidden { x: number; }\n',
      'src/a.ts': 'export interface RealDep { y: string; }\n',
      'src/index.ts': 'export const path: string = "./d";\nexport *\n  from "./a";\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(r.files.sort(), ['src/a.ts', 'src/index.ts']);
    assert.doesNotMatch(r.code, /Hidden/);
    assert.match(r.code, /RealDep/);
    assert.equal(typecheckSingleDts(r.code).length, 0, r.code);
  }

  // 2. Unresolved relative module must return UNRESOLVED_MODULE diagnostic.
  {
    const r = await bundleDeclarations({
      entry: 'src/index.ts',
      files: { 'src/index.ts': 'export * from "./missing";\n' },
    });
    assert.equal(r.code, null);
    assert.ok(r.diagnostics.some(d => d.code === 'UNRESOLVED_MODULE'));
  }

  // 3. Default export interface works standalone and across internal default import.
  {
    const rSingle = await bundleDeclarations({
      entry: 'src/index.ts',
      files: { 'src/index.ts': 'export default interface X { a: number; }\n' },
    });
    assert.equal(rSingle.diagnostics.length, 0);
    assert.match(rSingle.code, /export default interface X/);
    assert.equal(typecheckSingleDts(rSingle.code).length, 0, rSingle.code);
  }

  // 4. `export type { C } from "./d"` must NOT expose class `C` as a runtime value.
  {
    const files = {
      'src/d.ts': 'export class C { v: number = 1; }\n',
      'src/index.ts': 'export type { C } from "./d";\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    assert.match(r.code, /export type \{ C \};/);
    // Consumer using `C` as a type succeeds; `new C()` fails with TS1361.
    const okDiags = typecheckSingleDts(r.code, { 'use.ts': 'import type { C } from "./bundle"; export const x: C = { v: 1 };\n' });
    assert.equal(okDiags.length, 0, r.code);
    const badDiags = typecheckSingleDts(r.code, { 'use.ts': 'import { C } from "./bundle"; export const x = new C();\n' });
    assert.ok(badDiags.length > 0, 'Expected new C() to fail when C is type-only re-exported');
  }

  // 5. Dependency external re-export must not leak; empty `export {};` keeps module semantics.
  {
    const files = {
      'src/d.ts': 'export interface X { a: number; }\nexport { Extra } from "outside";\n',
      'src/index.ts': 'import type { X } from "./d";\nexport interface Pub { x: X; }\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    assert.doesNotMatch(r.code, /Extra/);
    assert.equal(typecheckSingleDts(r.code).length, 0, r.code);

    const rEmpty = await bundleDeclarations({
      entry: 'src/empty.ts',
      files: { 'src/empty.ts': 'export {};\n' },
    });
    assert.equal(rEmpty.diagnostics.length, 0);
    assert.match(rEmpty.code, /export \{\};/);
  }

  // 6. Internal namespace import (`import type * as D from "./d"`) + chained intermediate re-export.
  {
    const files = {
      'src/a.ts': 'export interface V { v: number; }\n',
      'src/mid.ts': 'import type { V } from "./a";\nexport type { V as T };\n',
      'src/d.ts': 'export interface Y { y: string; }\n',
      'src/index.ts': 'import type * as D from "./d";\nexport { T } from "./mid";\nexport type X = D.Y;\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    const diags = typecheckSingleDts(r.code, {
      'use.ts': 'import type { T, X } from "./bundle"; export const ok: [T, X] = [{ v: 1 }, { y: "hi" }];\n',
    });
    assert.equal(diags.length, 0, `${r.code}\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
  }

  // 7. External import name collision across two different packages.
  {
    const files = {
      'src/a.ts': 'import type { X } from "pkg-a";\nexport interface A { x: X; }\n',
      'src/b.ts': 'import type { X } from "pkg-b";\nexport interface B { x: X; }\n',
      'src/index.ts': 'export * from "./a";\nexport * from "./b";\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    const extDts = 'declare module "pkg-a" { export interface X { fromA: 1; } }\ndeclare module "pkg-b" { export interface X { fromB: 2; } }\n';
    const diags = typecheckSingleDts(r.code, { 'ext.d.ts': extDts });
    assert.equal(diags.length, 0, `${r.code}\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
  }

  // 8. Name collision must NOT rename public property keys (`readonly Tag: Tag` -> `readonly Tag: Tag$1`).
  {
    const files = {
      'src/dep.ts': 'export interface Tag { dep: true; }\nexport interface Box { readonly Tag: Tag; }\n',
      'src/index.ts': 'export interface Tag { entry: true; }\nexport * from "./dep";\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    assert.match(r.code, /readonly Tag: Tag\$1;/);
    const diags = typecheckSingleDts(r.code, {
      'use.ts': 'import type { Box } from "./bundle"; export function read(b: Box): true { return b.Tag.dep; }\n',
    });
    assert.equal(diags.length, 0, `${r.code}\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
  }

  // 9. Inline `import("./a").Y` type query rewritten to bundled symbol.
  {
    const files = {
      'src/a.ts': 'export interface Y { ok: boolean; }\n',
      'src/index.ts': 'export type A = import("./a").Y;\n',
    };
    const r = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.equal(r.diagnostics.length, 0);
    assert.doesNotMatch(r.code, /import\("\.\/a"\)/);
    assert.equal(typecheckSingleDts(r.code).length, 0, r.code);
  }
});

test('CLI: pulsec --dts and pulsec-dts (--out-dir, --bundle, and safety guards) work end-to-end', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pulsec-dts-cli-'));
  const pulsecBin = fileURLToPath(new URL('../dist/bin/pulsec.mjs', import.meta.url));
  const dtsBin = fileURLToPath(new URL('../dist/bin/pulsec-dts.mjs', import.meta.url));
  try {
    const srcDir = join(tmp, 'src');
    const sharedDir = join(tmp, 'shared');
    const outDir = join(tmp, 'dist');
    const bundleOut = join(tmp, 'bundle.d.ts');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(srcDir, 'dep.ts'), 'export interface Dep { count: number; }\n');
    writeFileSync(join(srcDir, 'index.ts'), 'import type { Dep } from "./dep";\nexport function make(d: Dep): number { return d.count; }\n');
    writeFileSync(join(sharedDir, 'outside.ts'), 'export const x: number = 1;\n');
    writeFileSync(join(tmp, 'README.md'), '# hello\n');

    // 1. pulsec --dts single file
    const singleOut = execFileSync(process.execPath, [pulsecBin, '--dts', join(srcDir, 'dep.ts')], { encoding: 'utf8' });
    assert.equal(singleOut, 'export interface Dep { count: number; }\n');

    // 2. pulsec dts --out-dir batch parallel emit (via unified pulsec CLI)
    execFileSync(process.execPath, [pulsecBin, 'dts', '--out-dir', outDir, '--root-dir', srcDir, '--concurrency', '2', srcDir], { encoding: 'utf8' });
    assert.equal(readFileSync(join(outDir, 'dep.d.ts'), 'utf8'), 'export interface Dep { count: number; }\n');
    assert.match(readFileSync(join(outDir, 'index.d.ts'), 'utf8'), /export declare function make\(d: Dep\): number;/);

    // 3. pulsec dts --bundle single-file rollup
    execFileSync(process.execPath, [pulsecBin, 'dts', '--bundle', '--out', bundleOut, '--concurrency', '2', join(srcDir, 'index.ts')], { encoding: 'utf8' });
    const bundled = readFileSync(bundleOut, 'utf8');
    assert.match(bundled, /interface Dep \{ count: number; \}/);
    assert.match(bundled, /export declare function make\(d: Dep\): number;/);
    const diags = typecheckSingleDts(bundled);
    assert.equal(diags.length, 0, bundled);

    // 4. Safety guard: refuse input outside --root-dir (no write outside --out-dir)
    const outsideRun = spawnSync(process.execPath, [dtsBin, '--out-dir', outDir, '--root-dir', srcDir, join(sharedDir, 'outside.ts')], { encoding: 'utf8' });
    assert.notEqual(outsideRun.status, 0);
    assert.match(outsideRun.stderr, /outside --root-dir/);

    // 5. Safety guard: refuse zero matched TypeScript files (README.md only)
    const zeroRun = spawnSync(process.execPath, [dtsBin, '--out-dir', outDir, join(tmp, 'README.md')], { encoding: 'utf8' });
    assert.notEqual(zeroRun.status, 0);
    assert.match(zeroRun.stderr, /No non-declaration TypeScript files/);

    // 6. Safety guard: refuse output collision (`dup.ts` + `dup.tsx` -> `dup.d.ts`)
    const colDir = join(tmp, 'col');
    mkdirSync(colDir, { recursive: true });
    writeFileSync(join(colDir, 'dup.ts'), 'export const a: number = 1;\n');
    writeFileSync(join(colDir, 'dup.tsx'), 'export const b: number = 2;\n');
    const colRun = spawnSync(process.execPath, [dtsBin, '--out-dir', join(tmp, 'col-out'), '--root-dir', colDir, colDir], { encoding: 'utf8' });
    assert.notEqual(colRun.status, 0);
    assert.match(colRun.stderr, /Output path collision/);

    // 7. Safety guard: refuse symlink inside --out-dir escaping outside
    const symOut = join(tmp, 'sym-out');
    mkdirSync(symOut, { recursive: true });
    symlinkSync(sharedDir, join(symOut, 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');
    const symSrc = join(tmp, 'sym-src');
    mkdirSync(join(symSrc, 'escaped'), { recursive: true });
    writeFileSync(join(symSrc, 'escaped', 'a.ts'), 'export const a: number = 1;\n');
    const symRun = spawnSync(process.execPath, [dtsBin, '--out-dir', symOut, '--root-dir', symSrc, symSrc], { encoding: 'utf8' });
    assert.notEqual(symRun.status, 0);
    assert.match(symRun.stderr, /symlink escaping --out-dir/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundleDeclarationsSync keeps non-ASCII export names and drops side-effect imports of inlined files', () => {
  const unicode = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: {
      '/v/index.ts': "export const 日本語: string = 'x';\nexport function ñandú(a: number): number { return a; }\nexport { 日本語 as alias };\nexport { 𝑥 } from './astral';\n",
      '/v/astral.ts': 'export const 𝑥: number = 1;\n',
    },
  });
  assert.deepEqual(unicode.diagnostics, []);
  assert.match(unicode.code, /export declare const 日本語: string;/);
  assert.match(unicode.code, /export declare function ñandú/);
  assert.doesNotMatch(unicode.code, /^export \{\};$/m);
  const consumer = "import { 日本語, ñandú, alias, 𝑥 } from './bundle';\nexport const used: [string, number, string, number] = [日本語, ñandú(1), alias, 𝑥];\n";
  assert.deepEqual(typecheckSingleDts(unicode.code, { 'consumer.ts': consumer }).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);

  const sideEffect = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: {
      '/v/index.ts': "import './global';\nimport 'some-pkg/register';\nexport const a: number = 1;\n",
      '/v/global.ts': 'declare global { interface Window { myGlobal: string } }\nexport {};\n',
    },
  });
  assert.deepEqual(sideEffect.diagnostics, []);
  assert.match(sideEffect.code, /myGlobal: string/);
  assert.doesNotMatch(sideEffect.code, /import '\.\/global'/);
  // External side-effect imports are part of the declaration surface and stay.
  assert.match(sideEffect.code, /import 'some-pkg\/register';/);
});

test('bundleDeclarationsSync keeps inlined global scripts global and merged declarations under one name', () => {
  const diag = (code, consumer) => typecheckSingleDts(code, { 'consumer.ts': consumer }).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  const global = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: {
      '/v/index.ts': "import './global';\nexport const a: string = 'x';\n",
      '/v/global.ts': 'interface Window { myGlobal: string }\ndeclare const scriptGlobal: number;\n',
    },
  });
  assert.deepEqual(global.diagnostics, []);
  assert.match(global.code, /declare global \{/);
  assert.doesNotMatch(global.code, /import '\.\/global'/);
  assert.deepEqual(diag(global.code, "import { a } from './bundle';\nexport const s: string = window.myGlobal + a + scriptGlobal;\n"), []);

  for (const name of ['A', '名']) {
    const merged = bundleDeclarationsSync({
      entry: '/v/index.ts',
      files: { '/v/index.ts': `export interface ${name} { a: string }\nexport interface ${name} { b: number }\nexport enum Flag { ${name} = 1, B = ${name}, C }\nexport const k: ${name} = { a: '', b: 1 };\n` },
    });
    assert.deepEqual(merged.diagnostics, []);
    assert.doesNotMatch(merged.code, /\$1/);
    assert.deepEqual(diag(merged.code, `import { Flag, k, type ${name} } from './bundle';\nexport const v: [number, number, ${name}] = [Flag.${name}, Flag.C, k];\nexport const w: number = k.b;\n`), []);
  }

  // A clash between files renames the declaration and its references, never an enum member key.
  const clash = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: {
      '/v/index.ts': "export { 名 as Other } from './other';\ninterface 名 { a: string }\nexport enum Flag { 名 = 1 }\nexport const k: 名 = { a: '' };\n",
      '/v/other.ts': 'export const 名: number = 1;\n',
    },
  });
  assert.deepEqual(clash.diagnostics, []);
  assert.deepEqual(diag(clash.code, "import { Flag, Other } from './bundle';\nexport const v: number = Flag.名 + Other;\n"), []);
});

test('bundleDeclarationsSync: global scripts keep their references, literal types and type-only exports stay exact', () => {
  const diag = (code, consumer) => typecheckSingleDts(code, { 'consumer.ts': consumer }).map(d => d.code);
  const shadow = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: { '/v/index.ts': 'import "./global";\nexport interface Date { tag: string }\n', '/v/global.ts': 'interface Window { startAt: Date }\n' },
  });
  assert.deepEqual(shadow.diagnostics, []);
  assert.deepEqual(diag(shadow.code, "import type { Date as D } from './bundle';\nexport const n: number = window.startAt.getTime();\nexport const d: D = { tag: '' };\n"), []);

  const literal = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: { '/v/index.ts': 'import "./global";\nexport const a: string = "x";\n', '/v/global.ts': 'type Message = `hello\nworld`;\n' },
  });
  assert.deepEqual(literal.diagnostics, []);
  assert.deepEqual(diag(literal.code, "import './bundle';\nexport const m: Message = 'hello\\nworld';\n"), []);

  const typeOnly = bundleDeclarationsSync({
    entry: '/v/index.ts',
    files: { '/v/index.ts': 'export type { X } from "./dep";\n', '/v/dep.ts': 'export interface X { a: string }\nexport const X: number = 1;\n' },
  });
  assert.deepEqual(typeOnly.diagnostics, []);
  assert.deepEqual(diag(typeOnly.code, "import { X } from './bundle';\nexport const t: X = { a: '' };\n"), []);
  assert.deepEqual(diag(typeOnly.code, "import { X } from './bundle';\nexport const leak = X;\n"), [1362]);
});

test('escaped global type names keep their meaning after bundling', () => {
  for (const name of [String.raw`D\u0061te`, String.raw`\u{44}ate`]) {
    const result = bundleDeclarationsSync({
      entry: 'index.ts',
      files: { 'index.ts': 'import "./g"; export interface Date { tag: string }', 'g.ts': `interface Window { startAt: ${name} }` },
    });
    assert.deepEqual(result.diagnostics, []);
    const diagnostics = typecheckSingleDts(result.code, { 'use.ts': 'import type { Date } from "./bundle"; window.startAt.getTime(); declare const d: Date; d.tag;' });
    assert.deepEqual(diagnostics.map(d => d.code), [], result.code);
  }
});

test('declaration renames respect namespace, member and generic scopes', () => {
  const result = bundleDeclarationsSync({
    entry: 'index.ts',
    files: {
      'g.ts': 'interface Window { startAt: Date }',
      'index.ts': [
        'import "./g";',
        'export interface Date { tag: string }',
        'export namespace N { export interface Date { y: string } export type Inner = Date }',
        'export namespace Re { export { Date } }',
        'export interface C { Date?(): Date; other?: Date; f<Date>(x: Date): Date }',
        'export type Pair<Date, Date$1> = [Date, Date$1];',
      ].join('\n'),
    },
  });
  assert.deepEqual(result.diagnostics, []);
  const diagnostics = typecheckSingleDts(result.code, { 'use.ts': [
    'import type { Date, N, Re, C, Pair } from "./bundle";',
    'declare const c: C, n: N.Date, inner: N.Inner, p: Pair<number, string>;',
    'const tag: string = c.Date!().tag, other: Date | undefined = c.other;',
    'const y: string = n.y + inner.y, one: 1 = c.f<1>(1);',
    'const pair: [number, string] = p; declare const re: Re.Date; re.tag; window.startAt.getTime();',
  ].join('\n') });
  assert.deepEqual(diagnostics.map(d => d.code), [], result.code);
});

test('a rename that would capture a type parameter reports a diagnostic', () => {
  const result = bundleDeclarationsSync({
    entry: 'index.ts',
    files: {
      'index.ts': 'import type { Original as Alias } from "./dep"; export type Outer<Original> = [Alias, Original];',
      'dep.ts': 'export interface Original { x: number }',
    },
  });
  assert.equal(result.code, null);
  assert.deepEqual(result.diagnostics.map(d => d.code), ['UNSAFE_DECLARATION_RENAME']);
});

test('string-literal export names survive declaration bundling', () => {
  const files = {
    'dep.ts': 'const x = 1; export { x as "x-y", x as "a,b}", x as "", x as "default" };',
    'index.ts': 'export { "a,b}" as "quoted-name", "x-y" } from "./dep";',
  };
  for (const [entry, name] of [['dep.ts', 'x-y'], ['dep.ts', 'a,b}'], ['dep.ts', ''], ['dep.ts', 'default'], ['index.ts', 'quoted-name']]) {
    const result = bundleDeclarationsSync({ entry, files });
    assert.deepEqual(result.diagnostics, []);
    const consumer = `import type { ${JSON.stringify(name)} as Z } from "./bundle"; declare const z: typeof Z; const one: 1 = z;`;
    assert.deepEqual(typecheckSingleDts(result.code, { 'use.ts': consumer }).map(d => d.code), [], result.code);
  }
});

// Both declaration bundlers (the root `pulsec/dts` and `@pulsec/dts`) must agree on these cases. The
// expected result is TypeScript's own check of the unbundled sources: the consumer has 0 diagnostics.
const dtsBundlers = [
  ['pulsec/dts', require('../dist/dts.cjs').bundleDeclarationsSync],
  ['@pulsec/dts', require('../packages/dts/dist/index.cjs').bundleDeclarationsSync],
];
const checkBundleCases = cases => {
  for (const [api, bundle] of dtsBundlers) {
    for (const [name, { files, consumer, ambient }] of Object.entries(cases)) {
      const result = bundle({ entry: '/v/index.ts', files: Object.fromEntries(Object.entries(files).map(([f, s]) => [`/v/${f}`, s])) });
      assert.deepEqual(result.diagnostics, [], `${api} ${name}`);
      const diagnostics = typecheckSingleDts(result.code, { 'use.ts': consumer.replace(/^declare module "lib"[^\n]*\n/, ''), ...(ambient ? { 'ext-lib.d.ts': ambient } : {}) });
      assert.deepEqual(diagnostics.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`), [], `${api} ${name}\n${result.code}`);
    }
  }
};

test('escaped declaration names take part in collision checks', () => {
  checkBundleCases({
    fixed: { files: { 'g.ts': 'interface Window { x: Date }', 'index.ts': 'import "./g";\nexport interface D\\u0061te { tag: string }' },
      consumer: 'import type { Date as D } from "./bundle"; const n: number = window.x.getTime(); const d: D = { tag: "" };' },
    braced: { files: { 'g.ts': 'interface Window { x: Date }', 'index.ts': 'import "./g";\nexport type \\u{44}ate = { tag: string }' },
      consumer: 'import type { Date as D } from "./bundle"; const n: number = window.x.getTime(); const d: D = { tag: "" };' },
    klass: { files: { 'g.ts': 'interface Window { y: Map<string, number> }', 'index.ts': 'import "./g";\nexport declare class M\\u0061p { only: 1 }' },
      consumer: 'import { Map as M } from "./bundle"; const n: number | undefined = window.y.get("k"); declare const m: M; const one: 1 = m.only;' },
    twoModules: { files: { 'a.ts': 'export interface Fo\\u006f { a: string }', 'b.ts': 'export interface Foo { b: number }', 'index.ts': 'export { Foo as A } from "./a";\nexport { Foo as B } from "./b";' },
      consumer: 'import type { A, B } from "./bundle"; const a: A = { a: "x" }; const b: B = { b: 1 };' },
    escapedSpecifier: { files: { 'a.ts': 'export interface Foo { a: string }', 'index.ts': 'import { F\\u006fo as L\\u006fcal } from "./a";\nexport { Fo\\u006f } from "./a";\nexport type Alias = Local;' },
      consumer: 'import type { Foo, Alias } from "./bundle"; const a: Foo = { a: "x" }; const b: Alias = a;' },
  });
  // An escaped name that collides with nothing is emitted as written.
  for (const [api, bundle] of dtsBundlers) {
    const result = bundle({ entry: '/v/index.ts', files: { '/v/index.ts': 'export interface D\\u0061te { tag: string }' } });
    assert.deepEqual(result.diagnostics, [], api);
    assert.equal(result.code, 'export interface D\\u0061te { tag: string }\nexport {};\n', api);
  }
});

test('a name with a braced escape (\\u{...}) does not open a block', () => {
  // The `{` and `}` of `\u{6d}` are part of the name: splitting statements on them cut the
  // declaration in two (`interface Pro\u{6d}` and `ise {`).
  checkBundleCases({
    interface: { files: { 'u.ts': 'export interface Uses { x: Promise<number> }\n', 'l.ts': 'interface Pro\\u{6d}ise { tag: string }\nexport type Local = Pro\\u{6d}ise;\n', 'index.ts': 'export type { Uses } from "./u";\nexport type { Local } from "./l";\n' },
      consumer: 'import type { Uses, Local } from "./bundle"; declare const u: Uses; u.x.then(n => n.toFixed()); const l: Local = { tag: "" };' },
    klass: { files: { 'u.ts': 'export interface Uses { x: Date }\n', 'l.ts': 'export declare class Dat\\u{65} { tag: string }\n', 'index.ts': 'export type { Uses } from "./u";\nexport { Date as Local } from "./l";\n' },
      consumer: 'import type { Uses, Local } from "./bundle"; declare const u: Uses; u.x.getTime(); declare const l: Local; const t: string = l.tag;' },
    star: { files: { 'a.ts': 'export interface Va\\u{6c}ue { a: string }\nexport type Use = Value;\n', 'b.ts': 'export interface Value { b: number }\n', 'index.ts': 'export * from "./a";\nexport { V\\u{61}lue as B } from "./b";\nexport type A = import("./a").Value;\n' },
      consumer: 'import type { Value, Use, A, B } from "./bundle"; const v: Value = { a: "" }; const u: Use = v; const a: A = v; const b: B = { b: 1 };' },
  });
});

test('comments anywhere in a named import or export list are ignored', () => {
  const two = 'export interface A { a: 1 }\nexport interface B { b: 2 }\n';
  const useAB = 'import type { A, B } from "./bundle"; const a: A = { a: 1 }; const b: B = { b: 2 };';
  checkBundleCases({
    trailing: { files: { 'a.ts': two, 'index.ts': 'export { A, /* keep */ } from "./a";\nexport type { B } from "./a";\n' }, consumer: useAB },
    middle: { files: { 'a.ts': two, 'index.ts': 'export { A /* keep */, B } from "./a";\n' }, consumer: useAB },
    leading: { files: { 'a.ts': two, 'index.ts': 'export { /* c */ A, B } from "./a";\n' }, consumer: useAB },
    line: { files: { 'a.ts': two, 'index.ts': 'export {\n  A, // first\n  B, // second\n} from "./a";\n' }, consumer: useAB },
    local: { files: { 'a.ts': two, 'index.ts': 'import { A /* imp */, B, /* t */ } from "./a";\nexport { A /* loc */, B, };\n' }, consumer: useAB },
    asComment: { files: { 'a.ts': two, 'index.ts': 'export { A as /* x */ C, B } from "./a";\n' }, consumer: 'import type { C, B } from "./bundle"; const a: C = { a: 1 }; const b: B = { b: 2 };' },
    quoted: { files: { 'a.ts': two, 'index.ts': 'export { A as "x/*y", B as "p//q" /* z */ } from "./a";\n' }, consumer: 'import type { "x/*y" as X, "p//q" as Y } from "./bundle"; const a: X = { a: 1 }; const b: Y = { b: 2 };' },
  });
  for (const [api, bundle] of dtsBundlers) {
    const result = bundle({ entry: '/v/index.ts', files: { '/v/a.ts': two, '/v/index.ts': 'export { A /* open } from "./a";\n' } });
    assert.equal(result.code, null, api);
  }
});

test('an escape inside a string literal type is not decoded before the references are read', () => {
  // Decoding `"""` to `"""` first made the scan lose the `Date` after it, so the local `Date` of
  // another module captured the reference.
  const b = 'interface Date { x: 1 }\nexport type B = Date;\n';
  const index = 'export { A } from "./a";\nexport { B } from "./b";\n';
  const consumer = 'import type { A, B } from "./bundle"; declare const x: A; x[1].getTime(); declare const y: B; const one: 1 = y.x;';
  checkBundleCases({
    doubleQuote: { files: { 'a.ts': 'export type A = ["\\u0022", Date];\n', 'b.ts': b, 'index.ts': index }, consumer },
    singleQuote: { files: { 'a.ts': "export type A = ['\\u0027', Date];\n", 'b.ts': b, 'index.ts': index }, consumer },
    bracedQuote: { files: { 'a.ts': 'export type A = ["\\u{22}", Date];\n', 'b.ts': b, 'index.ts': index }, consumer },
    backtick: { files: { 'a.ts': 'export type A = ["\\u0060", Date];\n', 'b.ts': b, 'index.ts': index }, consumer },
    backslash: { files: { 'a.ts': 'export type A = ["\\\\", Date];\n', 'b.ts': b, 'index.ts': index }, consumer },
    // The reference itself is written with an escape: it still names the global.
    escapedReference: { files: { 'a.ts': 'export type A = ["\\u0022", D\\u0061te];\n', 'b.ts': b, 'index.ts': index }, consumer },
    bracedReference: { files: { 'a.ts': 'export type A = ["\\u0022", D\\u{61}te];\n', 'b.ts': b, 'index.ts': index }, consumer },
  });
});

test('a namespace re-export may have a string name', () => {
  const a = 'export const x = 1;\n';
  const consumer = 'import { "x-y" as mod } from "./bundle"; const x: 1 = mod.x;';
  checkBundleCases({
    direct: { files: { 'a.ts': a, 'index.ts': 'export * as "x-y" from "./a";\n' }, consumer },
    singleQuoted: { files: { 'a.ts': a, 'index.ts': "export * as 'x-y' from './a';\n" }, consumer },
    noSpaces: { files: { 'a.ts': a, 'index.ts': 'export*as"x-y"from"./a";\n' }, consumer },
    throughStar: { files: { 'a.ts': a, 'm.ts': 'export * as "x-y" from "./a";\n', 'index.ts': 'export * from "./m";\n' }, consumer },
    starNoSpaces: { files: { 'a.ts': a, 'm.ts': 'export * as "x-y" from "./a";\n', 'index.ts': 'export*from"./m";\n' }, consumer },
    two: { files: { 'a.ts': a, 'b.ts': 'export const y = 2;\n', 'index.ts': 'export * as "x-y" from "./a";\nexport * as "p q" from "./b";\n' },
      consumer: 'import { "x-y" as m, "p q" as n } from "./bundle"; const x: 1 = m.x; const y: 2 = n.y;' },
    besideLocalName: { files: { 'a.ts': a, 'index.ts': 'export * as "x-y" from "./a";\nexport declare const _ns: string;\n' },
      consumer: 'import { "x-y" as m, _ns } from "./bundle"; const x: 1 = m.x; const s: string = _ns;' },
    identifier: { files: { 'a.ts': a, 'index.ts': 'export * as mod from "./a";\n' }, consumer: 'import { mod } from "./bundle"; const x: 1 = mod.x;' },
    escapedIdentifier: { files: { 'a.ts': a, 'index.ts': 'export * as m\\u006fd from "./a";\n' }, consumer: 'import { mod } from "./bundle"; const x: 1 = mod.x;' },
  });
  for (const [api, bundle] of dtsBundlers) {
    const result = bundle({ entry: '/v/index.ts', files: { '/v/index.ts': 'export * as "x-y" from "ext";\nexport type * as "t y" from "ext2";\n' } });
    assert.match(result.code, /export \* as "x-y" from "ext";/, api);
    assert.match(result.code, /export type \* as "t y" from "ext2";/, api);
  }
});

test('a namespace re-export may be named with a reserved word, hold comments, and nest', () => {
  const a = 'export const x = 1;\nexport interface T { v: 2 }\n';
  checkBundleCases({
    reservedString: { files: { 'a.ts': a, 'index.ts': 'export * as "class" from "./a";\n' }, consumer: 'import { class as M } from "./bundle"; const x: 1 = M.x;' },
    reservedWord: { files: { 'a.ts': a, 'index.ts': 'export * as function from "./a";\n' }, consumer: 'import { function as M } from "./bundle"; const x: 1 = M.x;' },
    comments: { files: { 'a.ts': a, 'index.ts': 'export /*one*/ *as/*two*/"x-y"/*three*/from "./a";\n' }, consumer: 'import { "x-y" as mod } from "./bundle"; const x: 1 = mod.x;' },
    commentsStar: { files: { 'a.ts': a, 'index.ts': 'export /*one*/ * /*two*/ from /*three*/ "./a"; // four\n' }, consumer: 'import { x } from "./bundle"; const y: 1 = x;' },
    commentsNamed: { files: { 'a.ts': a, 'index.ts': 'export /*one*/ { x /*two*/ as z } /*three*/ from "./a";\n' }, consumer: 'import { z } from "./bundle"; const y: 1 = z;' },
    nested: { files: { 'a.ts': a, 'b.ts': 'export * as inner from "./a";\n', 'index.ts': 'export * as outer from "./b";\n' },
      consumer: 'import { outer } from "./bundle"; const x: 1 = outer.inner.x; declare const t: outer.inner.T; const v: 2 = t.v;' },
    nestedTwice: { files: { 'a.ts': a, 'b.ts': 'export * as inner from "./a";\n', 'c.ts': 'export * as mid from "./b";\n', 'index.ts': 'export * as outer from "./c";\n' },
      consumer: 'import { outer } from "./bundle"; const x: 1 = outer.mid.inner.x;' },
    readByName: { files: { 'a.ts': a, 'b.ts': 'export * as inner from "./a";\n', 'c.ts': 'import { inner } from "./b";\nexport declare const y: typeof inner.x;\nexport declare const t: inner.T;\n',
      'index.ts': 'export * from "./b";\nexport { y, t } from "./c";\n' },
      consumer: 'import { inner, y, t } from "./bundle"; const p: 1 = inner.x; const q: 1 = y; const r: 2 = t.v;' },
    namedFromNamespace: { files: { 'a.ts': a, 'b.ts': 'export * as inner from "./a";\n', 'index.ts': 'export { inner as renamed } from "./b";\n' },
      consumer: 'import { renamed } from "./bundle"; const x: 1 = renamed.x;' },
  });
});

test('a namespace re-export holds the default export and what the module re-exports from outside', () => {
  const lib = 'declare module "lib" { export const x: 1; export const y: 2; }\n';
  checkBundleCases({
    lineComment: { files: { 'a.ts': 'export const x = 1;\n', 'index.ts': 'export * as ns from // note\n"./a";\n' }, consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;' },
    lineCommentNamed: { files: { 'a.ts': 'export const x = 1;\n', 'index.ts': 'export { x } from // one\n// two\n"./a";\n' }, consumer: 'import { x } from "./bundle"; const y: 1 = x;' },
    defaultValue: { files: { 'a.ts': 'export default 1;\nexport const x = 2;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const d: 1 = ns.default; const x: 2 = ns.x;' },
    defaultClass: { files: { 'a.ts': 'export default class K { v: 3 = 3 }\n', 'index.ts': 'import * as m from "./a";\nexport declare const k: m.default;\nexport * as ns from "./a";\n' },
      consumer: 'import { ns, k } from "./bundle"; const v: 3 = k.v; const w: 3 = new ns.default().v;' },
    externalNamespace: { files: { 'a.ts': 'export * as inner from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: `${lib}import { ns } from "./bundle"; const x: 1 = ns.inner.x;`, ambient: lib },
    externalNamed: { files: { 'a.ts': 'export { y as z } from "lib";\nexport const own = 4;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const z: 2 = ns.z; const o: 4 = ns.own;', ambient: lib },
    lineCommentCr: { files: { 'a.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from // note\r"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 2 = ns.x;' },
    externalRelayedByName: { files: { 'a.ts': 'export { x as y } from "./b";\n', 'b.ts': 'export { x } from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const y: 1 = ns.y;', ambient: lib },
    externalNamespaceRelayedByName: { files: { 'a.ts': 'export { inner as mid } from "./b";\n', 'b.ts': 'export * as inner from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const y: 2 = ns.mid.y;', ambient: lib },
    // `export type *` passes on types only: the value read is an error, as in the sources.
    externalThroughTypeStar: { files: { 'a.ts': 'export const y = 2;\nexport type * from "./b";\n', 'b.ts': 'export { x } from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle";\n// @ts-expect-error\nconst x: 1 = ns.x;\nconst t: typeof ns.x = 1; const y: 2 = ns.y;', ambient: lib },
    lineCommentLs: { files: { 'a.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from // note\u2028"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 2 = ns.x;' },
    lineCommentPs: { files: { 'a.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from // note\u2029"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 2 = ns.x;' },
    lineCommentCrLf: { files: { 'a.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from // note\r\n"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 2 = ns.x;' },
    // The value path wins over the type-only path, in either order.
    typeStarThenValueStar: { files: { 'a.ts': 'export const y = 2;\nexport type * from "./b";\nexport * from "./c";\n', 'b.ts': 'export { x } from "lib";\n', 'c.ts': 'export * from "./b";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    valueStarThenTypeStar: { files: { 'a.ts': 'export const y = 2;\nexport * from "./c";\nexport type * from "./b";\n', 'b.ts': 'export { x } from "lib";\n', 'c.ts': 'export * from "./b";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    // What the module names itself hides the same name from its star.
    explicitExternalOverStar: { files: { 'a.ts': 'export * from "./b";\nexport { x } from "lib";\n', 'b.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    explicitInternalOverStar: { files: { 'a.ts': 'export * from "./b";\nexport const x = 5;\n', 'b.ts': 'export { x } from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 5 = ns.x;', ambient: lib },
    externalImportExportedLocally: { files: { 'a.ts': 'import { x as t } from "lib";\nexport { t as y };\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const y: 1 = ns.y;', ambient: lib },
    externalNamespaceImportExportedLocally: { files: { 'a.ts': 'import * as L from "lib";\nexport { L };\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const y: 2 = ns.L.y;', ambient: lib },
    externalThroughStar: { files: { 'a.ts': 'export * as inner from "lib";\n', 'b.ts': 'export * from "./a";\n', 'index.ts': 'export * as ns from "./b";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.inner.x;', ambient: lib },
    // The same rule at every module on the way: an explicit name before a star, a value before a type.
    explicitTypeOverStarValue: { files: { 'a.ts': 'export const y = 3;\nexport type { x } from "lib";\nexport * from "./b";\n', 'b.ts': 'export { x } from "lib";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle";\n// @ts-expect-error\nconst x: 1 = ns.x;\nconst t: typeof ns.x = 1; const y: 3 = ns.y;', ambient: lib },
    explicitExternalOverStarBehindStar: { files: { 'a.ts': 'export * from "./b";\n', 'b.ts': 'export * from "./c";\nexport { x } from "lib";\n', 'c.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    explicitExternalOverStarBehindName: { files: { 'a.ts': 'export { x } from "./b";\n', 'b.ts': 'export * from "./c";\nexport { x } from "lib";\n', 'c.ts': 'export const x = 2;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    valuePathBehindName: { files: { 'a.ts': 'export { x } from "./b";\n', 'b.ts': 'export type * from "./c";\nexport * from "./d";\n', 'c.ts': 'export { x } from "lib";\n', 'd.ts': 'export * from "./c";\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    externalImportExportedLocallyBehindName: { files: { 'a.ts': 'export { w as x } from "./b";\n', 'b.ts': 'import { x as t } from "lib";\nexport { t as w };\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;', ambient: lib },
    valuePathBehindNameAtEntry: { files: { 'b.ts': 'export type * from "./c";\nexport * from "./d";\n', 'c.ts': 'export { x } from "lib";\n', 'd.ts': 'export * from "./c";\n', 'index.ts': 'export { x } from "./b";\n' },
      consumer: 'import { x } from "./bundle"; const y: 1 = x;', ambient: lib },
    externalImportExportedLocallyAtEntry: { files: { 'b.ts': 'import { x as t } from "lib";\nexport { t as w };\n', 'index.ts': 'export { w as x } from "./b";\n' },
      consumer: 'import { x } from "./bundle"; const y: 1 = x;', ambient: lib },
    mergedInterfaceAndConst: { files: { 'a.ts': 'export interface A { x: number }\nexport const A = 3;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const t: ns.A = { x: 0 }; const v: 3 = ns.A;' },
    explicitExternalOverStarAtEntry: { files: { 'b.ts': 'export * from "./c";\nexport { x } from "lib";\n', 'c.ts': 'export const x = 2;\n', 'index.ts': 'export { x } from "./b";\n' },
      consumer: 'import { x } from "./bundle"; const v: 1 = x;', ambient: lib },
    internalNamespaceImportExportedLocally: { files: { 'a.ts': 'import * as n from "./b";\nexport { n as b };\n', 'b.ts': 'export const t = 1;\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const v: 1 = ns.b.t;' },
    mergedConstAndInterfaceThroughStar: { files: { 'a.ts': 'export const A = 3;\nexport interface A { x: number }\n', 'index.ts': 'export * from "./a";\n' },
      consumer: 'import { A } from "./bundle"; const t: A = { x: 0 }; const v: 3 = A;' },
    mergedConstAndInterfaceAtEntry: { files: { 'index.ts': 'export const A = 3;\nexport interface A { x: number }\n' },
      consumer: 'import { A } from "./bundle"; const t: A = { x: 0 }; const v: 3 = A;' },
    mergedInterfaceAndConstThroughStar: { files: { 'a.ts': 'export interface A { x: number }\nexport const A = 3;\n', 'index.ts': 'export * from "./a";\n' },
      consumer: 'import { A } from "./bundle"; const t: A = { x: 0 }; const v: 3 = A;' },
    explicitInternalOverStarBehindName: { files: { 'b.ts': 'export * from "./c";\nexport { x } from "./d";\n', 'c.ts': 'export const x = 2;\n', 'd.ts': 'export const x = 1;\n', 'index.ts': 'export { x } from "./b";\n' },
      consumer: 'import { x } from "./bundle"; const v: 1 = x;' },
    explicitExternalRelayOverStarAtEntry: { files: { 'b.ts': 'export { x } from "lib";\n', 'c.ts': 'export const x = 2;\n', 'index.ts': 'export * from "./c";\nexport { x } from "./b";\n' },
      consumer: 'import { x } from "./bundle"; const v: 1 = x;', ambient: lib },
    internalNamespaceImportThroughStar: { files: { 'a.ts': 'import * as n from "./b";\nexport { n as b };\n', 'b.ts': 'export const t = 1;\n', 'index.ts': 'export * from "./a";\n' },
      consumer: 'import { b } from "./bundle"; const v: 1 = b.t;' },
    // Two stars bring different bindings of one name: the first decides, as in TypeScript.
    firstStarDecidesBetweenBindings: { files: { 'a.ts': 'export interface X { tag: 1 }\n', 'b.ts': 'export * from "./c";\nexport { X } from "./a";\n', 'c.ts': 'export const X = 2;\n', 'index.ts': 'export * from "./b";\nexport * from "./c";\n' },
      consumer: 'import type { X } from "./bundle"; const v: X = { tag: 1 };' },
    // `export type *` hides the value of a binding that a later star shows as a value, however each path names it.
    typeStarThenValueOfExternalDefault: { files: { 'a.ts': 'import Foo from "lib";\nexport { Foo as X };\n', 'b.ts': 'export { default as X } from "lib";\n', 'relay.ts': 'export type * from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; new X();', ambient: 'declare module "lib" { export default class C { foo: 1 } }\n' },
    // A name that its own module exports as a type stays a type when a later star shows the same binding as a value.
    explicitTypeExportStaysType: { files: { 'c.ts': 'export default class C { foo!: 1 }\n', 'a.ts': 'export type { default as X } from "./c";\n', 'b.ts': 'export { default as X } from "./c";\n', 'relay.ts': 'export * from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; type Check = X;\n// @ts-expect-error\nnew X();' },
    // Two names of one external module may be one declaration.
    typeStarThenValueOfExternalAlias: { files: { 'a.ts': 'export { C as X } from "lib";\n', 'b.ts': 'export { default as X } from "lib";\n', 'relay.ts': 'export type * from "./a";\nexport * from "./b";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class C { x: 1 }\n export { C as default }; }\n' },
    // An explicit external namespace shadows the named re-export that a star brings under the same name.
    externalNamespaceShadowsStarName: { files: { 'a.ts': 'export { C as X } from "facade";\n', 'b.ts': 'import * as X from "lib";\nexport { X };\n', 'relay.ts': 'export * from "./a";\nexport { X } from "./b";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as C from "lib"; }\n' },
    // An imported external namespace that is not re-exported as such leaves the star's name in place.
    importedExternalNamespaceKeepsStarName: { files: { 'a.ts': 'export { C as X } from "facade";\n', 'relay.ts': 'import * as X from "lib";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as C from "lib"; }\n' },
    // 14th Sol review M1: external namespace value is not hidden by a type-only named re-export collected from another star.
    externalNamespaceNotHiddenByTypeReExport: { files: { 'a.ts': 'import { X } from "facade";\nexport { X };\n', 'b.ts': 'export type { X } from "./a";\n', 'relay.ts': 'import * as X from "lib";\nexport { X };\nexport * from "facade";\nexport * from "./b";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as X from "lib"; }\n' },
    // 14th Sol review M3: relaying an external named import does not duplicate X alongside a star re-export.
    externalNamedImportRelayNoDuplicate: { files: { 'a.ts': 'import { X } from "lib";\nexport { X };\n', 'b.ts': 'export { X } from "facade";\n', 'relay.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // 14th Sol review M4: reaching the same external class through different specifiers preserves the value path across `export type *`.
    typeStarThenValueAcrossExternalSpecifiers: { files: { 'a.ts': 'import { X } from "lib";\nexport { X };\n', 'b.ts': 'export { X } from "facade";\n', 'relay.ts': 'export type * from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Additional shadowing invariants: external named shadows star external ns, and external ns shadows star internal decl.
    externalNamedShadowsStarExternalNs: { files: { 'a.ts': 'export * as X from "lib";\n', 'relay.ts': 'export { X } from "facade";\nexport * from "./a";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as X from "lib"; }\n' },
    externalNsShadowsStarInternalDecl: { files: { 'a.ts': 'export const X = 2;\n', 'relay.ts': 'export * as X from "lib";\nexport * from "./a";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\n' },
    // 15th Sol review M1 (6 combinations: named/default/ns x both star orders) + Carbon-identified latent regressions A/B + negative guards.
    extValueStarThenTypeStarNamedImport: { files: { 'relay.ts': 'import { X } from "lib";\nexport { X };\n', 'index.ts': 'export * from "facade";\nexport type * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    typeStarNamedImportThenExtValueStar: { files: { 'relay.ts': 'import { X } from "lib";\nexport { X };\n', 'index.ts': 'export type * from "./relay";\nexport * from "facade";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    extValueStarThenTypeStarDefaultImport: { files: { 'relay.ts': 'import X from "lib";\nexport { X };\n', 'index.ts': 'export * from "facade";\nexport type * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export default class X { x: 1 } }\ndeclare module "facade" { export { default as X } from "lib"; }\n' },
    typeStarDefaultImportThenExtValueStar: { files: { 'relay.ts': 'import X from "lib";\nexport { X };\n', 'index.ts': 'export type * from "./relay";\nexport * from "facade";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export default class X { x: 1 } }\ndeclare module "facade" { export { default as X } from "lib"; }\n' },
    extValueStarThenTypeStarNsImport: { files: { 'relay.ts': 'import * as X from "lib";\nexport { X };\n', 'index.ts': 'export * from "facade";\nexport type * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as X from "lib"; }\n' },
    typeStarNsImportThenExtValueStar: { files: { 'relay.ts': 'import * as X from "lib";\nexport { X };\n', 'index.ts': 'export type * from "./relay";\nexport * from "facade";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as X from "lib"; }\n' },
    // Latent regression A: `import type` + local export under value star alongside external value star.
    extValueStarWithImportTypeLocalExport: { files: { 'relay.ts': 'import type { X } from "lib";\nexport { X };\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Latent regression B: two-hop local export via internal import under `export type *` alongside external value star.
    extValueStarWithTwoHopLocalExport: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import { X } from "./a";\nexport { X };\n', 'index.ts': 'export * from "facade";\nexport type * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Negative guard 1: without an unshadowed external value star, `export type *` keeps X as type-only.
    typeStarLocalExportWithoutExtValueStar: { files: { 'relay.ts': 'import { X } from "lib";\nexport { X };\n', 'index.ts': 'export type * from "facade";\nexport type * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; type Check = X;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Negative guard 2: submodule shadows its own external value star with explicit type-only local export.
    submoduleShadowsOwnExtValueStar: { files: { 'b.ts': 'export * from "facade";\nimport * as X from "lib";\nexport type { X };\n', 'index.ts': 'export * from "./b";\n' },
      consumer: 'import { X } from "./bundle"; type Check = typeof X;\n// @ts-expect-error\nconst x: 1 = X.x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "facade" { export * as X from "lib"; }\n' },
    // Negative guard 3: unrelated external value star + mixed localExport and direct external re-export preserves type X.
    unrelatedExtValueStarKeepsDirectExtTypeReExport: { files: { 'a.ts': 'import { X } from "lib";\nexport { X };\n', 'b.ts': 'export { X } from "lib";\n', 'sub.ts': 'export * from "./a";\nexport * from "./b";\n', 'index.ts': 'export * from "other";\nexport type * from "./sub";\n' },
      consumer: 'import type { X } from "./bundle"; declare const x: X; const v: 1 = x.x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "other" { export const y: 2; }\n' },
    // 16th Sol review Repro A (internal import & external import): localExport alongside star direct external re-export keeps type X under unrelated external star.
    localExportWithStarDirectExtKeepsTypeUnderOtherStarInternal: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import { X } from "./a";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "other";\nexport type * from "./relay";\n' },
      consumer: 'import { y, type X } from "./bundle"; declare const x: X; const one: 1 = x.x; const two: 2 = y;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "other" { export const y: 2; }\n' },
    localExportWithStarDirectExtKeepsTypeUnderOtherStarExternal: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import { X } from "lib";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "other";\nexport type * from "./relay";\n' },
      consumer: 'import { y, type X } from "./bundle"; declare const x: X; const one: 1 = x.x; const two: 2 = y;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "other" { export const y: 2; }\n' },
    // 16th Sol review Repro B: explicit type-only localExport alongside star direct external type re-export keeps TS1362 against external value star.
    localTypeExportWithStarDirectExtKeepsTypeOnlyAgainstFacade: { files: { 'a.ts': 'export type { X } from "lib";\n', 'relay.ts': 'import { X } from "lib";\nexport type { X };\nexport * from "./a";\n', 'index.ts': 'export * from "./relay";\nexport * from "facade";\n' },
      consumer: 'import { X } from "./bundle"; type Check = X;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // 17th Sol review M1: external value star before internal star with type-only localExport + shadowed direct external value re-export keeps value X.
    extValueStarBeforeTypeLocalExportWithDirectValueStar: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import type { X } from "lib";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; type T = X; const x: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Guard against dropping X under an unrelated external value star when direct external value re-export exists alongside type-only localExport.
    unrelatedExtValueStarKeepsTypeWithDirectValueStar: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import type { X } from "lib";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import { y, type X } from "./bundle"; declare const x: X; const one: 1 = x.x; const two: 2 = y;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "other" { export const y: 2; }\n' },
    // 18th Sol review M1: deduplicate multiple external value re-exports when direct external value path exists under type-only localExport.
    dedupDirectExtValueReExportsUnderLocalTypeExport: { files: { 'a.ts': 'export { X } from "lib";\n', 'b.ts': 'import { X } from "facade";\nexport { X };\n', 'bridge.ts': 'export { X } from "./b";\n', 'relay.ts': 'import type { X } from "lib";\nexport { X };\nexport * from "./a";\nexport * from "./bridge";\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import type { X } from "./bundle"; declare const x: X; const one: 1 = x.x;', ambient: 'declare module "lib" { export interface X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // 18th Sol review M2: explicit `export type { X } from "lib"` alongside `export * from "./a"` does not hide preceding external value star.
    extValueStarBeforeDirectExportTypeWithDirectValueStar: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'export type { X } from "lib";\nexport * from "./a";\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // 19th Sol review M1: explicit `export type { X } from "lib"` keeps its own imported name `X` instead of being replaced by a shadowed star's `Y as X`.
    explicitExportTypeKeepsOwnImportedNameOverShadowedStar: { files: { 'a.ts': 'export { Y as X } from "lib";\n', 'relay.ts': 'export type { X } from "lib";\nexport * from "./a";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import type { X } from "./bundle"; declare const x: X; const one: 1 = x.x;', ambient: 'declare module "lib" { export interface X { x: 1 } export class Y { y: 2 } }\ndeclare module "other" { export const unrelated: 3; }\n' },
    // 20th Sol review M1: `import type { X }` + `export { X }` alongside `export { Y as X }` (where Y is type-only alias) keeps `new X()` rejected.
    importTypeLocalExportWithTypeAliasStarKeepsTypeOnly: { files: { 'a.ts': 'export { Y as X } from "lib";\n', 'relay.ts': 'import type { X } from "lib";\nexport { X };\nexport * from "./a";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; declare const v: X; const one: 1 = v.x;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\ndeclare module "other" { export const q: 3; }\n' },
    // Carbon audit C1: sibling star `export * from "./a"; export * from "./b"` does not lift type-only alias Y to class X.
    siblingStarLocalImportTypeWithTypeAliasStarKeepsTypeOnly: { files: { 'a.ts': 'import type { X } from "lib";\nexport { X };\n', 'b.ts': 'export { Y as X } from "lib";\n', 'index.ts': 'export * from "other";\nexport * from "./a";\nexport * from "./b";\n' },
      consumer: 'import { X } from "./bundle"; declare const v: X; const one: 1 = v.x;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\ndeclare module "other" { export const q: 3; }\n' },
    // Carbon audit C2: star before explicit named `export type` relay keeps type-only alias Y.
    starBeforeExplicitNamedTypeRelayKeepsTypeOnly: { files: { 'a.ts': 'export { Y as X } from "lib";\n', 'typed.ts': 'export type { X } from "lib";\n', 'relay.ts': 'export * from "./a";\nexport type { X } from "./typed";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; declare const v: X; const one: 1 = v.x;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\ndeclare module "other" { export const q: 3; }\n' },
    // Carbon audit D2a & D2b: non-type-keyword localExport of an external type-only alias does not shadow an external value star.
    nonTypeKeywordTypeAliasLocalExportDoesNotShadowFacade: { files: { 'relay.ts': 'import { Y } from "lib";\nexport { Y as X };\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    nonTypeKeywordTypeAliasLocalExportWithDirectValueStarDoesNotShadowFacade: { files: { 'a.ts': 'export { X } from "lib";\n', 'relay.ts': 'import { Y } from "lib";\nexport { Y as X };\nexport * from "./a";\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // Carbon audit multi-spec deduplication guard under external value star.
    multiSpecDirectExternalStarNoDuplicateTS2300: { files: { 'a.ts': 'export { X } from "lib";\n', 'b.ts': 'export { X } from "facade";\n', 'relay.ts': 'export type { X } from "lib";\nexport * from "./a";\nexport * from "./b";\n', 'index.ts': 'export * from "facade";\nexport * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().x;', ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n' },
    // 21st Sol review M1 (base & 1-external-reexport variant): internal star export is preserved under unrelated external value star.
    internalStarExportPreservedUnderOtherExtStar: { files: { 'child.ts': 'export const x: 1 = 1;\n', 'relay.ts': 'import { x } from "lib";\nexport { x };\nexport * from "./child";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import { x } from "./bundle"; const check: 1 = x;', ambient: 'declare module "lib" { export const x: 1; }\ndeclare module "other" { export const q: 3; }\n' },
    internalStarExportPreservedWithSingleDirectExtUnderOtherStar: { files: { 'child.ts': 'export const x: 1 = 1;\n', 'bad.ts': 'export { y as x } from "lib";\n', 'relay.ts': 'import { x } from "lib";\nexport { x };\nexport * from "./child";\nexport * from "./bad";\n', 'index.ts': 'export * from "other";\nexport * from "./relay";\n' },
      consumer: 'import { x } from "./bundle"; const check: 1 = x;', ambient: 'declare module "lib" { export const x: 1; export const y: 2; }\ndeclare module "other" { export const q: 3; }\n' },
    // 21st Sol review M2: `export type *` over external type-only alias Y followed by `export *` over class X keeps Y's type-onlyness.
    typeStarTypeAliasThenValueStarKeepsTypeOnlyAlias: { files: { 'a.ts': 'export { Y as X } from "lib";\n', 'b.ts': 'export { X } from "lib";\n', 'relay.ts': 'export type * from "./a";\nexport * from "./b";\n', 'index.ts': 'export * from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; declare const v: X; const one: 1 = v.x;\n// @ts-expect-error\nnew X();', ambient: 'declare module "lib" { export class X { x: 1 }\n export type { X as Y }; }\n' },
    // 23rd Sol review M1: same internal module namespace reached via `import * as Y; export { Y as X }` and `export * as X` restores value across `export type *`.
    typeStarThenValueStarSameInternalNsAliased: { files: { 'mod.ts': 'export const value = 1;\n', 'a.ts': 'import * as Y from "./mod";\nexport { Y as X };\n', 'b.ts': 'export * as X from "./mod";\n', 'index.ts': 'export type * from "./a";\nexport * from "./b";\n' },
      consumer: 'import { X } from "./bundle"; const v: 1 = X.value;' },
    typeStarThenValueStarSameInternalNsSameName: { files: { 'mod.ts': 'export const value = 1;\n', 'a.ts': 'import * as X from "./mod";\nexport { X };\n', 'b.ts': 'export * as X from "./mod";\n', 'index.ts': 'export type * from "./a";\nexport * from "./b";\n' },
      consumer: 'import { X } from "./bundle"; const v: 1 = X.value;' },
    typeStarOnlyInternalNsStaysTypeOnly: { files: { 'mod.ts': 'export const value = 1;\n', 'a.ts': 'import * as Y from "./mod";\nexport { Y as X };\n', 'index.ts': 'export type * from "./a";\n' },
      consumer: 'import { X } from "./bundle"; type Check = typeof X;\n// @ts-expect-error\nconst v: 1 = X.value;' },
    typeStarThenValueStarSameInternalNsInReExportedNs: { files: { 'mod.ts': 'export const value = 1;\n', 'a.ts': 'import * as Y from "./mod";\nexport { Y as X };\n', 'b.ts': 'export * as X from "./mod";\n', 'relay.ts': 'export type * from "./a";\nexport * from "./b";\n', 'index.ts': 'export * as N from "./relay";\n' },
      consumer: 'import { N } from "./bundle"; const v: 1 = N.X.value;' },
    // 25th Sol review M2: explicit `export { X } from "./a"` over `export type *` of an alias exposes value member inside `export * as Outer`, while direct inline decl stays type-only and direct import stays TS1362.
    nsMemberExplicitReExportOverTypeStarExtAlias: { files: { 'leafExt.ts': 'export { X } from "lib";\n', 'a.ts': 'export type * from "./leafExt";\n', 'b.ts': 'export const X = { value: 1 } as const;\n', 'middle.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export * as Outer from "./middle";\n' },
      consumer: 'import { Outer } from "./bundle"; const observed: 1 = Outer.X.value;', ambient: 'declare module "lib" { export const X: { readonly value: 1 }; }\n' },
    nsMemberExplicitReExportOverTypeStarExtAliasDistinctValue: { files: { 'leafExt.ts': 'export { X } from "lib";\n', 'a.ts': 'export type * from "./leafExt";\n', 'b.ts': 'export const X = { value: 1 } as const;\n', 'middle.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export * as Outer from "./middle";\n' },
      consumer: 'import { Outer } from "./bundle"; const observed: 2 = Outer.X.value;', ambient: 'declare module "lib" { export const X: { readonly value: 2 }; }\n' },
    nsMemberExplicitReExportOverTypeStarInternalAlias: { files: { 'inner.ts': 'export const X = { value: 2 } as const;\n', 'leaf.ts': 'export { X } from "./inner";\n', 'a.ts': 'export type * from "./leaf";\n', 'b.ts': 'export const X = { value: 1 } as const;\n', 'middle.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export * as Outer from "./middle";\n' },
      consumer: 'import { Outer } from "./bundle"; const observed: 2 = Outer.X.value;' },
    nsMemberExplicitReExportOverTypeStarDirectDeclStaysTypeOnly: { files: { 'leaf.ts': 'export const X = { value: 2 } as const;\n', 'a.ts': 'export type * from "./leaf";\n', 'b.ts': 'export const X = { value: 1 } as const;\n', 'middle.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export * as Outer from "./middle";\n' },
      consumer: 'import { Outer } from "./bundle"; type Check = (typeof Outer.X)["value"]; const two: Check = 2;\n// @ts-expect-error\nOuter.X.value;' },
    directEntryReExportOverTypeStarExtAliasStaysTS1362: { files: { 'leafExt.ts': 'export { X } from "lib";\n', 'a.ts': 'export type * from "./leafExt";\n', 'b.ts': 'export const X = { value: 1 } as const;\n', 'middle.ts': 'export { X } from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./middle";\n' },
      consumer: 'import { X } from "./bundle"; type Check = (typeof X)["value"]; const two: Check = 2;\n// @ts-expect-error\nX.value;', ambient: 'declare module "lib" { export const X: { readonly value: 2 }; }\n' },
    // 27th Sol review M3 & 28th Sol review M5/M6: pure external star barrel namespace falls through to sibling star without adding `default` or making X type-only.
    pureExternalStarBarrelAsNamespaceReExport: { files: { 'a.ts': 'export * from "lib";\n', 'b.ts': 'export * as X from "lib";\n', 'relay.ts': 'export * as X from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const v: 1 = X.value; const ns: typeof import("lib") = X;', ambient: 'declare module "lib" { export const value: 1; }\n' },
    pureExternalStarBarrelDoesNotAddDefault: { files: { 'a.ts': 'export * from "lib";\n', 'b.ts': 'export * as X from "other";\n', 'relay.ts': 'export * as X from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x; type HasDefault = "default" extends keyof typeof X ? true : false; const check: HasDefault = false;', ambient: 'declare module "lib" { export const x: 1; const d: 2; export default d; }\ndeclare module "other" { export const x: 1; }\n' },
    pureExternalTypeStarBarrelKeepsValueNamespace: { files: { 'a.ts': 'export type * from "lib";\n', 'b.ts': 'export * as X from "lib";\n', 'relay.ts': 'export * as X from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; void X;', ambient: 'declare module "lib" { export const x: 1; }\n' },
    // 29th Sol review M3 & M4: namespace with unresolved external star defers to sibling star on both internal import (`typeof X`) and mixed type re-export barrel.
    unresolvedExtStarNsDefersToSiblingValueOnTypeof: { files: { 'a.ts': 'export * from "lib";\n', 'b.ts': 'export const X = { x: 1 } as const;\n', 'relay.ts': 'export * as X from "./a";\nexport * from "./b";\n', 'index.ts': 'import { X } from "./relay";\nexport type Result = typeof X;\n' },
      consumer: 'import type { Result } from "./bundle"; declare const obj: Result; const x: 1 = obj.x;', ambient: 'declare module "lib" { export const x: 1; }\n' },
    unresolvedExtStarWithTypeReExportDefersToSiblingNs: { files: { 'a.ts': 'export * from "lib";\nexport type { T } from "lib";\n', 'b.ts': 'export * as X from "other";\n', 'relay.ts': 'export * as X from "./a";\nexport * from "./b";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x; const t: X.T = {};', ambient: 'declare module "lib" { export const x: 1; export interface T {} }\ndeclare module "other" { export const x: 1; export interface T {} }\n' },
    unresolvedExtStarNsKeepsLocalMembersWhenNoSibling: { files: { 'a.ts': 'export * from "lib";\nexport const local = 1;\n', 'relay.ts': 'export * as X from "./a";\n', 'index.ts': 'export { X } from "./relay";\n' },
      consumer: 'import { X } from "./bundle"; const v: 1 = X.local;', ambient: 'declare module "lib" { export const x: 1; }\n' },
    noBreakSpaceAfterFrom: { files: { 'a.ts': 'export const x = 1;\n', 'index.ts': 'export * as ns from\u00A0"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;' },
    noBreakSpaceAfterLineComment: { files: { 'a.ts': 'export const x = 1;\n', 'index.ts': 'export * as ns from // note\u2028\u00A0"./a";' }, consumer: 'import { ns } from "./bundle"; const x: 1 = ns.x;' },
  });
});

test('a module-local type never captures another module\'s reference to a global', () => {
  checkBundleCases({
    interface: {
      files: { 'a.ts': 'export interface A { x: Date }\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export { A } from "./a";\nexport type { T } from "./b";\n' },
      consumer: 'import type { A, T } from "./bundle"; declare const a: A; a.x.getTime(); declare const t: T; t.y.toFixed();',
    },
    alias: {
      files: { 'a.ts': 'export interface A { x: Promise<number> }\n', 'b.ts': 'type Promise<T> = { z: T };\nexport type T = Promise<string>;\n', 'index.ts': 'export { A } from "./a";\nexport type { T } from "./b";\n' },
      consumer: 'import type { A, T } from "./bundle"; declare const a: A; a.x.then(() => 1); declare const t: T; t.z.length;',
    },
    entryUse: {
      files: { 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export type { T } from "./b";\nexport declare function now(): Date;\n' },
      consumer: 'import { now, type T } from "./bundle"; now().getTime(); declare const t: T; t.y.toFixed();',
    },
    exported: {
      files: { 'a.ts': 'export interface A { x: Date }\n', 'b.ts': 'export interface Date { y: number }\n', 'index.ts': 'export { A } from "./a";\nexport type { Date as D } from "./b";\n' },
      consumer: 'import type { A, D } from "./bundle"; declare const a: A; a.x.getTime(); declare const d: D; d.y.toFixed();',
    },
    klass: {
      files: { 'a.ts': 'export declare const m: Map<string, number>;\n', 'b.ts': 'declare class Map { q: 1 }\nexport declare const n: Map;\n', 'index.ts': 'export { m } from "./a";\nexport { n } from "./b";\n' },
      consumer: 'import { m, n } from "./bundle"; m.get("k"); const q: 1 = n.q;',
    },
    entryShadow: {
      files: { 'a.ts': 'export interface A { x: Date }\n', 'index.ts': 'export { A } from "./a";\nexport interface Date { y: number }\n' },
      consumer: 'import type { A, Date as D } from "./bundle"; declare const a: A; a.x.getTime(); declare const d: D; d.y.toFixed();',
    },
    globalAugmentation: {
      files: { 'a.ts': 'declare global { interface Date { extra: 1 } }\nexport interface A { x: Date }\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export { A } from "./a";\nexport type { T } from "./b";\n' },
      consumer: 'import type { A, T } from "./bundle"; declare const a: A; a.x.getTime(); const e: 1 = a.x.extra; declare const t: T; t.y.toFixed();',
    },
  });
  // Without a collision nothing is renamed.
  for (const [api, bundle] of dtsBundlers) {
    const result = bundle({ entry: '/v/index.ts', files: { '/v/a.ts': 'export interface A { x: Date }\n', '/v/index.ts': 'export { A } from "./a";\n' } });
    assert.doesNotMatch(result.code, /\$1/, api);
  }
});

test('without TypeScript a module-local type still never captures a reference to a global', () => {
  const cases = {
    interface: { files: { 'a.ts': 'export interface A { x: Date }\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export { A } from "./a";\nexport type { T } from "./b";\n' } },
    exported: {
      files: { 'a.ts': 'export interface A { x: Date }\n', 'b.ts': 'export interface Date { y: number }\n', 'index.ts': 'export { A } from "./a";\nexport type { Date as D } from "./b";\n' },
      consumer: 'import type { A, D } from "./bundle"; declare const a: A; a.x.getTime(); declare const d: D; d.y.toFixed();',
    },
    entryShadow: {
      files: { 'a.ts': 'export interface A { x: Date }\n', 'index.ts': 'export { A } from "./a";\nexport interface Date { y: number }\n' },
      consumer: 'import type { A, Date as D } from "./bundle"; declare const a: A; a.x.getTime(); declare const d: D; d.y.toFixed();',
    },
    member: {
      files: { 'a.ts': 'declare const g: Record<"Date", 1>;\nexport interface A { x: typeof g.Date; /* Date */ s: "Date" }\n', 'b.ts': 'export interface Date { y: number }\n', 'index.ts': 'export { A } from "./a";\nexport type { Date } from "./b";\n' },
      consumer: 'import type { A, Date } from "./bundle"; declare const a: A; const one: 1 = a.x; const s: "Date" = a.s; declare const d: Date; d.y.toFixed();',
    },    // Keys, parameter names, header type parameters, names a namespace declares and template literal
    // text bind or spell the name without referring to a global, so nothing is reserved for them.
    bindings: {
      files: {
        // .d.ts inputs go straight to the assembler: emitting declarations from a namespace in .ts
        // would itself need TypeScript.
        'a.d.ts': [
          'export interface A { Date: 1 }',
          'export interface B { readonly Date?: 2 }',
          'export interface C { Date<T>(): T }',
          'export type F = (Date: number) => void;',
          'export type W<Date extends unknown[] = []> = Date[];',
          'export interface V<in out Date> { v: (d: Date) => Date }',
          'export declare namespace N { type Date = 1; namespace M { type B = Date } }',
          'export type S = `Date${string}`;',
        ].join('\n') + '\n',
        'b.d.ts': 'export interface Date { y: number }\n',
        'index.d.ts': 'export * from "./a";\nexport type { Date } from "./b";\n',
      },
      consumer: 'import type { A, W, V, N, S, Date } from "./bundle"; declare const a: A; const one: 1 = a.Date; const w: W<[1]> = [[1]]; declare const v: V<1>; const vv: 1 = v.v(1); const b: N.M.B = 1; const s: S = "Datex"; declare const d: Date; d.y.toFixed();',
    },
    // References that look like the forms above: each must still reserve the global name.
    conditional: { files: { 'a.ts': 'export type C<T> = T extends 1 ? Date : 2;\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
    readonlyArray: { files: { 'a.ts': 'export type F = (x: readonly Date[]) => void;\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
    templateHole: { files: { 'a.ts': 'export type S = `a${Date extends 1 ? "x" : "y"}`;\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
    namespaceBody: { files: { 'a.d.ts': 'export declare namespace N { type X = 1; type Y = Date }\n', 'b.d.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.d.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
    otherTypeParameter: { files: { 'a.ts': 'export type W<T> = Date | T;\n', 'b.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
    globalAugmentation: { files: { 'a.d.ts': 'declare global { interface Date { extra: 1 } }\nexport interface A { x: Date }\n', 'b.d.ts': 'interface Date { y: number }\nexport type T = Date;\n', 'index.d.ts': 'export * from "./a";\nexport type { T } from "./b";\n' } },
  };
  // The child process cannot load TypeScript; the bundles it prints are checked here.
  const child = `
    const Module = require('node:module');
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'typescript' || request.startsWith('typescript/')) throw Object.assign(new Error('blocked'), { code: 'MODULE_NOT_FOUND' });
      return resolve.call(this, request, ...rest);
    };
    const cases = JSON.parse(process.argv[1]);
    const out = {};
    const assemblers = {
      './dist/dts.cjs': require('./dist/dts-bundle.cjs').__internal.assembleBundle,
      './packages/dts/dist/index.cjs': require('./packages/dts/dist/assemble.cjs').assembleBundle,
    };
    for (const api of ['./dist/dts.cjs', './packages/dts/dist/index.cjs']) {
      const { bundleDeclarationsSync } = require(api);
      for (const [name, files] of Object.entries(cases)) {
        let r;
        if (files['index.d.ts']) {
          const order = Object.keys(files).filter(f => f !== 'index.d.ts').concat('index.d.ts').map(f => '/v/' + f);
          const dts = new Map(order.map(f => [f, files[f.slice(3)]]));
          r = assemblers[api]('/v/index.d.ts', order, dts, null, (from, spec) => ({ path: '/v/' + spec.slice(2) + '.d.ts', external: false }));
        } else {
          r = bundleDeclarationsSync({ entry: '/v/index.ts', files: Object.fromEntries(Object.entries(files).map(([f, s]) => ['/v/' + f, s])) });
        }
        out[api + ' ' + name] = { code: r.code, diagnostics: r.diagnostics.map(d => d.code) };
      }
    }
    process.stdout.write(JSON.stringify(out));
  `;
  const run = spawnSync(process.execPath, ['-e', child, JSON.stringify(Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v.files])))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const results = JSON.parse(run.stdout);
  for (const [key, result] of Object.entries(results)) {
    const name = key.split(' ')[1];
    if (!cases[name].consumer) {
      // A body that mentions the renamed declaration needs TypeScript: a diagnostic, never a wrong bundle.
      assert.equal(result.code, null, key);
      assert.deepEqual(result.diagnostics, ['UNSAFE_DECLARATION_RENAME'], key);
      continue;
    }
    assert.deepEqual(result.diagnostics, [], key);
    // Member names, comments and strings are not references: nothing is renamed for them.
    if (name === 'member' || name === 'bindings') assert.doesNotMatch(result.code, /\$1/, key);
    const diagnostics = typecheckSingleDts(result.code, { 'use.ts': cases[name].consumer });
    assert.deepEqual(diagnostics.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`), [], `${key}\n${result.code}`);
  }
});

test('Track A-4 and Track C-2 unified symbol-graph regressions pass across pulsec/dts and @pulsec/dts', async () => {
  const dtsApis = [
    ['pulsec/dts sync', opts => require('../dist/dts.cjs').bundleDeclarationsSync(opts)],
    ['pulsec/dts async', opts => require('../dist/dts.cjs').bundleDeclarations(opts)],
    ['@pulsec/dts sync', opts => require('../packages/dts/dist/index.cjs').bundleDeclarationsSync(opts)],
    ['@pulsec/dts async', opts => require('../packages/dts/dist/index.cjs').bundleDeclarations(opts)],
  ];
  const cases = {
    virtualDtsResolutionParity: {
      files: { 'lib.d.ts': 'export interface A { ok: 1 }\n', 'index.ts': 'export type { A } from "./lib";\n' },
      consumer: 'import type { A } from "./bundle"; const a: A = { ok: 1 }; void a;',
    },
    virtualDmtsDctsAndIndexDts: {
      files: {
        'm.d.mts': 'export interface M { m: 1 }\n',
        'c.d.cts': 'export interface C { c: 2 }\n',
        'sub/index.d.ts': 'export interface S { s: 3 }\n',
        'index.ts': 'export type { M } from "./m.mjs";\nexport type { C } from "./c.cjs";\nexport type { S } from "./sub";\n',
      },
      consumer: 'import type { M, C, S } from "./bundle"; const x: [M, C, S] = [{ m: 1 }, { c: 2 }, { s: 3 }]; void x;',
    },
    entryLocalExtNamedReExport: {
      files: { 'index.ts': 'import { X } from "lib";\nexport { X };\n' },
      ambient: 'declare module "lib" { export class X { x: 1 } }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    entryLocalExtDefaultReExport: {
      files: { 'index.ts': 'import X from "lib";\nexport { X };\n' },
      ambient: 'declare module "lib" { export default class X { x: 1 } }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    entryLocalExtNsReExport: {
      files: { 'index.ts': 'import * as X from "lib";\nexport { X };\n' },
      ambient: 'declare module "lib" { export const x: 1; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x; void x;',
    },
    starRelayLocalExtNsReExport: {
      files: { 'relay.ts': 'import * as X from "lib";\nexport { X };\n', 'index.ts': 'export * from "./relay";\n' },
      ambient: 'declare module "lib" { export const x: 1; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = X.x; void x;',
    },
    typeStarRelayLocalExtNamedUnderOtherStar: {
      files: { 'relay.ts': 'import { X } from "lib";\nexport { X };\n', 'index.ts': 'export * from "other";\nexport type * from "./relay";\n' },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "other" { export const y: 2; }\n',
      consumer: 'import { y, type X } from "./bundle"; declare const x: X; const one: 1 = x.x; const two: 2 = y; void [one, two];',
    },
    namedRelayInternalNsLocalReExport: {
      files: { 'a.ts': 'export const z = 1;\n', 'b.ts': 'import * as n from "./a";\nexport { n as z };\n', 'index.ts': 'export { z } from "./b";\n' },
      consumer: 'import { z } from "./bundle"; const v: 1 = z.z; void v;',
    },
    namedFromExternalStarBarrel: {
      files: { 'a.ts': 'export * from "lib";\n', 'index.ts': 'export { v } from "./a";\n' },
      ambient: 'declare module "lib" { export const v: 1; }\n',
      consumer: 'import { v } from "./bundle"; const x: 1 = v; void x;',
    },
    namedFromExternalTypeStarAndValueStarBarrel: {
      files: { 'a.ts': 'export type * from "lib";\nexport * from "lib";\n', 'index.ts': 'export { v } from "./a";\n' },
      ambient: 'declare module "lib" { export const v: 1; }\n',
      consumer: 'import { v } from "./bundle"; const x: 1 = v; void x;',
    },
    namedFromExternalTypeStarOnlyBarrelStaysType: {
      files: { 'a.ts': 'export type * from "lib";\n', 'index.ts': 'export { v } from "./a";\n' },
      ambient: 'declare module "lib" { export class v { n: 1 } }\n',
      consumer: 'import { v } from "./bundle"; declare const inst: v; const one: 1 = inst.n; void one;\n// @ts-expect-error\nnew v();',
    },
    entryNsShadowsStarConst: {
      files: { 'a.ts': 'export const a = 1;\n', 'c.ts': 'export const x = 2;\n', 'index.ts': 'export * as x from "./a";\nexport * from "./c";\n' },
      consumer: 'import { x } from "./bundle"; const v: 1 = x.a; void v;',
    },
    mergedClassAndInterfaceInSynthesizedNs: {
      files: { 'a.d.ts': 'export declare class X {}\nexport interface X { marker: 2 }\n', 'index.ts': 'export * as ns from "./a";\n' },
      consumer: 'import { ns } from "./bundle"; const x: 2 = new ns.X().marker; void x;',
    },
    extStarPlusLocalInNsShadowsSiblingStar: {
      files: {
        'leaf.ts': 'export * from "lib";\nexport const local = 1;\n',
        'sibling.ts': 'export const X = 2;\n',
        'relay.ts': 'export * as X from "./leaf";\nexport * from "./sibling";\n',
        'index.ts': 'export { X } from "./relay";\n',
      },
      ambient: 'declare module "lib" { export const external: 3; }\n',
      consumer: 'import { X } from "./bundle"; const one: 1 = X.local; const three: 3 = X.external; void [one, three];',
    },
    typeStarOnlyBarrelInstantiatesValueNs: {
      files: { 'a.ts': 'export type * from "lib";\n', 'index.ts': 'export * as X from "./a";\n' },
      ambient: 'declare module "lib" { export const x: 1; const d: 2; export default d; }\n',
      consumer: 'import { X } from "./bundle"; void X;',
    },
    swappedDefaultUnderTypeStarAndValueStar: {
      files: {
        'a.ts': 'export { default as X } from "lib";\n',
        'b.ts': 'import Foo from "lib";\nexport { Foo as X };\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export { X } from "./relay";\n',
      },
      ambient: 'declare module "lib" { export default class C { foo: 1 } }\n',
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().foo; void one;',
    },
    explicitTypeDefaultStaysTypeThroughEntryStar: {
      files: {
        'c.ts': 'export default class C { foo: 1 = 1 }\n',
        'a.ts': 'export type { default as X } from "./c";\n',
        'b.ts': 'export { default as X } from "./c";\n',
        'relay.ts': 'export * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export * from "./relay";\n',
      },
      consumer: 'import { X } from "./bundle"; type Check = X;\n// @ts-expect-error\nnew X();',
    },
    swappedExternalAliasesEntryNamed: {
      files: {
        'a.ts': 'export { default as X } from "lib";\n',
        'b.ts': 'export { C as X } from "lib";\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export { X } from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class C { x: 1 }\nexport { C as default }; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    sameInternalNsViaTypeStarAndValueStarInNs: {
      files: {
        'leaf.ts': 'export const u = 2;\n',
        'n.ts': 'export * as L from "./leaf";\n',
        'a.ts': 'export { L as X } from "./n";\n',
        'b.ts': 'export * as X from "./leaf";\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export * as ns from "./relay";\n',
      },
      consumer: 'import { ns } from "./bundle"; const u: 2 = ns.X.u; void u;',
    },
    extAcrossSpecifiersNamed: {
      files: {
        'a.ts': 'export { X } from "lib";\n',
        'b.ts': 'export { X } from "facade";\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export { X } from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    extAcrossSpecifiersStar: {
      files: {
        'a.ts': 'export { X } from "lib";\n',
        'b.ts': 'export { X } from "facade";\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export * from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    extAcrossSpecifiersInNs: {
      files: {
        'a.ts': 'export { X } from "lib";\n',
        'b.ts': 'export { X } from "facade";\n',
        'relay.ts': 'export type * from "./a";\nexport * from "./b";\n',
        'index.ts': 'export * as ns from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { ns } from "./bundle"; const x: 1 = new ns.X().x; void x;',
    },
    relayTypeStarThenExtStarNamedAtEntry: {
      files: {
        'a.ts': 'import { X } from "lib";\nexport { X };\n',
        'relay.ts': 'export type * from "./a";\nexport * from "facade";\n',
        'index.ts': 'export { X } from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    typeStarLocalThenExplicitTypeWithExtStar: {
      files: {
        'a.ts': 'import { X } from "lib";\nexport { X };\n',
        'b.ts': 'export * from "facade";\nexport type { X } from "lib";\n',
        'index.ts': 'export type * from "./a";\nexport * from "./b";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; const x: 1 = new X().x; void x;',
    },
    typeOnlyFacadeStarWithLocalImportType: {
      files: {
        'a.ts': 'export { X } from "lib";\n',
        'relay.ts': 'import type { X } from "lib";\nexport { X };\nexport * from "./a";\n',
        'index.ts': 'export * from "facade";\nexport * from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 } }\ndeclare module "facade" { export type { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; type Check = X;\n// @ts-expect-error\nnew X();',
    },
    extValueStarBeforeLocalDefaultImportTypeWithTypeStar: {
      files: {
        'b.ts': 'export { X } from "lib";\n',
        'a.ts': 'import type X from "lib";\nexport { X };\nexport type * from "./b";\n',
        'index.ts': 'export * from "facade";\nexport * from "./a";\n',
      },
      ambient: 'declare module "lib" { export class X { v: 1 }\nexport default X; }\ndeclare module "facade" { export { X } from "lib"; }\n',
      consumer: 'import { X } from "./bundle"; const one: 1 = new X().v; void one;',
    },
    explicitNamedTypeRelayShadowsStarUnderOtherExtStar: {
      files: {
        'a.ts': 'export { Y as X } from "lib";\n',
        'typed.ts': 'export type { X } from "lib";\n',
        'relay.ts': 'export type { X } from "./typed";\nexport * from "./a";\n',
        'index.ts': 'export * from "other";\nexport * from "./relay";\n',
      },
      ambient: 'declare module "lib" { export class X { x: 1 }\nexport type { X as Y }; }\ndeclare module "other" { export const q: 3; }\n',
      consumer: 'import { X } from "./bundle"; declare const v: X; const one: 1 = v.x; void one;\n// @ts-expect-error\nnew X();',
    },
    valueNsUnderTypeStarThenTypeNsUnderValueStar: {
      files: {
        'mod.ts': 'export const value = 1;\n',
        'a.ts': 'import * as Y from "./mod";\nexport { Y as X };\n',
        'b.ts': 'import type * as Y from "./mod";\nexport { Y as X };\n',
        'index.ts': 'export type * from "./a";\nexport * from "./b";\n',
      },
      consumer: 'import { X } from "./bundle"; const v: 1 = X.value; void v;',
    },
  };

  for (const [name, { files, consumer, ambient }] of Object.entries(cases)) {
    const vfiles = Object.fromEntries(Object.entries(files).map(([f, s]) => [`/v/${f}`, s]));
    for (const [api, fn] of dtsApis) {
      const result = await fn({ entry: '/v/index.ts', files: vfiles });
      assert.deepEqual(result.diagnostics, [], `${api} ${name}`);
      const diags = typecheckSingleDts(result.code, {
        'use.ts': consumer,
        ...(ambient ? { 'ext-lib.d.ts': ambient } : {}),
      });
      assert.deepEqual(
        diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} ${name}\n${result.code}`,
      );
    }
  }
});

test('PICT dts-symbol-graph matrix (32 combinations) typechecks cleanly across both APIs', () => {
  const tsvPath = fileURLToPath(new URL('../verification/pict/dts-symbol-graph.tsv', import.meta.url));
  const lines = readFileSync(tsvPath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  const rows = lines.slice(1).map(l => {
    const vals = l.split('\t');
    return Object.fromEntries(headers.map((h, i) => [h, vals[i]]));
  });
  assert.equal(rows.length, 32);

  const pulsecBundle = require('../dist/dts.cjs').bundleDeclarationsSync;
  const pkgBundle = require('../packages/dts/dist/index.cjs').bundleDeclarationsSync;
  const ambient = [
    'declare module "lib" { export class X { x: 1; marker: 2 } export default X; export const k: 1; }',
    'declare module "unrelated" { export const u: 7; }',
    'declare module "facade" { export interface FacadeOnly { f: 9 } export type { X } from "lib"; }',
  ].join('\n') + '\n';

  rows.forEach((row, idx) => {
    const files = {};
    let isNsValue = false;
    if (row.sourceKind === 'local_decl_merged') {
      files['src.d.ts'] = 'export declare class X { x: 1 }\nexport interface X { marker: 2 }\n';
    } else if (row.sourceKind === 'ext_named_import_reexp') {
      files['src.ts'] = 'import { X } from "lib";\nexport { X };\n';
    } else if (row.sourceKind === 'ext_default_import_reexp') {
      files['src.ts'] = 'import X from "lib";\nexport { X };\n';
    } else if (row.sourceKind === 'ext_ns_import_reexp') {
      files['src.ts'] = 'import * as X from "lib";\nexport { X };\n';
      isNsValue = true;
    } else if (row.sourceKind === 'int_ns_import_reexp') {
      files['leaf.ts'] = 'export const k = 1;\n';
      files['src.ts'] = 'import * as n from "./leaf";\nexport { n as X };\n';
      isNsValue = true;
    } else if (row.sourceKind === 'ext_star_barrel') {
      files['src.ts'] = 'export * from "lib";\nexport const local = 1;\n';
    }

    let expectsTypeOnlyX = false;
    let expectsWrappedNsX = false;
    if (row.relayPattern === 'direct') {
      files['relay.ts'] = 'export * from "./src";\n';
    } else if (row.relayPattern === 'type_star_then_val_star') {
      files['r1.ts'] = 'export type * from "./src";\n';
      files['r2.ts'] = 'export * from "./src";\n';
      files['relay.ts'] = 'export * from "./r1";\nexport * from "./r2";\n';
      if (row.sourceKind === 'ext_star_barrel') expectsTypeOnlyX = true;
    } else if (row.relayPattern === 'val_star_then_type_star') {
      files['r1.ts'] = 'export * from "./src";\n';
      files['r2.ts'] = 'export type * from "./src";\n';
      files['relay.ts'] = 'export * from "./r1";\nexport * from "./r2";\n';
    } else if (row.relayPattern === 'explicit_type_shadows_star') {
      files['typed.ts'] = 'export type { X } from "./src";\n';
      files['relay.ts'] = 'export type { X } from "./typed";\nexport * from "./src";\n';
      expectsTypeOnlyX = true;
    } else if (row.relayPattern === 'explicit_ns_shadows_star') {
      files['sibling.ts'] = 'export const X = 999;\n';
      files['relay.ts'] = 'export * as X from "./src";\nexport * from "./sibling";\n';
      expectsWrappedNsX = true;
    }

    const extPrefix = row.otherExtStar === 'unrelated_ext_star'
      ? 'export * from "unrelated";\n'
      : row.otherExtStar === 'type_only_facade_star'
        ? 'export * from "facade";\n'
        : '';

    if (row.entryForm === 'named_reexport') {
      files['index.ts'] = `${extPrefix}export { X } from "./relay";\n`;
    } else if (row.entryForm === 'star_reexport') {
      files['index.ts'] = `${extPrefix}export * from "./relay";\n`;
    } else if (row.entryForm === 'ns_reexport') {
      files['index.ts'] = `${extPrefix}export * as Outer from "./relay";\n`;
    }

    let consumer;
    if (row.entryForm === 'ns_reexport') {
      if (expectsWrappedNsX) {
        consumer = isNsValue
          ? 'import { Outer } from "./bundle"; const one: 1 = Outer.X.X.k; void one;'
          : 'import { Outer } from "./bundle"; const inst = new Outer.X.X(); const one: 1 = inst.x; void one;';
      } else if (expectsTypeOnlyX) {
        consumer = isNsValue
          ? 'import { Outer } from "./bundle"; type T = typeof Outer.X; const one: T["k"] = 1; void one;\n// @ts-expect-error\nvoid Outer.X.k;'
          : 'import { Outer } from "./bundle"; declare const inst: Outer.X; const one: 1 = inst.x; void one;\n// @ts-expect-error\nnew Outer.X();';
      } else {
        consumer = isNsValue
          ? 'import { Outer } from "./bundle"; const one: 1 = Outer.X.k; void one;'
          : 'import { Outer } from "./bundle"; const inst = new Outer.X(); const one: 1 = inst.x; void one;';
      }
    } else if (expectsWrappedNsX) {
      consumer = isNsValue
        ? 'import { X } from "./bundle"; const one: 1 = X.X.k; void one;'
        : 'import { X } from "./bundle"; const inst = new X.X(); const one: 1 = inst.x; void one;';
    } else if (expectsTypeOnlyX) {
      consumer = isNsValue
        ? 'import { X } from "./bundle"; type T = typeof X; const one: T["k"] = 1; void one;\n// @ts-expect-error\nvoid X.k;'
        : 'import { X } from "./bundle"; declare const inst: X; const one: 1 = inst.x; void one;\n// @ts-expect-error\nnew X();';
    } else {
      consumer = isNsValue
        ? 'import { X } from "./bundle"; const one: 1 = X.k; void one;'
        : 'import { X } from "./bundle"; const inst = new X(); const one: 1 = inst.x; void one;';
    }

    const vfiles = Object.fromEntries(Object.entries(files).map(([f, s]) => [`/v/${f}`, s]));
    const fn = row.api === 'pulsec_dts' ? pulsecBundle : pkgBundle;
    const res = fn({ entry: '/v/index.ts', files: vfiles });
    assert.deepEqual(res.diagnostics, [], `PICT row #${idx + 1}`);
    const diags = typecheckSingleDts(res.code, { 'use.ts': consumer, 'ext-lib.d.ts': ambient });
    assert.deepEqual(
      diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `PICT row #${idx + 1} (${JSON.stringify(row)})\n${res.code}`,
    );
  });
});

test('Round 1 review fixes: import attributes (resolution-mode), synthesized namespaces (type-only value + external star types), and standalone @pulsec/dts compatibility', () => {
  // 1. Re-export and import with `with { "resolution-mode": "require" }` (both `.d.ts` and `.ts` entries across both APIs)
  for (const [api, bundle] of dtsBundlers) {
    for (const [name, entry, files, consumer, ambient] of [
      [
        'internalReExportWithResolutionMode',
        '/v/index.d.ts',
        {
          '/v/dep.d.ts': 'export interface X { ok: 1 }\n',
          '/v/index.d.ts': 'export type { X } from "./dep.js" with { "resolution-mode": "require" };\n',
        },
        'import type { X } from "./bundle"; const x: X = { ok: 1 }; void x;',
        null,
      ],
      [
        'typeOnlyBarrelAsNamespaceUsedAsValueAndType',
        '/v/index.d.ts',
        {
          '/v/dep.d.ts': 'export type X = string;\nexport interface Box<T = number> { v: T }\n',
          '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
        },
        'import { ns } from "./bundle"; const value = ns; const s: ns.X = "hi"; const b: ns.Box<string> = { v: s }; void value; void b;',
        null,
      ],
      [
        'resolvableExtStarBarrelAsNamespaceExposesTypesAndValues',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
          '/v/node_modules/ext/index.d.ts': 'export interface Ext { id: number }\nexport type Generic<T> = { item: T };\nexport declare const val: 42;\n',
          '/v/dep.d.ts': 'export * from "ext";\n',
          '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
        },
        'import { ns } from "./bundle"; const e: ns.Ext = { id: 1 }; const g: ns.Generic<string> = { item: "ok" }; const n: 42 = ns.val; const v = ns; void e; void g; void n; void v;',
        'declare module "ext" { export interface Ext { id: number } export type Generic<T> = { item: T }; export const val: 42; }\n',
      ],
      [
        'typeOnlyExternalGenericAndNestedTypeNamespaceInExportStarAs',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
          '/v/node_modules/ext/index.d.ts': 'export interface Box<T> { item: T }\n',
          '/v/child.d.ts': 'export interface Foo { ok: 1 }\n',
          '/v/dep.d.ts': 'export type { Box } from "ext";\nexport type * as inner from "./child.js";\n',
          '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
        },
        'import { ns } from "./bundle"; const v = ns; const b: ns.Box<string> = { item: "hi" }; const f: ns.inner.Foo = { ok: 1 }; void v; void b; void f;',
        'declare module "ext" { export interface Box<T> { item: T } }\n',
      ],
      [
        'extStarWithValueReexportsNamespaceHiddenConstraintsAndObjectDefaultGenerics',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
          '/v/node_modules/ext/impl.d.ts': 'export declare function foo(): number;\nexport interface Bar<T = {}> { val: T }\n',
          '/v/node_modules/ext/index.d.ts': [
            'import { foo as localFoo } from "./impl.js";',
            'export { localFoo };',
            'export { foo, Bar } from "./impl.js";',
            'export declare namespace NS { export type T = 1; export const v: T; }',
            'interface Hidden { h: 1 }',
            'export type W<H extends Hidden = Hidden> = { h: H };',
            'export interface Props<T extends object = {}, U = T> { p: T; u: U }',
          ].join('\n') + '\n',
          '/v/internal-box.d.ts': 'export interface InternalBox<T extends object = {}, U = T> { a: T; b: U }\n',
          '/v/dep.d.ts': 'export * from "ext";\nexport * from "./internal-box.js";\n',
          '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
        },
        'import { ns } from "./bundle"; const n: number = ns.foo(); const n2: number = ns.localFoo(); const nv: ns.NS.T = ns.NS.v; const w1: ns.W = { h: { h: 1 } }; const w2: ns.W<{ h: 1; x: 2 }> = { h: { h: 1, x: 2 } }; const b: ns.Bar<{ k: string }> = { val: { k: "a" } }; const p: ns.Props = { p: {}, u: {} }; const ib: ns.InternalBox = { a: {}, b: {} }; void n; void n2; void nv; void w1; void w2; void b; void p; void ib;',
        'declare module "ext" { export function foo(): number; export function localFoo(): number; export interface Bar<T = {}> { val: T } export namespace NS { export type T = 1; export const v: T; } interface Hidden { h: 1 } export type W<H extends Hidden = Hidden> = { h: H }; export interface Props<T extends object = {}, U = T> { p: T; u: U } }\n',
      ],
      [
        'round3ExplicitConstrainedGenericsWithoutConstraintImportAndExternalNsTypeMembers',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
          '/v/node_modules/ext/index.d.ts': [
            'interface Hidden { h: 1 }',
            'export interface Item { id: string }',
            'export type WReq<H extends Hidden> = { h: H };',
            'export type Box<T extends Item = Item> = { item: T };',
            'export declare namespace Sub { export type Flag = true; }',
          ].join('\n') + '\n',
          '/v/dep1.d.ts': 'export type { WReq, Box } from "ext";\nexport type * as inner from "ext";\n',
          '/v/dep2.d.ts': 'export type { Box } from "ext";\nexport type * as inner from "ext";\nexport * from "other-ext";\n',
          '/v/node_modules/other-ext/package.json': '{"name":"other-ext","types":"./index.d.ts"}\n',
          '/v/node_modules/other-ext/index.d.ts': 'export declare const otherVal: 7;\n',
          '/v/index.d.ts': 'export * as ns1 from "./dep1.js";\nexport * as ns2 from "./dep2.js";\n',
        },
        'import { ns1, ns2 } from "./bundle"; const v1 = ns1; const w: ns1.WReq<{ h: 1 }> = { h: { h: 1 } }; const b1: ns1.Box = { item: { id: "a" } }; const f1: ns1.inner.Sub.Flag = true; const b2: ns2.Box = { item: { id: "b" } }; const f2: ns2.inner.Sub.Flag = true; const ov: 7 = ns2.otherVal; void v1; void w; void b1; void f1; void b2; void f2; void ov;',
        'declare module "ext" { interface Hidden { h: 1 } export interface Item { id: string } export type WReq<H extends Hidden> = { h: H }; export type Box<T extends Item = Item> = { item: T }; export namespace Sub { export type Flag = true; } }\ndeclare module "other-ext" { export const otherVal: 7; }\n',
      ],
      [
        'round4CyclicExternalNamespacesNestedPrivateConstraintsAndPrivateBrandedClassConstraint',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
          '/v/node_modules/ext/index.d.ts': [
            'interface HiddenIface { h: 1 }',
            'declare class BrandedClass { private brand; id: string; }',
            'export interface PubConstraint { p: 2 }',
            'export type BrandBox<T extends BrandedClass = BrandedClass> = { item: T };',
            'export declare function makeBranded(): BrandedClass;',
            'export declare function makeBrandBox(): BrandBox;',
            'export declare function takeBrandBox(b: BrandBox): void;',
            'export declare namespace Sub {',
            '  export type InnerBox<T extends HiddenIface = HiddenIface> = { v: T };',
            '  export namespace Deeper {',
            '    export type PubBox<T extends PubConstraint = PubConstraint> = { c: T };',
            '  }',
            '}',
            'export * as next from "./loop.js";',
          ].join('\n') + '\n',
          '/v/node_modules/ext/loop.d.ts': [
            'export interface LoopType { ok: true }',
            'export * as back from "./index.js";',
          ].join('\n') + '\n',
          '/v/dep.d.ts': 'export * from "ext";\n',
          '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
        },
        [
          'import { ns } from "./bundle";',
          'const bb: ns.BrandBox = ns.makeBrandBox();',
          'ns.takeBrandBox(bb);',
          'const inst = ns.makeBranded();',
          'const bb2: ns.BrandBox<typeof inst> = { item: inst };',
          'ns.takeBrandBox(bb2);',
          'const sb: ns.Sub.InnerBox = { v: { h: 1 } };',
          'const db: ns.Sub.Deeper.PubBox = { c: { p: 2 } };',
          'const lt: ns.next.LoopType = { ok: true };',
          'const bc: ns.next.back.PubConstraint = { p: 2 };',
          'void sb; void db; void lt; void bc;',
        ].join('\n'),
        [
          'declare module "ext/loop" {',
          '  export interface LoopType { ok: true }',
          '  export * as back from "ext";',
          '}',
          'declare module "ext" {',
          '  interface HiddenIface { h: 1 }',
          '  class BrandedClass { private brand; id: string; }',
          '  export interface PubConstraint { p: 2 }',
          '  export type BrandBox<T extends BrandedClass = BrandedClass> = { item: T };',
          '  export function makeBranded(): BrandedClass;',
          '  export function makeBrandBox(): BrandBox;',
          '  export function takeBrandBox(b: BrandBox): void;',
          '  export namespace Sub {',
          '    export type InnerBox<T extends HiddenIface = HiddenIface> = { v: T };',
          '    export namespace Deeper {',
          '      export type PubBox<T extends PubConstraint = PubConstraint> = { c: T };',
          '    }',
          '  }',
          '  export * as next from "ext/loop";',
          '}',
        ].join('\n') + '\n',
      ],
      [
        'round5PrivateBrandedClassInterfaceAndMultiParamAndSubpathExports',
        '/v/index.d.ts',
        {
          '/v/node_modules/ext/package.json': '{"name":"ext","type":"module","exports":{".":{"types":"./index.d.ts"},"./sub":{"types":"./types/sub.d.ts"},"./wild/*":{"types":"./types/*.d.ts"}}}\n',
          '/v/node_modules/ext/index.d.ts': [
            'declare class Hidden { private brand; id: string; }',
            'export interface Box<T extends Hidden = Hidden> { item: T; }',
            'export type Pair<T extends Hidden = Hidden, U = string> = { a: T; b: U };',
            'export type Single<T extends Hidden = Hidden> = { x: T };',
            'export declare function make(): Box;',
            'export declare function take(x: Box): void;',
            'export declare function makePair(): Pair;',
            'export declare function takePair(x: Pair): void;',
          ].join('\n') + '\n',
          '/v/node_modules/ext/types/sub.d.ts': 'export interface SubBox { id: string; }\n',
          '/v/node_modules/ext/types/extra.d.ts': 'export interface WildBox { ok: true; }\n',
          '/v/barrel.d.ts': 'export * from "ext";\nexport * from "ext/sub";\nexport * from "ext/wild/extra";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
        [
          'import { ns } from "./bundle";',
          'const b: ns.Box = ns.make();',
          'ns.take(b);',
          'const p: ns.Pair = ns.makePair();',
          'ns.takePair(p);',
          'const sb: ns.SubBox = { id: "ok" };',
          'const wb: ns.WildBox = { ok: true };',
          'void sb; void wb;',
        ].join('\n'),
        [
          'declare module "ext" {',
          '  class Hidden { private brand; id: string; }',
          '  export interface Box<T extends Hidden = Hidden> { item: T; }',
          '  export type Pair<T extends Hidden = Hidden, U = string> = { a: T; b: U };',
          '  export type Single<T extends Hidden = Hidden> = { x: T };',
          '  export function make(): Box;',
          '  export function take(x: Box): void;',
          '  export function makePair(): Pair;',
          '  export function takePair(x: Pair): void;',
          '}',
          'declare module "ext/sub" { export interface SubBox { id: string; } }',
          'declare module "ext/wild/extra" { export interface WildBox { ok: true; } }',
        ].join('\n') + '\n',
      ],
    ]) {
      const result = bundle({ entry, files });
      assert.deepEqual(result.diagnostics, [], `${api} ${name}`);
      const diags = typecheckSingleDts(result.code, {
        'use.ts': consumer,
        ...(ambient ? { 'ambient-ext.d.ts': ambient } : {}),
      });
      assert.deepEqual(
        diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} ${name}\n${result.code}`,
      );
    }

    // Package boundary check: relative `export *` or `"types"` escaping `node_modules/ext` must not leak sibling package types
    const boundaryOut = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': 'export interface OwnType { ok: 1 }\nexport * from "../ext-other/index.js";\n',
        '/v/node_modules/ext-other/index.d.ts': 'export interface LeakedSiblingType { bad: 1 }\n',
        '/v/dep.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
      },
    });
    assert.deepEqual(boundaryOut.diagnostics, []);
    assert.match(boundaryOut.code, /OwnType/);
    assert.doesNotMatch(boundaryOut.code, /LeakedSiblingType/);

    // Round 5 #8 negative check: nominal private-brand class constraint must still reject plain structural objects (`TS2344`)
    const r5Neg = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': 'declare class Hidden { private brand; id: string; }\nexport type Single<T extends Hidden = Hidden> = { x: T };\n',
        '/v/barrel.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
      },
    });
    assert.deepEqual(r5Neg.diagnostics, [], `${api} r5Neg`);
    const negDiags = typecheckSingleDts(r5Neg.code, {
      'use.ts': 'import { ns } from "./bundle"; type Bad = ns.Single<{ id: string }>;\n',
      'ambient-ext.d.ts': 'declare module "ext" { class Hidden { private brand; id: string; } export type Single<T extends Hidden = Hidden> = { x: T }; }\n',
    });
    assert.ok(negDiags.some(d => d.code === 2344), `${api} r5Neg must reject with TS2344, got: ${negDiags.map(d => d.code).join(',')}\n${r5Neg.code}`);

    // R1 review #8: Phantom<T = Hidden> = string must not be chosen for `infer` (would infer `unknown` and break Box<T extends Hidden = Hidden>)
    const r5Phantom = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': 'declare class Hidden { private brand; id: string; }\nexport type Phantom<T = Hidden> = string;\nexport interface Box<T extends Hidden = Hidden> { value: T }\n',
        '/v/barrel.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
      },
    });
    assert.deepEqual(r5Phantom.diagnostics, [], `${api} r5Phantom`);
    const phantomDiags = typecheckSingleDts(r5Phantom.code, {
      'use.ts': 'import { ns } from "./bundle"; declare const b: ns.Box; const s: string = b.value.id; export { s };\n',
      'ambient-ext.d.ts': 'declare module "ext" { class Hidden { private brand; id: string; } export type Phantom<T = Hidden> = string; export interface Box<T extends Hidden = Hidden> { value: T } }\n',
    });
    assert.deepEqual(
      phantomDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} r5Phantom\n${r5Phantom.code}`,
    );

    // R1 review #9: subpath exports wildcard longest-suffix tie-break and explicit `null` blocking
    const r5SubEdge = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': JSON.stringify({
          name: 'ext',
          exports: {
            './wild/*': { types: './types/generic.d.ts' },
            './wild/*.js': { types: './types/specific.d.ts' },
            './blocked': null,
          },
        }) + '\n',
        '/v/node_modules/ext/types/generic.d.ts': 'export interface FromGeneric { g: 1 }\n',
        '/v/node_modules/ext/types/specific.d.ts': 'export interface FromSpecific { s: 1 }\n',
        '/v/node_modules/ext/blocked.d.ts': 'export interface ShouldNotLeak { bad: 1 }\n',
        '/v/dep1.d.ts': 'export * from "ext/wild/foo.js";\n',
        '/v/dep2.d.ts': 'export * from "ext/blocked";\n',
        '/v/index.d.ts': 'export * as w from "./dep1.js";\nexport * as b from "./dep2.js";\n',
      },
    });
    assert.deepEqual(r5SubEdge.diagnostics, [], `${api} r5SubEdge`);
    assert.match(r5SubEdge.code, /FromSpecific/);
    assert.doesNotMatch(r5SubEdge.code, /FromGeneric/);
    assert.doesNotMatch(r5SubEdge.code, /ShouldNotLeak/);

    // R2 review #3: conditional type default `type Probe<T = Hidden> = T extends { id: string } ? "yes" : "no"` must not collapse to `never`
    const r5Cond = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': 'declare class Hidden { private brand; id: string; }\nexport type Probe<T = Hidden> = T extends { id: string } ? "yes" : "no";\n',
        '/v/barrel.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
      },
    });
    assert.deepEqual(r5Cond.diagnostics, [], `${api} r5Cond`);
    const condDiags = typecheckSingleDts(r5Cond.code, {
      'use.ts': 'import { ns } from "./bundle"; const ok: ns.Probe = "yes"; export { ok };\n',
      'ambient-ext.d.ts': 'declare module "ext" { class Hidden { private brand; id: string; } export type Probe<T = Hidden> = T extends { id: string } ? "yes" : "no"; }\n',
    });
    assert.deepEqual(
      condDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} r5Cond\n${r5Cond.code}`,
    );

    // R2 review #4: .mjs target prefers .d.mts over .d.ts, and .cjs target prefers .d.cts over .d.ts
    const r5ExtPri = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': JSON.stringify({
          name: 'ext',
          exports: {
            './m': './types/m.mjs',
            './c': './types/c.cjs',
          },
        }) + '\n',
        '/v/node_modules/ext/types/m.d.ts': 'export interface WrongM { bad: 1 }\n',
        '/v/node_modules/ext/types/m.d.mts': 'export interface RightM { ok: 1 }\n',
        '/v/node_modules/ext/types/c.d.ts': 'export interface WrongC { bad: 1 }\n',
        '/v/node_modules/ext/types/c.d.cts': 'export interface RightC { ok: 1 }\n',
        '/v/dm.d.ts': 'export * from "ext/m";\n',
        '/v/dc.d.ts': 'export * from "ext/c";\n',
        '/v/index.d.ts': 'export * as m from "./dm.js";\nexport * as c from "./dc.js";\n',
      },
    });
    assert.deepEqual(r5ExtPri.diagnostics, [], `${api} r5ExtPri`);
    assert.match(r5ExtPri.code, /RightM/);
    assert.doesNotMatch(r5ExtPri.code, /WrongM/);
    assert.match(r5ExtPri.code, /RightC/);
    assert.doesNotMatch(r5ExtPri.code, /WrongC/);

    // R3 review #4 + Should Fix: resolution-mode: "require" selects require condition, and wildcard `$&` is preserved verbatim
    const r5ReqMode = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': JSON.stringify({
          name: 'ext',
          exports: {
            './dual': {
              import: { types: './types/esm.d.ts' },
              require: { types: './types/cjs.d.ts' },
            },
            './wild/*': { types: './types/*.d.ts' },
          },
        }) + '\n',
        '/v/node_modules/ext/types/esm.d.ts': 'export interface OnlyEsm { e: 1 }\n',
        '/v/node_modules/ext/types/cjs.d.ts': 'export interface OnlyCjs { c: 1 }\n',
        '/v/node_modules/ext/types/$&.d.ts': 'export interface DollarAmp { d: 1 }\n',
        '/v/dreq.d.ts': 'export * from "ext/dual" with { "resolution-mode": "require" };\n',
        '/v/dwild.d.ts': 'export * from "ext/wild/$&";\n',
        '/v/index.d.ts': 'export * as rq from "./dreq.js";\nexport * as dw from "./dwild.js";\n',
      },
    });
    assert.deepEqual(r5ReqMode.diagnostics, [], `${api} r5ReqMode`);
    assert.match(r5ReqMode.code, /OnlyCjs/);
    assert.doesNotMatch(r5ReqMode.code, /OnlyEsm/);
    assert.match(r5ReqMode.code, /DollarAmp/);

    // R4 review #3 + Terra #1/#2: manifest key order (`default` before `require`), unexported subpath blocking, conditional `null`, and `A extends never`
    const r5ManifestOrder = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': JSON.stringify({
          name: 'ext',
          exports: {
            './ord': {
              default: './types/def.d.ts',
              require: './types/req.d.ts',
            },
            './condnull': {
              require: null,
              default: './types/def.d.ts',
            },
          },
        }) + '\n',
        '/v/node_modules/ext/types/def.d.ts': 'export interface FromDef { d: 1 }\n',
        '/v/node_modules/ext/types/req.d.ts': 'export interface FromReq { r: 1 }\n',
        '/v/node_modules/ext/private.d.ts': 'export interface LeakedPrivate { p: 1 }\n',
        '/v/dord.d.ts': 'export * from "ext/ord" with { "resolution-mode": "require" };\n',
        '/v/dpriv.d.ts': 'export * from "ext/private";\n',
        '/v/dnull.d.ts': 'export * from "ext/condnull" with { "resolution-mode": "require" };\n',
        '/v/index.d.ts': 'export * as o from "./dord.js";\nexport * as p from "./dpriv.js";\nexport * as n from "./dnull.js";\n',
      },
    });
    assert.deepEqual(r5ManifestOrder.diagnostics, [], `${api} r5ManifestOrder`);
    assert.match(r5ManifestOrder.code, /FromDef/);
    assert.doesNotMatch(r5ManifestOrder.code, /FromReq/);
    assert.doesNotMatch(r5ManifestOrder.code, /LeakedPrivate/);

    // R4 review #4: `Carrier<A extends never, T = Hidden>` must not emit `Carrier<any>` (TS2344)
    const r5Never = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': 'declare class Hidden { private brand; id: string; }\nexport type Carrier<A extends never, T = Hidden> = { item: T };\nexport interface Box<T extends Hidden = Hidden> { value: T }\n',
        '/v/barrel.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
      },
    });
    assert.deepEqual(r5Never.diagnostics, [], `${api} r5Never`);
    const neverDiags = typecheckSingleDts(r5Never.code, {
      'use.ts': 'import { ns } from "./bundle"; declare const b: ns.Box; const s: string = b.value.id; export { s };\n',
      'ambient-ext.d.ts': 'declare module "ext" { class Hidden { private brand; id: string; } export type Carrier<A extends never, T = Hidden> = { item: T }; export interface Box<T extends Hidden = Hidden> { value: T } }\n',
    });
    assert.deepEqual(
      neverDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} r5Never\n${r5Never.code}`,
    );

    // R3 review #5 + Terra #2: intersection Carrier<A, T = Hidden>, keyof KeyBox<T = Hidden>, and generic HiddenG<T = string>
    const r5InferEdge = bundle({
      entry: '/v/index.d.ts',
      files: {
        '/v/node_modules/ext/package.json': '{"name":"ext","types":"./index.d.ts"}\n',
        '/v/node_modules/ext/index.d.ts': [
          'declare class Hidden { private brand; id: string; }',
          'export type Carrier<A, T = Hidden> = A & { item: T };',
          'export type KeyBox<T = Hidden> = { key: keyof T };',
          'export interface Box<T extends Hidden = Hidden> { value: T }',
          'declare class HiddenG<T = string> { private brand; x: T; }',
          'export interface WrapG<T extends HiddenG<number> = HiddenG<number>> { g: T }',
        ].join('\n') + '\n',
        '/v/barrel.d.ts': 'export * from "ext";\n',
        '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
      },
    });
    assert.deepEqual(r5InferEdge.diagnostics, [], `${api} r5InferEdge`);
    const inferEdgeDiags = typecheckSingleDts(r5InferEdge.code, {
      'use.ts': 'import { ns } from "./bundle"; declare const b: ns.Box; declare const w: ns.WrapG; const s: string = b.value.id; const n: number = w.g.x; export { s, n };\n',
      'ambient-ext.d.ts': 'declare module "ext" { class Hidden { private brand; id: string; } export type Carrier<A, T = Hidden> = A & { item: T }; export type KeyBox<T = Hidden> = { key: keyof T }; export interface Box<T extends Hidden = Hidden> { value: T } class HiddenG<T = string> { private brand; x: T; } export interface WrapG<T extends HiddenG<number> = HiddenG<number>> { g: T } }\n',
    });
    assert.deepEqual(
      inferEdgeDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} r5InferEdge\n${r5InferEdge.code}`,
    );

    // Follow-up #2: ESM project (`"type": "module"`) selects `import` even when `require` appears first; `.d.cts` barrel selects `require` even when `import` appears first
    {
      const f2Esm = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/package.json': '{"name":"app","type":"module"}\n',
          '/v/node_modules/dual-rev/package.json': JSON.stringify({
            name: 'dual-rev',
            exports: {
              require: { types: './types/cjs.d.ts' },
              import: { types: './types/esm.d.ts' },
            },
          }) + '\n',
          '/v/node_modules/dual-rev/types/cjs.d.ts': 'export interface CjsOnly { c: 1 }\n',
          '/v/node_modules/dual-rev/types/esm.d.ts': 'export interface EsmOnly { e: 1 }\n',
          '/v/barrel.d.ts': 'export * from "dual-rev";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(f2Esm.diagnostics, [], `${api} f2Esm`);
      assert.match(f2Esm.code, /EsmOnly/, `${api} f2Esm must pick import condition`);
      assert.doesNotMatch(f2Esm.code, /CjsOnly/, `${api} f2Esm must not pick require condition`);

      const f2Cts = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/package.json': '{"name":"app","type":"module"}\n',
          '/v/node_modules/dual-fwd/package.json': JSON.stringify({
            name: 'dual-fwd',
            exports: {
              import: { types: './types/esm.d.ts' },
              require: { types: './types/cjs.d.ts' },
            },
          }) + '\n',
          '/v/node_modules/dual-fwd/types/esm.d.ts': 'export interface EsmOnly { e: 1 }\n',
          '/v/node_modules/dual-fwd/types/cjs.d.ts': 'export interface CjsOnly { c: 1 }\n',
          '/v/barrel.d.cts': 'export * from "dual-fwd";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.cjs";\n',
        },
      });
      assert.deepEqual(f2Cts.diagnostics, [], `${api} f2Cts`);
      assert.match(f2Cts.code, /CjsOnly/, `${api} f2Cts must pick require condition for .d.cts barrel`);
      assert.doesNotMatch(f2Cts.code, /EsmOnly/, `${api} f2Cts must not pick import condition for .d.cts barrel`);
      assert.match(f2Cts.code, /import type \* as /, `${api} f2Cts must use import type for resolution-mode star`);

      // R1 review: external star member `t: 2` must not shadow internal declaration `t: 1` aliased as `alias`
      const r1Shadow = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/ext-sh/package.json': '{"name":"ext-sh","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-sh/index.d.ts': 'export declare const t: 2;\n',
          '/v/barrel.d.ts': 'declare const t: 1;\nexport { t as alias };\nexport * from "ext-sh";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r1Shadow.diagnostics, [], `${api} r1Shadow`);
      const shDiags = typecheckSingleDts(r1Shadow.code, {
        'use.ts': 'import { ns } from "./bundle"; const a: 1 = ns.alias; const b: 2 = ns.t; export { a, b };\n',
        'ambient-ext.d.ts': 'declare module "ext-sh" { export const t: 2; }\n',
      });
      assert.deepEqual(
        shDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} r1Shadow\n${r1Shadow.code}`,
      );

      // R2 review: untyped package.json defaults to CommonJS (`require` condition), and diamond external stars keep shared binding
      const r2Untyped = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/package.json': '{"name":"app-untyped"}\n',
          '/v/node_modules/dual-untyped/package.json': JSON.stringify({
            name: 'dual-untyped',
            exports: { '.': { import: { types: './esm.d.ts' }, require: { types: './cjs.d.ts' } } },
          }) + '\n',
          '/v/node_modules/dual-untyped/esm.d.ts': 'export interface EsmOnly { e: 1 }\n',
          '/v/node_modules/dual-untyped/cjs.d.ts': 'export interface CjsOnly { c: 1 }\n',
          '/v/barrel.d.ts': 'export * from "dual-untyped";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r2Untyped.diagnostics, [], `${api} r2Untyped`);
      assert.match(r2Untyped.code, /CjsOnly/, `${api} r2Untyped must pick require condition`);
      assert.doesNotMatch(r2Untyped.code, /EsmOnly/, `${api} r2Untyped must not pick import condition`);

      const r2Diamond = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/ext-a/package.json': '{"name":"ext-a","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-a/index.d.ts': 'export declare const x: 1;\n',
          '/v/node_modules/ext-b/package.json': '{"name":"ext-b","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-b/index.d.ts': 'export { x } from "ext-a";\n',
          '/v/barrel.d.ts': 'export * from "ext-a";\nexport * from "ext-b";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r2Diamond.diagnostics, [], `${api} r2Diamond`);
      assert.match(r2Diamond.code, /export import x =/, `${api} r2Diamond must preserve shared star export x`);

      // R3 review: conflicting internal stars inside external package omit ambiguous `x`, and `export type { C }` avoids TS1379
      const r3ExtAmb = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/ext-amb/package.json': '{"name":"ext-amb","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-amb/a.d.ts': 'export declare const x: 1;\nexport declare const onlyA: 1;\n',
          '/v/node_modules/ext-amb/b.d.ts': 'export declare const x: 2;\nexport declare const onlyB: 2;\n',
          '/v/node_modules/ext-amb/index.d.ts': 'export * from "./a.js";\nexport * from "./b.js";\n',
          '/v/barrel.d.ts': 'export * from "ext-amb";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r3ExtAmb.diagnostics, [], `${api} r3ExtAmb`);
      assert.match(r3ExtAmb.code, /onlyA/);
      assert.match(r3ExtAmb.code, /onlyB/);
      assert.doesNotMatch(r3ExtAmb.code, /export import x =/, `${api} r3ExtAmb must omit ambiguous x`);

      const r3ExportTypeClass = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/dep-cls/package.json': '{"name":"dep-cls","types":"./index.d.ts"}\n',
          '/v/node_modules/dep-cls/index.d.ts': 'export declare class C { id: number; }\n',
          '/v/node_modules/ext-tc/package.json': '{"name":"ext-tc","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-tc/index.d.ts': 'export type { C } from "dep-cls";\nexport declare const v: 1;\n',
          '/v/barrel.d.ts': 'export * from "ext-tc";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r3ExportTypeClass.diagnostics, [], `${api} r3ExportTypeClass`);
      const tcDiags = typecheckSingleDts(r3ExportTypeClass.code, {
        'use.ts': 'import { ns } from "./bundle"; declare const c: ns.C; const n: number = c.id; const v: 1 = ns.v; export { n, v };\n',
        'ambient-ext.d.ts': 'declare module "dep-cls" { export class C { id: number; } }\ndeclare module "ext-tc" { export type { C } from "dep-cls"; export const v: 1; }\n',
      });
      assert.deepEqual(
        tcDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} r3ExportTypeClass\n${r3ExportTypeClass.code}`,
      );

      // R4 review: `import type { C }; export { C };` inside external package avoids TS1380, and cross-package.json `.d.ts` adds resolution-mode
      const r4ImpTypeLocal = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/dep-cls2/package.json': '{"name":"dep-cls2","types":"./index.d.ts"}\n',
          '/v/node_modules/dep-cls2/index.d.ts': 'export declare class C { id: number; }\n',
          '/v/node_modules/ext-it/package.json': '{"name":"ext-it","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-it/index.d.ts': 'import type { C } from "dep-cls2";\nexport { C };\nexport declare const v: 1;\n',
          '/v/barrel.d.ts': 'export * from "ext-it";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(r4ImpTypeLocal.diagnostics, [], `${api} r4ImpTypeLocal`);
      const itDiags = typecheckSingleDts(r4ImpTypeLocal.code, {
        'use.ts': 'import { ns } from "./bundle"; declare const c: ns.C; const n: number = c.id; const v: 1 = ns.v; export { n, v };\n',
        'ambient-ext.d.ts': 'declare module "dep-cls2" { export class C { id: number; } }\ndeclare module "ext-it" { import type { C } from "dep-cls2"; export { C }; export const v: 1; }\n',
      });
      assert.deepEqual(
        itDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} r4ImpTypeLocal\n${r4ImpTypeLocal.code}`,
      );

      const r4CrossPkg = bundle({
        entry: '/v/esm/index.d.ts',
        files: {
          '/v/esm/package.json': '{"name":"esm-app","type":"module"}\n',
          '/v/cjs/package.json': '{"name":"cjs-sub"}\n',
          '/v/node_modules/dual-cross/package.json': JSON.stringify({
            name: 'dual-cross',
            exports: { '.': { import: { types: './esm.d.ts' }, require: { types: './cjs.d.ts' } } },
          }) + '\n',
          '/v/node_modules/dual-cross/esm.d.ts': 'export interface EsmOnly { e: 1 }\n',
          '/v/node_modules/dual-cross/cjs.d.ts': 'export interface CjsOnly { c: 1 }\n',
          '/v/cjs/barrel.d.ts': 'export * from "dual-cross";\n',
          '/v/esm/index.d.ts': 'export * as ns from "../cjs/barrel.js";\n',
        },
      });
      assert.deepEqual(r4CrossPkg.diagnostics, [], `${api} r4CrossPkg`);
      assert.match(r4CrossPkg.code, /CjsOnly/);
      assert.match(r4CrossPkg.code, /import type \* as .*resolution-mode.*require/);

      // F2 follow-up: recursive external type re-export preserves explicit `resolution-mode` attribute (`.d.cts` -> `import` and `.d.ts` -> `require`)
      {
        const f2Rec = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/dual-f2/package.json': JSON.stringify({
              name: 'dual-f2',
              exports: { '.': { import: { types: './esm.d.ts' }, require: { types: './cjs.d.ts' } } },
            }) + '\n',
            '/v/node_modules/dual-f2/esm.d.ts': 'export interface EsmOnly { e: 1 }\n',
            '/v/node_modules/dual-f2/cjs.d.ts': 'export interface CjsOnly { c: 1 }\n',
            '/v/node_modules/ext-cts/package.json': '{"name":"ext-cts","types":"./index.d.cts"}\n',
            '/v/node_modules/ext-cts/index.d.cts': 'export type { EsmOnly } from "dual-f2" with { "resolution-mode": "import" };\nexport declare const v: 1;\n',
            '/v/barrel.d.ts': 'export * from "ext-cts";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
          },
        });
        assert.deepEqual(f2Rec.diagnostics, [], `${api} f2Rec`);
        assert.match(f2Rec.code, /EsmOnly/, `${api} f2Rec must preserve explicit resolution-mode: import inside .d.cts`);
      }

      // F9 follow-up: private nominal `Hidden<number>` preserved across mixed `export *` + `export type *`, `.d.cts` resolution-mode, and `export type { Other }`
      {
        const extNom = [
          'declare class Hidden<T = number> { private brand: T; id: T; }',
          'export type Box<T extends Hidden<number> = Hidden<number>> = { value: T };',
          'export declare function make(): Box;',
          'export declare function take(b: Box): void;',
        ].join('\n') + '\n';
        const extWithOther = extNom + 'export type { Other } from "ext-other";\n';
        const ambientAll = [
          'declare module "ext-other" { export interface Other { ok: true } }',
          `declare module "ext-f9" {\n${extWithOther.replace(/^declare /gm, '').replace(/^export declare /gm, 'export ')}}`,
          'declare module "ext-f9-t" { export interface ExtraT { z: 1 } }',
        ].join('\n') + '\n';
        for (const [label, extraFiles] of [
          ['mixed-export-type-star', {
            '/v/barrel.d.ts': 'export * from "ext-f9";\nexport type * from "ext-f9-t";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
          }],
          ['cts-res-mode', {
            '/v/barrel.d.cts': 'export * from "ext-f9";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.cjs";\n',
          }],
          ['ext-type-reexport', {
            '/v/barrel.d.ts': 'export * from "ext-f9";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
          }],
        ]) {
          const out = bundle({
            entry: '/v/index.d.ts',
            files: {
              '/v/package.json': '{"name":"app","type":"module"}\n',
              '/v/node_modules/ext-other/package.json': '{"name":"ext-other","types":"./index.d.ts"}\n',
              '/v/node_modules/ext-other/index.d.ts': 'export interface Other { ok: true }\n',
              '/v/node_modules/ext-f9-t/package.json': '{"name":"ext-f9-t","types":"./index.d.ts"}\n',
              '/v/node_modules/ext-f9-t/index.d.ts': 'export interface ExtraT { z: 1 }\n',
              '/v/node_modules/ext-f9/package.json': '{"name":"ext-f9","types":"./index.d.ts"}\n',
              '/v/node_modules/ext-f9/index.d.ts': extWithOther,
              ...extraFiles,
            },
          });
          assert.deepEqual(out.diagnostics, [], `${api} F9 ${label}`);
          const okDiags = typecheckSingleDts(out.code, {
            'use.ts': 'import { ns } from "./bundle"; const b: ns.Box = ns.make(); ns.take(b); export { b };\n',
            'ambient.d.ts': ambientAll,
          });
          assert.deepEqual(
            okDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
            [],
            `${api} F9 ${label} ok\n${out.code}`,
          );
          const badDiags = typecheckSingleDts(out.code, {
            'use.ts': 'import { ns } from "./bundle"; type Bad = ns.Box<{ id: number }>;\n',
            'ambient.d.ts': ambientAll,
          });
          assert.ok(badDiags.some(d => d.code === 2344), `${api} F9 ${label} must reject with TS2344, got: ${badDiags.map(d => d.code).join(',')}\n${out.code}`);
        }
      }

      // R1 review: `.d.cts` barrel exporting public class `Klass` and type-only namespace `N` must not emit TS2484/TS2339
      {
        const clsDts = 'export declare class Klass { id: number; constructor(id: number); }\nexport declare namespace N { export interface Item { ok: true } }\n';
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-cls-cts/package.json': '{"name":"ext-cls-cts","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-cls-cts/index.d.ts': clsDts,
            '/v/barrel.d.cts': 'export * from "ext-cls-cts";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.cjs";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} R1 cts class & type-ns`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; const k: ns.Klass = new ns.Klass(1); const it: ns.N.Item = { ok: true }; export { k, it };\n',
          'ambient.d.ts': `declare module "ext-cls-cts" {\n${clsDts.replace(/^export declare /gm, 'export ')}}\n`,
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} R1 cts class & type-ns\n${out.code}`,
        );
      }

      // R2 review: barrel re-exporting external module with only `export type { X }` must remain an instantiated value namespace (`Object.keys(ns)`)
      {
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-to-val/package.json': '{"name":"ext-to-val","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-to-val/index.d.ts': 'declare const X: 1;\nexport type { X };\n',
            '/v/barrel.d.ts': 'export * from "ext-to-val";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} R2 type-only star value ns`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export const keys = Object.keys(ns);\n',
          'ambient.d.ts': 'declare module "ext-to-val" { const X: 1; export type { X }; }\n',
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} R2 type-only star value ns\n${out.code}`,
        );
        const badDiags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export const bad = ns._ns_inst;\n',
          'ambient.d.ts': 'declare module "ext-to-val" { const X: 1; export type { X }; }\n',
        });
        assert.ok(badDiags.some(d => d.code === 2339), `${api} R3 type-only star value ns must reject ns._ns_inst with TS2339\n${out.code}`);
      }

      // R4 review: external barrel with mixed `declare const X: 1; export type { X }; export declare const v: 2;` preserves `typeof ns.X` and `ns.v`
      {
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-to-mix/package.json': '{"name":"ext-to-mix","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-to-mix/index.d.ts': 'declare const X: 1;\nexport type { X };\nexport declare const v: 2;\n',
            '/v/barrel.d.ts': 'export * from "ext-to-mix";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} R4 mixed export type value + const`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export type Q = typeof ns.X; export const q: Q = 1; export const v: 2 = ns.v;\n',
          'ambient.d.ts': 'declare module "ext-to-mix" { const X: 1; export type { X }; export const v: 2; }\n',
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} R4 mixed export type value + const\n${out.code}`,
        );
      }

      // f29ad65 follow-up (D1): external module with ONLY `declare const X: 1; export type { X };` preserves `typeof ns.X`, `Object.keys(ns)`, and rejects `ns._ns_inst`
      {
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-d1-only/package.json': '{"name":"ext-d1-only","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-d1-only/index.d.ts': 'declare const X: 1;\nexport type { X };\n',
            '/v/dep.d.ts': 'export * from "ext-d1-only";\n',
            '/v/index.d.ts': 'export * as ns from "./dep.js";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} D1 type-only value star`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export type Q = typeof ns.X; export const q: Q = 1; export const ks = Object.keys(ns);\n',
          'ambient.d.ts': 'declare module "ext-d1-only" { const X: 1; export type { X }; }\n',
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} D1 type-only value star\n${out.code}`,
        );
        const d1Bad = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export const bad = ns._ns_inst;\n',
          'ambient.d.ts': 'declare module "ext-d1-only" { const X: 1; export type { X }; }\n',
        });
        assert.ok(d1Bad.some(d => d.code === 2339), `${api} D1 must reject ns._ns_inst with TS2339\n${out.code}`);
      }

      // f29ad65 follow-up (F9): `.d.cts` barrel with coexisting class / enum / namespace and `.d.ts` barrel with string export name preserve private brand `Box`
      for (const [label, barrelName, barrelEntry, extraDecl] of [
        ['cts+class', '/v/barrel.d.cts', './barrel.cjs', 'export declare class ExtraCls { id: number; constructor(id: number); }\n'],
        ['cts+enum', '/v/barrel.d.cts', './barrel.cjs', 'export declare enum ExtraEnum { A = 1, B = 2 }\n'],
        ['cts+ns', '/v/barrel.d.cts', './barrel.cjs', 'export declare namespace ExtraNs { export interface Item { ok: true } }\n'],
        ['dts+string-exp', '/v/barrel.d.ts', './barrel.js', 'declare const _str: string;\nexport { _str as "str-key" };\n'],
      ]) {
        const extDts = [
          'declare class Hidden { private __brand: 1; id: number; }',
          'export type Box<T extends Hidden = Hidden> = { value: T };',
          'export declare function make(): Box;',
          'export declare function take(b: Box): void;',
          extraDecl,
        ].join('\n');
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-f9-sib/package.json': '{"name":"ext-f9-sib","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-f9-sib/index.d.ts': extDts,
            [barrelName]: 'export * from "ext-f9-sib";\n',
            '/v/index.d.ts': `export * as ns from "${barrelEntry}";\n`,
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} F9 sibling ${label}`);
        const ambientBody = extDts.replace(/^export declare /gm, 'export ').replace(/^declare /gm, '');
        const okDiags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; const b: ns.Box = ns.make(); ns.take(b);\n',
          'ambient.d.ts': `declare module "ext-f9-sib" {\n${ambientBody}\n}\n`,
        });
        assert.deepEqual(
          okDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} F9 sibling ${label} ok\n${out.code}`,
        );
        const badDiags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; export type Bad = ns.Box<{ id: number }>;\n',
          'ambient.d.ts': `declare module "ext-f9-sib" {\n${ambientBody}\n}\n`,
        });
        assert.ok(badDiags.some(d => d.code === 2344), `${api} F9 sibling ${label} must reject unbranded with TS2344, got: ${badDiags.map(d => d.code).join(',')}\n${out.code}`);
      }

      // R1/R2 review: `.d.cts` barrel with generic merged `class N<T>` + `namespace N` and value-bearing `namespace V { export const n: 1; }`
      {
        const extDts = [
          'export declare class N<T extends string = string> { id: T; constructor(id: T); }',
          'export declare namespace N { export interface Item { ok: true } }',
          'export declare namespace V { export const n: 1; export interface Sub { v: 1 } }',
          'export declare function F(): 1;',
          'export declare namespace F { export interface T { x: 1 } }',
          'export declare function make(): number;',
        ].join('\n') + '\n';
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-r1-merge/package.json': '{"name":"ext-r1-merge","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-r1-merge/index.d.ts': extDts,
            '/v/barrel.d.cts': 'export * from "ext-r1-merge";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.cjs";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} R1/R2/R3 cts merged class/fn/value-ns`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; const n: ns.N<"a"> = new ns.N("a"); const it: ns.N.Item = { ok: true }; const v: 1 = ns.V.n; const s: ns.V.Sub = { v: 1 }; const fnRes: 1 = ns.F(); const fnT: ns.F.T = { x: 1 }; export { n, it, v, s, fnRes, fnT };\n',
          'ambient.d.ts': `declare module "ext-r1-merge" {\n${extDts.replace(/^export declare /gm, 'export ')}}\n`,
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} R1/R2 cts generic merged class+namespace & value namespace\n${out.code}`,
        );
      }

      // eb1c1e8 follow-up (Reg #7 + R1 + R2): merged namespace generic constraint helper + namespace-local type shadowing outer import
      {
        const extDts = [
          'import type { Constraint } from "ext-eb-r7-dep";',
          'export interface TopConstraint { topOnly: true; }',
          'export interface OuterTop { c: Constraint; }',
          'declare class Hidden<T = string> { id: T; c: Constraint; }',
          'export declare function F(): 1;',
          'export declare namespace F {',
          '  export interface Box<T extends Hidden<number> = Hidden<number>> { item: T; }',
          '}',
          'export declare function G(): 1;',
          'export declare namespace G {',
          '  export interface Constraint { localOnly: true; }',
          '  export interface TopConstraint { nsOnly: true; }',
          '  export interface LocalBox<T extends Constraint = Constraint> { item: T; }',
          '  export interface NsBox<T extends TopConstraint = TopConstraint> { item: T; }',
          '  export interface OuterBox<T extends OuterTop = OuterTop> { item: T; }',
          '}',
        ].join('\n') + '\n';
        const out = bundle({
          entry: '/v/index.d.ts',
          files: {
            '/v/package.json': '{"name":"app","type":"module"}\n',
            '/v/node_modules/ext-eb-r7-dep/package.json': '{"name":"ext-eb-r7-dep","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-eb-r7-dep/index.d.ts': 'export interface Constraint { tag: "c"; }\n',
            '/v/node_modules/ext-eb-r7/package.json': '{"name":"ext-eb-r7","types":"./index.d.ts"}\n',
            '/v/node_modules/ext-eb-r7/index.d.ts': extDts,
            '/v/barrel.d.cts': 'export * from "ext-eb-r7";\n',
            '/v/index.d.ts': 'export * as ns from "./barrel.cjs";\n',
          },
        });
        assert.deepEqual(out.diagnostics, [], `${api} Reg #7 merged namespace generic helper`);
        const diags = typecheckSingleDts(out.code, {
          'use.ts': 'import { ns } from "./bundle"; const b: ns.F.Box = { item: { id: 1, c: { tag: "c" } } }; const lb: ns.G.LocalBox = { item: { localOnly: true } }; const nb: ns.G.NsBox = { item: { nsOnly: true } }; const ob: ns.G.OuterBox = { item: { c: { tag: "c" } } }; const r: 1 = ns.F(); export { b, lb, nb, ob, r };\n',
          'ambient.d.ts': `declare module "ext-eb-r7-dep" { export interface Constraint { tag: "c"; } }\ndeclare module "ext-eb-r7" {\n${extDts.replace(/^export declare /gm, 'export ').replace(/^declare /gm, '')}}\n`,
        });
        assert.deepEqual(
          diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
          [],
          `${api} Reg #7 merged namespace generic helper\n${out.code}`,
        );
      }
    }

    // Follow-up #9: generic private nominal class (`Hidden<T = string>`) and non-defaulted constraint (`ReqBox<T extends Hidden>`) preserve both valid identity and `TS2344`
    {
      const extDts = [
        'declare class Hidden<T = string> { private brand: T; id: T; }',
        'export type Box<T extends Hidden = Hidden> = { value: T };',
        'export type ReqBox<T extends Hidden> = { value: T };',
        'export declare function make(): Box;',
        'export declare function take(b: Box): void;',
      ].join('\n') + '\n';
      const f9Out = bundle({
        entry: '/v/index.d.ts',
        files: {
          '/v/node_modules/ext-nom/package.json': '{"name":"ext-nom","types":"./index.d.ts"}\n',
          '/v/node_modules/ext-nom/index.d.ts': extDts,
          '/v/barrel.d.ts': 'export * from "ext-nom";\n',
          '/v/index.d.ts': 'export * as ns from "./barrel.js";\n',
        },
      });
      assert.deepEqual(f9Out.diagnostics, [], `${api} f9Out`);
      const ambientExt = `declare module "ext-nom" {\n${extDts.replace(/^declare /gm, '').replace(/^export declare /gm, 'export ')}}\n`;
      const okDiags = typecheckSingleDts(f9Out.code, {
        'use.ts': 'import { ns } from "./bundle"; const b: ns.Box = ns.make(); ns.take(b); type R = ns.ReqBox<ReturnType<typeof ns.make>["value"]>; export type { R };\n',
        'ambient-ext.d.ts': ambientExt,
      });
      assert.deepEqual(
        okDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
        [],
        `${api} f9 ok\n${f9Out.code}`,
      );
      for (const badUse of [
        'import { ns } from "./bundle"; type Bad = ns.Box<{ id: string }>;\n',
        'import { ns } from "./bundle"; type Bad = ns.ReqBox<{ id: string }>;\n',
      ]) {
        const badDiags = typecheckSingleDts(f9Out.code, {
          'use.ts': badUse,
          'ambient-ext.d.ts': ambientExt,
        });
        assert.ok(badDiags.some(d => d.code === 2344), `${api} f9 must reject ${badUse} with TS2344, got: ${badDiags.map(d => d.code).join(',')}\n${f9Out.code}`);
      }
    }
  }

  // 2. Byte-for-byte sync guarantee between `src/dts-assemble.cts` and `packages/dts/src/assemble-core.cts`
  const srcCore = readFileSync(new URL('../src/dts-assemble.cts', import.meta.url), 'utf8');
  const pkgCore = readFileSync(new URL('../packages/dts/src/assemble-core.cts', import.meta.url), 'utf8');
  assert.equal(pkgCore, srcCore, 'packages/dts/src/assemble-core.cts must stay byte-identical to src/dts-assemble.cts');

  // 3. `@pulsec/dts` `loadSharedAssemble` fallback when paired with older `pulsec` (no `__internal` as in 0.4.1, or old `__internal` without `symbolGraphVersion: 2` as in 0.4.3..0.4.6)
  const { loadSharedAssemble } = require('../packages/dts/dist/assemble.cjs');
  for (const mockPulsecDts of [
    {},
    { __internal: undefined },
    { __internal: { assembleBundle: () => ({ code: 'OLD', diagnostics: [] }) } },
    { __internal: { symbolGraphVersion: 2, assembleBundle: () => ({ code: 'OLD2', diagnostics: [] }) } },
  ]) {
    const loaded = loadSharedAssemble(() => mockPulsecDts);
    assert.equal(loaded.symbolGraphVersion, 3);
    assert.equal(typeof loaded.assembleBundle, 'function');
    const dtsByFile = new Map([
      ['/v/dep.d.ts', 'export * from "external";\n'],
      ['/v/index.d.ts', 'export * as ns from "./dep";\n'],
    ]);
    const out = loaded.assembleBundle('/v/index.d.ts', ['/v/dep.d.ts', '/v/index.d.ts'], dtsByFile, {
      '/v/dep.d.ts': 'export * from "external";\n',
      '/v/index.d.ts': 'export * as ns from "./dep";\n',
    });
    assert.deepEqual(out.diagnostics, []);
    assert.match(out.code, /Omit<typeof _star, "default">/);
  }
});



test('P2#6 anonymous export default function and class declarations emit valid named ambient declarations', () => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  for (const [api, bundle] of [
    ['pulsec/dts', bundleDeclarationsSync],
    ['@pulsec/dts', pkgDts.bundleDeclarationsSync],
  ]) {
    // 1. Anonymous default function
    const fnRes = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/a.ts': 'export default function (x: number): number { return x; }\n',
        '/v/entry.ts': 'export { default as A } from "./a";\n',
      },
    });
    assert.deepEqual(fnRes.diagnostics, [], `${api} anon fn diagnostics`);
    const fnDiags = typecheckSingleDts(fnRes.code, {
      'use.ts': 'import { A } from "./bundle"; const n: number = A(1); export { n };\n',
    });
    assert.deepEqual(
      fnDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} anon fn typecheck failed:\n${fnRes.code}`,
    );

    // 2. Anonymous default class (including generic and abstract)
    const clsRes = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/c.ts': 'export default class { x: number = 1; }\n',
        '/v/g.ts': 'export default abstract class<T> { abstract value: T; }\n',
        '/v/entry.ts': 'export { default as C } from "./c";\nexport { default as G } from "./g";\n',
      },
    });
    assert.deepEqual(clsRes.diagnostics, [], `${api} anon class diagnostics`);
    const clsDiags = typecheckSingleDts(clsRes.code, {
      'use.ts': 'import { C, G } from "./bundle"; const c = new C(); const n: number = c.x; declare const g: G<string>; const s: string = g.value; export { n, s };\n',
    });
    assert.deepEqual(
      clsDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} anon class typecheck failed:\n${clsRes.code}`,
    );
  }
});


test('Sol R1 #4 & #5: anonymous default class extends (with comments) and overloaded anonymous default functions bundle cleanly', () => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  for (const [api, bundle] of [
    ['pulsec/dts', bundleDeclarationsSync],
    ['@pulsec/dts', pkgDts.bundleDeclarationsSync],
  ]) {
    // Sol R1 #4: `export default class extends Error {}` and `export default class /* hi */ extends Error {}`
    const extRes = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/a.ts': 'export default class extends Error { code: number = 1; }\n',
        '/v/b.ts': 'export default class /* hi */ extends Error { tag: string = "b"; }\n',
        '/v/entry.ts': 'export { default as X } from "./a";\nexport { default as Y } from "./b";\n',
      },
    });
    assert.deepEqual(extRes.diagnostics, [], `${api} anon extends diagnostics`);
    const extDiags = typecheckSingleDts(extRes.code, {
      'use.ts': 'import { X, Y } from "./bundle"; const x = new X(); const y = new Y(); const m: string = x.message + y.tag; const c: number = x.code; export { m, c };\n',
    });
    assert.deepEqual(
      extDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} anon extends typecheck failed:\n${extRes.code}`,
    );

    // Sol R1 #5: overloaded anonymous default functions re-exported as `_default`
    const ovRes = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/a.ts': [
          'export default function (x: string): string;',
          'export default function (x: number): number;',
          'export default function (x: any): any { return x; }',
        ].join('\n') + '\n',
        '/v/entry.ts': 'export { default as _default } from "./a";\n',
      },
    });
    assert.deepEqual(ovRes.diagnostics, [], `${api} anon overload diagnostics`);
    const ovDiags = typecheckSingleDts(ovRes.code, {
      'use.ts': 'import { _default } from "./bundle"; const s: string = _default("a"); const n: number = _default(1); export { s, n };\n',
    });
    assert.deepEqual(
      ovDiags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} anon overload typecheck failed:\n${ovRes.code}`,
    );
  }
});


test('Sol R2 #5: mixed anonymous and named export default function overloads share one name', () => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  for (const [api, bundle] of [
    ['pulsec/dts', bundleDeclarationsSync],
    ['@pulsec/dts', pkgDts.bundleDeclarationsSync],
  ]) {
    const res = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/a.ts': [
          'export default function (x: string): string;',
          'export default function f(x: number): number;',
          'export default function f(x: any): any { return x; }',
        ].join('\n') + '\n',
        '/v/entry.ts': 'export { default as F } from "./a";\n',
      },
    });
    assert.deepEqual(res.diagnostics, [], `${api} mixed default overloads diagnostics`);
    const diags = typecheckSingleDts(res.code, {
      'use.ts': 'import { F } from "./bundle"; const s: string = F("a"); const n: number = F(1); export { s, n };\n',
    });
    assert.deepEqual(
      diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} mixed default overloads typecheck failed:\n${res.code}`,
    );
  }
});


test('Sol R3 #1: re-exporting mixed anonymous+named default function overloads under the same name emits no stray export default', () => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  for (const [api, bundle] of [
    ['pulsec/dts', bundleDeclarationsSync],
    ['@pulsec/dts', pkgDts.bundleDeclarationsSync],
  ]) {
    const res = bundle({
      entry: '/v/entry.ts',
      files: {
        '/v/a.ts': [
          'export default function (x: string): string;',
          'export default function f(x: number): number;',
          'export default function f(x: any): any { return x; }',
        ].join('\n') + '\n',
        '/v/entry.ts': 'export { default as f } from "./a";\n',
      },
    });
    assert.deepEqual(res.diagnostics, [], `${api} same-name mixed overloads diagnostics`);
    assert.doesNotMatch(res.code, /\bexport\s+default\b/, `${api} must not emit stray export default:\n${res.code}`);
    const diags = typecheckSingleDts(res.code, {
      'use.ts': 'import { f } from "./bundle"; const s: string = f("a"); const n: number = f(1); export { s, n };\n',
    });
    assert.deepEqual(
      diags.map(d => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
      [],
      `${api} same-name mixed overloads typecheck failed:\n${res.code}`,
    );
  }
});

const DEFAULT_TRIVIA_ROWS = [
  ['core', 'function', 'LF'],
  ['core', 'function', 'CR'],
  ['package', 'class', 'PS'],
  ['core', 'class', 'LS'],
  ['package', 'function', 'LS'],
  ['package', 'class', 'LF'],
  ['package', 'class', 'CRLF'],
  ['core', 'function', 'PS'],
  ['core', 'function', 'CRLF'],
  ['package', 'class', 'CR'],
];

test('PICT: anonymous default declarations after line comments bundle with valid names', async (t) => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  const lines = { LF: '\n', CRLF: '\r\n', CR: '\r', LS: '\u2028', PS: '\u2029' };
  for (const [api, kind, lineEnd] of DEFAULT_TRIVIA_ROWS) {
    await t.test([api, kind, lineEnd].join(' '), () => {
      const bundle = api === 'core' ? bundleDeclarationsSync : pkgDts.bundleDeclarationsSync;
      const isFunction = kind === 'function';
      const signature = isFunction ? '(x: number): number;' : '{ value: number; }';
      const out = bundle({
        entry: 'entry.d.ts',
        files: {
          'entry.d.ts': 'export { default as A } from "./a";',
          'a.d.ts': `export default ${kind} // comment${lines[lineEnd]}${signature}`,
        },
      });
      assert.deepEqual(out.diagnostics, []);
      const use = isFunction ? 'export const n: number = A(1);' : 'export const n: number = new A().value;';
      const diagnostics = typecheckSingleDts(out.code, { 'use.ts': `import { A } from "./bundle"; ${use}` });
      assert.deepEqual(diagnostics.map(d => d.code), [], out.code);
    });
  }
});

const PREFIX_TRIVIA_ROWS = [
  ['core', 'class', 'after_default', 'CR'],
  ['package', 'abstract_class', 'after_abstract', 'none'],
  ['core', 'function', 'after_default', 'LS'],
  ['package', 'class', 'after_default', 'PS'],
  ['package', 'function', 'after_default', 'CRLF'],
  ['core', 'abstract_class', 'after_default', 'LF'],
  ['core', 'class', 'after_default', 'CRLF'],
  ['package', 'abstract_class', 'after_default', 'LS'],
  ['core', 'function', 'after_default', 'PS'],
  ['package', 'abstract_class', 'after_default', 'PS'],
  ['package', 'function', 'after_default', 'LF'],
  ['package', 'class', 'after_default', 'LF'],
  ['package', 'function', 'after_default', 'CR'],
  ['core', 'abstract_class', 'after_default', 'CRLF'],
  ['core', 'class', 'after_default', 'LS'],
  ['core', 'abstract_class', 'after_abstract', 'none'],
  ['package', 'abstract_class', 'after_default', 'CR'],
];

test('PICT: comments in anonymous default declaration prefixes preserve the synthetic binding', async (t) => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  const lines = { LF: '\n', CRLF: '\r\n', CR: '\r', LS: '\u2028', PS: '\u2029' };
  for (const [api, kind, position, lineEnd] of PREFIX_TRIVIA_ROWS) {
    await t.test([api, kind, position, lineEnd].join(' '), () => {
      const bundle = api === 'core' ? bundleDeclarationsSync : pkgDts.bundleDeclarationsSync;
      const comment = lineEnd === 'none' ? '/*' + 'x'.repeat(100) + '*/ ' : '// declaration prefix' + lines[lineEnd];
      const signature = kind === 'function' ? 'function (x: number): number;' : 'class { value: number; }';
      const declaration = position === 'after_abstract'
        ? 'abstract ' + comment + signature
        : comment + (kind === 'abstract_class' ? 'abstract ' : '') + signature;
      const out = bundle({
        entry: 'entry.d.ts',
        files: {
          'entry.d.ts': 'export { default as A, Tail } from "./a";',
          'a.d.ts': 'export default ' + declaration + ' export interface Tail { tail: number; }',
        },
      });
      assert.deepEqual(out.diagnostics, []);
      const use = kind === 'function' ? 'export const n: number = A(1);' : 'export type Value = InstanceType<typeof A>["value"];';
      const diagnostics = typecheckSingleDts(out.code, { 'use.ts': 'import { A } from "./bundle"; ' + use });
      assert.deepEqual(diagnostics.map(d => d.code), [], out.code);
    });
  }
});

test('DTS declaration prefixes keep commented names and distinguish default expressions', () => {
  const pkgDts = require('../packages/dts/dist/index.cjs');
  for (const bundle of [bundleDeclarationsSync, pkgDts.bundleDeclarationsSync]) {
    for (const declaration of [
      'export /* prefix */ default class { value: number; }',
      'export default/* prefix */class { value: number; }',
      'export default /* prefix */ class Named { value: number; }',
      'declare class X { value: number; }\nexport default /* before */ X\n/* between */\nclass C {}',
    ]) {
      const out = bundle({
        entry: 'entry.d.ts',
        files: {
          'entry.d.ts': 'export { default as A } from "./a";',
          'a.d.ts': declaration,
        },
      });
      assert.deepEqual(out.diagnostics, [], declaration);
      const issues = typecheckSingleDts(out.code, {
        'use.ts': 'import { A } from "./bundle"; export const value: number = new A().value;',
      });
      assert.deepEqual(issues.map(d => d.code), [], out.code);
    }
  }
});
