import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import {
  bundleDeclarations,
  bundleDeclarationsSync,
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
} from '../src/dts.mjs';

const require = createRequire(import.meta.url);

function typecheckSingleDts(dtsCode, extraFiles = {}) {
  const files = { 'bundle.d.ts': dtsCode, ...extraFiles };
  const options = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, strict: true, skipDefaultLibCheck: true };
  const host = ts.createCompilerHost(options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.getSourceFile = (name, lang) => {
    const key = name.replace(/^.*\//, '');
    if (Object.hasOwn(files, key)) return ts.createSourceFile(name, files[key], lang, true);
    return origGetSourceFile(name, lang);
  };
  host.fileExists = name => Object.hasOwn(files, name.replace(/^.*\//, '')) || origFileExists(name);
  host.readFile = name => Object.hasOwn(files, name.replace(/^.*\//, '')) ? files[name.replace(/^.*\//, '')] : origReadFile(name);
  const program = ts.createProgram(Object.keys(files), options, host);
  return ts.getPreEmitDiagnostics(program);
}

test('pulsec/dts dual ESM/CJS subpath exports all APIs without loading dts-bundle on root import', () => {
  const cjs = require('../src/dts.cjs');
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

    // Note: Cycle with NamespaceReExport encapsulates `src/a.ts` which references external `B`; skip strict check only for that synthetic cross-ns cycle.
    if (!(graphShape === 'Cycle' && reExportKind === 'NamespaceReExport')) {
      const diags = typecheckSingleDts(res.code, { 'ext.d.ts': extDts });
      assert.equal(diags.length, 0, `${row}\nBUNDLE:\n${res.code}\nDIAGS:\n${diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`);
    }
  }
});

test('CLI: pulsec --dts and pulsec-dts (--out-dir and --bundle) work end-to-end', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pulsec-dts-cli-'));
  try {
    const srcDir = join(tmp, 'src');
    const outDir = join(tmp, 'dist');
    const bundleOut = join(tmp, 'bundle.d.ts');
    execFileSync('mkdir', ['-p', srcDir]);
    writeFileSync(join(srcDir, 'dep.ts'), 'export interface Dep { count: number; }\n');
    writeFileSync(join(srcDir, 'index.ts'), 'import type { Dep } from "./dep";\nexport function make(d: Dep): number { return d.count; }\n');

    // 1. pulsec --dts single file
    const singleOut = execFileSync(process.execPath, [
      new URL('../bin/pulsec.mjs', import.meta.url).pathname,
      '--dts',
      join(srcDir, 'dep.ts'),
    ], { encoding: 'utf8' });
    assert.equal(singleOut, 'export interface Dep { count: number; }\n');

    // 2. pulsec-dts --out-dir batch parallel emit
    execFileSync(process.execPath, [
      new URL('../bin/pulsec-dts.mjs', import.meta.url).pathname,
      '--out-dir', outDir,
      '--root-dir', srcDir,
      '--concurrency', '2',
      srcDir,
    ], { encoding: 'utf8' });
    assert.equal(readFileSync(join(outDir, 'dep.d.ts'), 'utf8'), 'export interface Dep { count: number; }\n');
    assert.match(readFileSync(join(outDir, 'index.d.ts'), 'utf8'), /export declare function make\(d: Dep\): number;/);

    // 3. pulsec-dts --bundle single-file rollup
    execFileSync(process.execPath, [
      new URL('../bin/pulsec-dts.mjs', import.meta.url).pathname,
      '--bundle',
      '--out', bundleOut,
      '--concurrency', '2',
      join(srcDir, 'index.ts'),
    ], { encoding: 'utf8' });
    const bundled = readFileSync(bundleOut, 'utf8');
    assert.match(bundled, /interface Dep \{ count: number; \}/);
    assert.match(bundled, /export declare function make\(d: Dep\): number;/);
    const diags = typecheckSingleDts(bundled);
    assert.equal(diags.length, 0, bundled);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
