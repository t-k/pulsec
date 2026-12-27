import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { typecheckSingleDts } from '../../../test/typecheck-single-dts.mts';
import { buildDeclarations, bundleDeclarationsSync, createDtsCache, FastModuleResolver } from '../dist/index.mjs';
import pulsecDts from '../dist/vite-plugin.mjs';

// Coverage ledger: existing tests cover ordinary imports, disk projects and equal output paths.
// ## 対象ファイル
// dts-assemble.cts / assemble-core.cts (#27–30), resolver.cts (#30), bundler.cts (#31–33), bin/pulsec-dts.mts (#33).
// ## PICT
// not_applicable: independent examples with at most two axes per obligation (input and consumer).
// ## TLA+
// not_applicable: static name resolution, source selection and output plan validation.
function bundle(main: string, deps: Record<string, string>) {
  const result = bundleDeclarationsSync({ entry: 'main.d.ts', files: { 'main.d.ts': main, ...deps } });
  assert.deepEqual(result.diagnostics, []);
  return result.code!;
}

test('inline imports retain the dependency type inside a generic declaration', () => {
  const code = bundle('export type Pair<T> = [import("./dep").T, T];', { 'dep.d.ts': 'export type T = 1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const pair: import("./bundle").Pair<2> = [1, 2];' }).map(d => d.messageText), []);
});

test('inline imports through external re-exports introduce a binding', () => {
  const code = bundle('export type API = import("./relay").Remote;', { 'relay.d.ts': 'export type { Remote } from "lib";' });
  assert.deepEqual(typecheckSingleDts(code, { 'remote-ambient.d.ts': 'declare module "lib" { export type Remote = 1; }' }).map(d => d.messageText), []);
});

test('combined default and namespace imports become standalone declarations', () => {
  const code = bundle('import D, * as ns from "./dep";\nexport type API = [D, ns.T];', {
    'dep.d.ts': 'export default interface D { id: number; }\nexport type T = 1;',
  });
  assert.doesNotMatch(code, /\.\/dep/);
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const api: import("./bundle").API = [{id: 1}, 1];' }).map(d => d.messageText), []);
});

test('standard directory index precedes extensionless ESM fallback on disk and in memory', t => {
  const files = { 'dep.d.mts': 'export type T = 2;', 'dep/index.d.ts': 'export type T = 1;' };
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'dep'));
  for (const [name, code] of Object.entries(files)) fs.writeFileSync(path.join(root, name), code);
  assert.equal(new FastModuleResolver().resolve(path.join(root, 'main.ts'), './dep').path, path.join(root, 'dep/index.d.ts').replaceAll('\\', '/'));
  assert.equal(new FastModuleResolver({ fileMap: files }).resolve('main.ts', './dep').path, 'dep/index.d.ts');
  assert.match(bundle('export type { T } from "./dep";', files), /T\s*=\s*1/);
});

function temporaryRoot(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('unbundled Vite projects read virtual inputs and cache their contents', async t => {
  const root = temporaryRoot(t);
  const files = { 'src/a.ts': 'export type A = 1;', 'src/sub/b.ts': Buffer.from('export type B = 2;') };
  const cache = createDtsCache();
  const plugin = pulsecDts({ bundle: false, files, cache });
  plugin.configResolved({ root, build: { outDir: 'dist' } });
  await plugin.closeBundle();
  assert.match(fs.readFileSync(path.join(root, 'dist/sub/b.d.ts'), 'utf8'), /B\s*=\s*2/);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export type A = 0;');
  files['src/a.ts'] = 'export type A = 3;';
  await plugin.closeBundle();
  assert.match(fs.readFileSync(path.join(root, 'dist/a.d.ts'), 'utf8'), /A\s*=\s*3/);
  assert.equal(cache.stats.hits, 1);
});

test('a single out requires one bundle entry', async t => {
  const out = path.join(temporaryRoot(t), 'index.d.ts');
  const files = { 'a.ts': 'export type A = 1;', 'b.ts': 'export type B = 2;' };
  await assert.rejects(buildDeclarations({ bundle: true, entries: Object.keys(files), files, out }), /out.*one entry/i);
  assert.equal(fs.existsSync(out), false);
});

for (const mode of ['project', 'bundle', 'cli']) {
  test(mode + ' rejects file/directory conflicts before writing any declaration', async t => {
    const root = temporaryRoot(t);
    const inputs = path.join(root, 'src');
    const outDir = path.join(root, 'dist');
    fs.mkdirSync(path.join(inputs, 'a.d.ts'), { recursive: true });
    for (const file of ['0.ts', 'a.ts', 'a.d.ts/child.ts']) fs.writeFileSync(path.join(inputs, file), 'export type T = 1;');
    if (mode === 'cli') {
      const cli = fileURLToPath(new URL('../../../dist/bin/pulsec-dts.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [cli, '--out-dir', outDir, inputs], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Output path collision/);
    } else {
      const entries = { 'a.d.ts/child': path.join(inputs, 'a.d.ts/child.ts'), a: path.join(inputs, 'a.ts') };
      await assert.rejects(buildDeclarations({ bundle: mode === 'bundle', inputs, entries, outDir }), /Output path collision/);
    }
    assert.deepEqual(fs.existsSync(outDir) ? fs.readdirSync(outDir) : [], []);
  });
}

test('inline imports avoid method type parameters including generated alias suffixes', () => {
  const code = bundle('export interface API { pair<T, T$1>(): [import("./dep").T, T, T$1]; }', { 'dep.d.ts': 'export type T = 1;' });
  const use = 'declare const api: import("./bundle").API; const pair: [1, 2, 3] = api.pair<2, 3>();';
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': use }).map(d => d.messageText), []);
});

test('unbundled Vite resolves explicit virtual file inputs against the project root', async t => {
  const root = temporaryRoot(t);
  const plugin = pulsecDts({ bundle: false, inputs: 'main.ts', files: { 'main.ts': 'export type T = 1;' } });
  plugin.configResolved({ root });
  await plugin.closeBundle();
  assert.match(fs.readFileSync(path.join(root, 'dist/main.d.ts'), 'utf8'), /T\s*=\s*1/);
});
