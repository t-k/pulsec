import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBundler, createHmrRuntime } from '../dist/index.mjs';

const cases = readFileSync(new URL('./hmr-cases/hmr.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/);
for (const row of cases.slice(1)) {
  test('HMR ' + row.replaceAll('\t', ' '), () => {
    const [topology, accept, path, action] = row.split('\t');
    const self = accept === 'self';
    const direct = topology === 'direct';
    const cycle = topology === 'cycle';
    const target = direct ? 'leaf' : 'middle';
    const spec = './' + target + (path === 'short' ? '' : '.ts');
    const leaf = (value) => (cycle ? 'import "./middle.ts";\n' : '') + 'export const value = ' + value + ';';
    const ctx = createBundler({
      entry: 'app.ts',
      files: {
        'app.ts': 'import {value} from "' + spec + '"; export const result = value;\n' +
          'if (import.meta.hot) import.meta.hot.accept(' + (self ? '' : '"' + spec + '", () => {}') + ');',
        'middle.ts': 'import {value as v} from "./leaf.ts"; export const value = v;',
        'leaf.ts': leaf(1),
      },
    });
    const rt = createHmrRuntime(0);
    let fail = action === 'rollback';
    let observed;
    const onAccept = next => {
      if (fail) throw new Error('retry');
      observed = self ? next.result : next.value;
    };
    rt.register('app.ts', (e, req, hot) => {
      e.result = req(spec).value;
      if (self) hot.accept(onAccept);
      else hot.accept(spec, onAccept);
    });
    rt.register('middle.ts', (e, req, hot) => {
      e.value = req('./leaf.ts').value;
      e.before = hot.data.value;
      hot.dispose(data => { data.value = e.value; });
    });
    rt.register('leaf.ts', (e, req) => {
      if (cycle) req('./middle.ts');
      e.value = 1;
    });
    const app = rt.require('app.ts');
    const oldLeaf = rt.require('leaf.ts');
    const patch = ctx.update('leaf.ts', { files: { 'leaf.ts': leaf(2) } });
    assert.equal(patch.type, 'update');
    if (fail) {
      const result = rt.applyPatch(patch);
      assert.equal(result.reason, 'retry');
      assert.equal(rt.epoch, 0);
      assert.equal(rt.require('leaf.ts'), oldLeaf);
      assert.equal(rt.require('app.ts'), app);
      fail = false;
    }
    const result = rt.applyPatch(patch);
    assert.equal(result.applied, true, result.reason);
    assert.equal(rt.epoch, 1);
    assert.equal(observed, 2);
    assert.equal(rt.require('leaf.ts').value, 2);
    if (!direct) assert.equal(rt.require('middle.ts').before, 1);
    if (self) assert.equal(rt.require('app.ts').result, 2);
    else assert.equal(rt.require('app.ts'), app);
    ctx.dispose();
  });
}

test('rollback removes first loads and restores registrations from nested require', () => {
  const rt = createHmrRuntime(0);
  rt.register('unused', e => { e.value = 1; });
  rt.register('app', e => { e.value = 1; });
  const before = rt.require('app');
  const failed = rt.applyPatch({
    type: 'update', baseEpoch: 0, epoch: 1, boundaries: [{ file: 'app' }],
    updates: [{ id: 'app', factory(_e, req) {
      rt.register('unused', e => { e.value = 2; });
      req('unused');
      rt.register('late', () => {});
      throw new Error('rollback');
    } }],
  });
  assert.equal(failed.reason, 'rollback');
  assert.equal(rt.require('app'), before);
  assert.equal(rt.getExports('unused'), undefined);
  assert.equal(rt.require('unused').value, 1);
  assert.throws(() => rt.require('late'), /not registered/);
});

test('multiple boundaries observe a shared target once, even with late registration', () => {
  const rt = createHmrRuntime(0);
  const values = [];
  for (const id of ['a', 'b']) {
    rt.register(id, (_e, _r, hot) => hot.accept(['./leaf'], e => values.push(e.value)));
    rt.require(id);
  }
  let calls = 0;
  const result = rt.applyPatch({
    type: 'update', baseEpoch: 0, epoch: 1,
    boundaries: ['a', 'b'].map(file => ({ file, acceptedTargets: ['leaf.ts'] })),
    updates: [{ id: 'leaf.ts', factory(e) { e.value = ++calls; } }],
  });
  assert.equal(result.applied, true);
  assert.deepEqual(values, [1, 1]);
});

test('resolve extension remaps and index files consistently for accept and require', () => {
  const rt = createHmrRuntime(0);
  const seen = [];
  for (const id of ['dir/leaf.cts', 'dir/folder/index.tsx', 'dir/alt.ts', 'dir/alt.js']) {
    rt.register(id, e => { e.name = id; });
  }
  const ids = ['dir/leaf.cts', 'dir/folder/index.tsx', 'dir/alt.ts'];
  rt.register('dir/app.ts', (e, req, hot) => {
    const deps = ['./leaf.cjs', './folder', './alt.js'];
    e.names = deps.map(spec => req(spec).name);
    hot.accept(deps, dep => seen.push(dep.name));
    hot.accept('./other', () => assert.fail('unexpected accept'));
  });
  assert.deepEqual(rt.require('dir/app.ts').names, ids);
  const result = rt.applyPatch({
    type: 'update', baseEpoch: 0, epoch: 1, updates: [],
    boundaries: [{ file: 'dir/app.ts', acceptedTargets: ids }],
  });
  assert.equal(result.applied, true);
  assert.deepEqual(seen, ids);
});

test('reentrant patch is rejected and legacy affectedModules still refreshes intermediates', () => {
  const rt = createHmrRuntime(0);
  let nested;
  rt.register('leaf', e => { e.value = 1; });
  rt.register('middle', (e, req) => { e.value = req('leaf').value; });
  rt.register('app', (e, req, hot) => {
    e.value = req('middle').value;
    hot.accept(() => { nested = rt.applyPatch({ type: 'update', baseEpoch: 0, epoch: 5 }); });
  });
  rt.require('app');
  const result = rt.applyPatch({
    type: 'update', baseEpoch: 0, epoch: 1,
    affectedModules: ['leaf', 'middle', 'app'], boundaries: [{ file: 'app' }],
    updates: [{ id: 'leaf', factory(e) { e.value = 2; } }],
  });
  assert.equal(result.applied, true);
  assert.equal(rt.require('app').value, 2);
  assert.equal(nested.reason, 'patch-in-progress');
  assert.equal(rt.epoch, 1);
});

test('a patch can register modules lazily and use default or generated hot parameters', () => {
  const rt = createHmrRuntime(0);
  assert.equal(rt.applyPatch({ type: 'update', baseEpoch: 0, epoch: 1 }).applied, true);
  const added = rt.applyPatch({
    type: 'update', baseEpoch: 1, epoch: 2, updates: [
      { id: 'one', code: 'exports.v = hot.data.value ?? 1;' },
      { id: 'two', code: 'exports.v = hotContext.data.value ?? 2;', hotParam: 'hotContext' },
    ],
  });
  assert.equal(added.applied, true);
  assert.equal(rt.getExports('one'), undefined);
  assert.equal(rt.require('one').v, 1);
  assert.equal(rt.require('two').v, 2);
});

test('an empty hot parameter falls back to hot and an ID-only update reuses the factory', () => {
  const rt = createHmrRuntime(0);
  const boundaries = [{ file: 'app', acceptedTargets: ['app'] }];
  const installed = rt.applyPatch({
    type: 'update', baseEpoch: 0, epoch: 1, boundaries,
    updates: [{ id: 'app', hotParam: '', code: 'exports.v = hot.data.v ?? 1; hot.dispose(d => { d.v = exports.v + 1; });' }],
  });
  assert.equal(installed.applied, true);
  assert.equal(rt.require('app').v, 1);
  const next = rt.applyPatch({ type: 'update', baseEpoch: 1, epoch: 2, boundaries, updates: [{ id: 'app' }] });
  assert.equal(next.applied, true);
  assert.equal(rt.require('app').v, 2);
});

test('extensionless .cts acceptance follows the analyzer through patch generation', () => {
  const ctx = createBundler({
    entry: 'dir/app.ts',
    files: {
      'dir/app.ts': 'import { value } from "./leaf"; export const initial = value;\nif (import.meta.hot) import.meta.hot.accept("./leaf", () => {});',
      'dir/leaf.cts': 'export const value = 1;',
    },
  });
  const rt = createHmrRuntime(0);
  rt.register('dir/leaf.cts', e => { e.value = 1; });
  rt.register('dir/app.ts', (e, req, hot) => {
    e.value = req('./leaf').value;
    hot.accept('./leaf', next => { e.value = next.value; });
  });
  const app = rt.require('dir/app.ts');
  assert.equal(app.value, 1);
  const patch = ctx.update('dir/leaf.cts', { files: { 'dir/leaf.cts': 'export const value = 2;' } });
  assert.deepEqual(patch.boundaries, [{ file: 'dir/app.ts', acceptedTargets: ['dir/leaf.cts'], acceptedIds: { './leaf': 'dir/leaf.cts' } }]);
  assert.equal(rt.applyPatch(patch).applied, true);
  assert.equal(app.value, 2);
  ctx.dispose();
});

test('rebuild cannot restore a deleted virtual file via its original spelling', () => {
  const ctx = createBundler({ entry: 'main.js', files: {
    'main.js': 'export { n } from "./dep.js";', './dep.js': 'export const n = 42;',
  } });
  try {
    assert.match(ctx.build().code, /42/);
    ctx.update('dep.js', { files: { 'dep.js': null } });
    assert.throws(() => ctx.rebuild(), /Could not resolve.*dep\.js/);
  } finally { ctx.dispose(); }
});

test('define requires a full build for self-accepted updates', () => {
  const source = 'export const n = BUILD; if (import.meta.hot) import.meta.hot.accept();';
  const ctx = createBundler({ entry: 'app.js', files: { 'app.js': source }, define: { BUILD: '123' } });
  try {
    assert.match(ctx.build().code, /123/);
    const patch = ctx.update('app.js', { files: { 'app.js': source.replace('BUILD', 'BUILD + 1') } });
    assert.equal(patch.type, 'full-reload');
    assert.deepEqual(patch.updates, []);
    assert.doesNotMatch(ctx.rebuild().code, /\bBUILD\b/);
  } finally { ctx.dispose(); }
});

test('default export regex stays literal during hot compilation', async () => {
  const source = 'export default /import.meta.hot/.source; if (import.meta.hot) import.meta.hot.accept();';
  const ctx = createBundler({ entry: 'app.ts', files: { 'app.ts': source } });
  const initial = ctx.build();
  const expected = (await import('data:text/javascript,' + encodeURIComponent(initial.code))).default;
  assert.equal(expected, 'import.meta.hot');
  const rt = createHmrRuntime(initial.epoch);
  assert.equal(rt.applyPatch(ctx.update('app.ts', { files: { 'app.ts': source + '\n' } })).applied, true);
  assert.equal(rt.require('app.ts').default, expected);
  ctx.dispose();
});

test('alias callbacks follow the current virtual tsconfig across reloads', () => {
  const config = dir => JSON.stringify({ compilerOptions: { paths: { '@/*': ['./' + dir + '/*'] } } });
  const ctx = createBundler({ entry: 'app.ts', files: {
    'tsconfig.json': config('src'),
    'app.ts': 'import {x} from "@/dep"; export const y = x; if (import.meta.hot) import.meta.hot.accept("@/dep", () => {});',
    'src/dep.ts': 'export const x = 1',
    'next/dep.ts': 'export const x = 3',
  } });
  const rt = createHmrRuntime(0);
  const seen = [];
  rt.register('app.ts', (e, req, hot) => hot.accept('@/dep', m => seen.push(m.x)));
  rt.require('app.ts');
  const patch = ctx.update('src/dep.ts', { files: { 'src/dep.ts': 'export const x = 2' } });
  assert.equal(rt.applyPatch(JSON.parse(JSON.stringify(patch))).applied, true);
  assert.deepEqual(seen, [2]);
  assert.equal(ctx.update('tsconfig.json', { files: { 'tsconfig.json': config('next') } }).type, 'full-reload');
  assert.deepEqual(ctx.graph.getDependencies('app.ts'), ['next/dep.ts']);
  assert.equal(ctx.graph.nodes.has('src/dep.ts'), false);
  assert.deepEqual(ctx.update('next/dep.ts').boundaries[0].acceptedTargets, ['next/dep.ts']);
  ctx.dispose();
});

test('only the immediate successor of the client epoch can apply', () => {
  const rt = createHmrRuntime(2);
  const patch = { type: 'update', baseEpoch: 2, boundaries: [], updates: [], affectedModules: [], unacceptedPaths: [] };
  for (const epoch of [1, 2, 4]) {
    assert.equal(rt.applyPatch({ ...patch, epoch }).action, 'full-reload');
    assert.equal(rt.epoch, 2);
  }
  assert.equal(rt.applyPatch({ ...patch, epoch: 3 }).applied, true);
});
