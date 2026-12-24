import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { bundle } from '../dist/index.mjs';

// `"sideEffects": false` lets the bundler drop a module that nothing is used from. It says nothing about a module that
// is in the bundle: its loops, calls and external imports have to stay. Found in colord and @floating-ui/core.

const run = async (code: string, format: string): Promise<unknown> => {
  if (format === 'esm') return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
  const module = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(`(function (module, exports) { ${code}\n})`)(module, module.exports);
  return module.exports.default;
};

const STATEMENTS: Record<string, string> = {
  for: 'for (let i = 0; i < 3; i++) t.push(i);',
  forOf: 'for (const i of [0, 1, 2]) t.push(i);',
  forIn: 'for (const k in { a: 1, b: 1, c: 1 }) t.push(k);',
  while: 'while (t.length < 3) t.push(0);',
  do: 'do { t.push(0); } while (t.length < 3);',
  if: 'if (t.length === 0) t.push(0, 1, 2);',
  block: '{ const three = 3; t.length = three; }',
  try: 'try { t.push(0, 1, 2); } catch {}',
  switch: 'switch (t.length) { case 0: t.push(0, 1, 2); }',
  call: 'fill(t);',
  forEach: '[0, 1, 2].forEach(i => t.push(i));',
  assignment: 't.length = 3;',
  labelled: 'outer: for (;;) { t.push(0); if (t.length === 3) break outer; }',
  helper: 'for (const i of values) t.push(i);',
};
const USES: Record<string, string> = {
  named: "import { t } from './t.js'; export default t.length;",
  default: "import t from './t.js'; export default t.length;",
  member: "import * as ns from './t.js'; export default ns.t.length;",
  namespace: "import * as ns from './t.js'; const all = Object.values(ns); export default all.find(Array.isArray).length;",
  barrel: "import { t } from './barrel.js'; export default t.length;",
  starBarrel: "import { t } from './star.js'; export default t.length;",
  viaFunction: "import { size } from './t.js'; export default size();",
};

test('a used module of a sideEffects:false package keeps its top-level statements', async () => {
  let count = 0;
  for (const [kind, statement] of Object.entries(STATEMENTS)) {
    for (const [use, entry] of Object.entries(USES)) {
      for (const format of ['esm', 'cjs']) {
        for (const minify of [false, true]) {
          const { code } = bundle({
            entry: '/entry.js', format, minify, tsconfig: false,
            files: {
              '/package.json': '{"type":"module","sideEffects":false}',
              '/entry.js': entry,
              '/barrel.js': "export { t } from './t.js'; export { unused } from './unused.js';",
              '/star.js': "export * from './t.js'; export * from './unused.js';",
              '/unused.js': 'export const unused = 1; globalThis.UNUSED_MODULE_RAN = true;',
              '/values.js': 'export const values = []; for (let i = 0; i < 3; i++) values.push(i);',
              '/t.js': `import { values } from './values.js';\nconst t = [];\nfunction fill(a) { a.push(0, 1, 2); }\n${statement}\nexport const size = () => t.length;\nexport { t, t as default };`,
            },
          } as never);
          const name = `${kind} / ${use} / ${format} / minify=${minify}`;
          assert.equal(await run(code, format), 3, name);
          assert.doesNotMatch(code, /UNUSED_MODULE_RAN/, name);
          count++;
        }
      }
    }
  }
  assert.equal(count, Object.keys(STATEMENTS).length * Object.keys(USES).length * 4);
});

test('a module of a sideEffects:false package that nothing is used from is still dropped, with what it imports', () => {
  for (const format of ['esm', 'cjs'] as const) {
    for (const entry of ["import './t.js'; export default 1;", "import { t } from './t.js'; export default 1;",
      "import * as ns from './t.js'; export default 1;", "import { one } from './barrel.js'; export default one;"]) {
      const { code } = bundle({
        entry: '/entry.js', format, tsconfig: false,
        files: {
          '/package.json': '{"type":"module","sideEffects":false}', '/entry.js': entry,
          '/barrel.js': "export { t } from './t.js'; export const one = 1;",
          '/t.js': "import { x } from 'outside';\nexport const t = [];\nglobalThis.DROPPED = x;",
        },
      });
      assert.doesNotMatch(code, /DROPPED|outside/, `${format}: ${entry}`);
    }
  }
});

test('a used module keeps the external import it reads, and the module its statements read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-side-effects-'));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules/outside'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules/outside/package.json'), '{"type":"module","exports":"./index.js"}');
    fs.writeFileSync(path.join(dir, 'node_modules/outside/index.js'), 'export const side = p => p + 1; export const axis = p => p * 2; export default 7;');
    const files = {
      '/package.json': '{"type":"module","sideEffects":false}',
      '/entry.js': "export { compute, axis } from './compute.js'; import { size } from './size.js'; export const s = size;",
      '/compute.js': "import seven, { side, axis } from 'outside';\nexport const compute = p => side(p) + axis(p) + seven;\nexport { axis } from 'outside';",
      '/size.js': "import * as all from 'outside';\nexport let size = 0;\nfor (const k in all) size++;",
    };
    for (const minify of [false, true]) {
      const { code } = bundle({ entry: '/entry.js', files, minify, external: ['outside'], tsconfig: false });
      const file = path.join(dir, `out-${minify}.mjs`);
      fs.writeFileSync(file, code);
      const out = await import(pathToFileURL(file).href);
      assert.deepEqual([out.compute(3), out.axis(4), out.s], [17, 8, 3]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a dynamic import and split chunks keep the statements of a sideEffects:false module', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-side-effects-'));
  try {
    const { chunks } = bundle({
      entry: '/entry.js', splitting: true, tsconfig: false,
      files: {
        '/package.json': '{"type":"module","sideEffects":false}',
        '/entry.js': "import { a } from './a.js'; export const size = async () => a.length + (await import('./b.js')).b.length;",
        '/a.js': 'export const a = []; for (let i = 0; i < 3; i++) a.push(i);',
        '/b.js': "import { a } from './a.js'; export const b = []; a.forEach(i => b.push(i));",
      },
    });
    for (const chunk of chunks) fs.writeFileSync(path.join(dir, chunk.fileName), chunk.code);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const entry = chunks.find(chunk => chunk.isEntry)!;
    assert.equal(await (await import(pathToFileURL(path.join(dir, entry.fileName)).href)).size(), 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
