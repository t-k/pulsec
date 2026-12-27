import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FastModuleResolver, loadTsconfig } from '../dist/index.mjs';

test('FastModuleResolver resolves relative, TS ESM .js->.ts, index.ts, tsconfig paths, and externals', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-res-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src/utils'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/index.ts'), 'export const x: number = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src/helper.ts'), 'export const h: number = 2;\n');
    fs.writeFileSync(path.join(tmp, 'src/utils/index.ts'), 'export const u: number = 3;\n');
    fs.writeFileSync(path.join(tmp, 'shared/core.ts'), 'export type Core = string;\n');
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@shared/*': ['shared/*'] },
        },
      }),
    );

    const tc = loadTsconfig(path.join(tmp, 'tsconfig.json'));
    const resolver = new FastModuleResolver({
      tsconfig: tc,
      external: ['lodash', /^@ext\//],
    });
    const entry = path.join(tmp, 'src/index.ts');

    const r1 = resolver.resolve(entry, './helper');
    assert.equal(r1.external, false);
    assert.equal(r1.path, path.join(tmp, 'src/helper.ts').replaceAll('\\', '/'));

    const r2 = resolver.resolve(entry, './helper.js');
    assert.equal(r2.external, false);
    assert.equal(r2.path, r1.path);

    const r3 = resolver.resolve(entry, './utils');
    assert.equal(r3.external, false);
    assert.equal(r3.path, path.join(tmp, 'src/utils/index.ts').replaceAll('\\', '/'));

    const r4 = resolver.resolve(entry, '@shared/core');
    assert.equal(r4.external, false);
    assert.equal(r4.path, path.join(tmp, 'shared/core.ts').replaceAll('\\', '/'));

    const r5 = resolver.resolve(entry, 'lodash/fp');
    assert.equal(r5.external, true);
    assert.equal(r5.path, null);

    const r6 = resolver.resolve(entry, '@ext/pkg');
    assert.equal(r6.external, true);
    assert.equal(r6.path, null);

    const r7 = resolver.resolve(entry, './missing');
    assert.equal(r7.external, false);
    assert.equal(r7.path, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('multiple extends preserve the paths origin unless a final baseUrl takes precedence', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-paths-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const dir of ['lib', 'strict', 'app']) fs.mkdirSync(path.join(tmp, dir));
  fs.writeFileSync(path.join(tmp, 'lib/base.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }));
  fs.writeFileSync(path.join(tmp, 'strict/options.json'), '{"compilerOptions":{"strict":true}}');
  const config = path.join(tmp, 'tsconfig.json');
  for (const dir of ['lib', 'app']) {
    const target = path.join(tmp, dir, 'dep.ts');
    fs.writeFileSync(target, 'export type Dep = string;');
    fs.writeFileSync(config, JSON.stringify({
      extends: ['./lib/base.json', './strict/options.json'],
      compilerOptions: dir === 'app' ? { baseUrl: './app' } : {},
    }));
    const tsconfig = loadTsconfig(config);
    assert.equal(tsconfig.pathsBaseDir, path.dirname(target));
    const resolver = new FastModuleResolver({ tsconfig });
    assert.equal(resolver.resolve(path.join(tmp, 'index.ts'), '@/dep').path, target.replaceAll('\\', '/'));
  }
});

test('global and sticky externals match independently across importers', () => {
  for (const external of [/^\.\/dep$/g, /^\.\/dep$/y]) {
    const resolver = new FastModuleResolver({ external });
    for (const from of ['a.ts', 'b.ts']) assert.equal(resolver.resolve(from, './dep').external, true);
  }
});

test('dynamic imports require a complete literal argument and decode escapes', async () => {
  const { default: resolver } = await import('../dist/resolver.cjs');
  assert.deepEqual(resolver.extractModuleSpecifiers(String.raw`
    import("./views/" + name + ".js");
    import("./a.js" /* end */);
    import('./b.json' /* options */, { with: { type: "json" } });
    import("a\\b");
  `), ['./a.js', './b.json', 'a\\b']);
});

test('relative directory intent and explicit declaration extensions survive normalization', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-relative-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'q'));
  const files = Object.fromEntries(['q.d.ts', 'q/index.d.ts', 'lib.ts', 'lib.tsx', 'other.tsx', 'other.d.ts', 'lib.mts', 'lib.cts', 'lib.d.ts', 'lib.d.mts', 'lib.d.cts'].map(name => [name, '']));
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(root, name), '');
  const disk = new FastModuleResolver();
  const memory = new FastModuleResolver({ fileMap: files });
  for (const [from, spec] of [['q/main.ts', '.'], ['q/sub/main.ts', '..']]) {
    assert.equal(memory.resolve(from, spec).path, 'q/index.d.ts');
    assert.equal(disk.resolve(path.join(root, from), spec).path, path.join(root, 'q/index.d.ts').replaceAll('\\', '/'));
  }
  for (const [spec, expected] of Object.entries({
    './q/.': 'q/index.d.ts', './q/': 'q/index.d.ts', './q/sub/..': 'q/index.d.ts',
    './lib.d.ts': 'lib.ts', './other.d.ts': 'other.tsx', './lib.d.mts': 'lib.mts', './lib.d.cts': 'lib.cts',
  })) {
    assert.equal(memory.resolve('main.ts', spec).path, expected);
    assert.equal(disk.resolve(path.join(root, 'main.ts'), spec).path, path.join(root, expected).replaceAll('\\', '/'));
  }
});
