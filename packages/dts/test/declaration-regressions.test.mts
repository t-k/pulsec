import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { typecheckSingleDts } from '../../../test/typecheck-single-dts.mts';
import { buildDeclarations, bundleDeclarationsSync, createDtsCache, FastModuleResolver } from '../dist/index.mjs';
import pulsecDts from '../dist/vite-plugin.mjs';

// Coverage ledger: existing tests cover ordinary imports, disk projects and equal output paths.
// ## 対象ファイル
// Phase 2.2 checks src/dts-assemble.cts and packages/dts/src/assemble-core.cts.
// Round 14 checks both assemblers and packages/dts/src/resolver.cts for whitespace after from in named re-exports.
// Round 13 checks both assemblers for capture with U+0085, U+200B, U+3000 and U+00A0 in key and value queries, extending the ASCII cases.
// Round 10 extends value parameter capture to index signatures across declaration forms and key types.
// Extend the separate namespace, generic and value tests to compare captured and free sites in one declaration.
// Check ambiguous and simple head renames with the compiler unavailable.
// Round 6 extends the same assemblers, resolver and Vite plugin with nested bindings, star imports, UMD, templates, import assignments, relative probes and disk inputs.
// Round 5 covers src/dts-assemble.cts and packages/dts/src/{assemble-core,assemble,bundler}.cts, vite-plugin.mts, packages/dts/index.d.{ts,cts} and bin/pulsec-dts.mts.
// Extend generic capture and ordinary imports to value bindings, globals, declarators, multiline queries, namespaces and CommonJS (#34–41).
// Check loader compatibility, mutable inputs, config fallback, both public types and existing path conflicts (#42–46).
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

for (const [label, ws] of [['U+0085', '\u0085'], ['U+200B', '\u200b']]) {
  test(`named re-exports resolve with ${label} after from`, () => {
    const source = `export { T } from${ws}"./dep";`;
    const { extractModuleSpecifiers } = createRequire(import.meta.url)('../dist/resolver.cjs');
    assert.deepEqual(extractModuleSpecifiers(source), ['./dep']);
    const code = bundle(source, { 'dep.d.ts': 'export type T = 1;' });
    assert.doesNotMatch(code, /\.\/dep/);
    assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const t: import("./bundle").T = 1;' }).map(d => d.messageText), []);
  });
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

test('inline typeof avoids parameter capture', () => {
  const code = bundle('export declare function f(v: 2): typeof import("./dep").v;', { 'dep.d.ts': 'export declare const v: 1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'import { f } from "./bundle"; const n: 1 = f(2);' }).map(d => d.messageText), []);
});

for (const header of ['interface A', 'declare class A', 'type A =']) {
  for (const [key, lookup] of [['string', '"key"'], ['number', '0'], ['symbol', 'symbol'], ['`data-${string}`', '"data-x"']]) {
    test(`index signature avoids value capture in ${header} for ${key}`, () => {
      const code = bundle(`export ${header} { [T: ${key}]: typeof import("./dep").T; }`, {
        'dep.d.ts': 'export declare const T: 1;',
      });
      assert.deepEqual(typecheckSingleDts(code, {
        'use.ts': `declare const value: import("./bundle").A[${lookup}]; const n: 1 = value;`,
      }).map(d => d.messageText), []);
    });
  }
}

test('index signature avoids value capture in the key type', () => {
  const code = bundle('export interface A { [T: typeof import("./dep").T]: 1; }', {
    'dep.d.ts': 'export declare const T: string;',
  });
  assert.deepEqual(typecheckSingleDts(code, {
    'use.ts': 'declare const a: import("./bundle").A; const n: 1 = a.key;',
  }).map(d => d.messageText), []);
});

for (const [label, space] of [['U+0085', '\u0085'], ['U+200B', '\u200b'], ['U+3000', '\u3000'], ['U+00A0', '\u00a0']]) {
  for (const position of ['key', 'value']) {
    test(`index signature avoids capture with ${label} in the ${position} type`, () => {
      const query = `typeof${space}import("./dep").T`;
      const signature = position === 'key' ? `[T: ${query}]: 1` : `[T: string]: ${query}`;
      const code = bundle(`export interface A { ${signature}; }`, {
        'dep.d.ts': position === 'key' ? 'export declare const T: string;' : 'export declare const T: 1;',
      });
      assert.deepEqual(typecheckSingleDts(code, {
        'use.ts': 'declare const a: import("./bundle").A; const n: 1 = a.key;',
      }).map(d => d.messageText), []);
    });
  }
}

test('index signature parameters leave sibling queries and type names free', () => {
  const code = bundle(`export interface A {
    [T: string]: import("./dep").T
    [key: number]: typeof import("./dep").T
  }`, { 'dep.d.ts': 'export type T = number; export declare const T: 1;' });
  assert.match(code, /\[T: string\]: T\s+\[key: number\]: typeof T/);
});

test('external re-exports preserve global references', () => {
  const code = bundle('export type API = [Date, import("./relay").Date];', { 'relay.d.ts': 'export type { Date } from "lib";' });
  assert.deepEqual(typecheckSingleDts(code, {
    'lib-ambient.d.ts': 'declare module "lib" { export type Date = 1; }',
    'use.ts': 'const api: import("./bundle").API = [new Date(), 1];',
  }).map(d => d.messageText), []);
});

for (const name of ['a', 'b']) test('only re-export declarator ' + name, () => {
  const code = bundle('export { ' + name + ' } from "./dep";', { 'dep.d.ts': 'export declare const a: Map<1, 2>, b: 2;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': `type Keys = keyof typeof import("./bundle"); const keys: Record<Keys, 1> = { ${name}: 1 };` }).map(d => d.messageText), []);
  assert.match(code, new RegExp('export declare const ' + name));
});

test('line break before inline import', () => {
  assert.match(bundle('export type API =\n  import("./dep").T;', { 'dep.d.ts': 'export type T = 1;' }), /API\s*=\s*T;/);
});

test('inline import discovers namespace members', () => {
  const code = bundle('export type API = import("./relay").NS.T;', { 'relay.d.ts': 'export * as NS from "./leaf";', 'leaf.d.ts': 'export type T = 1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const n: import("./bundle").API = 1;' }).map(d => d.messageText), []);
});

test('relative import equals fails explicitly', () => {
  const result = bundleDeclarationsSync({ entry: 'main.d.ts', files: {
    'main.d.ts': 'import D = require("./dep.cjs"); export type API = D.T;', 'dep.d.cts': 'export type T = 1;',
  } });
  assert.equal(result.diagnostics[0]?.code, 'UNSUPPORTED_IMPORT_TYPE');
});

test('CommonJS assignment survives without an ESM marker', () => {
  const code = bundle('declare function f():1; export = f;', {});
  assert.match(code, /export = f;/);
  assert.doesNotMatch(code, /export \{\}/);
});

test('type arguments do not force a rename', () => {
  assert.doesNotMatch(bundle('type Local=1; export type API=[Array<Local>,import("./dep").T];', { 'dep.d.ts': 'export type T=1;' }), /Local\$/);
});

test('loader skips graph version two and accepts newer versions', async () => {
  const { loadSharedAssemble } = (await import('../dist/assemble.cjs')).default;
  const shared = { symbolGraphVersion: 2, assembleBundle() {} };
  assert.equal(loadSharedAssemble(() => ({ __internal: shared })).symbolGraphVersion, 3);
  shared.symbolGraphVersion = 4;
  assert.equal(loadSharedAssemble(() => ({ __internal: shared })), shared);
});

test('emit snapshots mutable virtual input for the cache', async t => {
  const root = temporaryRoot(t);
  const input = path.join(root, 'main.ts');
  const source = Buffer.from('export type T=1;');
  const options = { bundle: false, rootDir: root, inputs: input, outDir: path.join(root, 'dist'), files: { [input]: source }, cache: createDtsCache() };
  const first = buildDeclarations(options);
  source.write('export type T=2;');
  await first;
  const output = path.join(options.outDir, 'main.d.ts');
  assert.match(fs.readFileSync(output, 'utf8'), /T\s*=\s*1/);
  await buildDeclarations(options);
  assert.match(fs.readFileSync(output, 'utf8'), /T\s*=\s*2/);
});

test('Vite root survives a config without rootDir', async t => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
  const plugin = pulsecDts({ bundle: false, tsconfig: 'tsconfig.json', inputs: 'main.ts', files: { 'main.ts': 'export type T=1;' } });
  plugin.configResolved({ root });
  await plugin.closeBundle();
  assert.ok(fs.existsSync(path.join(root, 'dist/main.d.ts')));
});

for (const ext of ['ts', 'cts']) test('emitProject accepts virtual files in d.' + ext, () => {
  const source = fs.readFileSync(new URL('../index.d.' + ext, import.meta.url), 'utf8');
  assert.match(source, /interface EmitProjectOptions\s*\{[^}]*files\?: Record<string, string \| Uint8Array>/);
});

for (const mode of ['project', 'bundle', 'cli']) for (const parent of [false, true]) {
  test(mode + ' preflights existing ' + (parent ? 'file parent' : 'directory destination'), async t => {
    const root = temporaryRoot(t);
    const inputs = path.join(root, 'src');
    const outDir = path.join(root, 'dist');
    fs.mkdirSync(path.join(inputs, 'z'), { recursive: true });
    fs.mkdirSync(outDir);
    if (parent) fs.writeFileSync(path.join(outDir, 'z'), 'keep');
    else fs.mkdirSync(path.join(outDir, 'z.d.ts'));
    const entries = { '0': path.join(inputs, '0.ts'), [parent ? 'z/child' : 'z']: path.join(inputs, parent ? 'z/child.ts' : 'z.ts') };
    for (const file of Object.values(entries)) fs.writeFileSync(file, 'export type T = 1;');
    if (mode === 'cli') {
      const cli = fileURLToPath(new URL('../../../dist/bin/pulsec-dts.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [cli, '--out-dir', outDir, inputs], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Output path collision/);
    } else {
      await assert.rejects(buildDeclarations({ bundle: mode === 'bundle', inputs, entries, outDir }), /Output path collision/);
    }
    assert.equal(fs.existsSync(path.join(outDir, '0.d.ts')), false);
  });
}

test('single bundle outputs preflight directory destinations in both APIs', async t => {
  const root = temporaryRoot(t);
  const entry = path.join(root, 'main.ts');
  fs.writeFileSync(entry, 'export type T = 1;');
  await assert.rejects(buildDeclarations({ bundle: true, entry, out: root }), /Output path collision/);
  const cli = fileURLToPath(new URL('../../../dist/bin/pulsec-dts.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--bundle', '--out', root, entry], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Output path collision/);
});

for (const header of ['interface A', 'declare class A', 'type A =']) {
  test('multiline method conditional avoids capture in ' + header, () => {
    const code = bundle(`export ${header} {
      f<T>(): T extends
        Array<import("./dep").T> ? 1 : 2;
    }`, { 'dep.d.ts': 'export type T = 1;' });
    assert.deepEqual(typecheckSingleDts(code, {
      'use.ts': 'declare const a: import("./bundle").A; const n: 1 = a.f<1[]>();',
    }).map(d => d.messageText), []);
  });
}

for (const [kind, decl, use] of [
  ['multiline conditional', 'type A<T> = T extends\n  Array<import("./dep").T> ? 1 : 2;', 'const n: import("./bundle").A<1[]> = 1;'],
  ['infer', 'type A<X> = X extends infer T ? import("./dep").T : never;', 'const n: import("./bundle").A<2> = 1;'],
  ['mapped', 'type A = { [T in "x"]: import("./dep").T };', 'const n: import("./bundle").A = { x: 1 };'],
  ['class', 'default class<T> { value: import("./dep").T }', 'import C from "./bundle"; declare const c: C<2>; const n: 1 = c.value;'],
  ['function', 'default function<T>(): import("./dep").T;', 'import f from "./bundle"; const n: 1 = f<2>();'],
]) test('inline import avoids ' + kind + ' capture', () => {
  const code = bundle('export ' + decl, { 'dep.d.ts': 'export type T = 1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': use }).map(d => d.messageText), []);
});

test('external star import preserves the global Date', () => {
  const code = bundle('export type API = [Date, import("./relay").Date];', { 'relay.d.ts': 'export * from "lib";' });
  assert.deepEqual(typecheckSingleDts(code, {
    'lib-ambient.d.ts': 'declare module "lib" { export type Date = 1; }',
    'use.ts': 'const api: import("./bundle").API = [new Date(), 1];',
  }).map(d => d.messageText), []);
});

test('UMD exports the entry namespace', () => {
  const code = bundle('export as namespace Foo; declare function Foo(): 1; export = Foo;', {});
  assert.match(code, /export as namespace Foo;/);
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const n: 1 = Foo();' }).map(d => d.messageText), []);
});

test('nested template commas stay inside a declarator', () => {
  const code = bundle('export declare const x: `a${`b,c`}`, y: 2;', {});
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'import { x, y } from "./bundle"; const pair: ["ab,c", 2] = [x,y];' }).map(d => d.messageText), []);
});

test('import assignment rejects a paths alias and accepts explicit external relatives', t => {
  const root = temporaryRoot(t);
  const tsconfig = path.join(root, 'tsconfig.json');
  fs.writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { paths: { '@app/*': ['./*'] } } }));
  const entry = path.join(root, 'main.d.ts');
  fs.writeFileSync(path.join(root, 'dep.d.ts'), 'export type T = 1;');
  fs.writeFileSync(entry, 'import D = require("@app/dep"); export type API = D.T;');
  assert.equal(bundleDeclarationsSync({ entry, tsconfig }).diagnostics[0]?.code, 'UNSUPPORTED_IMPORT_TYPE');
  fs.writeFileSync(entry, 'import D = require("./dep"); export type API = D.T;');
  const result = bundleDeclarationsSync({ entry, external: ['./dep'] });
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.code!, /require\("\.\/dep"\)/);
});

test('unrelated value parameters need no TypeScript binder', () => {
  const old = process.env.PULSEC_TS_PATH;
  process.env.PULSEC_TS_PATH = path.resolve('missing-typescript-for-declaration-test');
  try {
    for (const member of ['U', 'T']) {
      const code = bundle('type Local = 1; export declare function f(Local: Local, T: Local): import("./dep").' + member + ';', {
        'dep.d.ts': 'export type ' + member + ' = 1;',
      });
      assert.doesNotMatch(code, /Local\$|T\$/);
    }
  } finally {
    if (old === undefined) delete process.env.PULSEC_TS_PATH;
    else process.env.PULSEC_TS_PATH = old;
  }
});

test('standalone declaration graph chooses directory indexes and implementation siblings', async () => {
  const { discoverGraph } = (await import('../dist/assemble-core.cjs')).default;
  const graph = discoverGraph('main.d.ts', {
    'main.d.ts': 'export * from "./q/."; export * from "./lib.d.ts"; export * from "./esm.d.mts"; export * from "./cjs.d.cts";',
    'q.d.ts': '', 'q/index.d.ts': '', 'lib.tsx': '', 'lib.d.ts': '', 'esm.mts': '', 'esm.d.mts': '', 'cjs.cts': '', 'cjs.d.cts': '',
  });
  assert.deepEqual(graph.diagnostics, []);
  assert.deepEqual(graph.order, ['q/index.d.ts', 'lib.tsx', 'esm.mts', 'cjs.cts', 'main.d.ts']);
});

test('relative external import assignment is based at the bundle entry', () => {
  const result = bundleDeclarationsSync({ entry: 'main.d.ts', external: ['./external'], files: {
    'main.d.ts': 'export type { API } from "./sub/api";',
    'sub/api.d.ts': 'import D = require("./external"); export type API = D.T;',
  } });
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.code!, /require\("\.\/sub\/external"\)/);
});

test('inline import avoids capture through renamed star exports', () => {
  const code = bundle('export type A<T> = import("./relay").Alias;', {
    'relay.d.ts': 'export * from "./dep";',
    'dep.d.ts': 'type T = 1; export { T as Alias };',
  });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const n: import("./bundle").A<2> = 1;' }).map(d => d.messageText), []);
});

// Round 7 coverage for both assemblers extends generic capture, UMD and relative import assignment tests.
test('namespace locals do not capture inline imports', () => {
  const code = bundle('export declare namespace N { export type T=2; export type A=import("./dep").T; }', { 'dep.d.ts': 'export type T=1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const a: import("./bundle").N.A = 1;' }).map(d => d.messageText), []);
});

test('reused external aliases avoid generic capture', () => {
  const code = bundle('import type {T as U} from "lib"; export type B=U; export type A<U>=import("./relay").T;', { 'relay.d.ts': 'export * from "lib";' });
  assert.deepEqual(typecheckSingleDts(code, {
    'remote-ambient.d.ts': 'declare module "lib" { export type T=1; }',
    'use.ts': 'import type {A,B} from "./bundle"; const a: [A<2>,B] = [1,1];',
  }).map(d => d.messageText), []);
});

test('UMD namespace keeps unselected declarators private', () => {
  const code = bundle('export as namespace Foo; export {x} from "./dep";', { 'dep.d.ts': 'export declare const x:1,y:2;' });
  assert.match(code, /export as namespace Foo/);
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'import {x} from "./bundle";\n// @ts-expect-error private\nimport {y} from "./bundle";' }).map(d => d.messageText), []);
});

test('star exports retain exported external import assignments', () => {
  const result = bundleDeclarationsSync({ entry: 'main.d.ts', external: ['./external'], files: {
    'main.d.ts': 'export * from "./sub/api";',
    'sub/api.d.ts': 'export import D=require("./external");',
  } });
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.code!, /export\s*(?:import D|\{\s*D\s*\})/);
});

test('relocated import assignments preserve directory indicators', () => {
  for (const suffix of ['/.', '/']) {
    const spec = './q' + suffix;
    const result = bundleDeclarationsSync({ entry: 'main.d.ts', external: [spec], files: {
      'main.d.ts': 'export type {API} from "./sub/api";',
      'sub/api.d.ts': `import D=require("${spec}"); export type API=D.T;`,
    } });
    assert.deepEqual(result.diagnostics, []);
    assert.ok(result.code!.includes(`"./sub/q${suffix}"`), result.code!);
  }
});

test('sibling method parameters do not force value renames', () => {
  const code = bundle('export interface API { a(T:2):void; b():typeof import("./dep").T; }', {
    'dep.d.ts': 'export declare const T:1; export type Ref=typeof T;',
  });
  assert.match(code, /b\(\):typeof T;/);
});

test('external type stars follow declarations beside implementation files', () => {
  const code = bundle('export * as ns from "./relay";', {
    'relay.d.ts': 'export type * from "lib";',
    'node_modules/lib/package.json': '{"types":"index.d.ts"}',
    'node_modules/lib/index.d.ts': 'export type {T} from "./leaf.d.ts";',
    'node_modules/lib/leaf.ts': 'export type T=1;',
    'node_modules/lib/leaf.d.ts': 'export type T=1;',
  });
  assert.deepEqual(typecheckSingleDts(code, {
    'remote-ambient.d.ts': 'declare module "lib" { export type T=1; }',
    'use.ts': 'const a: import("./bundle").ns.T = 1;',
  }).map(d => d.messageText), []);
});

test('inline alias selection follows each enclosing namespace and signature', () => {
  const code = bundle(`import type { T as U } from "lib";
export type Keep = U;
export declare namespace Outer {
  export type T = 2;
  export namespace Inner {
    export interface API {
      captured<U, T$1>(x: U): import("./relay").T;
      free(U: 2): void;
      sibling(): import("./relay").T;
    }
  }
}`, { 'relay.d.ts': 'export type { T } from "lib";' });
  assert.match(code, /sibling\(\): U;/);
  assert.deepEqual(typecheckSingleDts(code, {
    'remote-ambient.d.ts': 'declare module "lib" { export type T = 1; }',
    'use.ts': 'declare const api: import("./bundle").Outer.Inner.API; const pair: [1, 1] = [api.captured<3, 4>(3), api.sibling()];',
  }).map(d => d.messageText), []);
});

test('inline typeof isolates reused aliases across sibling signatures', () => {
  const code = bundle('import { v as U } from "lib"; export interface API { a(U:2):typeof import("./relay").v; b():typeof import("./relay").v; }',
    { 'relay.d.ts': 'export { v } from "lib";' });
  assert.match(code, /b\(\):typeof U;/);
  assert.doesNotMatch(code, /a\(U:2\):typeof U;/);
});

test('compiler-free renames reject ambiguous scopes and allow simple declaration heads', t => {
  const require = createRequire(import.meta.url);
  t.mock.method(require('../dist/ts-loader.cjs'), 'tryLoadTypeScript', () => ({ ts: null }));
  const { assembleBundle } = require('../dist/assemble-core.cjs');
  const assemble = (body: string) => {
    const files = { 'dep.d.ts': 'export type T = 1; ' + body, 'main.d.ts': 'export type T = 2; export { T as Other } from "./dep";' };
    return assembleBundle('main.d.ts', Object.keys(files), new Map(Object.entries(files)), files);
  };
  for (const body of [
    'declare global { interface Window { value: number } }',
    'declare module "lib" { interface API { value: T } }',
    'export namespace N { export namespace M { export type T = 3; } }',
  ]) {
    const result = assemble(body);
    assert.equal(result.code, null, body);
    assert.equal(result.diagnostics[0]?.code, 'UNSAFE_DECLARATION_RENAME');
    assert.match(result.diagnostics[0].message, /rename.*T.*scope/i);
  }
  assert.match(assemble('/* declare global {} */').code, /type T\$1 = 1/);
});

test('inline imports see merged namespaces and later variable declarators', () => {
  const code = bundle(`export declare namespace N { export type T = 2; }
export declare namespace N {
  export const first: 0, v: 2;
  export type Pair = [import("./dep").T, typeof import("./dep").v];
}`, { 'dep.d.ts': 'export type T = 1; export declare const v: 1;' });
  assert.deepEqual(typecheckSingleDts(code, { 'use.ts': 'const pair: import("./bundle").N.Pair = [1, 1];' }).map(d => d.messageText), []);
});

test('inline typeof respects destructured call parameters and newline-separated siblings', () => {
  const code = bundle(`import { v as U } from "lib";
export interface API {
  ({ key: U }: { key: 2 }): typeof import("./relay").v
  next(): typeof import("./relay").v
}`, { 'relay.d.ts': 'export { v } from "lib";' });
  assert.match(code, /next\(\): typeof U/);
  assert.deepEqual(typecheckSingleDts(code, {
    'remote-ambient.d.ts': 'declare module "lib" { export const v: 1; }',
    'use.ts': 'declare const f: import("./bundle").API; const n: 1 = f({ key: 2 });',
  }).map(d => d.messageText), []);
});
