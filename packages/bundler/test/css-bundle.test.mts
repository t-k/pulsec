import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle, createDevServer } from '../dist/index.mjs';

test('collects reachable virtual CSS in dependency order and keeps JS executable', () => {
  const files = {
    'main.ts': "import './sub/mod'; import './last.css'; export const n: number = 42",
    'sub/mod.ts': "import './first.css'; import './first.css';",
    'sub/first.css': '@import "./base.css"; a { color: #aabbcc; }',
    'sub/base.css': 'b { margin: 0px; }',
    'last.css': 'a { color: red; }',
    'unused.css': 'a { color: blue; }',
  };
  const result = bundle({ entry: 'main', files, format: 'cjs', minify: true });
  assert.equal(result.cssAssets.length, 1);
  assert.equal(result.cssAssets[0].code, 'b{margin:0}a{color:#abc}a{color:red}');
  assert.equal(result.chunks.at(-1), result.cssAssets[0]);
  assert.doesNotMatch(result.code, /\.css/);
  const mod = { exports: {} };
  new Function('module', 'exports', result.code)(mod, mod.exports);
  assert.equal(mod.exports.n, 42);
});

test('writes a companion asset and ignores import text inside strings', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-style-'));
  try {
    const outDir = path.join(cwd, 'dist');
    fs.writeFileSync(path.join(cwd, 'app.tsx'), `console.log("import './fake.css'"); import './app.css';`);
    fs.writeFileSync(path.join(cwd, 'app.css'), 'body { color: green; }');
    const result = bundle({ entry: 'app.tsx', cwd, write: true, outDir });
    assert.equal(result.cssAssets[0].fileName, 'app.css');
    assert.match(fs.readFileSync(path.join(outDir, 'app.css'), 'utf8'), /green/);
    assert.match(result.code, /fake\.css/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('leaves explicitly external stylesheets alone', () => {
  const result = bundle({ entry: 'index.js', files: { 'index.js': "import './x.css'", 'x.css': 'a{}' }, external: ['./x.css'] });
  assert.equal(result.cssAssets, undefined);
  assert.match(result.code, /x\.css/);
});

test('byte offsets preserve JS and disk package exports', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'css-package-'));
  try {
    const source = '/* 日本 */import "./a.css";console.log(1);';
    const files = { 'app.js': new TextEncoder().encode(source), 'a.css': 'a{x:y}' };
    assert.match(bundle({ entry: 'app.js', files }).code, /console\.log\(1\)/);
    assert.throws(() => bundle({ entry: 'app.js', files: { ...files, 'a.css': '@import "../../../../../etc/shells";' } }), /unresolved/i);
    const dir = path.join(cwd, 'node_modules/pkg');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"exports":"./real.js","sideEffects":false}');
    fs.writeFileSync(path.join(dir, 'real.js'), 'export const value = 12345;');
    fs.writeFileSync(path.join(cwd, 'app.js'), source + 'import {value} from "pkg";console.log(value);');
    fs.writeFileSync(path.join(cwd, 'a.css'), 'a{x:y}');
    const result = bundle({ cwd, entry: 'app.js', format: 'cjs' });
    assert.match(result.code, /12345/);
    assert.match(result.code, /console\.log\(1\)/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('dev server serves styles as CSS', async () => {
  const dev = createDevServer({ entry: 'app.js', files: { 'app.js': 'import "./a.css";', 'a.css': 'a{x:y}' } });
  try {
    let type = '';
    dev.server.emit('request', { headers: {}, url: '/app.css?v=1' }, {
      writeHead(status, headers) { type = headers['content-type']; },
      end() {},
    });
    assert.match(type, /^text\/css/);
  } finally {
    await dev.close();
  }
});

test('disk CSS preserves package main and automatic JSX runtime resolution', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'css-jsx-'));
  try {
    const react = path.join(cwd, 'node_modules/react');
    const pkg = path.join(cwd, 'node_modules/pkg');
    for (const dir of [react, pkg]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(react, 'package.json'), '{"exports":{"./jsx-runtime":"./runtime.js"}}');
    fs.writeFileSync(path.join(react, 'runtime.js'), 'export function jsx(tag, props) { return "runtime-marker" + tag + props.children; }');
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"main":"./actual.js"}');
    fs.writeFileSync(path.join(pkg, 'actual.js'), 'export const value = "main-marker";');
    fs.writeFileSync(path.join(cwd, 'app.css'), 'body{margin:0}');
    const source = 'import {value} from "pkg"; console.log(<div>{value}</div>);';
    for (const prefix of ['', 'import "./app.css";']) {
      fs.writeFileSync(path.join(cwd, 'app.tsx'), prefix + source);
      const result = bundle({ cwd, entry: 'app.tsx', format: 'cjs' });
      assert.match(result.code, /runtime-marker/);
      assert.match(result.code, /main-marker/);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

for (const splitting of [false, true]) {
  test('normalizes virtual keys and keeps styles per entry, splitting=' + splitting, () => {
    const result = bundle({ entries: ['a.js', 'b.js'], splitting, files: {
      'a.js': "import './sub/x.js'; import './a.css'",
      'b.js': "import './sub/x.js'; import './b.css'",
      './sub\\x.js': "import './shared.css'",
      'sub\\shared.css': 's{x:y}',
      'a.css': 'a{x:y}',
      'b.css': 'b{x:y}',
    }, minify: true });
    assert.deepEqual(Object.fromEntries(result.cssAssets.map(asset => [asset.fileName, asset.code])),
      { 'a.css': 's{x:y}a{x:y}', 'b.css': 's{x:y}b{x:y}' });
  });
}
