import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Feed compiled JS to the plugin independently of the native compiler build.
const compiler = require('../../../dist/compiler.cjs');
const original = compiler.compile;
compiler.compile = code => ({ code });
const pulsec = require('../dist/index.cjs');
compiler.compile = original;

const id = 'virtual:pulsec-solid-refresh';
const web = 'import * as _pSolid from "solid-js/web";';
function setup(hot, command = 'serve', mode = 'development') {
  const plugin = pulsec({ jsx: 'solid', hot, includeNodeModules: true, tsconfig: false });
  plugin.config({}, { command, mode });
  plugin.configResolved({ command });
  return plugin;
}

test('refresh is limited to client dev and never contaminates the compiler cache', () => {
  const code = web + 'export function App() { return _pSolid.template("<div></div>")(); }';
  const plugin = setup();
  const path = '/app/App.tsx';
  assert.ok(plugin.transform(code, path).code.includes(id));
  assert.equal(plugin.transform(code, path, { ssr: true }).code, code);
  for (const p of [setup(false), setup(true, 'build'), setup(true, 'serve', 'test')]) {
    assert.equal(p.transform(code, path).code, code);
  }
  assert.equal(plugin.transform(code, '/app/node_modules/lib/App.tsx').code, code);
  const old = process.env.VITEST;
  try {
    process.env.VITEST = 'true';
    assert.equal(plugin.transform(code, path).code, code);
  } finally {
    if (old === undefined) delete process.env.VITEST;
    else process.env.VITEST = old;
  }
});

test('only module declarations with a real Solid import qualify', () => {
  const transform = code => setup().transform(code, '/app/App.tsx').code;
  const noise = [
    '// function Fake() { return _pSolid.template("x"); }',
    '/* const Fake = () => _pSolid.template("x") */',
    'const s = "function Fake() { return _pSolid.template(1); }";',
    'const t = `x${`function Fake() { return _pSolid.template(1); }`}`;',
    'const r = /[{}]function Fake/;',
    'class Fake {}',
    'function lower() { function Nested() { return _pSolid.template("x"); } }',
  ].join('\n');
  assert.equal(transform(web + noise), web + noise);
  const fake = '//' + web + '\nfunction Foo() { return _pSolid.template("x"); }';
  assert.equal(transform(fake), fake);
  for (const decl of [
    'function Foo() { return _pSolid.template("<div></div>")(); }',
    'export default function Foo() { return _pSolid.template("<div></div>")(); }',
    'export default function() { return _pSolid.template("<div></div>")(); }',
    'export default (p) => _pSolid.createComponent(p.C, p)',
    'export const Foo = p => _pSolid.createComponent(p.C, p)',
    'const Foo = function() { return _pSolid.template("<div></div>")(); }',
  ]) {
    const result = transform(web + noise + '\n' + decl);
    assert.ok(result.includes(id), decl);
    assert.ok(result.includes(noise));
    require('vite').parseAst(result);
  }
});

test('PascalCase non-component functions are not wrapped and preserve return values', async () => {
  const { edit } = await session();
  const mod = await edit([
    'export const Double = x => x * 2;',
    'export function Add(a, b) { return a + b; }',
    'export const MultiArg = (a, b) => _pSolid.template(String(a + b))();',
    'export function Shadowed() { const _pSolid = { template: x => x }; return _pSolid.template(42); }',
    'export function Real() { return _pSolid.template("ok")(); }',
  ].join('\n'));
  assert.equal(mod.Double(7), 14);
  assert.equal(mod.Add(3, 4), 7);
  assert.equal(mod.MultiArg(2, 5), '7');
  assert.equal(mod.Shadowed(), 42);
  assert.equal(typeof mod.Real(), 'function');
  const transformed = setup().transform(web + [
    'export const Double = x => x * 2;',
    'export function Add(a, b) { return a + b; }',
    'export const MultiArg = (a, b) => _pSolid.template(String(a + b))();',
    'export function Shadowed() { const _pSolid = { template: x => x }; return _pSolid.template(42); }',
    'export function Real() { return _pSolid.template("ok")(); }',
  ].join('\n'), '/app/Helpers.tsx').code;
  assert.equal((transformed.match(/\$\$component\(/g) || []).length, 1);
  assert.ok(transformed.includes('Real='));
});

// Track dependencies and reactive ownership/cleanups so reading the
// implementation inside untrack would leave the mounted memo stale, and
// re-running a parent memo disposes its owned child state, just as in Solid.
function signals() {
  let listener;
  let owner = null;
  function run(fn, next) {
    const prev = listener;
    listener = next;
    try { return fn(); } finally { listener = prev; }
  }
  function dispose(o) {
    const cleanups = o.cleanups;
    o.cleanups = [];
    for (const fn of cleanups) fn();
  }
  return {
    createSignal(value) {
      const subscribers = new Set();
      return [() => {
        if (listener) subscribers.add(listener);
        return value;
      }, update => {
        value = typeof update === 'function' ? update(value) : update;
        for (const subscriber of [...subscribers]) subscriber();
      }];
    },
    createMemo(fn) {
      let value;
      const memoOwner = { cleanups: [] };
      function refresh() {
        dispose(memoOwner);
        const prevOwner = owner;
        owner = memoOwner;
        try {
          value = run(fn, refresh);
        } finally {
          owner = prevOwner;
        }
      }
      refresh();
      return () => value;
    },
    untrack: fn => run(fn, undefined),
    getOwner: () => owner,
    onCleanup(fn) {
      if (owner) owner.cleanups.push(fn);
    },
    batch: fn => fn(),
  };
}

let generation = 0;
async function session() {
  const plugin = setup();
  const resolved = plugin.resolveId(id);
  assert.equal(resolved, '\0' + id);
  const solid = signals();
  const solidWeb = {
    template: s => () => s,
    createComponent: (c, p) => c(p),
  };
  const runtime = plugin.load(resolved)
    .replace(/import (.*) from "solid-js";/, 'const $1 = solid;')
    .replaceAll('export function', 'function');
  const api = Function('solid', runtime + '\nreturn { $$registry, $$component, $$accept }')(solid);
  const hot = {
    data: {}, invalidations: 0,
    accept(fn) { this.callback = fn; },
    invalidate() { this.invalidations++; },
  };
  async function edit(source) {
    const accept = hot.callback;
    const key = 'refresh' + generation++;
    globalThis[key] = { hot, api, solidWeb, solid };
    try {
      const { code } = plugin.transform(web + source, '/app/App.tsx');
      const js = code.replace(web, 'const _pSolid = ctx.solidWeb;')
        .replace(/import \* as ([$\w]+) from "virtual:pulsec-solid-refresh";/, 'const $1 = ctx.api;')
        .replaceAll('import.meta.hot', 'ctx.hot');
      const mod = await import('data:text/javascript,' + encodeURIComponent('const ctx = globalThis.' + key + ';' +
        js));
      accept?.(mod);
      return mod;
    } finally {
      delete globalThis[key];
    }
  }
  return { hot, edit, solid, solidWeb };
}

test('successive edits update a mounted memo and preserve parent state and component identity', async () => {
  const { hot, edit, solid } = await session();
  const [count, set] = solid.createSignal(1);
  const source = n => 'export default function App(p) { _pSolid.template("<div></div>"); return p.count() + ' + n + '; } export const version = 1;';
  const first = await edit(source(1));
  const mounted = first.default({ count });
  assert.equal(mounted(), 2);
  set(10);
  for (const n of [2, 3]) {
    assert.equal((await edit(source(n))).default, first.default);
    assert.equal(mounted(), 10 + n);
    assert.equal(count(), 10);
  }
  assert.equal(hot.invalidations, 0);
});

test('invalidates on changed exports, changed private components and render errors', async () => {
  const initial = 'export const App = () => { _pSolid.template("<div></div>"); return 1; }; export const version = 1;';
  for (const updated of [
    initial.replace('version = 1', 'version = 2'),
    initial + 'function Extra() { return _pSolid.template("<span></span>")(); }',
    initial.replace('App', 'Other'),
    initial.replace('return 1;', 'throw Error();'),
  ]) {
    const { hot, edit } = await session();
    const mounted = (await edit(initial)).App({});
    await edit(updated);
    assert.equal(hot.invalidations, 1, updated);
    if (!updated.includes('throw Error')) {
      assert.equal(mounted(), 1);
    }
  }
});

test('invalidation clears previous registry links and activates the new implementation', async () => {
  const { hot, edit } = await session();
  const registries = [];
  const origAccept = hot.accept.bind(hot);
  hot.accept = function(fn) {
    if (this.data.pulsecSolid) registries.push(this.data.pulsecSolid);
    return origAccept(fn);
  };
  const v1 = 'export const App = () => { _pSolid.template("a"); return 1; }; export const version = 1;';
  const v2 = 'export const App = () => { _pSolid.template("b"); return 2; }; export const version = 2;';
  const v3 = 'export const App = () => { _pSolid.template("c"); return 3; }; export const version = 3;';

  const mounted = (await edit(v1)).App({});
  assert.equal(mounted(), 1);

  await edit(v2);
  assert.equal(hot.invalidations, 1);
  assert.equal(mounted(), 2);
  assert.equal(hot.data.pulsecSolid, undefined);
  for (const reg of registries) {
    assert.equal(reg.previous, undefined);
  }

  await edit(v3);
  assert.equal(hot.invalidations, 2);
  assert.equal(hot.data.pulsecSolid, undefined);
  for (const reg of registries) {
    assert.equal(reg.previous, undefined);
  }
  hot.callback = undefined;
  await edit(v3);
  assert.equal(hot.invalidations, 2);
  assert.equal(hot.data.pulsecSolid.previous, undefined);
});

test('editing only Child preserves Parent reactive scope and local state in the same module', async () => {
  const { hot, edit, solid } = await session();
  const state = { parentRuns: 0, cleanups: 0, setParent: null, getParent: null };
  globalThis.__pulsecTestState = state;
  try {
    const makeSource = childLabel => [
      'export function Parent() {',
      '  globalThis.__pulsecTestState.parentRuns++;',
      '  const [n, setN] = globalThis.__pulsecTestSolid.createSignal(10);',
      '  globalThis.__pulsecTestState.getParent = n;',
      '  globalThis.__pulsecTestState.setParent = setN;',
      '  globalThis.__pulsecTestSolid.onCleanup(() => { globalThis.__pulsecTestState.cleanups++; });',
      '  const child = _pSolid.createComponent(Child, {});',
      '  return () => n() + ":" + child();',
      '}',
      `function Child() { return _pSolid.template(${JSON.stringify(childLabel)})(); }`,
    ].join('\n');

    globalThis.__pulsecTestSolid = solid;
    const first = await edit(makeSource('v1'));
    const parentMemo = first.Parent({});
    assert.equal(parentMemo()(), '10:v1');
    assert.equal(state.parentRuns, 1);
    assert.equal(state.cleanups, 0);

    state.setParent(99);
    assert.equal(parentMemo()(), '99:v1');

    // Edit only Child; Parent stays identical and must not re-run or dispose.
    await edit(makeSource('v2'));
    assert.equal(hot.invalidations, 0);
    assert.equal(state.parentRuns, 1);
    assert.equal(state.cleanups, 0);
    assert.equal(state.getParent(), 99);
    assert.equal(parentMemo()(), '99:v2');
  } finally {
    delete globalThis.__pulsecTestState;
    delete globalThis.__pulsecTestSolid;
  }
});

test('refreshSolid shifts VLQ source map generated columns across inline insertions', () => {
  const { refreshSolid } = require('../dist/solid-refresh.cjs');
  const vlqChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function encodeVlq(value) {
    let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
    let out = '';
    do {
      let digit = vlq & 31;
      vlq >>>= 5;
      if (vlq > 0) digit |= 32;
      out += vlqChars[digit];
    } while (vlq > 0);
    return out;
  }
  function decodeMappings(mappings) {
    const result = [];
    const lines = mappings.split(';');
    let srcIdx = 0;
    let origLine = 0;
    let origCol = 0;
    for (let line = 0; line < lines.length; line++) {
      if (!lines[line]) continue;
      let genCol = 0;
      for (const seg of lines[line].split(',')) {
        const vals = [];
        let i = 0;
        while (i < seg.length) {
          let num = 0;
          let shift = 0;
          let cont;
          do {
            const d = vlqChars.indexOf(seg[i++]);
            cont = (d & 32) !== 0;
            num += (d & 31) << shift;
            shift += 5;
          } while (cont);
          vals.push((num & 1) ? -(num >> 1) : (num >> 1));
        }
        genCol += vals[0];
        if (vals.length >= 4) {
          srcIdx += vals[1];
          origLine += vals[2];
          origCol += vals[3];
          result.push({ genLine: line, genCol, srcIdx, origLine, origCol });
        }
      }
    }
    return result;
  }
  function encodeLineMappings(entries) {
    const byLine = new Map();
    for (const e of entries) {
      if (!byLine.has(e.genLine)) byLine.set(e.genLine, []);
      byLine.get(e.genLine).push(e);
    }
    const maxLine = Math.max(...byLine.keys());
    let prevSrc = 0;
    let prevOrigLine = 0;
    let prevOrigCol = 0;
    const lines = [];
    for (let line = 0; line <= maxLine; line++) {
      const segs = byLine.get(line) || [];
      let prevGenCol = 0;
      lines.push(segs.map(s => {
        const out = encodeVlq(s.genCol - prevGenCol)
          + encodeVlq(s.srcIdx - prevSrc)
          + encodeVlq(s.origLine - prevOrigLine)
          + encodeVlq(s.origCol - prevOrigCol);
        prevGenCol = s.genCol;
        prevSrc = s.srcIdx;
        prevOrigLine = s.origLine;
        prevOrigCol = s.origCol;
        return out;
      }).join(','));
    }
    return lines.join(';');
  }

  const line0 = 'import * as _pSolid from "solid-js/web";';
  const line1 = 'export const App = (p) => _pSolid.template("<div></div>")();';
  const line2 = 'export const tail = 1;';
  const code = [line0, line1, line2].join('\n');

  const expectedTokens = [
    { genLine: 0, token: 'import', origLine: 0, origCol: 0 },
    { genLine: 1, token: 'export', origLine: 1, origCol: 0 },
    { genLine: 1, token: '(p)', origLine: 1, origCol: 19 },
    { genLine: 1, token: '_pSolid', origLine: 1, origCol: 26 },
    { genLine: 2, token: 'tail', origLine: 2, origCol: 13 },
  ];
  const origEntries = expectedTokens.map(t => ({
    genLine: t.genLine,
    genCol: t.origCol,
    srcIdx: 0,
    origLine: t.origLine,
    origCol: t.origCol,
  }));
  const map = {
    version: 3,
    sources: ['App.tsx'],
    names: [],
    mappings: encodeLineMappings(origEntries),
  };

  const refreshed = refreshSolid(code, undefined, map);
  assert.notEqual(refreshed.map.mappings, map.mappings);
  const decoded = decodeMappings(refreshed.map.mappings);
  const refreshedLines = refreshed.code.split('\n');
  assert.equal(decoded.length, expectedTokens.length);
  for (let i = 0; i < expectedTokens.length; i++) {
    const t = expectedTokens[i];
    const d = decoded[i];
    assert.equal(d.genLine, t.genLine, t.token);
    assert.equal(d.origLine, t.origLine, t.token);
    assert.equal(d.origCol, t.origCol, t.token);
    assert.equal(
      refreshedLines[d.genLine].slice(d.genCol, d.genCol + t.token.length),
      t.token,
      `token ${t.token} at shifted (${d.genLine}, ${d.genCol})`,
    );
  }
});

const VIEW = '_pSolid.template("<p></p>");';

test('M4: an edit outside of the components invalidates, and a comment or a move does not', async () => {
  const source = (label, helper = 'label') =>
    `const LABEL = ${JSON.stringify(label)}; const read = () => LABEL + ${JSON.stringify(helper)};\n` +
    `export function App() { ${VIEW} return read(); }`;
  for (const [updated, invalidations] of [
    [source('new'), 1],
    [source('old', 'changed'), 1],
    [`import "data:text/javascript,1";${source('old')}`, 1],
    [`// comment\n\n${source('old')}`, 0],
    [source('old').replace('return read()', 'return read() + "!"'), 0],
  ]) {
    const { hot, edit } = await session();
    const mounted = (await edit(source('old'))).App({});
    assert.equal(mounted(), 'oldlabel');
    await edit(updated);
    assert.equal(hot.invalidations, invalidations, updated);
    if (updated.endsWith('"!"; }')) assert.equal(mounted(), 'oldlabel!');
  }
});

test('M4: components that share a private context stay on the same module version', async () => {
  const { hot, edit } = await session();
  const source = suffix => [
    'const Ctx = { value: "default" };',
    `function Reader() { ${VIEW} return Ctx.value + ${JSON.stringify(suffix)}; }`,
    `export function App() { ${VIEW} Ctx.value = "provided"; return _pSolid.createComponent(Reader, {}); }`,
  ].join('\n');
  const mounted = (await edit(source(''))).App({});
  assert.equal(mounted()(), 'provided');
  await edit(source('!'));
  assert.equal(hot.invalidations, 0);
  assert.equal(mounted()(), 'provided!');
});

test('M4: stateless module code does not re-run unchanged components', () => {
  const shared = code => /\$\$registry\([^;]*,(true|false)\);/.exec(
    setup().transform(`${web}${code}\nexport function App() { ${VIEW} }`, '/app/App.tsx').code)[1];
  for (const code of ['', 'const a = 1, b = -1, c = `x`, d = () => 1;', 'function help() {}', 'export const e = "e";']) {
    assert.equal(shared(code), 'false', code);
  }
  for (const code of ['const s = make();', 'let n = 0;', 'class K {}', 'export const o = {};', 'const t = `${App}`;']) {
    assert.equal(shared(code), 'true', code);
  }
});

test('M4: the generated runtime helpers do not count as module code', () => {
  const real = require('../dist/transform.cjs').createPulsecTransform;
  assert.equal(typeof real, 'function');
  const { compile } = require('../../../dist/compiler.cjs');
  const { refreshSolid } = require('../dist/solid-refresh.cjs');
  const signature = source => /\$\$registry\([^,]*,"([^"]+)"/.exec(
    refreshSolid(compile(source, { file: 'App.tsx', jsx: 'solid' }).code).code)[1];
  const one = signature('export function App() { return <p>one</p>; }');
  assert.equal(signature('export function App() { return <p class="x" onClick={() => 1}>{f()}<svg/></p>; }'), one);
  assert.notEqual(signature('const f = 1; export function App() { return <p>one</p>; }'), one);
});

test('M5: a module that mounts an application does not accept itself', () => {
  const app = `function App() { ${VIEW} }`;
  const code = (imports, mount) => `${web}${imports}\n${app}\n${mount}`;
  const isRefreshed = source => setup().transform(source, '/app/index.tsx').code !== source;
  for (const [imports, mount] of [
    ['import { render } from "solid-js/web";', 'render(() => App(), root);'],
    ['import { hydrate } from "solid-js/web";', 'hydrate(() => App(), root);'],
    ['import { render as mount } from "solid-js/web";', 'if (root) { const dispose = mount(() => App(), root); }'],
    ['import * as Web from "solid-js/web";', 'Web.render(() => App(), root);'],
    ['import * as Web from "solid-js/web";', 'Web["hydrate"](() => App(), root);'],
    ['import { render } from "solid-js/web";', 'function start() { render(() => App(), root); } start();'],
  ]) {
    assert.equal(isRefreshed(code(imports, mount)), false, mount);
  }
  for (const [imports, mount] of [
    ['import { Portal } from "solid-js/web";', 'export { App };'],
    ['import { render } from "./own";', 'render(1);'],
    ['import { render } from "solid-js/web";', 'function own(render) { render(); }'],
    ['import * as Web from "solid-js/web";', 'other.render(1);'],
  ]) {
    assert.equal(isRefreshed(code(imports, mount)), true, mount);
  }
});
