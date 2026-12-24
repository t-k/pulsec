// Compares the trees that pulsec and babel-preset-solid create in a DOM, by namespace and name. Fails on a difference.
//
//   node --conditions=browser scripts/solid-dom/namespaces.mts <directory with the packages> [--write]
//
// --write records what Babel's modules create in test/compiler-solid-namespace.babel.json, which the unit test reads.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from '../../dist/compiler.mjs';
import { readTable, rowSource, shapes } from './namespace-cases.mts';

const packages = resolve(process.argv[2] ?? '.');
const load = createRequire(join(packages, 'package.json'));
const { transformSync } = load('@babel/core');
const { JSDOM } = load('jsdom');
const { window } = new JSDOM('<!doctype html><body></body>');
Object.assign(globalThis, { window, document: window.document, Node: window.Node });

const out = join(packages, `modules-${process.pid}`);
mkdirSync(out);
const free = 'const on = () => true, Box = p => p.children, Icon = p => p.art;\n';

/** The elements as `svg:g(html:div svg:path)`: the names as the DOM has them, the children in parentheses. */
function tree(node: any): string {
  if (typeof node === 'function') return tree(node());
  if (Array.isArray(node)) return node.map(tree).filter(Boolean).join(' ');
  if (node?.nodeType !== 1) return '';
  const children = tree([...node.childNodes]);
  const namespace = node.namespaceURI === 'http://www.w3.org/2000/svg'
    ? 'svg'
    : node.namespaceURI === 'http://www.w3.org/1999/xhtml'
      ? 'html'
      : String(node.namespaceURI ?? 'none');
  return `${namespace}:${node.localName}${children && `(${children})`}`;
}

async function created(code: string, name: string): Promise<string> {
  const file = join(out, `${name}.mjs`);
  writeFileSync(file, free + code);
  const { default: view } = await import(pathToFileURL(file).href);
  const { createRoot } = await import(pathToFileURL(load.resolve('solid-js').replace(/\.cjs$/, '.js')).href);
  let result = '';
  createRoot((dispose: () => void) => { result = tree(view()); dispose(); });
  return result;
}

const plugin = readFileSync(load.resolve('babel-plugin-jsx-dom-expressions'), 'utf8');
const tags = [...plugin.slice(plugin.indexOf('const SVGElements')).split(']);')[0].matchAll(/^\s*"([^"]+)"/gm)].map(m => m[1]);
const table = readTable(new URL('../../verification/pict/compiler-solid-namespace.tsv', import.meta.url));
const sources = [...new Set([...shapes, ...table.map(rowSource),
  ...[...tags, 'a', 'script', 'style', 'title', 'span', 'my-path'].map(tag => `export default () => <${tag}/>;`)])];

const cases: Record<string, string> = {};
let differences = 0;
try {
  for (const [index, source] of sources.entries()) {
    const reference = transformSync(source, {
      configFile: false, babelrc: false, presets: [load.resolve('babel-preset-solid')],
    }).code;
    const { code, diagnostics } = compile(source, { file: 'view.jsx', jsx: 'solid' });
    if (!code) throw new Error(`${source}: ${JSON.stringify(diagnostics)}`);
    const babel = await created(reference, `babel${index}`);
    const pulsec = await created(code, `pulsec${index}`).catch(error => `threw ${error}`);
    cases[source] = babel;
    if (babel !== pulsec) {
      differences++;
      console.log(`${source}\n  babel:  ${babel}\n  pulsec: ${pulsec}`);
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true });
  window.close();
}
console.log(`${sources.length} sources, ${differences} differ`);
if (differences) process.exitCode = 1;

if (process.argv.includes('--write')) {
  const version = (name: string) => JSON.parse(readFileSync(join(packages, 'node_modules', name, 'package.json'), 'utf8')).version;
  const versions = Object.fromEntries(['babel-preset-solid', 'babel-plugin-jsx-dom-expressions', 'solid-js', 'jsdom']
    .map(name => [name, version(name)]));
  const lines = Object.entries(cases).map(([source, babel]) => `    ${JSON.stringify(source)}: ${JSON.stringify(babel)}`);
  writeFileSync(new URL('../../test/compiler-solid-namespace.babel.json', import.meta.url),
    `{\n  "versions": ${JSON.stringify(versions)},\n  "svgElements": ${JSON.stringify(tags)},\n  "cases": {\n${lines.join(',\n')}\n  }\n}\n`);
}
