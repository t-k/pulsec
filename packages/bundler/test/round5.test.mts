import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeModule } from '../../analyzer/dist/index.mjs';
import { bundle, createBundler, createHmrRuntime } from '../dist/index.mjs';

function evaluate(source, files, entry = 'main.mjs') {
  const result = bundle({ entry, files: { ...files, [entry]: source }, format: 'iife' });
  const context = { result: undefined };
  vm.runInNewContext(result.chunks[0].code, context);
  return context.result;
}

test('namespace calls keep their receiver across eval and Unicode line breaks', async () => {
  for (const body of ['return eval("this.x")', '// comment\u2028return this.x', '// comment\u2029return this.x']) {
    const { code } = bundle({ entry: 'main.mjs', format: 'esm', files: {
      'main.mjs': 'import * as ns from "./d.mjs"; export default ns.f()',
      'd.mjs': 'export const x=42; export function f(){' + body + '}',
    } });
    assert.equal((await import('data:text/javascript,' + encodeURIComponent(code))).default, 42);
  }
});

test('directory specifiers select index files even at the virtual root', () => {
  assert.equal(evaluate('import "./"', { '/index.ts': 'globalThis.result=2' }, '/main.mjs'), 2);
  for (const entry of ['q/.', 'q/sub/..']) {
    const result = bundle({ entry, files: { 'q.ts': 'console.log("wrong")', 'q/index.ts': 'console.log("right")' } });
    assert.equal(result.chunks[0].entryPoint, 'q/index.ts');
  }
  for (const spec of ['./q/.', './q/sub/..', './', '.', '..']) {
    const entry = spec === '..' ? 'q/main.mjs' : 'main.mjs';
    assert.equal(evaluate('import "' + spec + '"', {
      'q.ts': 'globalThis.result=0', 'q/index.ts': 'globalThis.result=1', 'index.ts': 'globalThis.result=2',
    }, entry), spec.startsWith('./q') ? 1 : 2);
  }
});

test('disk workers preserve dot components when probing imports', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-r5-disk-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'q'));
  fs.writeFileSync(path.join(cwd, 'q.ts'), 'console.log("wrong")');
  fs.writeFileSync(path.join(cwd, 'q/index.ts'), 'console.log("right")');
  fs.writeFileSync(path.join(cwd, 'main.mjs'), 'import "./q/."; import "./q/sub/.."');
  for (const concurrency of [1, 4]) {
    const { code } = bundle({ cwd, entry: 'main.mjs', concurrency });
    assert.match(code, /right/);
    assert.doesNotMatch(code, /wrong/);
  }
});

test('CSS retry retains the disk directory entry', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-r5-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'q'));
  fs.writeFileSync(path.join(cwd, 'q.ts'), 'import "./wrong.css"; console.log("wrong")');
  fs.writeFileSync(path.join(cwd, 'wrong.css'), '.wrong{x:y}');
  fs.writeFileSync(path.join(cwd, 'q/index.ts'), 'import "./right.css"; console.log("right")');
  fs.writeFileSync(path.join(cwd, 'q/right.css'), '.right{x:y}');
  const result = bundle({ cwd, entry: 'q/' });
  assert.match(result.chunks[0].code, /right/);
  assert.match(result.cssAssets[0].code, /\.right/);
});

test('manifestless packages retain side effects', () => {
  for (const name of ['p', '@scope/p']) {
    assert.equal(evaluate('import "' + name + '"', {
      'package.json': '{"sideEffects":false}', ['node_modules/' + name + '/index.mjs']: 'globalThis.result=42; export {}',
    }), 42);
  }
});

const config = JSON.stringify({ compilerOptions: { paths: { ui: ['./ui.jsx'], '@/*': ['./src/*'] } } });
test('explicit JSX mappings agree in CSS and HMR graphs', () => {
  const files = { 'tsconfig.json': config, 'ui.jsx': 'export const right = 1;', 'ui.tsx': 'import "./wrong.css"',
    'main.ts': 'import "ui"; import "./main.css"', 'main.css': '.main{x:y}', 'wrong.css': '.wrong{x:y}' };
  assert.doesNotMatch(bundle({ entry: 'main.ts', files }).cssAssets[0].code, /wrong/);
  const ctx = createBundler({ entry: 'main.ts', files: { ...files, 'main.ts': 'import "ui"; import.meta.hot.accept("ui",()=>{})' } });
  assert.deepEqual(ctx.graph.getDependencies('main.ts'), ['ui.jsx']);
  assert.equal(ctx.update('ui.jsx').type, 'update');
  ctx.dispose();
});

test('single string calls accept trailing commas and split names are quoted', () => {
  assert.equal(evaluate('globalThis.result=require("./d",)', { 'd.cjs': 'module.exports=42' }, 'main.cjs'), 42);
  const { chunks } = bundle({ entry: 'main.mjs', splitting: true, format: 'esm', files: {
    'main.mjs': 'export const load=()=>import("./O\'Brien.mjs",)', "O'Brien.mjs": 'export const x=1',
  } });
  const target = chunks.find(c => c.isDynamicEntry);
  assert.ok(target);
  const quoted = "'./" + target.fileName.replaceAll("'", "\\'") + "'";
  assert.ok(chunks.find(c => c.isEntry).code.includes(quoted));
});

test('directory accept invokes the registered callback', () => {
  const ctx = createBundler({ entry: 'app.ts', files: {
    'app.ts': 'import "./q/"; import.meta.hot.accept("./q/",()=>{})', 'q/index.ts': 'export const x=1',
  } });
  const rt = createHmrRuntime(0);
  let observed;
  rt.register('app.ts', (_, req, hot) => hot.accept('./q/', mod => { observed = mod.x; }));
  rt.require('app.ts');
  const patch = ctx.update('q/index.ts', { files: { 'q/index.ts': 'export const x=2' } });
  assert.equal(rt.applyPatch(patch).applied, true);
  assert.equal(observed, 2);
  ctx.dispose();
});

test('updated factories resolve aliases after patch serialization', () => {
  const app = 'import {x} from "@/dep"; export const y=x+1; import.meta.hot.accept()';
  const ctx = createBundler({ entry: 'app.ts', files: { 'tsconfig.json': config, 'app.ts': app, 'src/dep.ts': 'export const x=1' } });
  const rt = createHmrRuntime(0);
  const patch = ctx.update('app.ts', { files: { 'app.ts': app.replace('+1', '+2') } });
  rt.register('src/dep.ts', e => { e.x = 1; });
  assert.equal(rt.applyPatch(JSON.parse(JSON.stringify(patch))).applied, true);
  assert.equal(rt.require('app.ts').y, 3);
  ctx.dispose();
});

test('dispose cannot change the checked epoch', () => {
  const rt = createHmrRuntime(1);
  const patch = { type: 'update', baseEpoch: 1, epoch: 2, boundaries: [{ file: 'app.ts', acceptedTargets: ['app.ts'] }],
    affectedModules: ['app.ts'], unacceptedPaths: [], updates: [{ id: 'app.ts', code: 'exports.x=2' }] };
  rt.register('app.ts', (_, req, hot) => hot.dispose(() => { patch.epoch = 7; }));
  rt.require('app.ts');
  assert.equal(rt.applyPatch(patch).applied, true);
  assert.equal(patch.epoch, 7);
  assert.equal(rt.epoch, 2);
});

test('HMR preserves JSX file kind and effective runtime', () => {
  for (const opts of [{ jsx: 'classic' }, { jsxImportSource: 'preact' }, {}]) {
    const app = 'export const x=<div/>; import.meta.hot.accept()';
    const ctx = createBundler({ entry: 'app.jsx', files: { 'app.jsx': app, 'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}' }, ...opts });
    const patch = ctx.update('app.jsx', { files: { 'app.jsx': app.replace('div', 'span') } });
    assert.equal(patch.type, 'update');
    ctx.dispose();
    assert.match(patch.updates[0].code, opts.jsx ? /React\.createElement/ : /preact\/jsx-runtime/);
  }
});

// R6 coverage ledger. Extend the existing directory, namespace, split and HMR cases
// with package floors (#11), trivia (#12), config roots (#13), changed edges (#14),
// JSX output (#15, #29), URL bytes (#22), import syntax (#23), entries (#27),
// disk config (#28) and dependency acceptance (#30).
test('standalone dependencies do not inherit sideEffects from the application', () => {
  assert.equal(evaluate('import "p"', {
    'package.json': '{"sideEffects":false}', 'node_modules/p.mjs': 'globalThis.result=42; export {}',
  }), 42);
});

test('namespace receiver survives comment delimiters before parameters', async () => {
  for (const trivia of ["/* ( ' */", "// ( ' \n"]) {
    const { code } = bundle({ entry: 'main.mjs', format: 'esm', files: {
      'main.mjs': 'import * as ns from "./dep.mjs"; export default ns.f()',
      'dep.mjs': 'export function f ' + trivia + ' () {return this !== undefined}',
    } });
    assert.equal((await import('data:text/javascript,' + encodeURIComponent(code))).default, true);
  }
});

test('discarded virtual directories cannot supply tsconfig', () => {
  assert.equal(evaluate('import "p"', {
    'tmp/tsconfig.json': '{"compilerOptions":{"paths":{"p":["./wrong.ts"]}}}',
    'tmp/wrong.ts': 'globalThis.result=0', 'node_modules/p.mjs': 'globalThis.result=1',
  }, 'tmp/../main.ts'), 1);
});

test('changed resolution invalidates previous HMR factories', () => {
  const ctx = createBundler({ entry: 'app.ts', files: {
    'app.ts': 'import {x} from "./dep"; export const y=x; import.meta.hot.accept()', 'dep.js': 'export const x=1',
  } });
  assert.equal(ctx.update('app.ts').updates[0].dependencyIds['./dep'], 'dep.js');
  assert.equal(ctx.update('dep.ts', { files: { 'dep.ts': 'export const x=2' } }).type, 'full-reload');
});

test('JSX text survives HMR rewriting and generated runtime imports use paths', () => {
  const ctx = createBundler({ entry: 'app.tsx', files: {
    'app.tsx': 'export const x=<span>import.meta.hot import.meta.url</span>; import.meta.hot.accept()',
    'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"ui","paths":{"ui/*":["./src/*"]}}}',
    'src/jsx-runtime.ts': 'export const jsx=()=>null',
  } });
  const update = ctx.update('app.tsx').updates[0];
  assert.match(update.code, /import\.meta\.hot import\.meta\.url/);
  assert.ok(update.code.includes(update.hotParam + '.accept'));
  assert.equal(update.dependencyIds['ui/jsx-runtime'], 'src/jsx-runtime.ts');
  const runtime = ctx.update('src/jsx-runtime.ts', { files: { 'src/jsx-runtime.ts': 'export const jsx=()=>42' } });
  assert.equal(runtime.type, 'full-reload');
  assert.ok(runtime.affectedModules.includes('app.tsx'));
});

test('split specifiers encode URL delimiters and retain import options', () => {
  for (const byte of ['#', '?', '%']) {
    const name = 'part' + byte + 'one.ts';
    const { chunks } = bundle({ entry: 'main.mjs', format: 'esm', splitting: true, files: {
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { part: ['./' + name] } } }),
      'main.mjs': 'export const load=()=>import(`part`, {with:{type:"javascript"}})',
      [name]: 'export const x=1',
    } });
    const target = chunks.find(c => c.isDynamicEntry);
    const code = chunks.find(c => c.isEntry).code;
    assert.ok(code.includes(encodeURIComponent(target.fileName)));
    assert.match(code, /javascript/);
  }
});

test('static dynamic import variants load bundled code without splitting', async () => {
  for (const arg of ['"./d.mjs", {}', '`./d.mjs`']) {
    const { code } = bundle({ entry: 'main.mjs', format: 'esm', files: {
      'main.mjs': 'export const load=()=>import(' + arg + ')', 'd.mjs': 'export const x=42',
    } });
    assert.equal((await (await import('data:text/javascript,' + encodeURIComponent(code))).load()).x, 42);
  }
});

test('HMR resolves directory entries and treats template accepts as dependencies', () => {
  for (const entry of ['q/', 'q/.', 'q/sub/..']) {
    const ctx = createBundler({ entry, files: {
      'q.ts': '', 'q/index.ts': 'import "./dep.js"; import.meta.hot.accept(`./dep.js`,()=>{})', 'q/dep.js': 'export const x=1',
    } });
    assert.deepEqual(ctx.graph.entries, ['q/index.ts']);
    const rt = createHmrRuntime(0);
    let observed;
    rt.register('q/index.ts', (_, req, hot) => hot.accept(`./dep.js`, mod => { observed = mod.x; }));
    rt.require('q/index.ts');
    const patch = ctx.update('q/dep.js', { files: { 'q/dep.js': 'export const x=2' } });
    assert.equal(patch.type, 'update');
    assert.equal(rt.applyPatch(patch).applied, true);
    assert.equal(observed, 2);
    assert.equal(ctx.update('q/index.ts').type, 'full-reload');
  }
});

test('disk JSX config changes reload and affect subsequent patches', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-r6-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const setJsx = jsx => fs.writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx } }));
  fs.writeFileSync(path.join(cwd, 'app.tsx'), 'export const x=<div/>; import.meta.hot.accept()');
  setJsx('react');
  const ctx = createBundler({ cwd, entry: 'app.tsx' });
  assert.match(ctx.update('app.tsx').updates[0].code, /createElement/);
  setJsx('react-jsx');
  assert.equal(ctx.update('tsconfig.json').type, 'full-reload');
  assert.match(ctx.update('app.tsx').updates[0].code, /react\/jsx-runtime/);
});

test('non-split imports diagnose options that cannot be preserved', () => {
  assert.throws(() => bundle({ entry: 'main.mjs', format: 'esm', files: {
    'main.mjs': 'export const load=()=>import("./d.mjs", getOptions())', 'd.mjs': 'export const x=1',
  } }), /dynamic import options/i);
});

test('single-file dependencies ignore scope metadata', () => {
  assert.equal(evaluate('import "@s/p"; globalThis.result=globalThis.loaded', {
    'node_modules/@s/package.json': '{"sideEffects":false}',
    'node_modules/@s/p.mjs': 'globalThis.loaded=1',
  }), 1);
});

test('horizontal whitespace before division preserves the namespace receiver', async () => {
  for (const space of ['\f', '\v', '\f ', '\v ']) {
    const { code } = bundle({ entry: 'main.mjs', format: 'esm', files: {
      'main.mjs': 'import * as ns from "./d.mjs"; export default ns.f()',
      'd.mjs': 'export function f(){return 8' + space + '/ (this?2:4) / 1}',
    } });
    assert.equal((await import('data:text/javascript,' + encodeURIComponent(code))).default, 4);
  }
});

test('implicit index entries use their own tsconfig', () => {
  for (const entry of ['q', 'q/']) {
    const { code } = bundle({ entry, files: {
      'q/index.ts': 'import "alias"',
      'q/tsconfig.json': '{"compilerOptions":{"paths":{"alias":["./dep.ts"]}}}',
      'q/dep.ts': 'console.log("local-config")',
    } });
    assert.match(code, /local-config/);
  }
});

test('HMR switches to a higher priority entry', () => {
  const ctx = createBundler({ entry: 'app', files: { 'app.js': 'export const x=1' } });
  const patch = ctx.update('app.ts', { files: { 'app.ts': 'export const x=2' } });
  assert.equal(patch.type, 'full-reload');
  assert.deepEqual(ctx.graph.entries, ['app.ts']);
});

test('HMR tracks the import condition of a generated JSX runtime', () => {
  const ctx = createBundler({ entry: 'app.tsx', jsxImportSource: 'ui', files: {
    'app.tsx': 'export const x=<div/>; import.meta.hot.accept()',
    'node_modules/ui/package.json': '{"exports":{"./jsx-runtime":{"import":"./i.js","require":"./r.js"}}}',
    'node_modules/ui/i.js': 'export const jsx=()=>1',
    'node_modules/ui/r.js': 'exports.jsx=()=>2',
  } });
  assert.equal(ctx.update('app.tsx').updates[0].dependencyIds['ui/jsx-runtime'], 'node_modules/ui/i.js');
  assert.equal(ctx.update('node_modules/ui/i.js').type, 'full-reload');
});

test('split JSON imports drop static attributes and reject computed options', () => {
  const split = options => bundle({ entry: 'main.mjs', format: 'esm', splitting: true, files: {
    'main.mjs': 'export const load=()=>import("./d.json",' + options + ')',
    'd.json': '{"ok":true}',
  } });
  for (const key of ['with', 'assert']) {
    const code = split('{' + key + ':{type:"json"}}').chunks.find(c => c.isEntry).code;
    assert.match(code, /import\(\s*['"][^'"]+\.js['"]\s*\)/);
  }
  assert.throws(() => split('getOptions()'), /JSON import options/);
});

test('split CommonJS imports rewrite nested require calls', () => {
  const { chunks } = bundle({ entry: 'main.cjs', format: 'esm', splitting: true, files: {
    'main.cjs': 'module.exports=()=>import("./d.cjs",require("./opts.cjs"))',
    'd.cjs': 'module.exports=42', 'opts.cjs': 'module.exports={}',
  } });
  const code = chunks.find(c => c.isEntry).code;
  assert.doesNotMatch(code, /opts\.cjs['"]/);
  assert.match(code, /import\([^)]*,\s*__require_m\d+\(\)\)\.then/);
});

test('dependency styles ignore application paths', () => {
  const result = bundle({ entry: 'main.mjs', files: {
    'main.mjs': 'import "p"',
    'node_modules/p/index.mjs': 'import "q/theme.css"; export {}',
    'node_modules/q/theme.css': 'a{color:red}',
    'fake.css': 'a{color:blue}',
    'tsconfig.json': '{"compilerOptions":{"paths":{"q/theme.css":["./fake.css"]}}}',
  } });
  assert.match(result.cssAssets[0].code, /red/);
  assert.doesNotMatch(result.cssAssets[0].code, /blue/);
});

for (const separator of ['\u2028', '\u2029']) {
  test(`shebang ends at U+${separator.codePointAt(0).toString(16)} in analysis and bundling`, () => {
    const source = `#!x${separator}import "./dep.js";`;
    assert.deepEqual(analyzeModule(source).imports.map(i => i.specifier), ['./dep.js']);
    assert.equal(evaluate(source, { 'dep.js': 'globalThis.result = 42;' }), 42);
  });
}
