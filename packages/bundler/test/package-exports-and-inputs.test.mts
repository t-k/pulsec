import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundle } from '../dist/index.mjs';

type Options = Partial<Parameters<typeof bundle>[0]>;

const load = async (code: string) => ({ ...(await import(`data:text/javascript,${encodeURIComponent(code)}`)) });
const virtual = (files: Record<string, string>, options: Options = {}) =>
  bundle({ files, entry: Object.keys(files)[0], ...options }).code;

function tempProject(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-inputs-')));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const pkg = (exports: unknown, spec = 'pkg/internal') => virtual({
  'src/entry.mjs': `import value from ${JSON.stringify(spec)};\nexport { value };`,
  'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', exports }),
  'node_modules/pkg/lib/internal.js': 'export default "INTERNAL";',
  'node_modules/pkg/lib/internal.mjs': 'export default "INTERNAL-MJS";',
  'node_modules/pkg/lib/f/internal.js': 'export default "FEATURE";',
  'secret.json': '"SECRET"',
});

test('package exports: the most specific key decides, and `null` hides the path', async () => {
  const hidden: Record<string, unknown> = {
    'exact null before a pattern': { './internal': null, './*': './lib/*.js' },
    'exact null behind a pattern': { './*': './lib/*.js', './internal': null },
    'longer pattern is null': { './*': './lib/*.js', './int*': null },
    'longer key with the same prefix is null': { './*': './lib/*.js', './*nal': null },
    'the matching condition is null': { './*': { import: null, default: './lib/*.js' } },
    'nested condition is null': { './internal': { node: { import: null }, default: './lib/internal.js' } },
    'only null in a list': { './internal': [null] },
  };
  for (const [name, exports] of Object.entries(hidden)) {
    assert.throws(() => pkg(exports), /Could not resolve 'pkg\/internal'.*package\.json/, name);
  }
  assert.deepEqual(await load(pkg({ './*': './lib/*.js' })), { value: 'INTERNAL' });
  assert.deepEqual(await load(pkg({ './int*': './lib/f/int*.js', './*': './lib/*.js' })), { value: 'FEATURE' });
  assert.deepEqual(await load(pkg({ './*': null, './internal': './lib/internal.js' })), { value: 'INTERNAL' });
  assert.deepEqual(await load(pkg({ './internal': [null, './lib/internal.js'] })), { value: 'INTERNAL' });
  assert.deepEqual(await load(pkg({ './internal': { require: null, default: './lib/internal.js' } })), { value: 'INTERNAL' });
});

test('package exports and imports never lead out of the package', async () => {
  const outside: Array<[unknown, string?]> = [
    [{ './internal': '../../secret.json' }],
    [{ './internal': './../../secret.json' }],
    [{ './internal': './lib/../../../secret.json' }],
    [{ './internal': '/secret.json' }],
    [{ './internal': { default: './../../secret.json' } }],
    [{ './*': '../../*' }, 'pkg/secret.json'],
    [{ './*': './*' }, 'pkg/../../secret.json'],
    [{ './a/*': './lib/*' }, 'pkg/a/../../../secret.json'],
    [{ './a/*': './lib/*' }, 'pkg/a/x/../../../../secret.json'],
  ];
  for (const [exports, spec] of outside) {
    assert.throws(() => pkg(exports, spec), /Could not resolve/, JSON.stringify([exports, spec]));
  }
  // An invalid entry of a list is passed over, like in Node.js.
  assert.deepEqual(await load(pkg({ './internal': ['../../secret.json', './lib/internal.js'] })), { value: 'INTERNAL' });
  // Two dots inside a name are no path segment.
  assert.deepEqual(await load(virtual({
    'e.mjs': 'export { default as v } from "pkg/a..b";',
    'node_modules/pkg/package.json': '{"exports":{"./*":"./lib/..*.js"}}',
    'node_modules/pkg/lib/..a..b.js': 'export default 1;',
  })), { v: 1 });
  const viaImports = (target: string) => virtual({
    'app/e.mjs': 'export { default as v } from "#x";',
    'app/package.json': JSON.stringify({ imports: { '#x': target } }),
    'app/ok.mjs': 'export default "OK";',
    'app/node_modules/dep/index.js': 'export default "DEP";',
    'secret.json': '"SECRET"',
  });
  assert.throws(() => viaImports('../secret.json'), /Could not resolve '#x'/);
  assert.throws(() => viaImports('./../secret.json'), /Could not resolve '#x'/);
  assert.deepEqual(await load(viaImports('./ok.mjs')), { v: 'OK' });
  assert.deepEqual(await load(viaImports('dep')), { v: 'DEP' });
});

test('only the top-level `sideEffects` of package.json counts', () => {
  const kept = (manifest: string) => virtual({
    'e.mjs': 'import "pkg";\nexport const a = 1;',
    'node_modules/pkg/package.json': manifest,
    'node_modules/pkg/index.js': 'globalThis.marker = 1;\nexport {};',
  }).includes('marker');
  assert.equal(kept('{"main":"index.js","nx":{"sideEffects":false}}'), true);
  assert.equal(kept('{"main":"index.js","keywords":["sideEffects",false]}'), true);
  assert.equal(kept('{"main":"index.js","description":"\\"sideEffects\\": false"}'), true);
  assert.equal(kept('{"main":"index.js","sideEffects":["*.css"]}'), true);
  assert.equal(kept('{"main":"index.js","sideEffects":false}'), false);
  assert.equal(kept('{"nx":{"sideEffects":true},"sideEffects" :\n false ,"main":"index.js"}'), false);
});

test('a name behind `*` in a class field is a reference', async () => {
  for (const minify of [false, true]) {
    const code = virtual({
      'e.mjs': `import { W } from "./w.mjs";
const H = 3;
const get = 5;
class K {
  area = W * H;
  twice = 2 * W;
  broken = H
    * W
  list = [
    H,
    W
  ];
  text = \`\${
    H
  }\`
  same = H ===
    W
  got = 2 * get;
  *gen() { yield H * W }
  static *sgen() { yield W }
  async *agen() {}
  all = [...this.gen(), ...K.sgen()];
}
export const result = { ...new K() };`,
      'w.mjs': 'const H = 100;\nexport const W = 2;\nexport const unused = H;',
    }, { minify });
    assert.deepEqual((await load(code)).result,
      { area: 6, twice: 4, broken: 6, list: [3, 2], text: '3', same: false, got: 10, all: [6, 2] }, code);
  }
});

test('an imported namespace that is exported again stays the namespace of its module', async () => {
  const b = { 'b.mjs': 'export const y = 1;' };
  const m = { 'm.mjs': 'export * as p from "./b.mjs";\nexport const other = 5;', ...b };
  const graphs: Array<Record<string, string>> = [
    { 'e.mjs': 'import { p } from "./m.mjs";\nexport { p };', ...m },
    { 'e.mjs': 'import { p as q } from "./m.mjs";\nexport { q as p };', ...m },
    { 'e.mjs': 'export { p } from "./x.mjs";', 'x.mjs': 'import { p } from "./m.mjs";\nexport { p };', ...m },
    { 'e.mjs': 'import { p } from "./x.mjs";\nexport { p };', 'x.mjs': 'import { p } from "./m.mjs";\nexport { p };', ...m },
    { 'e.mjs': 'import { p } from "./m.mjs";\nexport { p };', 'm.mjs': 'import * as p from "./b.mjs";\nexport { p };\nexport const other = 5;', ...b },
    { 'e.mjs': 'export * from "./x.mjs";', 'x.mjs': 'import { p } from "./m.mjs";\nexport { p };', ...m },
  ];
  for (const files of graphs) {
    for (const treeshake of [true, false]) {
      const { p, ...rest } = await load(virtual(files, { treeshake }));
      assert.deepEqual([{ ...p }, rest], [{ y: 1 }, {}], JSON.stringify(files));
    }
  }
});

test('an iife with a static import of an external module fails with its position', () => {
  const external = ['ext'];
  for (const [source, position] of [
    ['import x, { k } from "ext";\nconsole.log(x, k);', '1:1'],
    ['const a = 1;\n  import "ext";\nconsole.log(a);', '2:3'],
    ['export { k } from "ext";', '1:1'],
    ['export * from "ext";', '1:1'],
    ['import fs from "node:fs";\nconsole.log(fs);', '1:1'],
  ]) {
    assert.throws(() => virtual({ 'e.mjs': source }, { format: 'iife', external }),
      new RegExp(`^Error: e\\.mjs:${position}: Import of external module '(ext|node:fs)' .*'iife'`), source);
    for (const format of ['esm', 'cjs'] as const) virtual({ 'e.mjs': source }, { format, external });
  }
  // What does not reach the output, or needs no import statement, builds.
  assert.match(virtual({ 'e.ts': 'import type { T } from "ext";\nexport const v: T = 1;\nconsole.log(v);' }, { format: 'iife', external }), /console\.log/);
  assert.match(virtual({ 'e.mjs': 'import("ext").then(console.log);' }, { format: 'iife', external }), /import\(/);
});

test('a bundle never overwrites one of its inputs', () => {
  const dir = tempProject({
    'src/index.js': 'import { a } from "./lib/index.js";\nimport "./unused.js";\nconsole.log(a);\n',
    'src/lib/index.js': 'export const a = 1;\n',
    'src/unused.js': 'export const u = 1;\n',
    'src/entry.mjs': 'import "./index.js";\n',
    'src/app.ts': 'import "./app.css";\nexport const app: number = 1;\n',
    'src/app.css': '@import "./base.css";\na { color: red }\n',
    'src/base.css': 'b { color: blue }\n',
  });
  try {
    const read = () => Object.fromEntries((fs.readdirSync(path.join(dir, 'src'), { recursive: true }) as string[]).sort()
      .filter(name => fs.statSync(path.join(dir, 'src', name)).isFile())
      .map(name => [name, fs.readFileSync(path.join(dir, 'src', name), 'utf8')]));
    const before = read();
    const refuse = (options: Options) => {
      assert.throws(() => bundle({ cwd: dir, write: true, ...options }), /Refusing to overwrite input file/, JSON.stringify(options));
      assert.deepEqual(read(), before);
    };
    const out = (name: string) => path.join(dir, name);
    refuse({ entry: 'src/index.js', outDir: out('src') });
    refuse({ entry: 'src/index.js', outDir: out('src'), minify: true, sourceMap: true });
    refuse({ entry: 'src/index.js', outDir: out('src'), format: 'cjs' });
    refuse({ entry: 'src/index.js', outDir: out('src/lib') }); // a dependency of the same name, not the entry
    refuse({ entries: ['src/entry.mjs', 'src/index.js'], outDir: out('src') });
    refuse({ entry: 'src/app.ts', outDir: out('src') }); // app.css
    fs.symlinkSync(out('src'), out('link'), 'junction');
    refuse({ entry: 'src/index.js', outDir: out('link') });

    // An output of an earlier build is replaced.
    for (let i = 0; i < 2; i++) bundle({ cwd: dir, entry: 'src/index.js', outDir: out('dist'), write: true });
    assert.match(fs.readFileSync(out('dist/index.js'), 'utf8'), /console\.log/);
    assert.deepEqual(read(), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
