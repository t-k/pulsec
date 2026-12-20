import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import pulsecVite from '../packages/vite/dist/index.mjs';
import pulsecVitest from '../packages/vitest/dist/index.mjs';
import { compile } from '../dist/compiler.mjs';

test('React integration: automatic JSX runtime, component name preservation (Fast Refresh), and SSR render', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-fw-react-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'react' },
    }));
    const plugin = pulsecVite({ sourceMap: true });
    plugin.config({ root: tmp });
    plugin.configResolved({ root: tmp, command: 'serve' });

    const src = [
      'export interface GreetingProps { name: string; count: number; }',
      'export function Greeting({ name, count }: GreetingProps) {',
      '  return <section data-count={count}><h1>Hello, {name}</h1></section>;',
      '}',
    ].join('\n') + '\n';

    const out = plugin.transform(src, path.join(tmp, 'Greeting.tsx'));
    assert.ok(out);
    assert.match(out.code, /react\/jsx-runtime/);
    assert.match(out.code, /function Greeting\(/);
    assert.doesNotMatch(out.code, /GreetingProps/);
    assert.ok(out.map && out.map.version === 3);

    // Execute transformed component in CJS mode with a minimal react/jsx-runtime shim (SSR check).
    const cjs = compile(src, { file: 'Greeting.tsx', module: 'cjs', jsx: 'automatic' });
    assert.equal(cjs.diagnostics.length, 0);
    const mod = { exports: {} };
    const jsx = (type, props) => ({ type, props });
    const shimRequire = id => {
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      throw new Error(`Unexpected import: ${id}`);
    };
    vm.runInNewContext(cjs.code, { exports: mod.exports, module: mod, require: shimRequire });
    const tree = mod.exports.Greeting({ name: 'World', count: 3 });
    assert.equal(tree.type, 'section');
    assert.equal(tree.props['data-count'], 3);
    assert.equal(tree.props.children.type, 'h1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SolidJS integration: does not pre-convert JSX to React when solid-js or jsx:preserve is configured', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-fw-solid-'));
  try {
    // Case A: standard SolidJS tsconfig (`jsx: preserve` + `jsxImportSource: solid-js`) -> delegates .tsx to vite-plugin-solid
    const solidApp = path.join(tmp, 'solid-app');
    fs.mkdirSync(solidApp, { recursive: true });
    fs.writeFileSync(path.join(solidApp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }));
    const pluginA = pulsecVite();
    const cfgA = pluginA.config.call({ meta: { viteVersion: '8.0.0' } }, { root: solidApp });
    assert.equal(cfgA.oxc.exclude.test(path.join(solidApp, 'Counter.tsx')), false);
    assert.equal(pluginA.transform('export const Counter = (p: { init: number }) => <button>{p.init}</button>;\n', path.join(solidApp, 'Counter.tsx')), null);
    const tsHelper = pluginA.transform('export const double = (n: number): number => n * 2;\n', path.join(solidApp, 'math.ts'));
    assert.ok(tsHelper && !tsHelper.code.includes(': number'));

    // Case B: `jsx: preserve` without custom jsxImportSource -> strips TS types and passes intact JSX to downstream compiler
    const preserveApp = path.join(tmp, 'preserve-app');
    fs.mkdirSync(preserveApp, { recursive: true });
    fs.writeFileSync(path.join(preserveApp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'preserve' },
    }));
    const pluginB = pulsecVite();
    pluginB.config({ root: preserveApp });
    const outB = pluginB.transform(
      'export const Counter = (p: { init: number }) => <button onClick={() => p.init}>{p.init}</button>;\n',
      path.join(preserveApp, 'Counter.tsx'),
    );
    assert.ok(outB);
    assert.doesNotMatch(outB.code, /react\/jsx-runtime/);
    assert.doesNotMatch(outB.code, /init: number/);
    assert.match(outB.code, /<button onClick=\{\(\) => p\.init\}>\{p\.init\}<\/button>/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Preact integration: respects jsxImportSource: preact and delegates TSX/JSX without breaking runtime', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-fw-preact-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
    }));
    const plugin = pulsecVite();
    const cfg = plugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: tmp });
    assert.equal(cfg.oxc.exclude.test(path.join(tmp, 'Badge.tsx')), false);
    assert.equal(plugin.transform('export const Badge = () => <span>ok</span>;\n', path.join(tmp, 'Badge.tsx')), null);
    const util = plugin.transform('export type ID = string;\nexport const id = (x: ID): ID => x;\n', path.join(tmp, 'util.ts'));
    assert.ok(util && !util.code.includes('export type'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Vue SFC integration: skips raw .vue and transforms extracted ?vue&type=script&lang.ts blocks', () => {
  const plugin = pulsecVite({ sourceMap: true });
  assert.equal(plugin.transform('<template><p>{{ msg }}</p></template><script setup lang="ts">const msg: string = "hi";</script>', '/app/src/Hello.vue'), null);

  const scriptOut = plugin.transform(
    'import { ref } from "vue";\nexport interface Props { title: string; }\nexport const count = ref<number>(0);\n',
    '/app/src/Hello.vue?vue&type=script&setup=true&lang.ts',
  );
  assert.ok(scriptOut);
  assert.doesNotMatch(scriptOut.code, /export interface Props/);
  assert.match(scriptOut.code, /ref\s*\(0\)/);
  assert.ok(scriptOut.map && scriptOut.map.version === 3);
});

test('Astro integration: transforms TypeScript Island/SSR modules cleanly while skipping .astro templates', () => {
  const plugin = pulsecVite({ sourceMap: true });
  assert.equal(plugin.transform('---\nconst title: string = "Astro";\n---\n<h1>{title}</h1>', '/app/src/pages/index.astro'), null);

  const islandSrc = [
    'export interface IslandState { hydrated: boolean; items: string[]; }',
    'export function createIslandState(items: string[]): IslandState {',
    '  return { hydrated: true, items };',
    '}',
  ].join('\n') + '\n';
  const out = plugin.transform(islandSrc, '/app/src/islands/state.ts');
  assert.ok(out);
  assert.doesNotMatch(out.code, /interface IslandState/);
  assert.doesNotMatch(out.code, /:\s*IslandState/);
  assert.match(out.code, /hydrated:\s*true/);
});

test('NestJS integration: experimentalDecorators + emitDecoratorMetadata enables runtime DI resolution', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-fw-nest-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    }));
    const plugin = pulsecVite({ module: 'cjs' });
    plugin.config({ root: tmp });

    const src = [
      'export function Injectable(): ClassDecorator {',
      '  return () => {};',
      '}',
      'export class DatabaseService {',
      '  query(): string { return "ok-db"; }',
      '}',
      '@Injectable()',
      'export class UserService {',
      '  constructor(private readonly db: DatabaseService) {}',
      '  getStatus(): string { return this.db.query(); }',
      '}',
    ].join('\n') + '\n';

    const out = plugin.transform(src, path.join(tmp, 'user.service.ts'));
    assert.ok(out);
    assert.match(out.code, /__decorate/);
    assert.match(out.code, /__metadata\("design:paramtypes"/);

    // Minimal Reflect metadata polyfill + DI container verification
    const metadataStore = new WeakMap();
    const ReflectPolyfill = {
      metadata(key, value) {
        return target => {
          let map = metadataStore.get(target);
          if (!map) { map = new Map(); metadataStore.set(target, map); }
          map.set(key, value);
        };
      },
      getMetadata(key, target) {
        const map = metadataStore.get(target);
        return map ? map.get(key) : undefined;
      },
    };

    const mod = { exports: {} };
    vm.runInNewContext(out.code, {
      exports: mod.exports,
      module: mod,
      Reflect: ReflectPolyfill,
    });

    const paramTypes = ReflectPolyfill.getMetadata('design:paramtypes', mod.exports.UserService);
    assert.ok(Array.isArray(paramTypes));
    assert.equal(paramTypes.length, 1);
    assert.equal(paramTypes[0], mod.exports.DatabaseService);

    // Instantiate via DI container using emitted metadata
    const deps = paramTypes.map(DepCtor => new DepCtor());
    const svc = new mod.exports.UserService(...deps);
    assert.equal(svc.getStatus(), 'ok-db');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Vitest integration: preserves source maps for coverage/stack traces and supports Vite 8 OXC config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-integ-'));
  try {
    const plugin = pulsecVitest({ sourceMap: true });
    const cfg = plugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: tmp });
    assert.ok(cfg && cfg.oxc && cfg.oxc.exclude instanceof RegExp);

    const testSrc = [
      'export enum Role { Admin = "admin", User = "user" }',
      'export function checkRole(role: Role): boolean {',
      '  return role === Role.Admin;',
      '}',
    ].join('\n') + '\n';
    const out = plugin.transform(testSrc, '/repo/src/auth.ts');
    assert.ok(out);
    assert.ok(out.map && out.map.version === 3 && out.map.mappings.length > 0);
    assert.match(out.code, /Role\["Admin"\]\s*=\s*"admin"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
