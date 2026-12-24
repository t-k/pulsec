// Runs the plugins on real Vite servers and builds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build } from 'vite';
import pulsecVite from '../dist/index.mjs';
import pulsecVitest from '../../vitest/dist/index.mjs';
import { CLASS_FIELDS, clientCode, load, project, withServer } from './vite-project.mts';

const require = createRequire(import.meta.url);

test('M1: verbatimModuleSyntax: true keeps the import and the cache tells the settings apart', () => {
  const code = 'import { T } from "./t";\nexport const v: T = 1;\n';
  const strict = project('verbatim-on', { 'tsconfig.json': { compilerOptions: { verbatimModuleSyntax: true } } });
  // `jsx` keeps both settings off the default route, whose cache key has no options.
  const loose = project('verbatim-off', { 'tsconfig.json': { compilerOptions: { jsx: 'react-jsx' } } });
  const plugin = pulsecVite();
  plugin.config({ root: strict });
  assert.match(plugin.transform(code, path.join(strict, 'a.ts')).code, /import/);
  plugin.config({ root: loose });
  assert.doesNotMatch(plugin.transform(code, path.join(loose, 'a.ts')).code, /import/);
  // The same id under a changed tsconfig must not hit the entry of the previous setting.
  fs.writeFileSync(path.join(loose, 'tsconfig.json'), '{"compilerOptions":{"jsx":"react-jsx","verbatimModuleSyntax":true}}');
  plugin.config({ root: loose });
  assert.match(plugin.transform(code, path.join(loose, 'a.ts')).code, /import/);
});

test('M1: strip mode and preserved JSX still transform a module with imports', () => {
  const root = project('verbatim-limits', { 'tsconfig.json': {} });
  const code = 'import { T } from "./t";\nexport const v: T = 1;\n';
  const strip = pulsecVite({ mode: 'strip' });
  strip.config({ root });
  assert.doesNotMatch(strip.transform(code, path.join(root, 'a.ts')).code, /: T/);
  const preserve = pulsecVite({ jsx: 'preserve' });
  preserve.config({ root });
  assert.match(preserve.transform('import { C } from "./c";\nexport const v = <C/>;\n', path.join(root, 'a.tsx')).code, /<C\/>/);
});

test('M2: the referenced tsconfig decides the JSX runtime, and cycles and unmatched files are safe', async () => {
  const root = project('references', {
    'tsconfig.json': { files: [], references: [{ path: './tsconfig.a.json' }, { path: './packages/ui' }] },
    'tsconfig.a.json': { files: [], references: [{ path: './tsconfig.json' }, { path: './tsconfig.b.json' }] },
    'tsconfig.b.json': {
      extends: './config/base.json',
      compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' },
      exclude: ['src/skip'],
    },
    'config/base.json': { include: ['${configDir}/src/**/*.tsx'] },
    'packages/ui/tsconfig.json': { compilerOptions: { jsx: 'preserve' }, files: ['button.tsx'] },
  });
  const code = 'export const App = () => <div/>;\n';
  const plugin = pulsecVite();
  plugin.config({ root });
  // null: Vite's own transform handles the custom runtime.
  assert.equal(plugin.transform(code, path.join(root, 'src/App.tsx')), null);
  assert.equal(plugin.transform(code, path.join(root, 'src/deep/App.tsx')), null);
  assert.match(plugin.transform(code, path.join(root, 'src/skip/App.tsx')).code, /react\/jsx-runtime/);
  assert.match(plugin.transform(code, path.join(root, 'other/App.tsx')).code, /react\/jsx-runtime/);
  assert.match(plugin.transform(code, path.join(root, 'packages/ui/button.tsx')).code, /<div\/>/);
  const disabled = pulsecVite({ disableBuiltinTransform: true });
  disabled.config.call({ meta: { viteVersion: '8.0.0' } }, { root });
  assert.match((await disabled.transform(code, path.join(root, 'src/App.tsx'))).code, /preact\/jsx/);
});

test('M3: block queries, declaration files and ?init never reach the client as TypeScript', async () => {
  const root = project('ids', {
    'tsconfig.json': { compilerOptions: { target: 'ESNext' } },
    'env.d.ts': 'declare const q: number;\nexport type A = number;\n',
    'b.ts': 'export const b: number = 2;\n',
    'main.ts': "import './env.d.ts';\nimport { b } from './b.ts?init';\nexport const result = b;\n",
  });
  const blocks = {
    name: 'blocks',
    resolveId: id => (id.startsWith('/index.astro') || id.startsWith('/App.vue') ? id : null),
    load: id => (id.startsWith('/index.astro') || id.startsWith('/App.vue') ? 'export const n: number = 1;' : null),
  };
  for (const make of [pulsecVite, pulsecVitest]) {
    for (const options of [{}, { disableBuiltinTransform: true }]) {
      assert.equal((await load(root, [make(options)], '/main.ts')).result, 2);
      for (const id of ['/index.astro?astro&type=script&index=0&lang.ts', '/App.vue?vue&type=route&index=0&lang.ts',
        '/App.vue?vue&type=script&setup=true&lang.ts']) {
        const code = await clientCode(root, [blocks, make(options)], id);
        assert.match(code, /export const n\s*=\s*1/, id);
      }
    }
  }
});

test('M3: only the path in front of the query decides what leaves the built-in transform', () => {
  const root = project('exclude-pattern', { 'tsconfig.json': { compilerOptions: { target: 'ESNext' } } });
  for (const make of [pulsecVite, pulsecVitest]) {
    const { exclude } = make({ jsx: 'automatic' }).config({ root }).esbuild;
    for (const id of ['/a.ts', '/a.mts', '/a.cts', '/a.tsx', '/a.jsx', '/a.ts?v=1', '/a.ts?from=/node_modules/x', 'C:\\a.ts']) {
      assert.equal(exclude.test(id), true, id);
    }
    for (const id of ['/a.d.ts', '/a.d.mts', '/index.astro?astro&type=script&index=0&lang.ts', '/A.vue?vue&type=route&lang.ts',
      '/node_modules/x/a.ts', '/a.js', '/a.css?x=.ts']) {
      assert.equal(exclude.test(id), false, id);
    }
  }
});

test('M3: a user who turned off the built-in transform still gets every module transformed', async () => {
  const root = project('user-oxc-false', {
    'tsconfig.json': { compilerOptions: { useDefineForClassFields: false } },
    'mod.ts': CLASS_FIELDS,
  });
  for (const make of [pulsecVite, pulsecVitest]) {
    assert.equal((await load(root, [make()], '/mod.ts', { oxc: false })).result, 'set');
  }
});

test('M3: asset queries and filtered files stay untouched, and errors carry the file', async () => {
  const root = project('skips', { 'tsconfig.json': { compilerOptions: { useDefineForClassFields: false } } });
  const plugin = pulsecVite({ disableBuiltinTransform: true, exclude: /legacy/ });
  plugin.config({ root });
  for (const query of ['raw', 'url', 'worker', 'sharedworker']) {
    assert.equal(plugin.transform(CLASS_FIELDS, path.join(root, `a.ts?${query}`)), null);
  }
  assert.equal(plugin.transform(CLASS_FIELDS, path.join(root, 'legacy.ts')), null);
  let reported;
  const context = { error(error) { reported = error; } };
  assert.equal(await plugin.transform.call(context, 'class A { x = ; }', path.join(root, 'bad.ts')), null);
  assert.equal(reported.id, path.join(root, 'bad.ts'));
});

test('M6: the tsconfig target never needs TypeScript, nor do elided imports next to non-ASCII names', async () => {
  const root = project('no-typescript', {
    'tsconfig.json': { compilerOptions: { target: 'ES2015' } },
    'mod.ts': `import { T } from './t';\nconst 日本: T = 1;\nclass A { #p = 日本; get p() { return this.#p; } }\n` +
      `export const load = async (a?: { b?: number }) => a?.b ?? new A().p;\n`,
    'named.ts': `import { T } from './t';\nconst 日本: T = 1;\nexport const result = 日本;\n`,
  });
  const Module = require('node:module');
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (/^typescript(?:$|[-/])/.test(request)) throw Object.assign(new Error('hidden'), { code: 'MODULE_NOT_FOUND' });
    return resolveFilename.call(this, request, ...rest);
  };
  try {
    const mod = await load(root, [pulsecVite()], '/mod.ts');
    assert.equal(await mod.load(), 1);
    assert.equal((await load(root, [pulsecVitest()], '/named.ts')).result, 1);
  } finally {
    Module._resolveFilename = resolveFilename;
  }
});

test('M6: standard decorators and accessor go to Vite, but not their look-alikes', () => {
  const plugin = pulsecVite();
  for (const code of ['@dec class A {}', 'class A { accessor x = 1 }', 'class A { static accessor #x = 1 }', '{ using x = f(); }', 'await using x = f();']) {
    assert.equal(plugin.transform(code, '/virtual/a.ts'), null, code);
  }
  for (const code of ['// @dec\nexport const a = "@dec";', 'const accessor = 1; f(accessor);', 'const using = [1]; using.at(0);',
    'export const re = /@/;', '/* using x */ export const t = `@ accessor x`;', 'for (const k in using) {}', 'if (accessor in x) {}']) {
    assert.ok(plugin.transform(code, '/virtual/a.ts'), code);
  }
});

test('Solid JSX in a module with assigned class fields is lowered to Solid, with a composed source map', async () => {
  const root = project('solid-class', {
    'tsconfig.json': { compilerOptions: { useDefineForClassFields: false, jsx: 'preserve', jsxImportSource: 'solid-js' } },
  });
  const code = 'class Model { label?: string; size = 1; }\n\nexport const View = (p: { n: number }) => <b>{p.n}</b>;\n';
  for (const make of [pulsecVite, pulsecVitest]) {
    const plugin = make({ jsx: 'solid', sourceMap: true });
    plugin.config({ root }, { command: 'build', mode: 'production' });
    const out = await plugin.transform(code, path.join(root, 'View.tsx'));
    assert.match(out.code, /solid-js\/web/);
    assert.match(out.code, /this\.size = 1/);
    assert.doesNotMatch(out.code, /<b>|react/);
    const { SourceMap } = require('node:module');
    const outLines = out.code.split('\n');
    const line = outLines.findIndex(text => text.includes('View ='));
    const origin = new SourceMap(out.map).findEntry(line, outLines[line].indexOf('View'));
    assert.equal(origin.originalLine, 2);
    assert.equal(origin.originalColumn, code.split('\n')[2].indexOf('View'));
    assert.deepEqual(out.map.sourcesContent, [code]);
  }
});

test('explicit decorator options reach a delegated module', async () => {
  const root = project('explicit-decorators', { 'tsconfig.json': { compilerOptions: { useDefineForClassFields: false } } });
  const plugin = pulsecVite({ experimentalDecorators: true });
  plugin.config({ root });
  const out = await plugin.transform('@dec\nexport class A { x = 1; }\n', path.join(root, 'a.ts'));
  assert.match(out.code, /_decorate\(\[dec\]/);
  assert.match(out.code, /this\.x = 1/);
});

test('a production build takes delegated modules', async () => {
  const root = project('build', {
    'tsconfig.json': { compilerOptions: { target: 'ES2020' } },
    'main.ts': `import type {} from './none';\nimport { T } from './none';\n${CLASS_FIELDS}export const typed: T = 1;\n`,
  });
  const output = await build({
    configFile: false, root, logLevel: 'silent', plugins: [pulsecVite()],
    build: { write: false, minify: false, lib: { entry: 'main.ts', formats: ['es'] } },
  });
  const { code } = [output].flat()[0].output[0];
  assert.equal((await import(`data:text/javascript,${encodeURIComponent(code)}`)).result, 'set');
});

test('helpers are inlined while the built-in transform is off, and mappings keep their lines', async () => {
  const root = project('inline-helpers', {
    'tsconfig.json': { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
    'mod.ts': [
      'const log: unknown[] = [];',
      'const note = (name: string) => (...args: any[]): void => { log.push([name, args.length, typeof args[2]]); };',
      '@note("class") class A { @note("field") x = 1; @note("method") m(@note("param") p: number) { return p; } }',
      'export const result = [log, new A().x, new A().m(3)];',
      'export const fail = (): never => { throw new Error("here"); };',
    ].join('\n'),
  });
  const alone = await load(root, [], '/mod.ts');
  await withServer(root, [pulsecVite({ disableBuiltinTransform: true })], async server => {
    const mod = await server.ssrLoadModule('/mod.ts');
    assert.deepEqual(mod.result, alone.result);
    const error = (() => { try { return mod.fail(); } catch (err) { return err; } })();
    server.ssrFixStacktrace(error);
    assert.match(error.stack, /mod\.ts:5:/);
  });
});

test('the inlined using helper disposes in reverse order, awaits, and chains errors', async () => {
  const { inlineHelpers } = require('../dist/inline-helpers.cjs');
  assert.equal(inlineHelpers({ decorate: '', unknown: '' }), null);
  assert.equal(inlineHelpers({}), '');
  const { usingCtx } = new Function(`${inlineHelpers({ usingCtx: '' })}return babelHelpers;`)();
  const log = [];
  const sync = usingCtx();
  sync.u({ [Symbol.dispose]() { log.push('a'); } });
  sync.u(null);
  sync.u({ [Symbol.dispose]() { log.push('b'); } });
  assert.equal(sync.d(), undefined);
  assert.deepEqual(log, ['b', 'a']);
  assert.throws(() => usingCtx().u({}), TypeError);
  assert.throws(() => usingCtx().u(1), TypeError);

  const failing = usingCtx();
  failing.u({ [Symbol.dispose]() { throw new Error('dispose'); } });
  failing.e = new Error('body');
  assert.throws(() => failing.d(), error => error.error.message === 'dispose' && error.suppressed.message === 'body');

  const later = usingCtx();
  later.u({ [Symbol.dispose]() { log.push('last'); } });
  later.a({ async [Symbol.asyncDispose]() { await null; log.push('awaited'); throw new Error('late'); } });
  await assert.rejects(later.d(), /late/);
  assert.deepEqual(log.slice(2), ['awaited', 'last']);
});

test('built CJS helper modules load cleanly without ESM export syntax', () => {
  assert.equal(typeof require('../dist/source-map.cjs').composeSourceMaps, 'function');
  assert.equal(typeof require('../dist/delegate.cjs').createBuiltinDelegate, 'function');
  assert.equal(typeof require('../dist/inline-helpers.cjs').inlineHelpers, 'function');
});
