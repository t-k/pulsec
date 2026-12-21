import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDependencyGraph, FastModuleResolver } from '../dist/index.mjs';

// `graph.update()` after any sequence of added, removed and changed files must give the graph that a
// fresh build of the same files gives. The files below make every resolution step depend on files
// far from the current target: tsconfig `paths` with several targets, package `imports` and
// `exports` maps, a nested `node_modules` that shadows the root one, and extension/index probing.

const ENTRY_A = "import 'thing'; import 'other'; import '#int'; import 'pkg'; import './rel'; import('./lazy'); import './sub/user';";
const ENTRY_B = "import 'thing'; import '#int'; import 'pkg/extra'; export const lazy = () => import('./lazy');";

const VARIANTS = {
  'entry.ts': [ENTRY_A, ENTRY_B],
  'sub/user.ts': ["import 'pkg'; export const u = 1;", "import 'thing'; import '../rel'; export const u = 2;"],
  'preferred/thing.ts': ['export const t = 1;'],
  'preferred/thing/index.ts': ['export const t = 2;'],
  'fallback/thing.ts': ['export const t = 3;', "import './other'; export const t = 3;"],
  'fallback/other.ts': ['export const o = 1;'],
  'rel.ts': ['export const r = 1;'],
  'rel.js': ['export const r = 2;'],
  'rel/index.ts': ['export const r = 3;'],
  'lazy.ts': ['export const l = 1;'],
  'lazy/index.js': ['export const l = 2;'],
  'src/int.ts': ['export const i = 1;'],
  'src/int/index.ts': ['export const i = 2;'],
  'package.json': [
    JSON.stringify({ imports: { '#int': './src/int.ts' } }),
    JSON.stringify({ imports: { '#int': './src/int/index.ts' } }),
    JSON.stringify({ name: 'root' }),
  ],
  'node_modules/pkg/package.json': [
    JSON.stringify({ name: 'pkg', exports: { '.': './a.js', './extra': './b.js' } }),
    JSON.stringify({ name: 'pkg', exports: { '.': './b.js', './extra': './a.js' } }),
    JSON.stringify({ name: 'pkg', main: 'b.js' }),
  ],
  'node_modules/pkg/a.js': ['export const a = 1;'],
  'node_modules/pkg/b.js': ['export const b = 1;'],
  'node_modules/pkg/index.js': ['export const c = 1;'],
  'node_modules/pkg/extra.js': ['export const e = 1;'],
  'sub/node_modules/pkg/package.json': [JSON.stringify({ name: 'pkg', exports: './a.js' })],
  'sub/node_modules/pkg/a.js': ['export const a = 2;'],
};

const TSCONFIGS = [
  { compilerOptions: { baseUrl: '.', paths: { thing: ['preferred/thing', 'fallback/thing'], other: ['fallback/other'] } } },
  { compilerOptions: { baseUrl: '.', paths: { thing: ['fallback/thing', 'preferred/thing'], other: ['rel'] } } },
];

const INITIAL = {
  'entry.ts': ENTRY_A,
  'sub/user.ts': VARIANTS['sub/user.ts'][0],
  'fallback/thing.ts': VARIANTS['fallback/thing.ts'][0],
  'fallback/other.ts': VARIANTS['fallback/other.ts'][0],
  'rel.js': VARIANTS['rel.js'][0],
  'lazy/index.js': VARIANTS['lazy/index.js'][0],
  'src/int/index.ts': VARIANTS['src/int/index.ts'][0],
  'package.json': VARIANTS['package.json'][0],
  'node_modules/pkg/package.json': VARIANTS['node_modules/pkg/package.json'][0],
  'node_modules/pkg/b.js': VARIANTS['node_modules/pkg/b.js'][0],
};

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One step: add, remove or change a few files. Returns { path: content | null }.
function randomStep(rand, files) {
  const step = {};
  const count = 1 + Math.floor(rand() * 3);
  const names = Object.keys(VARIANTS);
  for (let i = 0; i < count; i++) {
    const name = names[Math.floor(rand() * names.length)];
    if (name === 'entry.ts') {
      step[name] = VARIANTS[name][Math.floor(rand() * 2)];
      continue;
    }
    const present = Object.prototype.hasOwnProperty.call({ ...files, ...step }, name) && ({ ...files, ...step })[name] !== null;
    const variants = VARIANTS[name];
    if (present && (variants.length === 1 || rand() < 0.5)) step[name] = null;
    else step[name] = variants[Math.floor(rand() * variants.length)];
  }
  return step;
}

function snapshot(graph, rel) {
  const out = {};
  for (const [file, node] of graph.nodes) {
    out[rel(file)] = node.edges
      .map((e) => `${e.kind}:${e.specifier}->${e.to ? rel(e.to) : '-'}:${e.resolved}`)
      .sort();
  }
  return out;
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const STEPS = 12;

test('update() on in-memory files gives the edges of a fresh build after random add/remove/change sequences', () => {
  for (const seed of SEEDS) {
    const rand = prng(seed);
    const tsconfig = { baseUrl: '.', paths: TSCONFIGS[0].compilerOptions.paths };
    const files = { ...INITIAL };
    const options = { entry: 'entry.ts', tsconfig, resolveNodeModules: true };
    const graph = buildDependencyGraph({ ...options, files: { ...files } });
    const history = [];
    for (let i = 0; i < STEPS; i++) {
      const step = randomStep(rand, files);
      history.push(step);
      for (const [k, v] of Object.entries(step)) {
        if (v === null) delete files[k];
        else files[k] = v;
      }
      graph.update(Object.keys(step), { files: step });
      const fresh = buildDependencyGraph({ ...options, files: { ...files } });
      const id = (f) => f;
      assert.deepEqual(snapshot(graph, id), snapshot(fresh, id), `seed ${seed}, steps ${JSON.stringify(history)}`);
    }
  }
});

test('update() on disk gives the edges of a fresh build after random add/remove/change sequences', () => {
  for (const seed of SEEDS) {
    const rand = prng(seed + 100);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-graph-update-')));
    try {
      const write = (name, content) => {
        const abs = path.join(root, name);
        if (content === null) {
          fs.rmSync(abs, { force: true });
        } else {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content);
        }
        return abs;
      };
      const files = { ...INITIAL };
      for (const [k, v] of Object.entries(files)) write(k, v);
      let tsconfigIndex = 0;
      write('tsconfig.json', JSON.stringify(TSCONFIGS[0]));
      const options = { entry: path.join(root, 'entry.ts'), tsconfig: path.join(root, 'tsconfig.json'), resolveNodeModules: true };
      const graph = buildDependencyGraph(options);
      const rel = (f) => path.relative(root, f);
      const history = [];
      for (let i = 0; i < STEPS; i++) {
        const step = randomStep(rand, files);
        const changed = [];
        if (rand() < 0.15) {
          tsconfigIndex = 1 - tsconfigIndex;
          changed.push(write('tsconfig.json', JSON.stringify(TSCONFIGS[tsconfigIndex])));
          step['tsconfig.json'] = `#${tsconfigIndex}`;
        }
        history.push(step);
        for (const [k, v] of Object.entries(step)) {
          if (k === 'tsconfig.json') continue;
          changed.push(write(k, v));
          if (v === null) delete files[k];
          else files[k] = v;
        }
        graph.update(changed);
        const fresh = buildDependencyGraph(options);
        assert.deepEqual(snapshot(graph, rel), snapshot(fresh, rel), `seed ${seed}, steps ${JSON.stringify(history)}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('update() follows a tsconfig paths target that appears in another directory', () => {
  const tsconfig = { baseUrl: '.', paths: { thing: ['preferred/thing', 'fallback/thing'] } };
  const files = { 'entry.ts': "import 'thing';", 'fallback/thing.ts': 'export const t = 1;' };
  const graph = buildDependencyGraph({ entry: 'entry.ts', tsconfig, files: { ...files } });
  assert.equal(graph.nodes.get('entry.ts').edges[0].to, 'fallback/thing.ts');
  graph.update(['preferred/thing.ts'], { files: { 'preferred/thing.ts': 'export const t = 2;' } });
  assert.equal(graph.nodes.get('entry.ts').edges[0].to, 'preferred/thing.ts');
  assert.equal(graph.nodes.has('fallback/thing.ts'), false);
});

test('update() rebuilds the in-memory directory tree only when a file appears or disappears', () => {
  const files = { 'entry.ts': "import './a/b/c/d/e/f/g/h/leaf';" };
  for (let i = 0; i < 8000; i++) files[`pkg${i % 40}/m${i}.ts`] = 'export const x = 1;';
  files['a/b/c/d/e/f/g/h/leaf.ts'] = 'export const leaf = 0;';
  const graph = buildDependencyGraph({ entry: 'entry.ts', files: { ...files } });
  const resolver = graph.resolver;
  let rebuilds = 0;
  const original = resolver._rebuildVirtualDirs;
  resolver._rebuildVirtualDirs = function rebuild() {
    rebuilds++;
    return original.call(this);
  };
  for (let i = 1; i <= 5; i++) {
    graph.update(['a/b/c/d/e/f/g/h/leaf.ts'], { files: { 'a/b/c/d/e/f/g/h/leaf.ts': `export const leaf = ${i};` } });
  }
  assert.equal(rebuilds, 0, 'a content-only change keeps every directory listing');
  graph.update(['a/b/c/d/e/f/g/h/i/new.ts'], { files: { 'a/b/c/d/e/f/g/h/i/new.ts': 'export {};' } });
  assert.equal(rebuilds, 1, 'a new file rebuilds the tree once, not once per ancestor');
  graph.update(['a/b/c/d/e/f/g/h/i/new.ts'], { files: { 'a/b/c/d/e/f/g/h/i/new.ts': null } });
  assert.equal(rebuilds, 2);
});

test('update() re-resolves when a file is replaced by a directory of the same name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-graph-file-to-dir-'));
  try {
    const entry = path.join(root, 'entry.ts');
    const dep = path.join(root, 'dep');
    const depTs = path.join(root, 'dep.ts');
    fs.writeFileSync(entry, 'import { value } from "./dep"; export { value };\n');
    fs.writeFileSync(dep, 'export const value = 1;\n');
    fs.writeFileSync(depTs, 'export const value = 2;\n');

    const graph = buildDependencyGraph({ entry });
    const normEntry = entry.replace(/\\/g, '/');
    const normDep = dep.replace(/\\/g, '/');
    const normDepTs = depTs.replace(/\\/g, '/');
    assert.equal(graph.nodes.get(normEntry).edges[0].to, normDep);

    fs.unlinkSync(dep);
    fs.mkdirSync(dep);
    graph.update(dep);

    const fresh = buildDependencyGraph({ entry });
    assert.equal(graph.nodes.get(normEntry).edges[0].to, normDepTs);
    assert.equal(fresh.nodes.get(normEntry).edges[0].to, normDepTs);
    assert.equal(graph.nodes.has(normDep), false);
    const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
    assert.deepEqual(snapshot(graph, rel), snapshot(fresh, rel));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update() resolves index.ts when notified with a newly added directory path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-graph-add-dir-'));
  try {
    const entry = path.join(root, 'entry.ts');
    const depDir = path.join(root, 'dep');
    const depIndex = path.join(depDir, 'index.ts');
    fs.writeFileSync(entry, 'import { value } from "./dep"; export { value };\n');

    const graph = buildDependencyGraph({ entry });
    assert.deepEqual(graph.getDependencies(entry), []);

    fs.mkdirSync(depDir);
    fs.writeFileSync(depIndex, 'export const value = 3;\n');
    graph.update(depDir);

    const fresh = buildDependencyGraph({ entry });
    const normDepIndex = depIndex.replace(/\\/g, '/');
    assert.deepEqual(graph.getDependencies(entry), [normDepIndex]);
    assert.deepEqual(fresh.getDependencies(entry), [normDepIndex]);
    assert.deepEqual(graph.getDependents(depIndex), [entry.replace(/\\/g, '/')]);
    const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
    assert.deepEqual(snapshot(graph, rel), snapshot(fresh, rel));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update() invokes overridden invalidateDir() on a FastModuleResolver subclass', () => {
  const files = {
    'entry.ts': 'import { x } from "route"; export { x };',
    'a.ts': 'export const x = 1;',
    'b.ts': 'export const x = 2;',
    'routes.json': '"a"',
  };
  class RouteResolver extends FastModuleResolver {
    resolve(from, specifier, mode) {
      if (specifier === 'route') {
        this.target ??= JSON.parse(files['routes.json']);
        specifier = `./${this.target}.ts`;
      }
      return super.resolve(from, specifier, mode);
    }
    invalidateDir(dir) {
      this.target = undefined;
      super.invalidateDir(dir);
    }
  }
  const resolver = new RouteResolver({ fileMap: files });
  const graph = buildDependencyGraph({ entry: 'entry.ts', files, resolver });
  assert.deepEqual(graph.getDependencies('entry.ts'), ['a.ts']);
  files['routes.json'] = '"b"';
  graph.update('routes.json', { files: { 'routes.json': files['routes.json'] } });
  const fresh = buildDependencyGraph({ entry: 'entry.ts', files, resolver: new RouteResolver({ fileMap: files }) });
  assert.deepEqual(graph.getDependencies('entry.ts'), ['b.ts']);
  assert.deepEqual(graph.getDependents('b.ts'), ['entry.ts']);
  assert.deepEqual(snapshot(graph, (p) => p), snapshot(fresh, (p) => p));
});

test('update() invalidates touchedDirs alongside invalidated dirs for custom invalidateDir() subclasses', () => {
  for (const mode of ['add', 'delete', 'ancestor-add']) {
    const files = {
      'entry.ts': 'import { x } from "route"; export { x };',
      'cfg/routes.json': '"a"',
      'cfg/a.ts': 'export const x = 1;',
      'cfg/b.ts': 'export const x = 2;',
      ...(mode === 'delete' ? { 'other/old.ts': 'export {};' } : {}),
    };
    const invalidatedDirs = [];
    class RouteResolver extends FastModuleResolver {
      resolve(from, specifier, modeArg) {
        if (specifier === 'route') {
          this.target ??= JSON.parse(files['cfg/routes.json']);
          specifier = `./cfg/${this.target}.ts`;
        }
        return super.resolve(from, specifier, modeArg);
      }
      invalidateDir(dir) {
        invalidatedDirs.push(dir);
        if (dir === 'cfg') this.target = undefined;
        super.invalidateDir(dir);
      }
    }
    const graph = buildDependencyGraph({ entry: 'entry.ts', files, resolver: new RouteResolver({ fileMap: files }) });
    const updates = mode === 'add'
      ? { 'cfg/routes.json': '"b"', 'other/new.ts': 'export {};' }
      : mode === 'delete'
        ? { 'cfg/routes.json': '"b"', 'other/old.ts': null }
        : { 'cfg/routes.json': '"b"', 'cfg/sub/new.ts': 'export {};' };
    for (const [k, v] of Object.entries(updates)) {
      if (v === null) delete files[k];
      else files[k] = v;
    }
    graph.update(Object.keys(updates), { files: updates });
    const fresh = buildDependencyGraph({ entry: 'entry.ts', files, resolver: new RouteResolver({ fileMap: files }) });
    assert.equal(invalidatedDirs.filter((d) => d === 'cfg').length, 1, mode);
    assert.deepEqual(graph.getDependencies('entry.ts'), ['cfg/b.ts'], mode);
    assert.deepEqual(graph.getDependents('cfg/b.ts'), ['entry.ts'], mode);
    assert.deepEqual(snapshot(graph, (p) => p), snapshot(fresh, (p) => p), mode);
  }
});

test('update() resolves files added, modified, or removed in new directories via opts.files even when omitted from changedFiles', () => {
  const files = {
    'e.ts': 'export const x = 0;\n',
    'keep/unchanged.ts': 'import { v } from "../later/mod"; export { v };\n',
  };
  const graph = buildDependencyGraph({
    entries: ['e.ts', 'keep/unchanged.ts'],
    files,
    resolveNodeModules: true,
  });
  assert.deepEqual(graph.getDependencies('e.ts'), []);
  assert.deepEqual(graph.getDependencies('keep/unchanged.ts'), []);

  // Step 1: Add files in brand-new directories (`sub/index.ts`, `later/mod.ts`, `node_modules/pkg/index.js`)
  // via `opts.files` while passing only `'e.ts'` as `changedFiles`.
  files['e.ts'] = 'import "./sub"; import "pkg";\n';
  files['sub/index.ts'] = 'import "./deep/leaf"; export const s = 1;\n';
  files['sub/deep/leaf.ts'] = 'export const leaf = 2;\n';
  files['later/mod.ts'] = 'export const v = 3;\n';
  files['node_modules/pkg/package.json'] = JSON.stringify({ name: 'pkg', main: 'index.js' });
  files['node_modules/pkg/index.js'] = 'export const p = 4;\n';

  graph.update('e.ts', { files });
  let fresh = buildDependencyGraph({
    entries: ['e.ts', 'keep/unchanged.ts'],
    files,
    resolveNodeModules: true,
  });
  assert.deepEqual(snapshot(graph, (p) => p), snapshot(fresh, (p) => p));
  assert.deepEqual(graph.getDependencies('e.ts'), ['sub/index.ts', 'node_modules/pkg/index.js']);
  assert.deepEqual(graph.getDependencies('sub/index.ts'), ['sub/deep/leaf.ts']);
  assert.deepEqual(graph.getDependencies('keep/unchanged.ts'), ['later/mod.ts']);

  // Step 2: Modify a dependency's imports and delete another file via `opts.files` patch without listing them in `changedFiles`.
  files['sub/deep/leaf.ts'] = 'import "./extra"; export const leaf = 20;\n';
  files['sub/deep/extra.ts'] = 'export const extra = 99;\n';
  delete files['later/mod.ts'];
  graph.update('e.ts', {
    files: {
      'sub/deep/leaf.ts': files['sub/deep/leaf.ts'],
      'sub/deep/extra.ts': files['sub/deep/extra.ts'],
      'later/mod.ts': null,
    },
  });
  fresh = buildDependencyGraph({
    entries: ['e.ts', 'keep/unchanged.ts'],
    files,
    resolveNodeModules: true,
  });
  assert.deepEqual(snapshot(graph, (p) => p), snapshot(fresh, (p) => p));
  assert.deepEqual(graph.getDependencies('sub/deep/leaf.ts'), ['sub/deep/extra.ts']);
  assert.deepEqual(graph.getDependencies('keep/unchanged.ts'), []);

  // Step 3: Custom external FastModuleResolver mirrors opts.files additions/undefined-deletions,
  // and unchanged entries in opts.files do NOT invalidate untouched directories or non-existent removals.
  const customFiles = {
    'e.ts': 'import "./untouched/keep";\n',
    'untouched/keep.ts': 'export const k = 1;\n',
  };
  const invalidated = [];
  class TrackingResolver extends FastModuleResolver {
    invalidateDir(dir) {
      invalidated.push(dir);
      super.invalidateDir(dir);
    }
  }
  const customResolver = new TrackingResolver({ fileMap: customFiles });
  const customGraph = buildDependencyGraph({ entry: 'e.ts', files: customFiles, resolver: customResolver });
  assert.deepEqual(customGraph.getDependencies('e.ts'), ['untouched/keep.ts']);

  invalidated.length = 0;
  customGraph.update('e.ts', {
    files: {
      'e.ts': 'import "./untouched/keep"; import "./added/new";\n',
      'untouched/keep.ts': 'export const k = 1;\n',
      'added/new.ts': 'export const n = 2;\n',
      'never-existed/ghost.ts': undefined,
      'never-existed-null/ghost.ts': null,
    },
  });
  assert.deepEqual(customGraph.getDependencies('e.ts'), ['untouched/keep.ts', 'added/new.ts']);
  assert.equal(invalidated.includes('untouched'), false);
  assert.equal(invalidated.includes('never-existed'), false);
  assert.equal(invalidated.includes('never-existed-null'), false);

  customGraph.update([], {
    files: {
      'added/new.ts': undefined,
    },
  });
  assert.deepEqual(customGraph.getDependencies('e.ts'), ['untouched/keep.ts']);
  customGraph.update('e.ts');
  assert.deepEqual(customGraph.getDependencies('e.ts'), ['untouched/keep.ts']);

  // Disk-backed graph ignores stray opts.files without throwing when this.fileMap is null.
  const tmpDisk = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-graph-disk-opts-'));
  try {
    const diskEntry = path.join(tmpDisk, 'entry.ts');
    fs.writeFileSync(diskEntry, 'export const ok = 1;\n');
    const diskGraph = buildDependencyGraph({ entry: diskEntry });
    diskGraph.update([], { files: { 'stray.ts': 'export const s = 1;\n' } });
    diskGraph.update([diskEntry]);
    assert.deepEqual(diskGraph.getDependencies(diskEntry), []);
  } finally {
    fs.rmSync(tmpDisk, { recursive: true, force: true });
  }
});

test('Round 1 review fix: update() detects in-place mutations on a reused Buffer / Uint8Array instance', () => {
  const buf = Buffer.from('import "./a.js";\n');
  const files = {
    'index.js': buf,
    'a.js': 'export const a = 1;\n',
    'b.js': 'export const b = 2;\n',
  };
  const graph = buildDependencyGraph({ entry: 'index.js', files });
  assert.deepEqual(graph.getDependencies('index.js'), ['a.js']);

  // Mutate `a` -> `b` in place on the exact same Buffer object
  buf[buf.indexOf('./a.js') + 2] = 'b'.charCodeAt(0);
  graph.update([], { files: { 'index.js': buf } });

  const fresh = buildDependencyGraph({ entry: 'index.js', files });
  assert.deepEqual(graph.getDependencies('index.js'), ['b.js']);
  assert.deepEqual(graph.getDependencies('index.js'), fresh.getDependencies('index.js'));
});

