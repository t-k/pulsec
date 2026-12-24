import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compile } from '../dist/compiler.mjs';
import { readTable, rowSource, shapes } from '../scripts/solid-dom/namespace-cases.mts';

function solid(source, file = 'view.tsx', options = {}) {
  const result = compile(source, { file, jsx: 'solid', ...options });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.backend, 'pulse');
  assert.doesNotMatch(result.code, /react\/jsx-runtime|React\.createElement/);
  return result;
}

// Run the generated module against a minimal recording implementation of the web exports.
function render(source, file, bindings = {}) {
  const { code } = solid(source, file);
  const doc = { createComment: () => ({ nodeType: 8, data: '' }) };
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html, childNodes: [], ownerDocument: doc, appendChild(n) { this.childNodes.push(n); } }),
    spread(node, props) { node.props = props; },
    insert(node, children, marker) {
      if (marker === undefined) node.children = children;
      else (node.children ??= []).push(children);
    },
    createComponent: (component, props) => component(props),
    mergeProps: (...parts) => Object.assign({}, ...parts.map(p => typeof p === 'function' ? p() : p)),
  };
  const body = code.replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
    .replace('export default', 'return');
  return Function('web', ...Object.keys(bindings), body)(web, ...Object.values(bindings));
}

const read = x => typeof x === 'function' ? read(x()) : Array.isArray(x) ? x.map(read).join('') : x?.html ?? x;

// PICT pairwise cases including the static DOM and typed nested component seeds.
for (const [language, tag, kind] of [
  ['jsx', 'div', 'static'], ['tsx', 'Widget', 'nested'], ['jsx', 'div', 'nested'],
  ['jsx', 'Widget', 'dynamic'], ['tsx', 'Widget', 'static'], ['tsx', 'div', 'dynamic'],
]) {
  test(`Solid ${language} ${tag} ${kind}`, () => {
    let value = 1;
    const child = { static: 'a &amp; b', dynamic: '{count()}', nested: '<b />' }[kind];
    const source = `${language === 'tsx' ? 'const x: number = 1;' : ''}export default <${tag} title={count()} disabled>${child}</${tag}>`;
    const root = render(source, 'view.' + language, { count: () => value, Widget: props => props });
    const props = tag === 'div' ? root.props : root;
    assert.equal(props.disabled, true);
    assert.equal(props.title, 1);
    value++;
    assert.equal(props.title, 2);
    if (kind === 'nested') assert.match(read(root.children), /<b>/);
    else assert.equal(String(read(root.children)), kind === 'static' ? 'a & b' : '2');
  });
}

test('Solid preserves a sibling across reads and keeps key, ref and event props', () => {
  let n = 1;
  const click = () => {};
  const root = render('export default <section key="k" ref={click} onClick={click}><b />{n()}!</section>', 'x.jsx', { click, n: () => n });
  assert.equal(root.props.key, 'k');
  assert.equal(root.props.onClick, click);
  assert.equal(root.props.ref, click);
  const sibling = root.children[0];
  assert.equal(read(root.children[1]), 1);
  n++;
  assert.equal(read(root.children[1]), 2);
  assert.equal(root.children[0], sibling);
});

test('Solid fragments, dotted components and spread order', () => {
  const result = render('export default <><UI.Box x="a" {...p} y="z"/><svg><path/></svg></>', 'x.jsx',
    { UI: { Box: p => p }, p: { x: 'b', y: 'c' } });
  assert.equal(result[0].x, 'b');
  assert.equal(result[0].y, 'z');
  assert.match(result[1].html, /<svg>/);
});

test('Solid keeps directives and produces source mappings', () => {
  const source = '"use client";\nexport const View = (p: {x: string}) => <span>{p.x}</span>';
  const result = solid(source, 'View.tsx', { sourceMap: true });
  assert.match(result.code, /^"use client";/);
  assert.equal(result.sourceMap.sourcesContent[0], source);
  assert.ok(result.sourceMap.mappings.length);
});

test('Solid fails closed on broken elements and unsupported directives', () => {
  for (const source of ['export default <b></i>', 'export default <input use:mask/>']) {
    const result = compile(source, { file: 'x.tsx', jsx: 'solid' });
    assert.equal(result.code, null);
    assert.equal(result.diagnostics[0].code, 'SOLID_JSX_UNSUPPORTED');
  }
});

test('Solid accepts files without module markers and preserves intrinsic tag boundaries', () => {
  for (const file of ['a.jsx', 'a.tsx']) {
    for (const tag of ['a', 'z', 'my-tag']) {
      const r = solid(`const view = <${tag}/>;`, file);
      assert.match(r.code, /solid-js\/web/);
      assert.match(r.code, new RegExp(`Dom\\("${tag}"`));
    }
  }
});

test('Solid does not capture helper names', () => {
  const r = compile('const _pSolid = 3; export default <div>{_pSolid}</div>', { file: 'x.jsx', jsx: 'solid' });
  assert.equal(r.diagnostics[0]?.code, 'SOLID_JSX_UNSUPPORTED');
});

test('Solid attribute and component child expressions keep the lexical receiver', () => {
  const root = render('export default ({x:42, view(){return <Widget title={this.x}>{this.x}</Widget>}}).view()',
    'x.jsx', { Widget: props => props });
  assert.equal(root.title, 42);
  assert.equal(root.children, 42);
});

test('Solid identifier refs receive the element and SVG descendants inherit the namespace', () => {
  const result = render('let el; export default [<input ref={el}/>,()=>el,<svg><title/><foreignObject><div/></foreignObject></svg>]', 'x.jsx');
  result[0].props.ref(result[0]);
  assert.equal(result[1](), result[0]);
  assert.match(result[2].children[0].html, /^<svg><title>/);
  assert.match(result[2].children[1].children.html, /^<div>/);
});

test('Solid rejects suspension inside a synchronous DOM accessor', () => {
  for (const source of ['export const f = async () => <b>{await work()}</b>',
    'export function* f(){ return <b title={yield 1}/> }']) {
    assert.equal(compile(source, { file: 'app.tsx', jsx: 'solid' }).code, null);
  }
});

test('Vite can request the native Solid transform with a source map', async () => {
  const { default: pulsecVite } = await import('../packages/vite/dist/index.mjs');
  const source = 'export const App = () => <main>Test</main>';
  const result = pulsecVite({ jsx: 'solid', tsconfig: false }).transform(source, '/src/app.tsx');
  assert.match(result.code, /solid-js\/web/);
  assert.equal(result.map.sourcesContent[0], source);
});

test('Solid inserts children before spreading props so <select value> binds to existing <option>s', () => {
  const { code } = solid(
    'export default <select value="b"><option value="a">A</option><option value="b">B</option></select>',
    'select.jsx',
  );
  const events = [];
  const doc = { createComment: () => ({ nodeType: 8, data: '' }) };
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html, options: [], value: '', childNodes: [], ownerDocument: doc, appendChild(n) { this.childNodes.push(n); } }),
    insert(node, children, marker) {
      events.push([node.html, 'insert', marker]);
      if (marker === undefined) node.children = children;
      else (node.children ??= []).push(children);
      if (node.html === '<select></select>') {
        for (const c of Array.isArray(children) ? children : [children]) node.options.push(c.props.value);
      }
    },
    spread(node, props, svg, skipChildren) {
      events.push([node.html, 'spread', svg, skipChildren]);
      node.props = props;
      if (node.html === '<select></select>' && node.options.includes(props.value)) {
        node.value = props.value;
      }
    },
    createComponent: (component, props) => component(props),
    mergeProps: (...parts) => Object.assign({}, ...parts.map(p => typeof p === 'function' ? p() : p)),
  };
  const body = code.replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
    .replace('export default', 'return');
  const select = Function('web', body)(web);
  const selectEvents = events.filter(([html]) => html === '<select></select>');
  assert.deepEqual(selectEvents.map(([, op]) => op), ['insert', 'insert', 'spread']);
  assert.equal(selectEvents[2][3], true);
  assert.equal(select.value, 'b');
});

test('Solid ref supports member expressions and leaves non-writable identifiers without assignment', () => {
  const holder = { el: null, nested: { el: null }, fnCalled: null };
  let receiverReads = 0;
  const box = {
    get inner() {
      receiverReads++;
      return holder.nested;
    },
  };
  const { code } = solid(
    'export default [<input ref={holder.el}/>, <input ref={box.inner.el}/>, <input ref={undefined}/>, <input ref={NaN}/>, <input ref={Infinity}/>]',
    'refs.jsx',
  );
  assert.doesNotMatch(code, /undefined=_pSolidRef|NaN=_pSolidRef|Infinity=_pSolidRef/);
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html }),
    spread(node, props) {
      node.props = props;
      const ref = props.ref;
      if (typeof ref === 'function') ref(node);
    },
    insert(node, children) { node.children = children; },
    createComponent: (component, props) => component(props),
    mergeProps: (...parts) => Object.assign({}, ...parts.map(p => typeof p === 'function' ? p() : p)),
  };
  const body = `'use strict';\n${code
    .replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
    .replace('export default', 'return')}`;
  const nodes = Function('web', 'holder', 'box', body)(web, holder, box);
  assert.equal(holder.el, nodes[0]);
  assert.equal(holder.nested.el, nodes[1]);
  assert.equal(receiverReads, 1);
  assert.equal(nodes[2].props.ref, undefined);
  assert.ok(Number.isNaN(nodes[3].props.ref));
  assert.equal(nodes[4].props.ref, Infinity);

  const cbHolder = { seen: null, onRef(el) { cbHolder.seen = el; } };
  const cbNode = render('export default <input ref={cbHolder.onRef}/>', 'refs-cb.jsx', { cbHolder });
  cbNode.props.ref(cbNode);
  assert.equal(cbHolder.seen, cbNode);
});

test('Solid resets SVG namespace inside JSX attribute expressions while keeping it for children', () => {
  const { code } = solid(
    'export default <svg><Tooltip content={<div/>}><path/></Tooltip></svg>',
    'svg-attr.jsx',
  );
  const spreadCalls = [];
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: (html, _isCE, isSVG) => () => ({ html, isSVG }),
    spread(node, props, svg) {
      spreadCalls.push([node.html, svg]);
      node.props = props;
    },
    insert(node, children) { node.children = children; },
    createComponent: (component, props) => component(props),
    mergeProps: (...parts) => Object.assign({}, ...parts.map(p => typeof p === 'function' ? p() : p)),
  };
  const body = code.replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
    .replace('export default', 'return');
  const root = Function('web', 'Tooltip', body)(web, props => ({ content: props.content, child: props.children }));
  const tooltip = root.children;
  assert.equal(tooltip.content.html, '<div></div>');
  assert.equal(tooltip.content.isSVG, false);
  assert.equal(tooltip.child.html, '<svg><path></path></svg>');
  assert.equal(tooltip.child.isSVG, true);
  assert.deepEqual(spreadCalls.find(([html]) => html === '<div></div>'), ['<div></div>', false]);
  assert.deepEqual(spreadCalls.find(([html]) => html === '<svg><path></path></svg>'), ['<svg><path></path></svg>', true]);
});

test('Solid allows whitespace between / and > in self-closing tags', () => {
  const node = render('export default <div / >', 'self-close.jsx');
  assert.equal(node.html, '<div></div>');
});

test('Solid enforces 4096-attribute limit even across spread resets', () => {
  const attrs = Array.from({ length: 2050 }, (_, i) => `a${i}="1" {...p}`).join(' ');
  const result = compile(`export default <div ${attrs}/>`, { file: 'many.jsx', jsx: 'solid' });
  assert.equal(result.code, null);
  assert.equal(result.diagnostics[0].code, 'SOLID_JSX_UNSUPPORTED');
});

test('Bundler accepts case-insensitive jsxImportSource "solid-js" with jsx: "solid"', async () => {
  const { bundle } = await import('../packages/bundler/dist/index.mjs');
  const res = bundle({
    entry: '/v/app.tsx',
    files: { '/v/app.tsx': 'export const App = () => <div>Hi</div>;' },
    jsx: 'solid',
    jsxImportSource: 'SOLID-JS',
    tsconfig: false,
    format: 'esm',
    external: ['*'],
    resolveNodeModules: false,
  });
  assert.match(res.code, /solid-js\/web/);
});

test('Solid reports actionable SOLID_JSX_UNSUPPORTED message when target is not esnext', () => {
  const result = compile('export default <div>Hi</div>', { file: 'app.tsx', jsx: 'solid', target: 'es2022' });
  assert.equal(result.code, null);
  assert.equal(result.diagnostics[0].code, 'SOLID_JSX_UNSUPPORTED');
  assert.match(result.diagnostics[0].message, /target: "esnext"/);
  assert.match(result.diagnostics[0].message, /es2022/);
});

test('Solid allows await/yield inside nested functions, strings, templates, comments, regexes, and property names', () => {
  const allowed = [
    'export default <button onClick={async () => { await f(); }} />',
    'export default <button onClick={async (e) => await f(e)} />',
    'export default <button onClick={async e => await f(e)} />',
    'export default <button onClick={async <T,>(e: T): Promise<void> => await f(e)} />',
    'export default <button onClick={async () => ok ? await a() : await b()} />',
    'export default <button onClick={async function() { await f(); }} />',
    'export default <button onClick={async function handle(e: any): Promise<void> { await f(e); }} />',
    'export default <button onClick={function* () { yield 1; }} />',
    'export default <button onClick={async function* () { yield await f(); }} />',
    'export default <Comp handlers={{ async click() { await f(); }, *gen() { yield 1; }, async *both() { yield await f(); }, async [k](e: any): Promise<void> { await f(e); } }} />',
    'export default <button testId={"await-idle"} alt={\'yield-idle\'} esc={"say \\"await\\" now"} />',
    'export default <Header actions={<AsyncButton testId="await-idle" />} />',
    'export default <Header actions={<div>await something</div>} />',
    'export default <button title={`await ${x} yield`} />',
    'export default <div title={/* await yield */ x} />',
    'export default <div title={// await\n x} />',
    'export default <div data-ok={/await|yield/.test(x)} data-cls={/[/]await/.test(x)} />',
    'export default <div a={obj.await} b={obj?.yield} c={{ await: 1, yield: 2 }} />',
    'export default <button onClick={async () => c ? .5 : await y} />',
  ];
  for (const source of allowed) {
    const res = solid(source, 'nested-async.tsx');
    assert.match(res.code, /solid-js\/web/, source);
  }
});

test('Solid still rejects direct await/yield suspension in synchronous JSX accessors', () => {
  const rejected = [
    'export const f = async () => <div>{await x}</div>',
    'export function* f() { return <div>{yield x}</div>; }',
    'export const f = async () => <div>{cond ? await a : b}</div>',
    'export function* f() { return <div>{cond ? yield : b}</div>; }',
    'export const f = async () => <div>{cond ? async () => await a() : await b()}</div>',
    'export const f = async () => <div title={`val ${await x}`} />',
    'export const f = async () => <div title={`a ${`b ${await x}`}`} />',
    'export const f = async () => <div>{fn(await x)}</div>',
    'export const f = async () => <div>{fn(async () => await g(), await y)}</div>',
    'export const f = async () => <div>{<Comp x={await y} />}</div>',
    'export const f = async () => <button onClick={async () => <Comp x={await y} />} />',
    'export const f = async () => <button onClick={async () => { await g(); }} data-x={await y} />',
    'export const f = async () => <div {...await x} />',
    'export const f = async () => <div>{[...await x]}</div>',
    'export const f = async () => <div>{a / await x}</div>',
    'export const f = async () => <div>{{ [await k]: 1 }}</div>',
    'export const f = async () => <div>{(async () => { await g(); }, await y)}</div>',
    'export const f = async () => <div>{i++ / await x / y}</div>',
    'export function* f() { return <div>{i-- / yield x / y}</div>; }',
    'export const f = async () => <div>{of / await x / y}</div>',
    'export const f = async () => <div>{// note\u2028await p\n}</div>',
  ];
  for (const source of rejected) {
    const res = compile(source, { file: 'direct-suspend.tsx', jsx: 'solid' });
    assert.equal(res.code, null, `expected rejection for: ${source}`);
    assert.equal(res.diagnostics[0]?.code, 'SOLID_JSX_UNSUPPORTED', `expected SOLID_JSX_UNSUPPORTED for: ${source}`);
  }
});

test('Solid ref={ident} omits reassignment branch for non-reassignable bindings (const/import/function/class)', () => {
  const nonReassignable = [
    ['setField', 'const [field, setField] = createSignal<HTMLInputElement | undefined>(); export const C = () => <input ref={setField} />;'],
    ['myRef', 'const myRef = (el: HTMLDivElement) => {}; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'const { a: myRef } = obj; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'const { myRef } = obj; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'const [a, myRef = fallback] = arr; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'const [...myRef] = arr; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'const a = 1, myRef = () => {}; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'import { myRef } from "./r"; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'import { a as myRef } from "./r"; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'import * as myRef from "./r"; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'import myRef from "./r"; export const C = () => <div ref={myRef} />;'],
    ['myRef', 'function myRef(el: HTMLDivElement) {} export const C = () => <div ref={myRef} />;'],
    ['myRef', 'class myRef {} export const C = () => <div ref={myRef} />;'],
    ['el', 'function A() { let el; } const el = () => {}; export const B = () => <input ref={el} />;'],
    ['el', 'const f = (el: any) => el; const el = () => {}; export const B = () => <input ref={el} />;'],
    ['el', 'const el = () => {}; export const B = ({ el: other }: any) => <input ref={el} />;'],
    ['el', 'const el = () => {}; if (el) { const x = <input ref={el} />; }'],
    ['el', 'const el = () => {}; /* let el; */ const s = "let el;"; const t = `let el;`; const r = /let el/; export const B = () => <input ref={el} />;'],
    ['el', 'export const C = () => <div ref={el} />; const el = () => {};'],
    ['el', 'let el; for (const el of refs) render(<div ref={el} />);'],
    ['el', 'const el = outer; function f() { foo(el)\n { return <div ref={el} />; } }'],
  ];
  for (const [ident, source] of nonReassignable) {
    const { code } = solid(source, 'ref-const.tsx');
    assert.doesNotMatch(code, new RegExp(`\\b${ident}\\s*=\\s*_pSolidRef\\b`), `unexpected reassignment for ${ident} in: ${source}\n${code}`);
    assert.match(code, new RegExp(`typeof ${ident}==="function"\\?${ident}:void 0`), `expected void 0 fallback for ${ident} in: ${source}\n${code}`);
  }

  // Runtime check: const signal setter ref receives the element cleanly.
  let stored = null;
  const root = render(
    'const [field, setField] = createSignal(); export default <input ref={setField} />;',
    'ref-signal.jsx',
    { createSignal: () => [() => stored, v => { stored = v; }] },
  );
  root.props.ref(root);
  assert.equal(stored, root);
});

test('Solid ref={ident} preserves reassignment branch for reassignable bindings (let/var/params/shadowed)', () => {
  const reassignable = [
    ['el', 'let el: HTMLInputElement | undefined; export const C = () => <input ref={el} />;'],
    ['el', 'var el: HTMLInputElement | undefined; export const C = () => <input ref={el} />;'],
    ['el', 'export function C(el: any) { return <input ref={el} />; }'],
    ['el', 'const el = () => {}; export function C() { let el; return <input ref={el} />; }'],
    ['el', 'const el = () => {}; export const C = (el: any) => <input ref={el} />;'],
    ['el', 'const el = () => {}; export const C = ({ el }: any) => <input ref={el} />;'],
    ['el', 'const el = () => {}; export const C = ({ a: el }: any) => <input ref={el} />;'],
    ['el', 'const el = () => {}; export const C = el => <input ref={el} />;'],
    ['el', 'const el = () => {}; export function C() { if (ok) { var el: any; } return <input ref={el} />; }'],
    ['el', 'const el = () => {}; export function C() { try { f(); } catch (el) { return <input ref={el} />; } }'],
    ['el', 'const { el: other } = obj; export const C = () => <input ref={el} />;'],
    ['el', 'import { el as other } from "./r"; export const C = () => <input ref={el} />;'],
    ['el', 'const el = outer; function C() { const v = <div ref={el} />; var el; return v; }'],
    ['el', "const el = outer; function C() { return (<div>Don't panic{(() => { let el; return <input ref={el} />; })()}</div>); }"],
    ['el', 'const el = outer; for (let el of refs) render(<div ref={el} />);'],
    ['el', "const el = outer; const obj = { 'render'(el) { return <div ref={el} />; } };"],
    ['el', 'const el = outer; const obj = { 0(el) { return <div ref={el} />; } };'],
    ['el', "const el = outer; class C { 'render'(el) { return <div ref={el} />; } }"],
  ];
  for (const [ident, source] of reassignable) {
    const { code } = solid(source, 'ref-mutable.tsx');
    assert.match(code, new RegExp(`_pSolidRef=>${ident}=_pSolidRef`), `expected reassignment fallback for ${ident} in: ${source}\n${code}`);
  }
});

test('Solid ref={ident} ternary alternate does not inherit consequent arrow param and deep nesting fails closed', () => {
  const { code } = solid(
    'const el = outer; export function C(flag: boolean) { return <div>{flag ? (el) => <div ref={el} /> : <div ref={el} />}</div>; }',
    'ref-ternary.tsx',
  );
  const assignMatches = code.match(/_pSolidRef=>el=_pSolidRef/g) ?? [];
  const voidMatches = code.match(/typeof el==="function"\?el:void 0/g) ?? [];
  assert.equal(assignMatches.length, 1, `expected only consequent branch to reassign el:\n${code}`);
  assert.equal(voidMatches.length, 1, `expected alternate branch to omit reassignment:\n${code}`);

  const deep = `const el = () => {}; export const C = () => ${'('.repeat(260)}<div ref={el} />${')'.repeat(260)};`;
  const res = compile(deep, { file: 'ref-deep.tsx', jsx: 'solid' });
  assert.equal(res.code, null);
  assert.equal(res.diagnostics[0]?.code, 'SOLID_JSX_UNSUPPORTED');
});

// Minimal faithful simulation of solid-js reactive tracking + solid-js/web insert()/insertExpression()
// so regressions that collapse tracking scopes (e.g. array-wrapped insert) fail loudly.
function createSolidHarness() {
  let activeEffect = null;
  function createSignal(init) {
    let val = init;
    const subs = new Set();
    const read = () => {
      if (activeEffect) {
        subs.add(activeEffect);
        activeEffect.deps.add(subs);
      }
      return val;
    };
    const write = next => {
      val = typeof next === 'function' ? next(val) : next;
      for (const eff of [...subs]) eff.run();
    };
    return [read, write];
  }
  function createRenderEffect(fn, initial) {
    let value = initial;
    const eff = {
      deps: new Set(),
      children: [],
      run() {
        for (const s of eff.deps) s.delete(eff);
        eff.deps.clear();
        for (const c of eff.children) c.dispose();
        eff.children.length = 0;
        const prev = activeEffect;
        activeEffect = eff;
        try {
          value = fn(value);
        } finally {
          activeEffect = prev;
        }
      },
      dispose() {
        for (const s of eff.deps) s.delete(eff);
        eff.deps.clear();
        for (const c of eff.children) c.dispose();
        eff.children.length = 0;
      },
    };
    if (activeEffect) activeEffect.children.push(eff);
    eff.run();
  }
  const createNode = (nodeType, tagOrData) => ({
    nodeType,
    tag: tagOrData,
    data: nodeType === 3 || nodeType === 8 ? String(tagOrData) : undefined,
    parentNode: null,
    childNodes: [],
    ownerDocument: doc,
    props: null,
    appendChild(n) {
      if (n.parentNode) {
        const idx = n.parentNode.childNodes.indexOf(n);
        if (idx >= 0) n.parentNode.childNodes.splice(idx, 1);
      }
      n.parentNode = this;
      this.childNodes.push(n);
      return n;
    },
    insertBefore(n, ref) {
      if (n.parentNode) {
        const idx = n.parentNode.childNodes.indexOf(n);
        if (idx >= 0) n.parentNode.childNodes.splice(idx, 1);
      }
      n.parentNode = this;
      if (ref == null) this.childNodes.push(n);
      else {
        const idx = this.childNodes.indexOf(ref);
        this.childNodes.splice(idx >= 0 ? idx : this.childNodes.length, 0, n);
      }
      return n;
    },
    removeChild(n) {
      const idx = this.childNodes.indexOf(n);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        n.parentNode = null;
      }
      return n;
    },
    get textContent() {
      if (this.nodeType === 3) return this.data;
      if (this.nodeType === 8) return '';
      return this.childNodes.map(c => c.textContent).join('');
    },
    set textContent(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = v === '' ? [] : [doc.createTextNode(String(v))];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    },
  });
  const doc = {
    createTextNode: text => createNode(3, text),
    createComment: text => createNode(8, text),
  };
  const insertCalls = [];
  function normalizeIncomingArray(normalized, array, unwrap) {
    let dynamic = false;
    for (let i = 0; i < array.length; i++) {
      let item = array[i];
      if (item == null || item === true || item === false) continue;
      if (typeof item === 'object' && item.nodeType) normalized.push(item);
      else if (Array.isArray(item)) {
        if (normalizeIncomingArray(normalized, item, unwrap)) dynamic = true;
      } else if (typeof item === 'function') {
        if (unwrap) {
          while (typeof item === 'function') item = item();
          if (normalizeIncomingArray(normalized, Array.isArray(item) ? item : [item], false)) dynamic = true;
        } else {
          normalized.push(item);
          dynamic = true;
        }
      } else {
        normalized.push(doc.createTextNode(String(item)));
      }
    }
    return dynamic;
  }
  function removeList(parent, current) {
    if (Array.isArray(current)) {
      for (const n of current) if (n?.parentNode === parent) parent.removeChild(n);
    } else if (current?.parentNode === parent) {
      parent.removeChild(current);
    }
  }
  function insertExpression(parent, value, current, marker, unwrapArray) {
    while (typeof current === 'function') current = current();
    if (value === current) return current;
    const t = typeof value;
    const multi = marker !== undefined;
    if (t === 'string' || t === 'number') {
      const text = String(value);
      if (multi) {
        removeList(parent, current);
        const node = doc.createTextNode(text);
        parent.insertBefore(node, marker);
        return [node];
      }
      parent.textContent = text;
      return text;
    }
    if (value == null || t === 'boolean') {
      if (multi) {
        removeList(parent, current);
        return [];
      }
      parent.textContent = '';
      return '';
    }
    if (t === 'function') {
      createRenderEffect(prev => {
        let v = value();
        while (typeof v === 'function') v = v();
        current = insertExpression(parent, v, current, marker);
        return prev;
      });
      return () => current;
    }
    if (Array.isArray(value)) {
      const normalized = [];
      if (normalizeIncomingArray(normalized, value, unwrapArray)) {
        // Matches solid-js/web: single createRenderEffect with unwrap = true!
        createRenderEffect(prev => insertExpression(parent, value, prev, marker, true), current);
        return normalized;
      }
      removeList(parent, current);
      if (normalized.length === 0 && !multi) {
        parent.textContent = '';
        return [];
      }
      for (const n of normalized) parent.insertBefore(n, marker ?? null);
      return normalized;
    }
    if (value.nodeType) {
      removeList(parent, current);
      parent.insertBefore(value, marker ?? null);
      return multi ? [value] : value;
    }
    return current;
  }
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => createNode(1, html),
    spread(node, props) { node.props = props; },
    insert(parent, accessor, marker, initial) {
      insertCalls.push({ parent, accessor, marker, isArray: Array.isArray(accessor) });
      if (marker !== undefined && !initial) initial = [];
      if (typeof accessor !== 'function') return insertExpression(parent, accessor, initial, marker);
      createRenderEffect(prev => insertExpression(parent, accessor(), prev, marker), initial);
    },
    createComponent(component, props) {
      const prev = activeEffect;
      activeEffect = null;
      try {
        return component(props);
      } finally {
        activeEffect = prev;
      }
    },
    mergeProps: (...parts) => Object.assign({}, ...parts.map(p => typeof p === 'function' ? p() : p)),
  };
  function Show(props) {
    return () => props.when ? props.children : props.fallback;
  }
  function evaluate(source, file = 'app.tsx', extra = {}) {
    const { code } = solid(source, file);
    const body = code
      .replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
      .replace('export default', 'return');
    const result = Function('web', 'createSignal', 'Show', ...Object.keys(extra), body)(
      web, createSignal, Show, ...Object.values(extra),
    );
    return { code, result };
  }
  return { createSignal, Show, insertCalls, web, evaluate };
}

test('Solid single dynamic child does not wrap insert() in an array and mounts AsyncChild once', () => {
  const h = createSolidHarness();
  const state = { mounts: 0, setReady: null };
  const { code, result } = h.evaluate(`
    function Wrapper(props) {
      return <div>{props.children}</div>;
    }
    function AsyncChild() {
      state.mounts++;
      const [ready, setReady] = createSignal(false);
      state.setReady = setReady;
      return <Show when={ready()} fallback={<span>loading</span>}><span>done</span></Show>;
    }
    export default <Wrapper><AsyncChild /></Wrapper>;
  `, 'single-child.tsx', { state });
  assert.doesNotMatch(code, /_pSolidDom\([^)]*,\s*\[\(\)=>\(props\.children\)\]/);
  assert.ok(h.insertCalls.every(c => !c.isArray), `unexpected array passed to insert(): ${JSON.stringify(h.insertCalls.map(c => c.isArray))}`);
  assert.equal(state.mounts, 1);
  assert.equal(result.textContent, 'loading');
  state.setReady(true);
  assert.equal(state.mounts, 1, 'AsyncChild must not remount when inner signal updates');
  assert.equal(result.textContent, 'done');
  state.setReady(false);
  assert.equal(state.mounts, 1, 'AsyncChild must not remount on subsequent updates');
  assert.equal(result.textContent, 'loading');
});

test('Solid multiple children insert each dynamic slot individually with markers, preserve order, and mount AsyncChild once', () => {
  const h = createSolidHarness();
  const state = { mounts: 0, setReady: null };
  const { result } = h.evaluate(`
    function Wrapper(props) {
      return <div><span>header</span>{props.children}<span>footer</span></div>;
    }
    function AsyncChild() {
      state.mounts++;
      const [ready, setReady] = createSignal(false);
      state.setReady = setReady;
      return <Show when={ready()} fallback={<span>loading</span>}><span>done</span></Show>;
    }
    export default <Wrapper><AsyncChild /></Wrapper>;
  `, 'multi-child.tsx', { state });
  assert.ok(h.insertCalls.every(c => !c.isArray), 'no insert() call may receive an array wrapper');
  const divInserts = h.insertCalls.filter(c => c.parent === result);
  assert.equal(divInserts.length, 3);
  assert.equal(typeof divInserts[1].accessor, 'function');
  assert.equal(divInserts[1].marker?.nodeType, 8, 'dynamic non-trailing slot must use a comment marker');
  assert.equal(state.mounts, 1);
  assert.equal(result.textContent, 'headerloadingfooter');
  state.setReady(true);
  assert.equal(state.mounts, 1, 'AsyncChild must not remount when inner signal updates');
  assert.equal(result.textContent, 'headerdonefooter');
  state.setReady(false);
  assert.equal(state.mounts, 1);
  assert.equal(result.textContent, 'headerloadingfooter');
});

test('Solid adjacent dynamic slots and fragment children isolate tracking scopes', () => {
  const h = createSolidHarness();
  const [a, setA] = h.createSignal('A1');
  const [b, setB] = h.createSignal('B1');
  let aReads = 0;
  let bReads = 0;
  const { result } = h.evaluate(
    'export default <div>{readA()}{readB()}</div>',
    'adjacent-dynamic.tsx',
    {
      readA: () => { aReads++; return a(); },
      readB: () => { bReads++; return b(); },
    },
  );
  assert.ok(h.insertCalls.every(c => !c.isArray));
  assert.equal(h.insertCalls.length, 2);
  assert.equal(h.insertCalls[0].marker?.nodeType, 8);
  assert.equal(h.insertCalls[1].marker, null);
  assert.equal(result.textContent, 'A1B1');
  assert.equal(aReads, 1);
  assert.equal(bReads, 1);
  setA('A2');
  assert.equal(result.textContent, 'A2B1');
  assert.equal(aReads, 2);
  assert.equal(bReads, 1, 'updating slot A must not re-run slot B');
  setB(null);
  assert.equal(result.textContent, 'A2', 'clearing trailing slot B must not wipe slot A');
  assert.equal(aReads, 2);
  assert.equal(bReads, 2);
  setA(null);
  assert.equal(result.textContent, '');
  setB('B2');
  assert.equal(result.textContent, 'B2');
  setA('A3');
  assert.equal(result.textContent, 'A3B2');

  const h2 = createSolidHarness();
  const state = { mounts: 0, setReady: null };
  const frag = h2.evaluate(`
    function Wrapper(props) {
      return <div><>{props.children}<span/></></div>;
    }
    function AsyncChild() {
      state.mounts++;
      const [ready, setReady] = createSignal(false);
      state.setReady = setReady;
      return <Show when={ready()} fallback={<span>wait</span>}><span>ready</span></Show>;
    }
    export default <Wrapper><AsyncChild /></Wrapper>;
  `, 'fragment-child.tsx', { state });
  assert.ok(h2.insertCalls.every(c => !c.isArray), 'fragment children must not pass an array to insert()');
  assert.equal(state.mounts, 1);
  assert.equal(frag.result.textContent, 'wait');
  state.setReady(true);
  assert.equal(state.mounts, 1);
  assert.equal(frag.result.textContent, 'ready');
});

test('Solid single child returning undefined still passes skipChildren=true to spread and handles falsy children', () => {
  const spreadCalls = [];
  const base = createSolidHarness();
  const origSpread = base.web.spread;
  base.web.spread = (node, props, svg, skipChildren) => {
    spreadCalls.push({ tag: node.tag, skipChildren, props });
    if (!skipChildren && props && props.children !== undefined) {
      base.web.insert(node, props.children);
    }
    return origSpread(node, props, svg, skipChildren);
  };

  const { result } = base.evaluate(`
    function EmptyComp() { return undefined; }
    export default <div {...{ children: 'leaked' }}><EmptyComp /></div>;
  `, 'undefined-child-spread.tsx');
  assert.equal(spreadCalls.length, 1);
  assert.equal(spreadCalls[0].skipChildren, true, 'explicit JSX child returning undefined must keep skipChildren=true');
  assert.equal(result.textContent, '', 'spread.children must not leak when explicit JSX child returns undefined');

  const h2 = createSolidHarness();
  const zero = h2.evaluate(`export default <div>{0}</div>;`, 'zero-child.tsx');
  assert.equal(zero.result.textContent, '0');
  const emptyStr = h2.evaluate(`export default <div>{""}</div>;`, 'empty-str-child.tsx');
  assert.equal(emptyStr.result.textContent, '');
  const boolFalse = h2.evaluate(`export default <div>{false}</div>;`, 'false-child.tsx');
  assert.equal(boolFalse.result.textContent, '');
  const nul = h2.evaluate(`export default <div>{null}</div>;`, 'null-child.tsx');
  assert.equal(nul.result.textContent, '');
});

// What babel-preset-solid creates for each source, recorded in a DOM by scripts/solid-dom/namespaces.mts.
const recorded = JSON.parse(readFileSync(new URL('./compiler-solid-namespace.babel.json', import.meta.url), 'utf8'));
const pictUrl = name => new URL(`../verification/pict/compiler-solid-namespace.${name}`, import.meta.url);

// Start tags at which an HTML parser leaves <svg>. A template of one of them in <svg> has no element to clone.
const breakout = new Set(('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li '
  + 'listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var').split(' '));

// The created elements as `svg:g(html:div svg:path)`, the notation of the record. HTML names have no case.
function namespaces(source, file = 'view.jsx') {
  const tree = node => {
    if (typeof node === 'function') return tree(node());
    if (Array.isArray(node)) return node.map(tree).filter(Boolean).join(' ');
    if (!node?.html) return '';
    // One template holds one element, wrapped for SVG.
    const [, wrapped, tag] = /^(<svg>)?<([^\s>]+)>/.exec(node.html.replace(/^<svg><\/svg>$/, '<svg><svg>'));
    assert.equal(node.isSVG, Boolean(wrapped), node.html);
    assert.ok(!wrapped || !breakout.has(tag), `${source}: ${node.html}`);
    const children = tree(node.children);
    return `${wrapped ? `svg:${tag}` : `html:${tag.toLowerCase()}`}${children && `(${children})`}`;
  };
  const { code } = solid(source, file);
  const doc = { createComment: () => ({ nodeType: 8 }) };
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html, children: [], ownerDocument: doc, appendChild() {} }),
    spread(node, props, isSVG) { node.isSVG = isSVG; },
    insert(node, value) { node.children.push(value); },
    createComponent: (component, props) => component(props),
  };
  const body = code.replace(/import\s*\*\s*as\s*(\w+)\s*from\s*["']solid-js\/web["'];/, 'const $1 = web;')
    .replace('export default', 'return');
  return tree(Function('web', 'on', 'Box', 'Icon', body)(web, () => true, p => p.children, p => p.art)());
}

function assertNamespaces(cases) {
  for (const [markup, expected] of cases) {
    assert.equal(namespaces(`export default () => ${markup};`), expected, markup);
    assert.equal(namespaces(`const n: number = 1; export default () => ${markup};`, 'view.tsx'), expected, markup);
  }
}

test('Solid creates SVG elements outside <svg> as babel-preset-solid does', () => {
  assertNamespaces([
    // Directly in a fragment, the reported shape.
    ['<><circle cx="11" cy="11" r="6"/><path d="m20 20-4-4"/></>', 'svg:circle svg:path'],
    // Returned alone.
    ['<path d="M0 0"/>', 'svg:path'],
    // Branches of a condition.
    ['on() ? <circle r="1"/> : <div/>', 'svg:circle'],
    ['on() ? <div/> : <circle r="1"/>', 'html:div'],
    ['on() && <path/>', 'svg:path'],
    // Children of a component and an attribute value are roots of their own.
    ['<Box><path/><a/></Box>', 'svg:path html:a'],
    ['<div><Box><path/></Box></div>', 'html:div(svg:path)'],
    ['<Icon art={<path/>}/>', 'svg:path'],
    // The namespace of the root reaches what is written directly in it.
    ['<g><a><title/></a><my-shape/></g>', 'svg:g(svg:a(svg:title) svg:my-shape)'],
    ['<linearGradient><stop/></linearGradient>', 'svg:linearGradient(svg:stop)'],
  ]);
});

test('Solid decides an expression and a component child by name, whatever is around them', () => {
  assertNamespaces([
    ['<g><Box><div/></Box></g>', 'svg:g(html:div)'],
    ['<g>{on() && <div/>}</g>', 'svg:g(html:div)'],
    ['<text>{on() && <span/>}</text>', 'svg:text(html:span)'],
    ['<svg><Box><div/></Box></svg>', 'svg:svg(html:div)'],
    ['<svg>{on() && <div><path/></div>}</svg>', 'svg:svg(html:div(html:path))'],
    ['<g>{on() && <path/>}</g>', 'svg:g(svg:path)'],
    ['<g><Box><path/></Box></g>', 'svg:g(svg:path)'],
    ['<svg>{<><a/><path/></>}</svg>', 'svg:svg(html:a svg:path)'],
    // What follows such a root is still a child of the outer element.
    ['<svg>{on() && <div/>}<a/><Box><div/></Box><title/></svg>', 'svg:svg(html:div svg:a html:div svg:title)'],
    ['<div><Box a={<path/>}><path/></Box><path/></div>', 'html:div(svg:path html:path)'],
    ['<div><path data-node={<path/>}/><path/>{<path/>}</div>', 'html:div(html:path html:path svg:path)'],
  ]);
  // The attribute values above are not in the tree: outer, first child, its attribute, second child, expression.
  const flags = markup => [...solid(`export default () => ${markup};`, 'view.jsx').code
    .matchAll(/_pSolidDom\("(\w+)",(true|false)/g)].map(m => `${m[1]}:${m[2]}`);
  assert.deepEqual(flags('<div><path data-node={<path/>}/><path/>{<path/>}</div>'),
    ['div:false', 'path:false', 'path:true', 'path:false', 'path:true']);
  assert.deepEqual(flags('<div><Box a={<path/>}><path/></Box><path/></div>'),
    ['div:false', 'path:true', 'path:true', 'path:false']);
  assert.deepEqual(flags('<svg><a href={<a/>}/><a/></svg>'), ['svg:true', 'a:true', 'a:false', 'a:true']);
});

test('Solid takes the names that HTML shares as SVG only directly in SVG content', () => {
  for (const tag of ['a', 'script', 'style', 'title']) {
    assertNamespaces([
      [`<${tag}/>`, `html:${tag}`],
      [`<><${tag}/><path/></>`, `html:${tag} svg:path`],
      [`<svg><${tag}/></svg>`, `svg:svg(svg:${tag})`],
      [`<g><${tag}/></g>`, `svg:g(svg:${tag})`],
      [`<svg>{on() && <${tag}/>}</svg>`, `svg:svg(html:${tag})`],
      [`<g>{on() && <${tag}/>}</g>`, `svg:g(html:${tag})`],
      [`<svg><Box><${tag}/></Box></svg>`, `svg:svg(html:${tag})`],
    ]);
  }
});

test('Solid leaves SVG in foreignObject, desc and title and enters it again', () => {
  for (const tag of ['foreignObject', 'desc', 'title']) {
    assertNamespaces([
      [`<g><${tag}><span>text</span></${tag}><path/></g>`, `svg:g(svg:${tag}(html:span) svg:path)`],
      [`<svg><${tag}><a/><div><title/></div></${tag}><a/></svg>`, `svg:svg(svg:${tag}(html:a html:div(html:title)) svg:a)`],
      // One piece of markup: an HTML parser makes a <path> in HTML content an HTML element.
      [`<svg><${tag}><path/></${tag}><path/></svg>`, `svg:svg(svg:${tag}(html:path) svg:path)`],
      // An expression is a root of its own.
      [`<svg><${tag}>{on() && <path/>}</${tag}></svg>`, `svg:svg(svg:${tag}(svg:path))`],
      [`<svg><${tag}>{on() && <a/>}</${tag}></svg>`, `svg:svg(svg:${tag}(html:a))`],
      [`<svg><${tag}><svg><a/></svg></${tag}></svg>`, `svg:svg(svg:${tag}(svg:svg(svg:a)))`],
    ]);
  }
  assertNamespaces([
    ['<foreignObject><div/></foreignObject>', 'svg:foreignObject(html:div)'],
    ['<desc><span>text</span></desc>', 'svg:desc(html:span)'],
    ['<desc><a/></desc>', 'svg:desc(html:a)'],
    // In HTML these are HTML elements themselves.
    ['<div><desc><a/></desc><title/></div>', 'html:div(html:desc(html:a) html:title)'],
    ['<div><path/></div>', 'html:div(html:path)'],
    ['<div><svg/><path/></div>', 'html:div(svg:svg html:path)'],
    ['<div>{<path/>}</div>', 'html:div(svg:path)'],
    // A fragment starts anew, also where Babel refuses one.
    ['<div><><path/></></div>', 'html:div(svg:path)'],
  ]);
});

test('Solid knows every name of the SVGElements set and no other', () => {
  const known = new Set(recorded.svgElements);
  assert.equal(known.size, 77);
  const near = new Set(['div', 'span', 'button', 'p', 'b', 'i', 'main', 'my-svg', 'font-face-x', 'missing-glyphs', 'x-path',
    'fe', 'feComponentTransferred', 'feComponentTransfe', 'ge']);
  for (const tag of known) {
    assert.equal(namespaces(`export default () => <${tag}/>;`), `svg:${tag}`);
    // The record comes from jsdom, whose HTML parser does not restore the case of this one name.
    assert.equal(recorded.cases[`export default () => <${tag}/>;`], `svg:${tag === 'feDropShadow' ? 'fedropshadow' : tag}`);
    near.add(tag.toLowerCase()).add(`${tag}s`).add(tag.slice(0, -1)).add(`${tag}-x`);
    // One other letter at every place.
    for (let i = 0; i < tag.length; i++) near.add(`${tag.slice(0, i)}q${tag.slice(i + 1)}`);
  }
  let checked = 0;
  for (const tag of near) {
    if (!/^[a-z]/.test(tag) || known.has(tag) || tag.endsWith('-')) continue;
    assert.equal(namespaces(`export default () => <${tag}/>;`), `html:${tag.toLowerCase()}`);
    checked++;
  }
  assert.ok(checked > 700, String(checked));
  for (const name of ['Path', 'G', 'svg.path', 'this.path']) {
    const { code } = solid(`export default function f() { return <${name}/>; }`, 'view.jsx');
    assert.match(code, new RegExp(`createComponent\\(${name.replace('.', '\\.')},`));
    assert.doesNotMatch(code, /_pSolidDom/);
  }
});

test('Solid namespaces match the recorded babel-preset-solid for every PICT row', () => {
  const rows = readTable(pictUrl('tsv'));
  const keys = new Set(rows.map(row => JSON.stringify(row)));
  for (const row of readTable(pictUrl('seed.tsv'))) assert.ok(keys.has(JSON.stringify(row)), JSON.stringify(row));
  assert.ok(rows.length >= 110, String(rows.length));
  // No difference is allowed. An intended one would have to be listed here with its source and its own tree.
  for (const source of new Set([...shapes, ...rows.map(rowSource)])) {
    assert.ok(recorded.cases[source], `not recorded: ${source}`);
    assert.equal(namespaces(source), recorded.cases[source], source);
  }
});
