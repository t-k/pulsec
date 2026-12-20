import assert from 'node:assert/strict';
import test from 'node:test';
import { compile } from '../src/compiler.mjs';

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
  const { default: pulsecVite } = await import('../packages/vite/src/index.mjs');
  const source = 'export const App = () => <main>Test</main>';
  const result = pulsecVite({ jsx: 'solid', tsconfig: false }).transform(source, '/src/app.tsx');
  assert.match(result.code, /solid-js\/web/);
  assert.equal(result.map.sourcesContent[0], source);
});
