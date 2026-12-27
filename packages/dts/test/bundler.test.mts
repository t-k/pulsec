import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { typecheckSingleDts } from '../../../test/typecheck-single-dts.mts';
import {
  buildDeclarations,
  bundleDeclarations,
  bundleDeclarationsSync,
  bundleEntries,
  createDtsCache,
  emitProject,
} from '../dist/index.mjs';

test('bundleEntries shares common dependency emission in a single batch and supports cache', async () => {
  const files = {
    'src/shared.ts': 'export interface Shared { id: string; }\nexport const VERSION: string = "1.0";\n',
    'src/a.ts': 'import type { Shared } from "./shared";\nexport function getA(s: Shared): number { return s.id.length; }\n',
    'src/b.ts': 'import { VERSION, type Shared } from "./shared";\nexport const label: string = VERSION;\nexport function getB(): Shared { return { id: "b" }; }\n',
  };

  const cache = createDtsCache();
  const res1 = await bundleEntries({
    entries: { a: 'src/a.ts', b: 'src/b.ts' },
    files,
    cache,
    banner: '// banner',
    footer: '// footer',
  });

  assert.equal(res1.diagnostics.length, 0);
  assert.equal(res1.files.length, 3);
  assert.equal(res1.cacheMisses, 3);
  assert.equal(res1.cacheHits, 0);
  assert.match(res1.entries.a.code, /^\/\/ banner\n/);
  assert.match(res1.entries.a.code, /\/\/ footer\n$/);
  assert.match(res1.entries.a.code, /interface Shared/);
  assert.match(res1.entries.a.code, /export declare function getA/);
  assert.match(res1.entries.b.code, /export declare const label: string/);

  // Second run hits cache for all 3 modules.
  const res2 = await bundleEntries({
    entries: { a: 'src/a.ts', b: 'src/b.ts' },
    files,
    cache,
    banner: '// banner',
    footer: '// footer',
  });
  assert.equal(res2.cacheHits, 3);
  assert.equal(res2.cacheMisses, 0);
  assert.equal(res2.entries.a.code, res1.entries.a.code);
  assert.equal(res2.entries.b.code, res1.entries.b.code);

  // Modifying one file invalidates only that file.
  const updated = { ...files, 'src/a.ts': 'import type { Shared } from "./shared";\nexport function getA(s: Shared): string { return s.id; }\n' };
  const res3 = await bundleEntries({
    entries: { a: 'src/a.ts', b: 'src/b.ts' },
    files: updated,
    cache,
  });
  assert.equal(res3.cacheHits, 2);
  assert.equal(res3.cacheMisses, 1);
  assert.match(res3.entries.a.code, /getA\(s: Shared\): string/);
});

test('bundleDeclarations supports tsconfig paths and explicit external filter on disk', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-bundle-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@lib/*': ['lib/*'] },
        },
      }),
    );
    fs.writeFileSync(path.join(tmp, 'lib/types.ts'), 'export interface LibItem { name: string; }\n');
    fs.writeFileSync(path.join(tmp, 'src/ext.ts'), 'export interface ExtOnly { flag: boolean; }\n');
    fs.writeFileSync(
      path.join(tmp, 'src/index.ts'),
      'import type { LibItem } from "@lib/types";\nimport type { ExtOnly } from "./ext";\nexport function make(x: LibItem, y: ExtOnly): LibItem { return x; }\n',
    );

    const res = await bundleDeclarations({
      entry: path.join(tmp, 'src/index.ts'),
      tsconfig: path.join(tmp, 'tsconfig.json'),
      external: ['./ext'],
    });
    assert.equal(res.diagnostics.length, 0);
    assert.match(res.code, /interface LibItem/);
    assert.match(res.code, /import type \{ ExtOnly \} from "\.\/ext"/);

    // Sync variant must produce identical output.
    const syncRes = bundleDeclarationsSync({
      entry: path.join(tmp, 'src/index.ts'),
      tsconfig: path.join(tmp, 'tsconfig.json'),
      external: ['./ext'],
    });
    assert.equal(syncRes.code, res.code);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('emitProject emits files in parallel, skips unchanged on second run, and rejects symlink escape', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-proj-'));
  try {
    const srcDir = path.join(tmp, 'src');
    const outDir = path.join(tmp, 'dist');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'a.ts'), 'export const a: number = 1;\n');
    fs.writeFileSync(path.join(srcDir, 'nested/b.mts'), 'export const b: string = "ok";\n');

    const cache = createDtsCache();
    const r1 = await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache });
    assert.equal(r1.diagnostics.length, 0);
    assert.equal(r1.written.length, 2);
    assert.equal(r1.skipped.length, 0);
    assert.ok(fs.existsSync(path.join(outDir, 'a.d.ts')));
    assert.ok(fs.existsSync(path.join(outDir, 'nested/b.d.mts')));

    const r2 = await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache });
    assert.equal(r2.written.length, 0);
    assert.equal(r2.skipped.length, 2);
    assert.equal(r2.cacheHits, 2);

    // Symlink escape guard.
    const escapeOut = path.join(tmp, 'escape-dist');
    fs.mkdirSync(escapeOut, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(escapeOut, 'nested'));
    await assert.rejects(
      () => emitProject({ inputs: [srcDir], outDir: escapeOut, rootDir: srcDir }),
      /symlink escaping outDir/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildDeclarations writes bundled output to disk', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-build-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'export const ok: boolean = true;\n');
    const outFile = path.join(tmp, 'dist/index.d.ts');
    const res = await buildDeclarations({
      bundle: true,
      entry: path.join(tmp, 'src/index.ts'),
      out: outFile,
    });
    assert.equal(res.diagnostics.length, 0);
    assert.deepEqual(res.written, [outFile]);
    assert.match(fs.readFileSync(outFile, 'utf8'), /export declare const ok: boolean/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex review regressions: mutable Uint8Array cache, regex/member import(), dangling symlink, entry collisions', async () => {
  // 1. Mutable Uint8Array in-place edit must not hit stale cache.
  const buf = Buffer.from('export const ver: 1 = 1;\n', 'utf8');
  const cache = createDtsCache();
  const r1 = await bundleDeclarations({ entry: 'src/index.ts', files: { 'src/index.ts': buf }, cache });
  assert.match(r1.code, /ver: 1/);
  buf.write('export const ver: 2 = 2;\n', 'utf8');
  const r2 = await bundleDeclarations({ entry: 'src/index.ts', files: { 'src/index.ts': buf }, cache });
  assert.match(r2.code, /ver: 2/);

  // 2. Regex literal containing `{` and member call `obj.import(...)` must not break graph discovery.
  const r3 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export type Token = string;\n',
      'src/index.ts':
        'const re: RegExp = /\\{/;\n' +
        'const loader = { import: (s: string): string => s };\n' +
        'export const used: string = loader.import("./nonexistent") + String(re.source);\n' +
        'export type { Token } from "./dep";\n',
    },
  });
  assert.equal(r3.diagnostics.length, 0);
  assert.match(r3.code, /type Token = string/);

  // 3. Duplicate array entry basenames must throw.
  await assert.rejects(
    () => bundleEntries({
      entries: ['src/a/index.ts', 'src/b/index.ts'],
      files: {
        'src/a/index.ts': 'export const a: number = 1;\n',
        'src/b/index.ts': 'export const b: number = 2;\n',
      },
    }),
    /Duplicate entry output name/,
  );

  // 4. Normalized output collision (`foo` and `foo.d.ts`) and dangling symlink escape must throw.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-reg-'));
  try {
    const outDir = path.join(tmp, 'dist');
    await assert.rejects(
      () => buildDeclarations({
        bundle: true,
        entries: { foo: 'src/a.ts', 'foo.d.ts': 'src/b.ts' },
        files: {
          'src/a.ts': 'export const a: number = 1;\n',
          'src/b.ts': 'export const b: number = 2;\n',
        },
        outDir,
      }),
      /Output path collision/,
    );

    const dangOut = path.join(tmp, 'dang-dist');
    fs.mkdirSync(dangOut, { recursive: true });
    fs.symlinkSync(path.join(tmp, 'nonexistent-outside.d.ts'), path.join(dangOut, 'index.d.ts'));
    await assert.rejects(
      () => buildDeclarations({
        bundle: true,
        entries: { index: 'src/a.ts' },
        files: { 'src/a.ts': 'export const a: number = 1;\n' },
        outDir: dangOut,
      }),
      /dangling symlink escaping outDir/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra review regressions: async Buffer TOCTOU, semicolonless import(), string literal import(), multi-hop external export *, linear specifier scan', async () => {
  // 1. Async Buffer mutation right after calling bundleDeclarations must not poison cache.
  const buf = Buffer.from('export const v: 1 = 1;\n', 'utf8');
  const cache = createDtsCache();
  const p = bundleDeclarations({ entry: 'src/index.ts', files: { 'src/index.ts': buf }, cache });
  buf.write('export const v: 2 = 2;\n', 'utf8');
  const r1 = await p;
  assert.match(r1.code, /v: 1/);
  const r2 = await bundleDeclarations({ entry: 'src/index.ts', files: { 'src/index.ts': buf }, cache });
  assert.match(r2.code, /v: 2/);

  // 2. Semicolonless `export type X = import('./dep').D` followed by re-export.
  const r3 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export interface D { ok: boolean; }\n',
      'src/other.ts': 'export type Other = number;\n',
      'src/index.ts': 'export type X = import("./dep").D\nexport type { Other } from "./other"\n',
    },
  });
  assert.equal(r3.diagnostics.length, 0);
  assert.match(r3.code, /interface D/);
  assert.match(r3.code, /type Other = number/);

  // 3. String literal containing `import("./dep").D` must NOT be rewritten.
  const r4 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export interface Thing { n: number; }\n',
      'src/index.ts': 'export type Real = import("./dep").Thing;\nexport type Label = \'import("./dep").Thing\';\n',
    },
  });
  assert.equal(r4.diagnostics.length, 0);
  assert.match(r4.code, /type Label = 'import\("\.\/dep"\)\.Thing'/);

  // 4. Multi-hop `export *` propagates external re-exports.
  const r5 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/nested.ts': 'export type { Foo } from "external-pkg";\n',
      'src/bridge.ts': 'export * from "./nested";\n',
      'src/index.ts': 'export * from "./bridge";\n',
    },
  });
  assert.equal(r5.diagnostics.length, 0);
  assert.match(r5.code, /export type \{ Foo \} from "external-pkg"/);

  // 5. tsconfig.paths exact match does not fall back to broader wildcard `*`.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-paths-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/fallback.ts'), 'export const wrong: number = 1;\n');
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            lib: ['src/missing-exact.ts'],
            '*': ['src/fallback.ts'],
          },
        },
      }),
    );
    fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'export * from "lib";\n');
    const r6 = await bundleDeclarations({
      entry: path.join(tmp, 'src/index.ts'),
      tsconfig: path.join(tmp, 'tsconfig.json'),
    });
    assert.doesNotMatch(r6.code || '', /wrong/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra R2 regressions: symlink bundle collision, export type */default/diamond dedup, external relay, semicolonless local export, template import(), nested external rebase, assets & .d.ts deps', async () => {
  // 1. Multi-hop export type *, default exclusion, diamond external dedup.
  const r1 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export { C, default } from "pkg";\n',
      'src/left.ts': 'export type * from "./leaf";\n',
      'src/right.ts': 'export type * from "./leaf";\n',
      'src/index.ts': 'export * from "./left";\nexport * from "./right";\n',
    },
  });
  assert.equal(r1.diagnostics.length, 0);
  assert.match(r1.code, /export type \{ C \} from "pkg";/);
  assert.doesNotMatch(r1.code, /\bdefault\b/);
  assert.equal((r1.code.match(/from "pkg"/g) || []).length, 1);

  // 2. Named relay of external type through bridge module.
  const r2 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/bridge.ts': 'export type { T } from "pkg";\n',
      'src/index.ts': 'export type { T } from "./bridge";\n',
    },
  });
  assert.equal(r2.diagnostics.length, 0);
  assert.match(r2.code, /export type \{ T \} from "pkg";/);

  // 3. Semicolonless local export before inline import() and re-export.
  const r3 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export interface D { v: number; }\n',
      'src/other.ts': 'export type O = string;\n',
      'src/index.ts': 'type A = number\nexport type { A }\nexport type X = import("./dep").D\nexport type { O } from "./other"\n',
    },
  });
  assert.equal(r3.diagnostics.length, 0);
  assert.match(r3.code, /interface D/);
  assert.match(r3.code, /type O = string/);

  // 4. Template literal type with `${import("./dep").K}`.
  const r4 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export type K = "a" | "b";\n',
      'src/index.ts': 'export type T = `key-${import("./dep").K}`;\n',
    },
  });
  assert.equal(r4.diagnostics.length, 0);
  assert.match(r4.code, /type K = "a" \| "b"/);
  assert.match(r4.code, /type T = `key-\$\{K\}`/);

  // 5. Nested module relative external specifier is rebased relative to entry directory.
  const r5 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/nested/inner.ts': 'import type { Ext } from "./external";\nexport function f(x: Ext): Ext { return x; }\n',
      'src/index.ts': 'export { f } from "./nested/inner";\n',
    },
    external: ['./external'],
  });
  assert.equal(r5.diagnostics.length, 0);
  assert.match(r5.code, /from "\.\/nested\/external"/);

  // 6. Non-TS assets (.json / .css) and existing local .d.ts files work cleanly.
  const r6 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/data.json': '{"n": 1}',
      'src/style.css': 'body {}',
      'src/defs.d.ts': 'export interface Def { ok: boolean; }\n',
      'src/index.ts': 'import "./style.css";\nimport data from "./data.json";\nexport type { Def } from "./defs.js";\nexport const n: number = data.n;\n',
    },
  });
  assert.equal(r6.diagnostics.length, 0);
  assert.match(r6.code, /interface Def/);
  assert.match(r6.code, /export declare const n: number/);

  // 7. Symlink collision in buildDeclarations({ bundle: true }) is rejected.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-r2-sym-'));
  try {
    const outDir = path.join(tmp, 'dist');
    fs.mkdirSync(path.join(outDir, 'real'), { recursive: true });
    fs.symlinkSync(path.join(outDir, 'real'), path.join(outDir, 'alias'));
    await assert.rejects(
      () => buildDeclarations({
        bundle: true,
        entries: { 'alias/x': 'src/a.ts', 'real/x': 'src/b.ts' },
        files: {
          'src/a.ts': 'export const a: number = 1;\n',
          'src/b.ts': 'export const b: number = 2;\n',
        },
        outDir,
      }),
      /collision via symlink/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Astra R3 regressions: multi-hop relay+ns, type+value diamond merge, internal default non-leak, relayed external import, inline external rebase, default+named import, semicolonless .d.ts, template rename', async () => {
  // 1. Multi-hop named external relay + `export * as api` through `export *`
  const r1 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export type { A } from "pkg";\nexport const v: number = 1;\n',
      'src/mid.ts': 'export type { A } from "./leaf";\nexport * as api from "./leaf";\n',
      'src/index.ts': 'export * from "./mid";\n',
    },
  });
  assert.equal(r1.diagnostics.length, 0);
  assert.match(r1.code, /export type \{ A \} from "pkg";/);
  assert.match(r1.code, /namespace api/);

  // 2. Diamond with `export type *` on left and `export *` on right merges to value export (no TS2300 duplicate)
  const r2 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export { C } from "pkg";\n',
      'src/left.ts': 'export type * from "./leaf";\n',
      'src/right.ts': 'export * from "./leaf";\n',
      'src/index.ts': 'export * from "./left";\nexport * from "./right";\n',
    },
  });
  assert.equal(r2.diagnostics.length, 0);
  assert.match(r2.code, /export \{ C \} from "pkg";/);
  assert.equal((r2.code.match(/from "pkg"/g) || []).length, 1);

  // 3. Internal `export { C as default }` does NOT leak through `export *`
  const r3 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export class C {}\n',
      'src/mid.ts': 'export { C as default } from "./leaf";\nexport const ok: number = 1;\n',
      'src/index.ts': 'export * from "./mid";\n',
    },
  });
  assert.equal(r3.diagnostics.length, 0);
  assert.doesNotMatch(r3.code, /\bdefault\b/);

  // 4. Entry importing a relayed external type from mid
  const r4 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/mid.ts': 'export type { A } from "pkg";\n',
      'src/index.ts': 'import type { A } from "./mid";\nexport interface Box { a: A; }\n',
    },
  });
  assert.equal(r4.diagnostics.length, 0);
  assert.match(r4.code, /import type \{ A \} from "pkg";/);
  assert.match(r4.code, /interface Box \{ a: A; \}/);

  // 5. Inline external `import("./ext").A` rebased from nested dir
  const r5 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/sub/main.ts': 'export type Alias = import("./ext").A;\n',
      'src/index.ts': 'export type { Alias } from "./sub/main";\n',
    },
    external: ['./ext'],
  });
  assert.equal(r5.diagnostics.length, 0);
  assert.match(r5.code, /import\("\.\/sub\/ext"\)\.A/);

  // 6. Combined default + named internal import `import C, { A } from "./leaf"`
  const r6 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export default class C {}\nexport interface A { x: number; }\n',
      'src/index.ts': 'import C, { A } from "./leaf";\nexport function f(c: C, a: A): C { return c; }\n',
    },
  });
  assert.equal(r6.diagnostics.length, 0);
  assert.doesNotMatch(r6.code, /from "\.\/leaf"/);

  // 7. Semicolonless existing `.d.ts` declarations
  const r7 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.d.ts': 'export type A = string\nexport type B = number\n',
      'src/index.ts': 'export type { A, B } from "./dep";\n',
    },
  });
  assert.equal(r7.diagnostics.length, 0);
  assert.match(r7.code, /type A = string/);
  assert.match(r7.code, /type B = number/);

  // 8. Name collision rename does NOT corrupt template literal static text `T-${T}`
  const r8 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export type T = "x";\nexport type Tag = `T-${T}`;\n',
      'src/index.ts': 'import type { Tag } from "./dep";\nexport type T = number;\nexport type Out = [T, Tag];\n',
    },
  });
  assert.equal(r8.diagnostics.length, 0);
  assert.match(r8.code, /`T-\$\{T\$1\}`/);
});

test('Astra R4 regressions: internal class diamond value promotion, explicit export shadows star external, bare typeof import() rebase, nested template literal', async () => {
  // 1. Internal class diamond: `export type *` on left + `export *` on right -> value export wins
  const r1 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/leaf.ts': 'export class C { n: number = 1; }\n',
      'src/left.ts': 'export type * from "./leaf";\n',
      'src/right.ts': 'export * from "./leaf";\n',
      'src/index.ts': 'export * from "./left";\nexport * from "./right";\n',
    },
  });
  assert.equal(r1.diagnostics.length, 0);
  assert.doesNotMatch(r1.code, /export type \{ C \}/);
  assert.match(r1.code, /export declare class C|export \{ C \}/);

  // 2. Explicit entry export shadows star-propagated external re-export (no duplicate TS2484)
  const r2 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/mid.ts': 'export type { A } from "pkg";\n',
      'src/index.ts': 'export * from "./mid";\nexport type A = string;\n',
    },
  });
  assert.equal(r2.diagnostics.length, 0);
  assert.doesNotMatch(r2.code, /from "pkg"/);
  assert.match(r2.code, /export type A = string/);

  // 3. Memberless `typeof import("./ext")` rebased from nested directory
  const r3 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/sub/mod.d.ts': 'export type Mod = typeof import("./ext");\n',
      'src/index.ts': 'export type { Mod } from "./sub/mod";\n',
    },
    external: ['./ext'],
  });
  assert.equal(r3.diagnostics.length, 0);
  assert.match(r3.code, /typeof import\("\.\/sub\/ext"\)/);

  // 4. Nested template literal `${`T-${T}`}` does not corrupt inner static text `T-`
  const r4 = await bundleDeclarations({
    entry: 'src/index.ts',
    files: {
      'src/dep.ts': 'export type T = "x";\nexport type Nested = `T-${`T-${T}`}`;\n',
      'src/index.ts': 'import type { Nested } from "./dep";\nexport type T = number;\nexport type Out = [T, Nested];\n',
    },
  });
  assert.equal(r4.diagnostics.length, 0);
  assert.match(r4.code, /`T-\$\{`T-\$\{T\$1\}`\}`/);
});

test('bundleDeclarationsSync keeps non-ASCII exports, inlined global scripts and merged declarations', () => {
  const unicode = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: { 'src/index.ts': "export const 日本語: string = 'x';\nexport { 日本語 as alias };\n" },
  });
  assert.deepEqual(unicode.diagnostics, []);
  assert.match(unicode.code, /export declare const 日本語: string;/);
  assert.doesNotMatch(unicode.code, /^export \{\};$/m);

  const sideEffect = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: {
      'src/index.ts': "import './augment';\nimport './global';\nimport 'some-pkg/register';\nexport const a: string = 'x';\n",
      'src/augment.ts': 'declare global { interface Window { fromModule: string } }\nexport {};\n',
      'src/global.ts': 'interface Window { fromScript: string }\n',
    },
  });
  assert.deepEqual(sideEffect.diagnostics, []);
  assert.doesNotMatch(sideEffect.code, /import '\.\/(augment|global)'/);
  assert.match(sideEffect.code, /import 'some-pkg\/register';/);
  assert.match(sideEffect.code, /fromModule: string/);
  assert.match(sideEffect.code, /declare global \{\n\s*interface Window \{\n\s+fromScript: string;/);

  const merged = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: { 'src/index.ts': 'export interface 名 { a: string }\nexport interface 名 { b: number }\nexport enum Flag { 名 = 1 }\n' },
  });
  assert.deepEqual(merged.diagnostics, []);
  assert.doesNotMatch(merged.code, /\$1/);
  assert.equal((merged.code.match(/export interface 名/g) || []).length, 2);
});

test('bundleDeclarationsSync: global script references, multi-line literal types and type-only merged exports', () => {
  const shadow = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: { 'src/index.ts': 'import "./global";\nexport interface Date { tag: string }\n', 'src/global.ts': 'interface Window { startAt: Date }\n' },
  });
  assert.deepEqual(shadow.diagnostics, []);
  assert.match(shadow.code, /export type \{ Date\$1 as Date \}|Date\$1 as Date/);
  assert.match(shadow.code, /declare global \{\ninterface Window \{\n\s+startAt: Date;/);

  const literal = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: { 'src/index.ts': 'import "./global";\nexport const a: string = "x";\n', 'src/global.ts': 'type Message = `hello\nworld`;\n' },
  });
  assert.deepEqual(literal.diagnostics, []);
  assert.ok(literal.code.includes('`hello\nworld`'), literal.code);

  const typeOnly = bundleDeclarationsSync({
    entry: 'src/index.ts',
    files: { 'src/index.ts': 'export type { X } from "./dep";\n', 'src/dep.ts': 'export interface X { a: string }\nexport const X: number = 1;\n' },
  });
  assert.deepEqual(typeOnly.diagnostics, []);
  assert.doesNotMatch(typeOnly.code, /^export (?:declare )?(?:interface|const) X/m);
  assert.match(typeOnly.code, /export type \{ X \};/);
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

test('project and bundle outputs respect filesystem case sensitivity before writing', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-case-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const a = path.join(tmp, 'Foo.ts');
  const b = path.join(tmp, 'foo.tsx');
  fs.writeFileSync(a, 'export type A = string;\n');
  fs.writeFileSync(b, 'export type B = number;\n');
  for (const bundle of [false, true]) {
    const outDir = path.join(tmp, bundle ? 'bundle' : 'project');
    const run = () => bundle
      ? buildDeclarations({ bundle: true, entries: { Foo: a, foo: b }, outDir })
      : emitProject({ inputs: [a, b], rootDir: tmp, outDir });
    if (fs.existsSync(path.join(tmp, 'foo.ts'))) {
      await assert.rejects(run, /Output path collision/);
      assert.deepEqual(fs.readdirSync(outDir), []);
    } else {
      await run();
      assert.deepEqual(fs.readdirSync(outDir).sort(), ['Foo.d.ts', 'foo.d.ts']);
    }
  }
});

test('JSX re-exports prefer .tsx then .ts then .d.ts', async () => {
  const files: Record<string, string> = { 'src/index.ts': 'export * from "./dep.jsx";\n' };
  for (const [ext, name] of [['d.ts', 'Declaration'], ['ts', 'Source'], ['tsx', 'Component']] as const) {
    files[`src/dep.${ext}`] = `export type ${name} = string;\n`;
    const result = await bundleDeclarations({ entry: 'src/index.ts', files });
    assert.ok(result.files.includes(`src/dep.${ext}`));
    assert.match(result.code, new RegExp(`type ${name} = string`));
  }
});

test('disk caches check contents even when size and mtime are unchanged', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const entry = path.join(tmp, 'index.ts');
  const outDir = path.join(tmp, 'types');
  const cache = createDtsCache();
  const project = () => emitProject({ inputs: [entry], rootDir: tmp, outDir, cache });
  const write = (name: string) => {
    fs.writeFileSync(entry, `export type ${name} = string;\n`);
    fs.utimesSync(entry, 1700000000, 1700000000);
  };
  write('A');
  await project();
  assert.equal((await project()).cacheHits, 1);
  write('B');
  assert.equal((await project()).cacheMisses, 1);
  assert.match(fs.readFileSync(path.join(outDir, 'index.d.ts'), 'utf8'), /type B/);
  write('C');
  assert.match(bundleDeclarationsSync({ entry, cache }).code, /type C/);
  write('D');
  assert.match((await bundleDeclarations({ entry, cache })).code, /type D/);
});

for (const bundle of [false, true]) {
  test(`reject hard-linked declaration outputs before writing (bundle=${bundle})`, async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-links-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const outDir = path.join(tmp, 'types');
    fs.mkdirSync(outDir);
    const entries = ['first', 'x', 'y'].map(name => {
      const file = path.join(tmp, name + '.ts');
      fs.writeFileSync(file, `export type T = "${name}";`);
      return file;
    });
    fs.writeFileSync(path.join(outDir, 'x.d.ts'), 'original');
    fs.linkSync(path.join(outDir, 'x.d.ts'), path.join(outDir, 'y.d.ts'));
    await assert.rejects(bundle
      ? buildDeclarations({ bundle, entries, outDir })
      : emitProject({ inputs: entries, rootDir: tmp, outDir }), /Output path collision/);
    assert.equal(fs.readFileSync(path.join(outDir, 'x.d.ts'), 'utf8'), 'original');
    assert.equal(fs.existsSync(path.join(outDir, 'first.d.ts')), false);
  });
}

test('extensionless re-exports prefer TSX and declarations over MTS and CTS', async () => {
  const { default: core } = await import('../dist/assemble-core.cjs');
  for (const base of ['dep', 'dep/index']) {
    for (const ext of ['.ts', '.tsx', '.d.ts']) {
      const files = {
        'main.ts': 'export type { T } from "./dep";',
        [base + '.mts']: 'export type T = number;',
        [base + '.cts']: 'export type T = boolean;',
        [base + '.d.ts']: 'export type T = never;',
        [base + ext]: 'export type T = string;',
      };
      const graph = core.discoverGraph('main.ts', files);
      assert.deepEqual(graph.diagnostics, []);
      assert.ok(graph.sources.has(base + ext));
      const result = bundleDeclarationsSync({ entry: 'main.ts', files });
      assert.deepEqual(result.diagnostics, []);
      assert.match(result.code!, /type T = string/);
    }
  }
});

test('escaped re-export specifiers resolve and bundle using the decoded path', () => {
  for (const spec of [String.raw`./d\u0065p.js`, String.raw`./d\u{65}p.js`, String.raw`./d\x65p.js`]) {
    const result = bundleDeclarationsSync({ entry: 'main.ts', files: {
      'main.ts': `export type { T } from "${spec}";`,
      'dep.ts': 'export type T = string;',
    } });
    assert.deepEqual(result.diagnostics, []);
    assert.match(result.code!, /type T = string/);
  }
});
