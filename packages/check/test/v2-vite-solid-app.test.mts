import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const checkBin = process.env.PULSEC_C_OUT ?? path.join(rootDir, 'packages/check/build/pulsec-check-c');
const skipIfNoBin = !fs.existsSync(checkBin) ? 'pulsec-check-c binary not built' : false;

function makeTempProject(t, tsconfig, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-check-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

const compilerOptions = {
  strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noFallthroughCasesInSwitch: true,
  jsx: 'preserve', jsxImportSource: 'solid-js', module: 'ESNext', moduleResolution: 'bundler', noEmit: true,
  types: ['vite/client'], target: 'ES2022', declarationMap: false, inlineSources: false,
  inlineSourceMap: false, emitDeclarationOnly: false, preserveConstEnums: true, newLine: 'lf', mapRoot: '', sourceRoot: '',
};
const files = {
  'node_modules/vite/client.d.ts': `declare module "*.css" {}
declare module "*.svg" { const src: string; export default src; }
declare module "*?raw" { const src: string; export default src; }
interface ImportMetaEnv { readonly DEV: boolean }
interface ImportMeta { readonly env: ImportMetaEnv; readonly hot?: { accept(): void }; }`,
  'src/vite-env.d.ts': `interface ImportMetaEnv { readonly VITE_API_URL: string; }
declare module "*?url" { const src: string; export default src; }`,
  'node_modules/solid-js/index.d.ts': `export declare function createSignal<T>(value: T): [() => T, (value: T) => void];
export declare function For<T>(props: { each: T[]; children: (item: T) => JSX.Element }): JSX.Element;
export declare function Show(props: { when: boolean; children: JSX.Element }): JSX.Element;
export namespace JSX {
  interface Element {}
  interface ElementChildrenAttribute { children: {} }
  interface IntrinsicElements {
    button: { class?: string; "on:click"?: () => void; "prop:value"?: number; children?: string };
  }
}`,
  'node_modules/solid-js/jsx-runtime.d.ts': 'export { JSX } from "./index";',
  'src/app.css': '@import "tailwindcss";',
  'src/main.tsx': 'import { App } from "./App"; export const root = <App />;',
};
const app = `import { createSignal, For, Show } from "solid-js";
import "./app.css";
import logo from "./logo.svg";
import copy from "./about.md?raw";
import url from "./icon.png?url";
const api: string = import.meta.env.VITE_API_URL;
const items: string[] = [logo, copy, url, api];
const counter = createSignal(0);
function Button(props: { label: string; title?: string }) {
  return <button class="bg-blue-500 px-4" prop:value={counter[0]()} on:click={() => counter[1](1)}>{props.label}</button>;
}
export function App() {
  return <Show when={import.meta.env.DEV}><For each={items}>{item => <Button label={item} />}</For></Show>;
}
`;
function check(t, code, expected, extra = {}) {
  const dir = makeTempProject(t, { compilerOptions, include: ['src'] }, { ...files, 'src/App.tsx': code, ...extra });
  const r = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json'), '--json'], {
    encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(r.status, expected.length ? 1 : 0, r.stderr + r.stdout);
  const stats = JSON.parse(r.stderr);
  assert.equal(stats.Unsupported, 0);
  assert.equal(stats.Diagnostics, expected.length);
  assert.deepEqual(JSON.parse(r.stdout).map(d => [d.line, d.code]), expected);
}

test('Vite + Solid + Tailwind', { skip: skipIfNoBin }, t => check(t, app, []));
test('Vite + Solidの厳格な型検査', { skip: skipIfNoBin }, t => check(t, app + `const x = import.meta.env.UNKNOWN;
const y: number = logo;
items[0].toUpperCase();
const a = <Button label="ok" title={undefined} />;
const b = <Button />;
const c = <button on:click={123} />;
`, [[15, 2339], [16, 2322], [17, 2532], [18, 2375], [19, 2741], [20, 2322]]));
test('接頭辞と接尾辞の間が空でも名前付きの値と型を解決する', { skip: skipIfNoBin }, t => check(t,
  'import { size } from "asset:data"; import type { Size } from "asset:data"; const x: Size = size; const y: string = size;',
  [[1, 2322]], {
    'src/main.tsx': 'import "./App";',
    'src/assets.d.ts': 'declare module "asset:*data" { export const size: number; export type Size = number; }',
  }));

test('空のCSS宣言からの値インポートは検査を辞退する', { skip: skipIfNoBin }, t => {
  const dir = makeTempProject(t, { compilerOptions, include: ['src'] }, {
    ...files, 'src/main.tsx': 'import style from "./app.css"; export const x: string = style;',
  });
  const r = spawnSync(checkBin, ['check', '--v2', '-p', dir, '--json'], {
    encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(JSON.parse(r.stderr).DeclineReasons.join(), /unresolved module binding/);
});

test('実ファイルの解決をワイルドカードより優先する', { skip: skipIfNoBin }, t => check(t,
  'import logo from "./logo.svg"; const size: number = logo;', [], {
    'src/main.tsx': 'import "./App";',
    'src/logo.svg.ts': 'const size: number = 1; export default size;',
  }));

test('異なるパターンの既定エクスポートを混同しない', { skip: skipIfNoBin }, t => check(t,
  'import raw from "./a.txt?raw"; import url from "./x?url"; const x: number = raw; const y: boolean = url;',
  [[1, 2322], [1, 2322]], { 'src/main.tsx': 'import "./App";' }));

test('接尾辞の長さより接頭辞の長さを優先する', { skip: skipIfNoBin }, t => check(t,
  'import x from "pkg:x.long.css"; const n: number = x;\nconst s: string = x;', [[2, 2322]], {
    'src/main.tsx': 'import "./App";',
    'src/assets.d.ts': 'declare module "*.long.css" { const other: string; export default other; } declare module "pkg:*" { const n: number; export default n; }',
  }));

test('完全一致の空宣言と値の宣言を解決する', { skip: skipIfNoBin }, t => check(t,
  'import "vite/modulepreload-polyfill"; import { n } from "pkg:x"; const x: number = n;', [], {
    'src/main.tsx': 'import "./App";',
    'src/assets.d.ts': 'declare module "vite/modulepreload-polyfill" {} declare module "pkg:x" { export const n: number; }',
  }));

for (const [label, first, second, code, options] of [
  ['同じ長さの接頭辞', 'declare module "*.css" {}', 'declare module "*.module.css" {}', 'import "./app.module.css";'],
  ['別ファイルの同一宣言', 'declare module "*.css" {}', 'declare module "*.css" {}', 'import "./app.css";'],
  ['先に索引', 'interface ImportMetaEnv { [key: string]: number }', 'interface ImportMetaEnv { BAD: string }'],
  ['後に索引', 'interface ImportMetaEnv { BAD: string }', 'interface ImportMetaEnv { [key: string]: number }'],
  ['同名の型不一致', 'interface ImportMetaEnv { BAD: number }', 'interface ImportMetaEnv { BAD: string }'],
  ['NodeNextのcts', 'interface ImportMeta { foo: string }', '', 'const x = import.meta.foo;', { module: 'NodeNext' }],
  ['CommonJS', 'interface ImportMeta { foo: string }', '', 'const x = import.meta.foo;', { module: 'CommonJS' }],
  ...[{ sourceRoot: "/src" }, { mapRoot: "/maps" }, { composite: true, declaration: false },
    { verbatimModuleSyntax: true, preserveConstEnums: false }, { emitDeclarationOnly: true }, { declarationMap: true }, { inlineSources: true },
    { isolatedModules: true, preserveConstEnums: false }, { sourceMap: true, inlineSourceMap: true }]
    .map(opts => [JSON.stringify(opts), '', '', 'export {};', opts]),
]) {
  test(label, { skip: skipIfNoBin }, t => {
    const dir = makeTempProject(t, { extends: './base.json', include: ['src'] }, {
      'base.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', ...options } }),
      'src/a.d.ts': first, 'src/b.d.ts': second,
      [options?.module === 'NodeNext' ? 'src/main.cts' : 'src/main.ts']: code ?? 'export {};',
    });
    const r = spawnSync(checkBin, ['check', '--v2', '-p', dir, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr + r.stdout);
  });
}

test('継承先で設定を補い、後から追加された索引で既存のプロパティを検査する', { skip: skipIfNoBin }, t => {
  const dir = makeTempProject(t, {
    extends: './base.json', include: ['src'], compilerOptions: { declaration: true, sourceMap: true },
  }, {
    'base.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', declarationMap: true, inlineSources: true } }),
    'src/a.d.ts': 'interface ImportMetaEnv { GOOD: number } interface ImportMeta { env: ImportMetaEnv }',
    'src/b.d.ts': 'interface ImportMetaEnv { [key: string]: number }',
    'src/main.ts': 'export const x: number = import.meta.env.EXTRA;',
  });
  const r = spawnSync(checkBin, ['check', '--v2', '-p', dir, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

for (const [label, declarations, code, statuses, diagnostic] of [
  ['splitの添字の後でも省略可能チェーンを使う', '', 'declare const s: string | undefined; s?.split(",")[0]?.trim();', [0]],
  ['splitの添字は省略可能チェーンでも未定義になり得る', '', 'declare const s: string | undefined; s?.split(",")[0].trim();', [1], 2532],
  ['追加した読み取り専用索引への代入', 'interface ImportMetaEnv { A: number } interface ImportMetaEnv { readonly [key: string]: number }', 'import.meta.env["NEW"] = 1;', [1, 2]],
  ['相対アンビエント宣言', 'declare module "./missing" {}', 'import "./missing";', [2]],
  ['完全一致の宣言を実ファイルより優先', 'declare module "pkg" { export const n: string; }', 'import { n } from "pkg"; const x: number = n;', [1, 2], 2322],
  ['数値索引は文字列名を制約しない', 'interface ImportMetaEnv { LABEL: string } interface ImportMetaEnv { [key: number]: number }', 'export const x: string = import.meta.env.LABEL;', [0]],
  ['省略可能な値の存在時の型で索引を検査', 'interface ImportMetaEnv { A?: number } interface ImportMetaEnv { [key: string]: number }', 'export {};', [0]],
]) {
  test(label, { skip: skipIfNoBin }, t => {
    const dir = makeTempProject(t, {
      include: ['src'], compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler', noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true },
    }, {
      'src/env.d.ts': 'interface ImportMeta { env: ImportMetaEnv } interface ImportMetaEnv {} ' + declarations,
      'src/main.ts': code,
      'node_modules/pkg/index.d.ts': 'export const n: number;',
    });
    const r = spawnSync(checkBin, ['check', '--v2', '-p', dir, '--json'], { encoding: 'utf8' });
    if (diagnostic) assert.deepEqual(JSON.parse(r.stdout).map(d => d.code), [diagnostic]);
    assert.ok(statuses.includes(r.status), r.stderr + r.stdout);
  });
}

for (const [label, options, file, declarations, status] of [
  ['mapRootとinlineSourceMapは併用不可', { mapRoot: '/maps', inlineSourceMap: true }, 'main.ts', '', 2],
  ['宣言マップだけでもmapRootを指定できる', { mapRoot: '/maps', declaration: true, declarationMap: true }, 'main.ts', '', 0],
  ['ES2015ではimport.metaを使えない', { module: 'ES2015' }, 'main.ts', '', 2],
  ['ESNextではctsでもimport.metaを使える', { module: 'ESNext' }, 'main.cts', '', 0],
  ['初回宣言の数値索引と型が矛盾する', {}, 'main.ts', 'interface ImportMetaEnv { "0": string; [key: number]: number }', 2],
  ['初回宣言の数値索引と省略可能なキー', {}, 'main.ts', 'interface ImportMetaEnv { "01": string; "0"?: number; [key: number]: number }', 0],
  ['マージ時の数値索引と省略可能なキー', {}, 'main.ts', 'interface ImportMetaEnv { "01": string; "0"?: number } interface ImportMetaEnv { [key: number]: number }', 0],
]) {
  test(label, { skip: skipIfNoBin }, t => {
    const dir = makeTempProject(t, {
      include: ['src'], compilerOptions: { strict: true, exactOptionalPropertyTypes: true, module: 'ESNext', ...options },
    }, {
      'src/env.d.ts': 'interface ImportMeta { foo: string } ' + declarations,
      [`src/${file}`]: 'const x = import.meta.foo;',
    });
    const r = spawnSync(checkBin, ['check', '--v2', '-p', dir, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, status, r.stderr + r.stdout);
  });
}

test('import.meta cache follows module changes', { skip: skipIfNoBin }, t => {
  const dir = makeTempProject(t, {}, {
    'src/env.d.ts': 'interface ImportMeta { foo: string }',
    'src/main.ts': 'const x = import.meta.foo;',
  });
  const args = ['check', '--v2', '-p', dir, '--json'];
  for (const module of ['ESNext', 'ES2015', 'ESNext']) {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['src'], compilerOptions: { strict: true, module } }));
    const fresh = spawnSync(checkBin, args, { encoding: 'utf8' });
    assert.equal(fresh.status, module === 'ES2015' ? 2 : 0, fresh.stderr + fresh.stdout);
    const cached = spawnSync(checkBin, [...args, '--cache-dir', path.join(dir, '.cache')], { encoding: 'utf8' });
    assert.equal(cached.status, fresh.status, cached.stderr + cached.stdout);
    assert.equal(cached.stdout, fresh.stdout);
  }
});
