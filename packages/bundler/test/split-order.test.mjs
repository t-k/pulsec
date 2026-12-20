// Differential tests for `splitting: true` evaluation order: every entry of a bundle must run its modules in the
// same order as native ESM runs the original sources (see native/compiler/bundler-split-order.h).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle } from '../dist/index.mjs';

const tsvPath = new URL('../../../verification/pict/bundler-split-order.tsv', import.meta.url);
const seedPath = new URL('../../../verification/pict/bundler-split-order.seed.tsv', import.meta.url);

function parseTsv(url) {
  const lines = fs.readFileSync(url, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map(l => {
    const cols = l.split('\t');
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i]; });
    return obj;
  });
}

const log = name => `globalThis.__splitOrderLog.push(${JSON.stringify(name)});`;

async function loadAndLog(file) {
  globalThis.__splitOrderLog = [];
  try {
    const mod = await import(pathToFileURL(file).href);
    return { order: globalThis.__splitOrderLog.join(','), mod };
  } catch (err) {
    return { order: `ERR ${String(err).slice(0, 160)} @${globalThis.__splitOrderLog.join(',')}`, mod: null };
  } finally {
    delete globalThis.__splitOrderLog;
  }
}

/* Evaluate one entry natively and from the split bundle, each in a fresh directory (separate module caches). */
async function runEntry(root, label, graph, entry, minify) {
  const dir = path.join(root, label);
  for (const [rel, content] of Object.entries(graph.files)) {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', rel), content);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const native = await loadAndLog(path.join(dir, 'src', entry));
  const res = bundle({
    entries: graph.entries.map(e => `src/${e}`), cwd: dir, format: 'esm',
    splitting: true, treeshake: true, minify, external: graph.externals,
  });
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir);
  for (const e of graph.externals) fs.copyFileSync(path.join(dir, 'src', e), path.join(outDir, e));
  for (const ch of res.chunks) fs.writeFileSync(path.join(outDir, ch.fileName), ch.code);
  const bundled = await loadAndLog(path.join(outDir, entry.replace(/\.[cm]js$/, '.js')));
  fs.rmSync(dir, { recursive: true, force: true });
  return { native, bundled, chunkCount: res.chunks.length };
}

async function assertNativeOrder(root, label, graph, minifyModes) {
  for (const minify of minifyModes) {
    for (let ei = 0; ei < graph.entries.length; ei++) {
      const tag = `${label} entry=${graph.entries[ei]} minify=${minify}`;
      const { native, bundled } = await runEntry(root, `${label}-${ei}-${minify}`, graph, graph.entries[ei], minify);
      assert.ok(!native.order.startsWith('ERR'), `native run failed (${tag}): ${native.order}`);
      assert.equal(bundled.order, native.order, `evaluation order (${tag}) ${graph.desc ?? ''}`);
    }
  }
}

function withTmpRoot(fn) {
  return async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulsec-split-order-'));
    try {
      await fn(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test('split order: shared CommonJS wrapper is initialized before a co-shared chunk requires it', withTmpRoot(async root => {
  const graph = {
    entries: ['a.mjs', 'b.mjs'],
    externals: [],
    files: {
      'a.mjs': `import { c } from './c.mjs'; ${log('a')} export const v = c;`,
      'b.mjs': `import e from './e.cjs'; import { c } from './c.mjs'; ${log('b')} export const v = e.x + c;`,
      'c.mjs': `import e from './e.cjs'; ${log('c')} export const c = e.x;`,
      'e.cjs': `const f = require('./f.cjs'); ${log('e')} module.exports = { x: f.y };`,
      'f.cjs': `${log('f')} module.exports = { y: 7 };`,
    },
  };
  for (const minify of [false, true]) {
    const a = await runEntry(root, `cjs-a-${minify}`, graph, 'a.mjs', minify);
    assert.equal(a.bundled.order, 'f,e,c,a', `a order minify=${minify}`);
    assert.equal(a.bundled.mod.v, 7);
    const b = await runEntry(root, `cjs-b-${minify}`, graph, 'b.mjs', minify);
    assert.equal(b.bundled.order, b.native.order, `b order minify=${minify}`);
    assert.equal(b.bundled.mod.v, 14);
  }
}));

test('split order: dependency shared with another entry keeps its initialization order', withTmpRoot(async root => {
  /* `e.cjs` reads the value `d` sets; entry b imports `e` first, entry a imports `d` first */
  const cjsReader = {
    entries: ['a.mjs', 'b.mjs'],
    externals: [],
    files: {
      'a.mjs': `import { d } from './d.mjs'; import { c } from './c.mjs'; ${log('a')} export const v = c;`,
      'b.mjs': `import e from './e.cjs'; import { c } from './c.mjs'; import { d } from './d.mjs'; ${log('b')} export const v = c + d.value;`,
      'c.mjs': `import e from './e.cjs'; ${log('c')} export const c = e.seen;`,
      'd.mjs': `${log('d')} globalThis.__splitOrderD = 7; export const d = { value: 7 };`,
      'e.cjs': `${log('e')} module.exports = { seen: globalThis.__splitOrderD ?? 0 };`,
    },
  };
  /* `f` and `e` share a chunk, but entry b imports `f`, external `y`, then `c -> d -> e` */
  const externalBetween = {
    entries: ['a.mjs', 'b.mjs'],
    externals: ['./y.mjs'],
    files: {
      'a.mjs': `import { c } from './c.mjs'; ${log('a')} export const v = c;`,
      'b.mjs': `import './f.mjs'; import './y.mjs'; import { c } from './c.mjs'; ${log('b')} export const v = c;`,
      'c.mjs': `import { d } from './d.mjs'; ${log('c')} export const c = d;`,
      'd.mjs': `import { e } from './e.mjs'; ${log('d')} export const d = e;`,
      'e.mjs': `import './f.mjs'; ${log('e')} export const e = globalThis.__splitOrderY ?? 0;`,
      'f.mjs': `${log('f')} export const f = 1;`,
      'y.mjs': `${log('y')} globalThis.__splitOrderY = 7;`,
    },
  };
  /* single entry, cycle b -> d -> c -> (external y, b): `d` reads what `y` sets */
  const cycleExternal = {
    entries: ['a.mjs'],
    externals: ['./y.mjs'],
    files: {
      'a.mjs': `import { b } from './b.mjs'; ${log('a')} export const v = b;`,
      'b.mjs': `import { d } from './d.mjs'; ${log('b')} export const b = d;`,
      'c.mjs': `import './y.mjs'; import './b.mjs'; ${log('c')} export const c = 1;`,
      'd.mjs': `import './c.mjs'; ${log('d')} export const d = globalThis.__splitOrderY ?? 0;`,
      'y.mjs': `${log('y')} globalThis.__splitOrderY = 7;`,
    },
  };
  try {
    for (const minify of [false, true]) {
      delete globalThis.__splitOrderD;
      const r1 = await runEntry(root, `d-e-${minify}`, cjsReader, 'a.mjs', minify);
      assert.equal(r1.bundled.order, 'd,e,c,a', `d before e (minify=${minify})`);
      assert.equal(r1.bundled.mod.v, 7);
      delete globalThis.__splitOrderY;
      const r2 = await runEntry(root, `f-y-e-${minify}`, externalBetween, 'b.mjs', minify);
      assert.equal(r2.bundled.order, 'f,y,e,d,c,b', `external between shared deps (minify=${minify})`);
      assert.equal(r2.bundled.mod.v, 7);
      delete globalThis.__splitOrderY;
      const r3 = await runEntry(root, `cycle-y-${minify}`, cycleExternal, 'a.mjs', minify);
      assert.equal(r3.bundled.order, 'y,c,d,b,a', `cycle with external first (minify=${minify})`);
      assert.equal(r3.bundled.mod.v, 7);
    }
  } finally {
    delete globalThis.__splitOrderD;
    delete globalThis.__splitOrderY;
  }
}));

/* Graph for one PICT row: entries import shared `A`/`B` in different orders over a common leaf `L`. */
function pictGraph(row) {
  const entryCount = Number(row.entries);
  const imports = { e0: ['A', 'B'], e1: ['B', 'A'], e2: ['B'], A: ['L'], B: ['L'], L: [] };
  const cjs = new Set();
  const externals = [];
  if (row.sharedCjs === 'first_import') {
    cjs.add('C');
    for (let i = 0; i < entryCount; i++) imports[`e${i}`].unshift('C');
  } else if (row.sharedCjs === 'last_import') {
    cjs.add('C');
    for (let i = 0; i < entryCount; i++) imports[`e${i}`].push('C');
  } else if (row.sharedCjs === 'required_chain') {
    cjs.add('C');
    cjs.add('D');
    imports.C = ['D'];
    imports.D = [];
    imports.B.unshift('C');
    imports.e1.unshift('C');
  }
  if (cjs.has('C') && !imports.C) imports.C = [];
  if (row.external !== 'none') externals.push('./x.mjs');
  if (row.external === 'before') imports.e0.unshift('x');
  else if (row.external === 'between') imports.e0.splice(imports.e0.indexOf('B'), 0, 'x');
  else if (row.external === 'after_leaf') imports.B.push('x');
  if (row.cycle === 'shared_cycle') imports.L.push('A');
  else if (row.cycle === 'via_entry') imports.L.push('e0');

  const names = ['A', 'B', 'L', ...cjs];
  for (let i = 0; i < entryCount; i++) names.push(`e${i}`);
  const fileOf = n => (n === 'x' ? './x.mjs' : `./${n}${cjs.has(n) ? '.cjs' : '.mjs'}`);
  const files = {};
  for (const n of names) {
    files[fileOf(n).slice(2)] = cjs.has(n)
      ? `${imports[n].map(d => `require(${JSON.stringify(fileOf(d))});`).join('\n')}\n${log(n)}\nmodule.exports = { n: ${JSON.stringify(n)} };\n`
      : `${imports[n].map(d => `import ${JSON.stringify(fileOf(d))};`).join('\n')}\n${log(n)}\nexport const n = ${JSON.stringify(n)};\n`;
  }
  if (externals.length) files['x.mjs'] = `${log('x')}\n`;
  const entries = [];
  for (let i = 0; i < entryCount; i++) entries.push(`e${i}.mjs`);
  return { files, entries, externals, desc: JSON.stringify(row) };
}

test('split order PICT: seed rows are all present in bundler-split-order.tsv', () => {
  const rowKeys = new Set(parseTsv(tsvPath).map(r => JSON.stringify(r)));
  for (const s of parseTsv(seedPath)) {
    assert.ok(rowKeys.has(JSON.stringify(s)), `Missing seed row: ${JSON.stringify(s)}`);
  }
});

test('split order PICT: every row evaluates each entry in native ESM order', withTmpRoot(async root => {
  const rows = parseTsv(tsvPath);
  assert.ok(rows.length >= 15);
  let i = 0;
  for (const row of rows) {
    await assertNativeOrder(root, `pict${i++}`, pictGraph(row), [row.minify === 'true']);
  }
}));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Random module graph: 3-7 modules, 1-3 entries, optional CommonJS modules, externals, and cycles. */
function randomGraph(seed, allowCjs) {
  const r = mulberry32(seed);
  const n = 3 + Math.floor(r() * 5);
  const extCount = Math.floor(r() * 3);
  const entryCount = 1 + Math.floor(r() * 2.5);
  const acyclic = r() < 0.6;
  const mods = [];
  for (let i = 0; i < n; i++) mods.push({ name: `m${i}`, cjs: allowCjs && i >= entryCount && r() < 0.3, deps: [] });
  for (let i = 0; i < n; i++) {
    const m = mods[i];
    const k = Math.floor(r() * 4);
    for (let j = 0; j < k; j++) {
      if (!m.cjs && extCount && r() < 0.25) {
        const e = `x${Math.floor(r() * extCount)}`;
        if (!m.deps.includes(e)) m.deps.push(e);
        continue;
      }
      const t = Math.floor(r() * n);
      if (t === i || t < entryCount) continue;
      if (acyclic && t <= i) continue;
      if (m.cjs && !mods[t].cjs) continue;
      if (!m.deps.includes(`m${t}`)) m.deps.push(`m${t}`);
    }
  }
  const fileOf = d => (d[0] === 'x' ? `./${d}.mjs` : `./${d}${mods[Number(d.slice(1))].cjs ? '.cjs' : '.mjs'}`);
  const files = {};
  for (const m of mods) {
    files[fileOf(m.name).slice(2)] = m.cjs
      ? `${m.deps.map(d => `require(${JSON.stringify(fileOf(d))});`).join('\n')}\n${log(m.name)}\nmodule.exports = { n: ${JSON.stringify(m.name)} };\n`
      : `${m.deps.map(d => `import ${JSON.stringify(fileOf(d))};`).join('\n')}\n${log(m.name)}\nexport const n = ${JSON.stringify(m.name)};\n`;
  }
  const externals = [];
  for (let i = 0; i < extCount; i++) {
    files[`x${i}.mjs`] = `${log(`x${i}`)}\n`;
    externals.push(`./x${i}.mjs`);
  }
  return {
    files, externals,
    entries: mods.slice(0, entryCount).map(m => `${m.name}.mjs`),
    desc: `seed=${seed} ${mods.map(m => `${m.name}${m.cjs ? '(cjs)' : ''}:[${m.deps}]`).join(' ')}`,
  };
}

test('split order: random ESM graphs evaluate in native order', withTmpRoot(async root => {
  for (let seed = 1; seed <= 250; seed++) {
    await assertNativeOrder(root, `esm${seed}`, randomGraph(seed, false), [seed % 5 === 0]);
  }
}));

test('split order: random ESM + CommonJS graphs evaluate in native order', withTmpRoot(async root => {
  /* 1465..2996 include shapes that once diverged (CJS call hoisted behind an external, two-way cyclic chunk) */
  const seeds = [1465, 1469, 1752, 2180, 2238, 2401, 2503, 2710, 2845, 2996, 4212];
  for (let seed = 1; seed <= 250; seed++) seeds.push(seed);
  for (const seed of seeds) {
    await assertNativeOrder(root, `cjs${seed}`, randomGraph(seed, true), [seed % 5 === 0]);
  }
}));

test('split order (R1): entry imported by another entry inside a cycle, and a shared chunk in a cycle through entries', withTmpRoot(async root => {
  /* a -> c, b ; b -> c, d ; d -> b: `c` and `d` are shared by both entries but `d` waits for `b` */
  const entryEdge = {
    entries: ['a.mjs', 'b.mjs'],
    externals: [],
    files: {
      'a.mjs': `import './c.mjs'; import './b.mjs'; ${log('a')}`,
      'b.mjs': `import './c.mjs'; import './d.mjs'; ${log('b')}`,
      'c.mjs': log('c'),
      'd.mjs': `import './b.mjs'; ${log('d')}`,
    },
  };
  /* four entries; the shared chunk {m4, m5} sits in a cycle that passes through the entries (fuzzer seed 838) */
  const deps = { m0: ['m1'], m1: ['m4', 'm5'], m2: [], m3: ['m5', 'm1'], m4: ['m0', 'm3', 'm2'], m5: ['m2', 'm0', 'm4'] };
  const throughEntries = { entries: ['m0.mjs', 'm1.mjs', 'm2.mjs', 'm3.mjs'], externals: [], files: {} };
  for (const [name, ds] of Object.entries(deps)) {
    throughEntries.files[`${name}.mjs`] = `${ds.map(d => `import './${d}.mjs';`).join(' ')} ${log(name)}`;
  }
  for (const minify of [false, true]) {
    const r = await runEntry(root, `entry-edge-${minify}`, entryEdge, 'a.mjs', minify);
    assert.equal(r.bundled.order, 'c,d,b,a', `entry edge (minify=${minify})`);
  }
  await assertNativeOrder(root, 'entry-edge', entryEdge, [false]);
  await assertNativeOrder(root, 'through-entries', throughEntries, [false, true]);
}));

test('split order (R1): require() cycle through a CommonJS entry loads without touching an uninitialized wrapper', withTmpRoot(async root => {
  const graph = {
    entries: ['a.mjs', 'x.cjs'],
    externals: [],
    files: {
      'a.mjs': `import './p.cjs'; import './b.mjs'; ${log('a')}`,
      'b.mjs': log('b'),
      'p.cjs': `require('./x.cjs'); ${log('p')} module.exports = {};`,
      'x.cjs': `require('./p.cjs'); ${log('x')} module.exports = { tag: 'x' };`,
    },
  };
  for (const minify of [false, true]) {
    const a = await runEntry(root, `cjs-entry-a-${minify}`, graph, 'a.mjs', minify);
    assert.equal(a.bundled.order, 'x,p,b,a', `from a (minify=${minify})`);
    const x = await runEntry(root, `cjs-entry-x-${minify}`, { ...graph, entries: ['a.mjs', 'x.cjs'] }, 'x.cjs', minify);
    assert.equal(x.bundled.order, 'p,x', `from x (minify=${minify})`);
    assert.equal(x.bundled.mod.default.tag, 'x');
  }
}));

test('split order (R1): interleaved internal and external imports stay in native order and plan in bounded time', withTmpRoot(async root => {
  const pairs = 300;
  const files = {};
  let entry = '';
  const externals = [];
  for (let i = 0; i < pairs; i++) {
    entry += `import './m${i}.mjs'; import './x${i}.mjs';\n`;
    files[`m${i}.mjs`] = `globalThis.__splitOrderLog.push('m${i}');\n`;
    files[`x${i}.mjs`] = `globalThis.__splitOrderLog.push('x${i}');\n`;
    externals.push(`./x${i}.mjs`);
  }
  files['entry.mjs'] = `${entry}${log('entry')}`;
  const started = performance.now();
  const r = await runEntry(root, 'interleaved', { entries: ['entry.mjs'], externals, files }, 'entry.mjs', false);
  const elapsed = performance.now() - started;
  assert.equal(r.bundled.order, r.native.order);
  assert.ok(r.bundled.order.startsWith('m0,x0,m1,x1,m2,x2'), r.bundled.order.slice(0, 40));
  /* generous bound: the cubic planner needed seconds for this size, the current one a few milliseconds */
  assert.ok(elapsed < 5000, `bundling ${pairs} interleaved pairs took ${elapsed.toFixed(0)}ms`);
}));

/* Random graphs with imports of entries, CommonJS entries and up to four entries */
function randomEntryGraph(seed) {
  const r = mulberry32(seed);
  const n = 3 + Math.floor(r() * 5);
  const extCount = Math.floor(r() * 3);
  const entryCount = Math.min(n, 1 + Math.floor(r() * 4));
  const acyclic = r() < 0.6;
  const mods = [];
  for (let i = 0; i < n; i++) mods.push({ name: `m${i}`, cjs: r() < 0.3, deps: [] });
  for (let i = 0; i < n; i++) {
    const m = mods[i];
    const k = Math.floor(r() * 4);
    for (let j = 0; j < k; j++) {
      if (!m.cjs && extCount && r() < 0.25) {
        const e = `x${Math.floor(r() * extCount)}`;
        if (!m.deps.includes(e)) m.deps.push(e);
        continue;
      }
      const t = Math.floor(r() * n);
      if (t === i || (acyclic && t <= i) || (m.cjs && !mods[t].cjs)) continue;
      if (!m.deps.includes(`m${t}`)) m.deps.push(`m${t}`);
    }
  }
  const fileOf = d => (d[0] === 'x' ? `./${d}.mjs` : `./${d}${mods[Number(d.slice(1))].cjs ? '.cjs' : '.mjs'}`);
  const files = {};
  for (const m of mods) {
    files[fileOf(m.name).slice(2)] = m.cjs
      ? `${m.deps.map(d => `require(${JSON.stringify(fileOf(d))});`).join('\n')}\n${log(m.name)}\nmodule.exports = { n: ${JSON.stringify(m.name)} };\n`
      : `${m.deps.map(d => `import ${JSON.stringify(fileOf(d))};`).join('\n')}\n${log(m.name)}\nexport const n = ${JSON.stringify(m.name)};\n`;
  }
  const externals = [];
  for (let i = 0; i < extCount; i++) {
    files[`x${i}.mjs`] = `${log(`x${i}`)}\n`;
    externals.push(`./x${i}.mjs`);
  }
  return {
    files, externals,
    entries: mods.slice(0, entryCount).map(m => fileOf(m.name).slice(2)),
    desc: `seed=${seed} ${mods.map(m => `${m.name}${m.cjs ? '(cjs)' : ''}:[${m.deps}]`).join(' ')}`,
  };
}

test('split order (R1): random graphs with entry-to-entry imports and CommonJS entries evaluate in native order', withTmpRoot(async root => {
  for (let seed = 1; seed <= 300; seed++) {
    const graph = randomEntryGraph(seed);
    for (let ei = 0; ei < graph.entries.length; ei++) {
      const entry = graph.entries[ei];
      const { native, bundled } = await runEntry(root, `ee${seed}-${ei}`, graph, entry, seed % 5 === 0);
      assert.equal(bundled.order, native.order, `evaluation order entry=${entry} ${graph.desc}`);
    }
  }
}));

test('split order (R2): dynamic import of a CommonJS module whose wrapper moved to a definition chunk resolves to its facade', withTmpRoot(async root => {
  const load = async (label, graph, entry, minify) => {
    const dir = path.join(root, label);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (const [rel, content] of Object.entries(graph.files)) fs.writeFileSync(path.join(dir, 'src', rel), content);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const res = bundle({ entries: graph.entries.map(e => `src/${e}`), cwd: dir, format: 'esm', splitting: true, treeshake: true, minify });
    fs.mkdirSync(path.join(dir, 'out'));
    for (const ch of res.chunks) fs.writeFileSync(path.join(dir, 'out', ch.fileName), ch.code);
    globalThis.__splitOrderLog = [];
    const mod = await import(pathToFileURL(path.join(dir, 'out', entry)).href);
    return mod;
  };
  try {
    for (const minify of [false, true]) {
      /* x.cjs is an entry, required by p.cjs (another chunk) and loaded with import() */
      const entryFacade = await load(`dyn-entry-${minify}`, {
        entries: ['a.mjs', 'x.cjs'],
        files: {
          'a.mjs': "import './p.cjs'; export const load = () => import('./x.cjs');",
          'p.cjs': "module.exports = require('./x.cjs');",
          'x.cjs': `${log('x')} module.exports = { value: 42 };`,
        },
      }, 'a.js', minify);
      assert.equal((await entryFacade.load()).default.value, 42, `CommonJS entry (minify=${minify})`);
      assert.deepEqual(globalThis.__splitOrderLog, ['x'], 'the wrapper runs once');

      /* x.cjs is only a dynamic import target, also required statically through p.cjs inside a cycle */
      const dynFacade = await load(`dyn-cycle-${minify}`, {
        entries: ['a.mjs'],
        files: {
          'a.mjs': `import './q.mjs'; ${log('a')} export const load = () => import('./x.cjs');`,
          'q.mjs': `import p from './p.cjs'; import './r.mjs'; ${log('q')} export const pv = p;`,
          'r.mjs': log('r'),
          'p.cjs': `const x = require('./x.cjs'); ${log('p')} module.exports = { x };`,
          'x.cjs': `require('./p.cjs'); ${log('x')} module.exports = { tag: 'x' };`,
        },
      }, 'a.js', minify);
      assert.deepEqual(globalThis.__splitOrderLog, ['x', 'p', 'r', 'q', 'a'], `static part (minify=${minify})`);
      assert.equal((await dynFacade.load()).default.tag, 'x', `dynamic CommonJS target (minify=${minify})`);
      assert.deepEqual(globalThis.__splitOrderLog, ['x', 'p', 'r', 'q', 'a'], 'import() does not run the wrapper again');
    }
  } finally {
    delete globalThis.__splitOrderLog;
  }
}));

test('split order (fdfb50c follow-up): re-exported CommonJS runs in order and CommonJS namespace import does not run before prior ESM', withTmpRoot(async root => {
  const load = async (label, graph, entry, minify) => {
    const dir = path.join(root, label);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (const [rel, content] of Object.entries(graph.files)) fs.writeFileSync(path.join(dir, 'src', rel), content);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const res = bundle({ entries: graph.entries.map(e => `src/${e}`), cwd: dir, format: 'esm', splitting: true, treeshake: true, minify });
    fs.mkdirSync(path.join(dir, 'out'));
    for (const ch of res.chunks) fs.writeFileSync(path.join(dir, 'out', ch.fileName), ch.code);
    delete globalThis.__fdfbFlag;
    delete globalThis.__fdfbObserved;
    globalThis.__splitOrderLog = [];
    return import(pathToFileURL(path.join(dir, 'out', entry)).href);
  };
  try {
    for (const minify of [false, true]) {
      /* 1. Re-exported CommonJS must execute before the re-exporter's body */
      const reexports = [
        ['star', "export * from './x.cjs';\nexport const observed = globalThis.__fdfbFlag ?? 0;\n"],
        ['default', "export { default as x } from './x.cjs';\nexport const observed = globalThis.__fdfbFlag ?? 0;\n"],
        ['empty', "export {} from './x.cjs';\nexport const observed = globalThis.__fdfbFlag ?? 0;\n"],
      ];
      for (const [kind, aSrc] of reexports) {
        const mod = await load(`reexp-cjs-${kind}-${minify}`, {
          entries: ['a.mjs', 'x.cjs'],
          files: {
            'x.cjs': 'globalThis.__fdfbFlag = 7; exports.v = 42;\n',
            'a.mjs': aSrc,
          },
        }, 'a.js', minify);
        assert.equal(mod.observed, 7, `re-export (${kind}) runs shared CJS (minify=${minify})`);
      }

      /* Re-exporting CJS before a following ESM import keeps x -> after order */
      const reexpOrder = await load(`reexp-cjs-order-${minify}`, {
        entries: ['a.mjs', 'x.cjs'],
        files: {
          'x.cjs': `${log('x')} globalThis.__fdfbFlag = 7; exports.v = 42;\n`,
          'after.mjs': `${log('after')} globalThis.__fdfbObserved = globalThis.__fdfbFlag ?? 0;\n`,
          'a.mjs': "export * from './x.cjs';\nimport './after.mjs';\nexport const observed = globalThis.__fdfbObserved;\n",
        },
      }, 'a.js', minify);
      assert.equal(reexpOrder.observed, 7, `re-export CJS runs before following ESM (minify=${minify})`);
      assert.deepEqual(globalThis.__splitOrderLog, ['x', 'after'], `re-export CJS order (minify=${minify})`);

      /* 2. Namespace import of shared CJS must not run before a prior ESM import */
      const nsCjsEntry = await load(`ns-cjs-entry-${minify}`, {
        entries: ['a.mjs', 'x.cjs'],
        files: {
          'x.cjs': 'globalThis.__fdfbFlag = 7; exports.v = 42;\n',
          'prior.mjs': 'globalThis.__fdfbObserved = globalThis.__fdfbFlag ?? 0;\n',
          'a.mjs': "import './prior.mjs';\nimport * as ns from './x.cjs';\nexport const value = ns;\nexport const observed = globalThis.__fdfbObserved;\n",
        },
      }, 'a.js', minify);
      assert.equal(nsCjsEntry.observed, 0, `prior ESM runs before CJS namespace (entries=[a,x], minify=${minify})`);
      assert.equal(nsCjsEntry.value.v, 42, `CJS namespace exports remain accessible (entries=[a,x], minify=${minify})`);

      const nsEsmEntry = await load(`ns-esm-entry-${minify}`, {
        entries: ['a.mjs', 'b.mjs'],
        files: {
          'x.cjs': 'globalThis.__fdfbFlag = 7; exports.v = 42;\n',
          'prior.mjs': 'globalThis.__fdfbObserved = globalThis.__fdfbFlag ?? 0;\n',
          'a.mjs': "import './prior.mjs';\nimport * as ns from './x.cjs';\nexport const value = ns;\nexport const observed = globalThis.__fdfbObserved;\n",
          'b.mjs': "import x from './x.cjs';\nexport const bv = x.v;\n",
        },
      }, 'a.js', minify);
      assert.equal(nsEsmEntry.observed, 0, `prior ESM runs before CJS namespace (entries=[a,b], minify=${minify})`);
      assert.equal(nsEsmEntry.value.v, 42, `CJS namespace exports remain accessible (entries=[a,b], minify=${minify})`);

      /* 766a53f follow-up #3: cyclic split read of initialized CommonJS namespace re-export */
      const cycNs = await load(`cyc-cjs-ns-${minify}`, {
        entries: ['a.mjs', 'x.cjs'],
        files: {
          'a.mjs': "export * as ns from './x.cjs';\nimport './b.mjs';\nexport const observed = globalThis.__fdfbObserved;\n",
          'b.mjs': "import * as a from './a.mjs';\nglobalThis.__fdfbObserved = a.ns.v;\n",
          'x.cjs': 'exports.v = 42;\n',
        },
      }, 'a.js', minify);
      assert.equal(cycNs.observed, 42, `cyclic split read of initialized CJS namespace (minify=${minify})`);

      /* fccd21a follow-up #4: cyclic split read of initialized CommonJS named re-export,
       * plus Sol/Terra R1 regressions: `__cjs_stub` alias collision, sibling entry without trailing ESM dep,
       * and unrelated entry not evaluating another entry's throwing getter. */
      const cycNamed = await load(`cyc-cjs-named-${minify}`, {
        entries: ['a.mjs', 'c.mjs', 'x.cjs'],
        files: {
          'a.mjs': "export { v as __cjs_stub } from './x.cjs';\nimport './b.mjs';\nexport const observed = globalThis.__fdfbObserved;\n",
          'b.mjs': "import * as a from './a.mjs';\nglobalThis.__fdfbObserved = a.__cjs_stub;\n",
          'c.mjs': "export { v as other } from './x.cjs';\n",
          'x.cjs': 'exports.v = 42;\n',
        },
      }, 'a.js', minify);
      assert.equal(cycNamed.observed, 42, `cyclic split read of initialized CJS named re-export (minify=${minify})`);
      const siblingOther = await load(`cyc-cjs-sibling-${minify}`, {
        entries: ['a.mjs', 'c.mjs', 'x.cjs'],
        files: {
          'a.mjs': "export { v as __cjs_stub } from './x.cjs';\nimport './b.mjs';\nexport const observed = globalThis.__fdfbObserved;\n",
          'b.mjs': "import * as a from './a.mjs';\nglobalThis.__fdfbObserved = a.__cjs_stub;\n",
          'c.mjs': "export { v as other } from './x.cjs';\n",
          'x.cjs': 'exports.v = 42;\n',
        },
      }, 'c.js', minify);
      assert.equal(siblingOther.other, 42, `sibling entry without trailing dep keeps CJS named re-export (minify=${minify})`);
      const lazyEntry = await load(`cyc-cjs-no-foreign-getter-${minify}`, {
        entries: ['d.mjs', 'e.mjs', 'x.cjs'],
        files: {
          'd.mjs': "import './x.cjs';\nexport const ok = 1;\n",
          'e.mjs': "export { bad } from './x.cjs';\nimport './f.mjs';\n",
          'f.mjs': 'export const f = 1;\n',
          'x.cjs': "exports.v = 42; Object.defineProperty(exports, 'bad', { enumerable: true, get() { throw new Error('foreign getter'); } });\n",
        },
      }, 'd.js', minify);
      assert.equal(lazyEntry.ok, 1, `shared CJS stub does not evaluate another entry's throwing getter (minify=${minify})`);

      /* Sol/Terra R2: entry colliding with helper chunk name `chunk-cjs-reexp-0-2.js` gets unique fileNames */
      const colDir = path.join(root, `cyc-cjs-name-clash-${minify}`);
      fs.mkdirSync(path.join(colDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(colDir, 'package.json'), '{"type":"module"}');
      fs.writeFileSync(path.join(colDir, 'src', 'a.mjs'), "export { v as val } from './x.cjs';\nimport './b.mjs';\nexport const observed = globalThis.__fdfbObserved;\n");
      fs.writeFileSync(path.join(colDir, 'src', 'b.mjs'), "import * as a from './a.mjs';\nglobalThis.__fdfbObserved = a.val;\n");
      fs.writeFileSync(path.join(colDir, 'src', 'chunk-cjs-reexp-0-2.mjs'), 'export const collision = 99;\n');
      fs.writeFileSync(path.join(colDir, 'src', 'x.cjs'), 'exports.v = 42;\n');
      const colRes = bundle({
        entries: ['src/a.mjs', 'src/chunk-cjs-reexp-0-2.mjs', 'src/x.cjs'],
        cwd: colDir,
        format: 'esm',
        splitting: true,
        treeshake: true,
        minify,
        sourcemap: true,
      });
      const colNames = colRes.chunks.map((c) => c.fileName);
      assert.equal(new Set(colNames).size, colNames.length, `helper chunk fileNames are unique (minify=${minify})`);
      const reexpHelper = colRes.chunks.find((c) => c.fileName.startsWith('chunk-cjs-reexp-') && c.fileName !== 'chunk-cjs-reexp-0-2.js');
      const reexpMap = reexpHelper && reexpHelper.map ? JSON.parse(reexpHelper.map) : null;
      assert.ok(reexpMap && reexpMap.version === 3 && reexpMap.mappings.length > 0 && reexpMap.sources.some((s) => s.endsWith('a.mjs')),
        `CJS reexp helper chunk has populated v3 sourcemap (minify=${minify})`);
      const colOut = path.join(colDir, 'out');
      fs.mkdirSync(colOut, { recursive: true });
      for (const ch of colRes.chunks) fs.writeFileSync(path.join(colOut, ch.fileName), ch.code);
      const colMod = await import(pathToFileURL(path.join(colOut, 'chunk-cjs-reexp-0-2.js')).href);
      assert.equal(colMod.collision, 99, `entry chunk not overwritten by CJS reexp helper chunk (minify=${minify})`);

      /* 766a53f follow-up: `export { default as val } from './x.cjs'` exposes `val` on split entry */
      const reexpVal = await load(`reexp-cjs-val-${minify}`, {
        entries: ['a.mjs', 'x.cjs'],
        files: {
          'x.cjs': 'globalThis.__fdfbFlag = 7; exports.v = 42;\n',
          'a.mjs': "export { default as val } from './x.cjs';\nexport const observed = globalThis.__fdfbFlag ?? 0;\n",
        },
      }, 'a.js', minify);
      assert.equal(reexpVal.observed, 7, `re-export default runs CJS (minify=${minify})`);
      assert.equal(reexpVal.val.v, 42, `re-export default exposes val.v === 42 (minify=${minify})`);
    }
  } finally {
    delete globalThis.__fdfbFlag;
    delete globalThis.__fdfbObserved;
    delete globalThis.__splitOrderLog;
  }
}));
