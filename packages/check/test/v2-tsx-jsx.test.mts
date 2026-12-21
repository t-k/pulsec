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

const declarations = `export {};
declare global {
  namespace JSX {
    interface Element {}
    interface ElementChildrenAttribute { children: {} }
    interface IntrinsicElements {
      button: { id: string; "on:click"?: () => void; "prop:value"?: number; children?: string };
      div: { id?: string };
    }
  }
}
declare function h(): JSX.Element;
declare function Badge(p: { label: string }): JSX.Element;
declare function List<T>(p: { items: T[] }): JSX.Element;
declare function For<T>(p: { each: T[]; children: (item: T) => JSX.Element }): JSX.Element;
declare function Show<T>(p: { when: T; children: JSX.Element }): JSX.Element;
declare const items: number[];
declare const attrs: { id: string };
declare const bad: { id: number };
`;

function check(jsx: string, code: string, expected = 0, source?: string, prelude = declarations, oracleError = expected > 0) {
  test(jsx + ' ' + code, { skip: skipIfNoBin }, t => {
    const compilerOptions = { jsx, jsxImportSource: source, jsxFactory: jsx === 'react' ? 'h' : undefined,
      strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: [], exactOptionalPropertyTypes: true };
    const dir = makeTempProject(t, { compilerOptions, include: ['*.tsx'] }, {
      'view.tsx': prelude + 'const view = ' + code + ';\n',
      ['node_modules/' + (source ?? 'react') + '/jsx-runtime.d.ts']: 'export {};\n',
      ['node_modules/' + (source ?? 'react') + '/jsx-dev-runtime.d.ts']: 'export {};\n',
    });
    const result = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    assert.equal(result.status, expected < 0 ? 2 : expected ? 1 : 0, result.stdout + result.stderr);
    if (expected > 0)
      assert.match(result.stdout, new RegExp('TS' + expected));
    const tsc = process.env.TSC_BIN ?? path.join(rootDir, 'node_modules/.bin/tsc');
    if (!process.env.TSC_BIN && !fs.existsSync(tsc)) {
      t.diagnostic('Set TSC_BIN to compare against TypeScript when the worktree has no local tsc.');
      return;
    }
    const oracle = spawnSync(tsc, ['--noEmit', '--pretty', 'false'], { cwd: dir, encoding: 'utf8' });
    assert.equal(oracle.status, oracleError ? 2 : 0, oracle.stdout || String(oracle.error));
    if (expected > 0) {
      assert.match(oracle.stdout, new RegExp('TS' + expected));
      const reference = oracle.stdout.trim().replace(/^.*view\.tsx\((\d+),(\d+)\): error TS(\d+): /, '$1:$2 TS$3  ');
      assert.equal(result.stdout.trim().split('view.tsx:').at(-1), reference);
    }
  });
}

for (const mode of ['react-jsx', 'react-jsxdev', 'preserve', 'react']) {
  const source = mode === 'preserve' ? 'solid-js' : undefined;
  check(mode, '<List<number> items={[1]} />', 0, source);
  check(mode, '<For each={items}>{item => <button {...attrs} prop:value={item} />}</For>', 0, source);
  if (mode.startsWith('react-')) {
    check(mode, '<><Badge label="ok"/><button id="x">text</button></>');
    check(mode, '<button id="auto">ok</button>', 0, undefined,
      declarations.replace('ElementChildrenAttribute { children', 'ElementChildrenAttribute { content'));
    check(mode, '<Badge />', 2741);
    check(mode, '<Badge label={1} />', 2322, 'react');
  }
}
check('react-jsxdev', '<List<number> {...{items}} />', 0, 'preact');
check('react-jsxdev', '<List items={items} />');
check('preserve', '<Show when={1}><button {...bad} id="ok" on:click={() => {}} /></Show>', 0, 'solid-js');
check('preserve', '<button {...bad} {...attrs} />', 0, 'solid-js');
check('preserve', '<div {...bad} />', 2322, 'solid-js');
check('preserve', '<div {...{id: undefined}} />', 2375, 'solid-js');
check('preserve', '<Badge label="ok" extra={1} />', 2322);
check('preserve', '<button id="s" prop:value="x" />', 2322, 'solid-js');
check('preserve', '<Badge label="ok"/>', 0, 'react');
check('react-jsx', '<For each={items} children={x => <button id="s" prop:value={x} />} />', 0, 'solid-js');
check('react-jsx', '<List<number> items={["bad"]} />', 2322);
check('react-jsx', '<List {...{items}} />');
check('react-jsx', '<Badge key="id" label="ok" />', 0, undefined,
  declarations.replace('interface Element {}', 'interface Element {} interface IntrinsicAttributes { key?: string }'));
check('preserve', '<button id="s">ok</button>', 0, undefined, declarations.replaceAll('children', 'content'));
check('preserve', '<button id="s">ok</button>', 0, undefined, declarations.replace('interface ElementChildrenAttribute { children: {} }', ''));
for (const type of ['any', '{ id: string } | { id: string; other: number }', '{ [k: string]: string }']) {
  check('preserve', '<div {...open} />', -1, 'solid-js', declarations + 'declare const open: ' + type + ';\n');
}

for (const n of [2, 16]) {
  const params = Array.from({ length: n }, (_, i) => 'T' + i);
  check('react-jsx', '<F ' + params.map((_, i) => 'p' + i + (i % 2 ? '="x"' : '={1}')).join(' ') + ' />', 0, undefined,
    declarations + 'declare function F<' + params.join(',') + '>(p: {' + params.map((name, i) => 'p' + i + ':' + name).join(';') + '}): JSX.Element;\n');
}
check('react-jsx', '<F value="a" />', 0, undefined, declarations + 'declare function F<T extends "a" | "b">(p: {value:T}): JSX.Element;\n');
check('react-jsx', '<F {...{children: 1}}>text</F>', 0, undefined, declarations + 'declare function F(p: {children:string}): JSX.Element;\n');
check('react-jsx', '<F>{undefined}</F>', 2375, undefined, declarations + 'declare function F(p: {children?:string}): JSX.Element;\n');
for (const jsx of ['react-jsx', 'react-jsxdev', 'preserve']) {
  for (const scenario of ['runtime namespace', 'missing runtime', 'missing runtime with pragma']) {
    const missing = scenario !== 'runtime namespace';
    const pragma = scenario.endsWith('pragma') ? '/* @jsx h */\n' : '';
    test(jsx + ' ' + scenario, { skip: skipIfNoBin }, t => {
      const dir = makeTempProject(t, { compilerOptions: { jsx, jsxImportSource: 'local', strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: [] }, include: ['*.tsx'] }, {
        'view.tsx': pragma + declarations + (missing ? 'const v = <div />;' : 'const v = <div id={' + (jsx === 'react-jsxdev' ? 'true' : '1') + '} />;'),
        ...missing ? {} : {
          'node_modules/local/jsx-runtime.d.ts': 'export namespace JSX { interface Element {} interface IntrinsicElements { div: { id: number } } }',
          'node_modules/local/jsx-dev-runtime.d.ts': 'export namespace JSX { interface Element {} interface IntrinsicElements { div: { id: boolean } } }',
        },
      });
      const result = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
      assert.equal(result.status, missing && jsx !== 'preserve' ? 2 : 0, result.stdout + result.stderr);
    });
  }
}
check('react-jsx', '<F>{1}text</F>', -1, undefined, declarations + 'declare function F(p: {children:string[] | number[]}): JSX.Element;\n', true);
check('react-jsx', '<F>{1}{2}</F>', -1, undefined, declarations + 'declare function F<T>(p: {children:T[]}): JSX.Element;\n');
check('react-jsx', '<F prop:value={1} />', 0, undefined, declarations + 'declare function F<T>(p: {"prop:value":T}): JSX.Element;\n');
check('react-jsx', '<F />', -1, undefined, declarations.replace('interface Element {}', 'interface Element {} interface ElementType { (): Element }') + 'declare function F(): unknown;\n', true);

const onlyDiv = declarations.replace('interface Element {}', 'interface Element {} type ElementType = "div";') +
  'declare function F(p: { count: number }): JSX.Element;\n';
check('react-jsx', '<F count={1} />', -1, undefined, onlyDiv, true);
check('react-jsx', '<button id="x" />', -1, undefined, onlyDiv, true);
check('react-jsx', '<div />', 0, undefined, onlyDiv);
const conflictingKey = declarations.replace('interface Element {}', 'interface Element {} interface IntrinsicAttributes { key?: string }') +
  'declare function F(p: { key: number }): JSX.Element;\n';
check('react-jsx', '<F key={1} />', -1, undefined, conflictingKey, true);
check('react-jsx', '<F {...{ key: 1 }} />', -1, undefined, conflictingKey, true);
check('react-jsx', '<F {...{ value: 1 }} value="ok" />', 0, undefined, declarations + 'declare function F<T>(p: { value: T }): JSX.Element;\n');
check('react-jsx', '<F>\n  {1}\n</F>', 0, undefined, declarations + 'declare function F<T extends number>(p: { children: T }): JSX.Element;\n');

for (const [code, status] of [['export const value = 1;', 0], [declarations + 'const view = <div />;', 2]] as const) {
  test('missing react/jsx-runtime, expected exit ' + status, { skip: skipIfNoBin }, t => {
    const dir = makeTempProject(t, { compilerOptions: { jsx: 'react-jsx', strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: [] } }, { 'view.tsx': code });
    const result = spawnSync(checkBin, ['check', '--v2', '-p', path.join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    assert.equal(result.status, status, result.stdout + result.stderr);
  });
}

check('react-jsx', '<F>text</F>', -1, undefined,
  declarations.replace('interface Element {}', 'interface Element {} interface IntrinsicAttributes { children?: number }') +
  'declare function F(p: { children: string }): JSX.Element;\n', true);
check('react-jsx', '<F />', 0, undefined,
  declarations.replace('interface Element {}', 'interface Element { marker: string } type ElementType = () => number;') +
  'declare function F(): number;\n');
check('react-jsx', '<F {...{ value: 1 }} {...{ value: "ok" }} />', 0, undefined,
  declarations + 'declare function F<T extends string>(p: { value: T }): JSX.Element;\n');
