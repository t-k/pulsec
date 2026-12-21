import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { bundle, createBundler, createHmrRuntime } from '../dist/index.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

/* -------------------------------------------------------------------------
 * P0 #1: Tree Shaking preserves side-effectful classes (Rollup/esbuild compat)
 * ------------------------------------------------------------------------- */
test('compat P0#1: unused class with computed method key or extends expr is preserved, pure class is dropped', () => {
  const dir = makeTmpDir('pulsec-compat-p0-1-');
  try {
    writeFiles(dir, {
      'src/entry.ts': `
        const log: string[] = [];
        function register() { log.push('computed-key'); return 'm'; }
        function getBase() { log.push('extends-base'); return class {}; }

        class UnusedComputed {
          [register()]() {}
        }

        class UnusedExtends extends getBase() {}

        class UnusedPure {
          foo() { return 123; }
        }

        export const result = log;
      `,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'iife',
      globalName: 'Out',
      treeshake: true,
    });
    const code = res.chunks[0].code;
    assert.ok(!code.includes('UnusedPure'), 'pure unused class should be shaken');

    const ctx = vm.createContext({});
    vm.runInContext(code, ctx);
    assert.deepEqual(Array.from(ctx.Out.result), ['computed-key', 'extends-base']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * P0 #3: Dynamic import with splitting: false stays strictly lazy + frozen MNO
 * ------------------------------------------------------------------------- */
test('compat P0#3: splitting:false preserves lazy dynamic import evaluation and frozen Module Namespace Object', async () => {
  const dir = makeTmpDir('pulsec-compat-p0-3-');
  try {
    writeFiles(dir, {
      'src/lazy.ts': `
        globalThis.__events.push('loaded');
        export const value: number = 42;
      `,
      'src/entry.ts': `
        globalThis.__events.push('start');
        export async function load() {
          return import('./lazy.ts');
        }
      `,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'iife',
      globalName: 'App',
      splitting: false,
      treeshake: true,
    });
    assert.equal(res.chunks.length, 1);

    const events = [];
    const ctx = vm.createContext({ __events: events, Promise, Object, Symbol });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);

    // Before load() is invoked, lazy.ts MUST NOT have executed!
    assert.deepEqual(events, ['start']);

    const ns1 = await ctx.App.load();
    assert.deepEqual(events, ['start', 'loaded']);
    assert.equal(ns1.value, 42);
    assert.equal(ns1[Symbol.toStringTag], 'Module');
    assert.equal(Object.getPrototypeOf(ns1), null, 'ESM Module Namespace Object has null prototype');
    assert.equal(Object.isSealed(ns1), true, 'ESM Module Namespace Object is sealed');

    // Second call returns cached namespace and does NOT re-execute side effects
    const ns2 = await ctx.App.load();
    assert.equal(ns2, ns1);
    assert.deepEqual(events, ['start', 'loaded']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * P0 #4: HMR E2E execution path (ESM TS -> CJS patch -> live runtime apply)
 * ------------------------------------------------------------------------- */
test('compat P0#4: HMR E2E compiles ESM TypeScript patch and applies it live via createHmrRuntime', () => {
  const dir = makeTmpDir('pulsec-compat-p0-4-');
  try {
    writeFiles(dir, {
      'src/helper.ts': `export const factor: number = 10;\nif (import.meta.hot) { import.meta.hot.accept(); }\n`,
      'src/entry.ts': `
        import { factor } from './helper.ts';
        export let version: number = 1;
        export function compute(x: number): number { return x * factor; }
        if (import.meta.hot) {
          import.meta.hot.accept();
        }
      `,
    });

    const bundler = createBundler({ entry: 'src/entry.ts', cwd: dir, format: 'esm' });
    bundler.build();

    const rt = createHmrRuntime();
    const helperPath = path.join(dir, 'src/helper.ts');
    const entryPath = path.join(dir, 'src/entry.ts');

    const p0 = bundler.update(helperPath);
    const p1 = bundler.update(entryPath);
    assert.equal(p0.type, 'update');
    assert.equal(p1.type, 'update');

    rt.applyPatch(p0);
    rt.applyPatch(p1);
    const entryId = p1.updates[0].id;
    assert.equal(rt.require(entryId).version, 1);
    assert.equal(rt.require(entryId).compute(3), 30);

    // Mutate entry.ts (ESM + TypeScript syntax + import.meta.hot) and apply HMR patch live!
    fs.writeFileSync(entryPath, `
      import { factor } from './helper.ts';
      export let version: number = 2;
      export function compute(x: number): number { return x * factor + 1; }
      if (import.meta.hot) {
        import.meta.hot.accept();
      }
    `, 'utf8');

    const p2 = bundler.update(entryPath);
    assert.equal(p2.type, 'update');
    const applied = rt.applyPatch(p2);
    assert.equal(applied.applied, true);
    assert.equal(rt.require(entryId).version, 2);
    assert.equal(rt.require(entryId).compute(3), 31);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * P1 #1: SourceMap v3 has real multi-line VLQ mappings & sourcesContent
 * ------------------------------------------------------------------------- */
test('compat P1#1: sourcemap v3 emits real VLQ line mappings and sourcesContent', () => {
  const dir = makeTmpDir('pulsec-compat-p1-1-');
  try {
    writeFiles(dir, {
      'src/a.ts': `export function add(a: number, b: number): number {\n  return a + b;\n}\n`,
      'src/entry.ts': `import { add } from './a.ts';\nexport const sum = add(20, 22);\n`,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'esm',
      sourcemap: true,
    });
    assert.ok(res.chunks[0].map, 'sourcemap should be emitted');
    const sm = JSON.parse(res.chunks[0].map);
    assert.equal(sm.version, 3);
    assert.equal(sm.sources.length, 2);
    assert.equal(sm.sourcesContent.length, 2);
    assert.ok(sm.sourcesContent[0].includes('add'));
    assert.ok(sm.sourcesContent[1].includes('sum'));
    assert.notEqual(sm.mappings, 'AAAA', 'mappings must not be placeholder AAAA');
    assert.ok(sm.mappings.includes(';'), 'mappings should contain multi-line VLQ segments');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * P1 #2: TypeScript lowering fallback (enum / parameter properties / namespaces)
 * ------------------------------------------------------------------------- */
test('compat P1#2: TypeScript enums and parameter properties are lowered instead of leaking raw TS', () => {
  const dir = makeTmpDir('pulsec-compat-p1-2-');
  try {
    writeFiles(dir, {
      'src/entry.ts': `
        export enum Color { Red = 1, Blue = 2 }
        export class Box {
          constructor(public readonly value: number) {}
        }
        export const out = new Box(Color.Blue).value;
      `,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'iife',
      globalName: 'TsOut',
    });
    const code = res.chunks[0].code;
    assert.ok(!code.includes('enum Color'), 'raw TS enum must not leak into bundle');

    const ctx = vm.createContext({});
    vm.runInContext(code, ctx);
    assert.equal(ctx.TsOut.out, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * P1 #3: Native resolver honors package.json exports / module / main
 * ------------------------------------------------------------------------- */
test('compat P1#3: native resolver resolves package.json exports, subpaths, and module field', () => {
  const dir = makeTmpDir('pulsec-compat-p1-3-');
  try {
    writeFiles(dir, {
      'node_modules/pkg-exp/package.json': JSON.stringify({
        name: 'pkg-exp',
        exports: {
          '.': { import: './dist/esm.js', default: './dist/cjs.js' },
          './sub': './dist/sub.js',
        },
      }),
      'node_modules/pkg-exp/dist/esm.js': `export const rootVal = 'from-exports-import';\n`,
      'node_modules/pkg-exp/dist/sub.js': `export const subVal = 'from-exports-sub';\n`,
      'node_modules/pkg-mod/package.json': JSON.stringify({
        name: 'pkg-mod',
        main: './cjs.js',
        module: './esm.js',
      }),
      'node_modules/pkg-mod/esm.js': `export const modVal = 'from-module-field';\n`,
      'src/entry.ts': `
        import { rootVal } from 'pkg-exp';
        import { subVal } from 'pkg-exp/sub';
        import { modVal } from 'pkg-mod';
        export const joined = [rootVal, subVal, modVal].join('|');
      `,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'iife',
      globalName: 'PkgOut',
      resolveNodeModules: true,
    });
    const ctx = vm.createContext({});
    vm.runInContext(res.chunks[0].code, ctx);
    assert.equal(ctx.PkgOut.joined, 'from-exports-import|from-exports-sub|from-module-field');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * Sol R1 regressions: shared lazy dep, live binding, error retry, TLA,
 * exports null-block & deep array, HMR string literal & circular require
 * ------------------------------------------------------------------------- */
test('compat Sol R1: shared lazy dep evaluates once, preserves live binding, memoizes rejection, deduplicates concurrent Promise.all, supports TLA', async () => {
  const dir = makeTmpDir('pulsec-compat-sol-lazy-');
  try {
    writeFiles(dir, {
      'src/shared.ts': `
        globalThis.__sharedRuns++;
        export const token = { id: 7 };
        export let count = 1;
        export function inc() { count++; }
      `,
      'src/a.ts': `
        import { token, count, inc } from './shared.ts';
        export const aToken = token;
        export function getCount() { return count; }
        export function bump() { inc(); }
      `,
      'src/b.ts': `
        import { token } from './shared.ts';
        const awaited = await Promise.resolve(99);
        export const bToken = token;
        export const resolved = awaited;
      `,
      'src/flaky.ts': `
        globalThis.__flakyRuns++;
        if (globalThis.__flakyRuns > 0) throw new Error('boom');
        export const ok = true;
      `,
      'src/entry.ts': `
        export const loadA = () => import('./a.ts');
        export const loadB = () => import('./b.ts');
        export const loadFlaky = () => import('./flaky.ts');
      `,
    });

    const res = bundle({
      entry: 'src/entry.ts',
      cwd: dir,
      format: 'iife',
      globalName: 'LazyApp',
      splitting: false,
      treeshake: true,
    });
    const ctx = vm.createContext({ __sharedRuns: 0, __flakyRuns: 0, Promise, Object, Symbol, Error });
    ctx.globalThis = ctx;
    vm.runInContext(res.chunks[0].code, ctx);

    // Concurrent Promise.all([loadB(), loadB()]) must evaluate b.ts and shared.ts only ONCE
    const [b1, b2] = await Promise.all([ctx.LazyApp.loadB(), ctx.LazyApp.loadB()]);
    assert.equal(b1, b2, 'concurrent dynamic imports must resolve to identical namespace');
    const a = await ctx.LazyApp.loadA();
    assert.equal(ctx.__sharedRuns, 1, 'shared lazy module must evaluate exactly once');
    assert.equal(a.aToken, b1.bToken, 'shared lazy export identity must be preserved');
    assert.equal(b1.resolved, 99, 'top-level await inside lazy module must work');
    assert.equal(a.getCount(), 1);
    a.bump();
    assert.equal(a.getCount(), 2, 'live binding across lazy modules must update');

    // Standard ESM: failed module evaluation is memoized (2nd import rejects without re-evaluating!)
    await assert.rejects(() => ctx.LazyApp.loadFlaky(), /boom/);
    await assert.rejects(() => ctx.LazyApp.loadFlaky(), /boom/);
    assert.equal(ctx.__flakyRuns, 1, 'failed ESM module must NOT be re-evaluated on subsequent import()');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compat Sol R1: package.json exports null-block prevents fallback and deep arrays terminate', () => {
  const dir = makeTmpDir('pulsec-compat-sol-exp-');
  try {
    writeFiles(dir, {
      'node_modules/pkg-block/package.json': JSON.stringify({
        name: 'pkg-block',
        exports: {
          '.': './index.js',
          './secret': null,
          './deep': [[[[[[[[[['./index.js']]]]]]]]]],
        },
      }),
      'node_modules/pkg-block/index.js': `export const ok = 1;\n`,
      'node_modules/pkg-block/secret.js': `export const leaked = 2;\n`,
      'src/entry-block.ts': `import { leaked } from 'pkg-block/secret'; export const x = leaked;\n`,
      'src/entry-deep.ts': `import { ok } from 'pkg-block/deep'; export const x = ok;\n`,
    });

    assert.throws(() => {
      bundle({ entry: 'src/entry-block.ts', cwd: dir, resolveNodeModules: true });
    }, /Could not resolve/);

    assert.throws(() => {
      bundle({ entry: 'src/entry-deep.ts', cwd: dir, resolveNodeModules: true });
    }, /Could not resolve/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compat Sol R1: HMR preserves import.meta.hot string literals and circular module.exports reassignment', () => {
  const dir = makeTmpDir('pulsec-compat-sol-hmr-');
  try {
    writeFiles(dir, {
      'src/entry.ts': `
        export const label = 'import.meta.hot';
        if (import.meta.hot) { import.meta.hot.accept(); }
      `,
    });
    const bundler = createBundler({ entry: 'src/entry.ts', cwd: dir, format: 'esm' });
    bundler.build();
    const rt = createHmrRuntime();
    const patch = bundler.update(path.join(dir, 'src/entry.ts'));
    rt.applyPatch(patch);
    assert.equal(rt.require(patch.updates[0].id).label, 'import.meta.hot');

    // Circular require sees reassigned module.exports immediately
    const rt2 = createHmrRuntime();
    rt2.register('a.js', (exports, require, hot, module) => {
      module.exports = { ready: true };
      module.exports.fromB = require('./b.js').seenReady;
    });
    rt2.register('b.js', (exports, require) => {
      exports.seenReady = require('./a.js').ready;
    });
    const aExp = rt2.require('a.js');
    assert.equal(aExp.ready, true);
    assert.equal(aExp.fromB, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
