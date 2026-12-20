import assert from 'node:assert/strict';
import test from 'node:test';
import { compile } from '../dist/compiler.mjs';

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
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html }),
    spread(node, props) { node.props = props; },
    insert(node, children) { node.children = children; },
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
  assert.match(result[2].children[1].children[0].html, /^<div>/);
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
  const web = {
    dynamicProperty(props, key) { Object.defineProperty(props, key, { get: props[key], enumerable: true }); },
    template: html => () => ({ html, options: [], value: '' }),
    insert(node, children) {
      events.push([node.html, 'insert']);
      node.children = children;
      if (node.html === '<select></select>') {
        node.options = (Array.isArray(children) ? children : [children]).map(c => c.props.value);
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
  assert.deepEqual(selectEvents.map(([, op]) => op), ['insert', 'spread']);
  assert.equal(selectEvents[1][3], true);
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
  const [tooltip] = root.children;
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
