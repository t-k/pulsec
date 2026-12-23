import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundle } from '../dist/index.mjs';

// Found by bundling nanostores and marked: `o[k] = 1` with an imported `k`, and absolute paths in source maps.

const bin = fileURLToPath(new URL('../dist/bin/pulsec-bundle.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundle-dx-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

fs.writeFileSync(path.join(root, 'dep.mjs'), 'export const k = "key"; export const ns = 1;\n');

let count = 0;
function write(source: string): string {
  const file = path.join(root, `case-${count++}.mjs`);
  fs.writeFileSync(file, source);
  return file;
}

async function result(file: string): Promise<unknown> {
  return (await import(pathToFileURL(file).href)).default;
}

const prelude = 'import { k } from "./dep.mjs";\n';
const setup = 'const o = {}, p = { q: o, r: [o] }, f = () => o, g = () => p, id = (x) => x; let y;\n';
const show = '\nexport default JSON.stringify([o, y]);\n';

// Each statement only reads `k`, so the bundle holds no write trap and gives what the modules give.
const reads: Record<string, string> = {
  assign: 'o[k] = 1;',
  compound: 'o[k] = 1; o[k] += 1; o[k] **= 2; o[k] ??= 3; o[k]++;',
  'member object': 'p.q[k] = 1;',
  'element object': 'p.r[0][k] = 1;',
  'call object': 'f()[k] = 1; g().r[0][k] = 2;',
  'parenthesized object': '(o)[k] = 1;\n(0, o)[k] = 2;',
  'parenthesized object after a statement': 'y = 1\n;(o)[k] = 2;',
  'parenthesized key': 'o[(k)] = 1;',
  spaces: 'o [ k ] = 1;',
  'key at the end of an expression': 'o["on" + k] = 1; o[\'on\' + k] = 1; o[0 || k] = 2; o[y ? "a" : k] = 3; o[0, k] = 4;',
  'array in the key': 'o[[k]] = 1;',
  'array pattern': '[o[k]] = [1];',
  'array pattern with more elements': '[y, o[k]] = [1, 2];',
  'object pattern': '({ a: o[k] } = { a: 1 });',
  'nested pattern': '[{ a: [o[k]] }, y] = [{ a: [1] }, 2];',
  'for-of target': 'for (o[k] of [1, 2]);',
  'for-in target': 'for (o[k] in { a: 1 });',
  'in operand': 'y = [o[k] in o, o[k]];',
  'this': '(function () { this[k] = 1; }).call(o);',
  'property named like a keyword': 'const r = { if: () => o, return: o, of: o }; r.if(0)[k] = 1; r.return[k] = 2; r.of[k] += 3;',
  'private name': 'class C { #o = o; #if() { return o; } m() { this.#o[k] = 1; this.#if()[k] += 1; } } new C().m();',
  'after keywords': 'const h = () => { return o[k] = 1; }; h(); if (y === undefined) o[k] += 1; else o[k] = 5; y = typeof (o[k] = 7);',
  'arrow body': 'const s = (v) => o[k] = v; s(4);',
};

for (const [name, statement] of Object.entries(reads)) {
  test(`an imported key is read, not assigned: ${name}`, async () => {
    const file = write(prelude + setup + statement + show);
    const expected = await result(file);
    for (const minify of [false, true]) {
      const code = bundle({ entry: file, minify }).code;
      assert.doesNotMatch(code, /__esmW|TypeError/, code);
      assert.equal(await result(write(code)), expected, code);
    }
  });
}

// Each statement assigns to `k`, which throws a TypeError in a module. Without the trap the bundle would set the
// binding of the exporting module, or not even parse.
const writes: Record<string, string> = {
  'array pattern': '[k] = [1];',
  'array pattern after an element': '[o.a, k] = [1, 2];',
  'nested array pattern': '[[k]] = [[1]];',
  'pattern in a key': 'o[[k] = [1]] = 2;',
  'assignment in a key': 'o[k = 1] = 2;',
  'object pattern': '({ k } = { k: 1 });',
  'object pattern in a key': 'o[{ a: k } = { a: 1 }] = 2;',
  'after a line break and a declaration': 'let z\n[k] = [1];',
  'after a line break and a comment': 'let z // o\n[k] = [1];',
  'after a comment': 'let z; /* o */ [k] = [1];',
  'after if': 'if (o) [k] = [1];',
  'after if on its own line': 'if\n(o) [k] = [1];',
  'after if and a comment': 'if // o\n(o) [k] = [1];',
  'after if and a block comment': 'if /* o */ (o) [k] = [1];',
  'after if and a form feed': 'if\f(o) [k] = [1];',
  'after if and a vertical tab': 'if\v(o)\v[k] = [1];',
  'after while and mixed blanks': 'while \f\n\v(o)\f[k] = [1];',
  'after while': 'while (o) [k] = [1];',
  'after for': 'for (;;) [k] = [1];',
  'after for-of': 'for (const v of [1]) [k] = [v];',
  'after for await': 'await (async () => { for await (const v of [1]) [k] = [v]; })();',
  'after do-while': 'do ; while (y) [k] = [1];',
  'after else': 'if (y) ; else [k] = [1];',
  'after do': 'do [k] = [1]; while (y);',
  'after return': '(() => { return [k] = [1]; })();',
  'after of': 'for (const v of [k] = [[1]]);',
  'after void': 'void ([k] = [1]);',
  'after an arrow': '(() => [k] = [1])();',
  'after a block': '{ }\n[k] = [1];',
  'after a block on one line': '{ } [k] = [1];',
  'after a label': 'l: [k] = [1];',
  'after a case': 'switch (0) { case 0: [k] = [1]; }',
  'for-of target': 'for ([k] of [[1]]);',
  'spread before a pattern': '[...[k]] = [1];',
  'string with a bracket before it': '[y = "o[" , k] = [undefined, 2];',
  'string with a quote before it': '[y = "it\'s o[" , k] = [undefined, 2];',
};

for (const [name, statement] of Object.entries(writes)) {
  test(`an assignment to an imported name keeps its trap: ${name}`, async () => {
    const file = write(`${prelude}const o = { a: 0 }; let y, caught = "none";\ntry {\n${statement}\n} catch (e) { caught = e.constructor.name; }\nexport default caught;\n`);
    assert.equal(await result(file), 'TypeError', 'the module itself throws');
    // A CommonJS bundle has no top-level await.
    for (const format of statement.includes('await') ? ['esm'] as const : ['esm', 'cjs'] as const) {
      const code = bundle({ entry: file, format }).code;
      assert.match(code, /__esmW/, code);
      if (format === 'esm') assert.equal(await result(write(code)), 'TypeError', code);
    }
  });
}

test('export default of an assignment pattern keeps the trap', async () => {
  const code = bundle({ entry: write(prelude + 'export default [k] = [1];\n') }).code;
  assert.match(code, /__esmW/, code);
  await assert.rejects(result(write(code)), TypeError);
});

test('the member of a namespace import is a key as well', async () => {
  const file = write('import * as dep from "./dep.mjs";\nconst o = {}; let y;\no[dep.k] = 1; [o[dep.ns]] = [2];' + show);
  const { code } = bundle({ entry: file });
  assert.doesNotMatch(code, /__esmW|Object\.freeze|__esm/, code);
  assert.equal(await result(write(code)), await result(file));
});

function project(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/entry.ts'), 'import { a } from "./lib/a.ts";\nexport const b: number = a;\nexport const lazy = () => import("./lazy.ts");\n');
  fs.writeFileSync(path.join(dir, 'src/lib/a.ts'), 'export const a: number = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/lazy.ts'), 'import { a } from "./lib/a.ts";\nexport const c: number = a;\n');
  return dir;
}

function assertSourcesFrom(mapDir: string, map: string, names: string[]): void {
  const { sources, sourcesContent } = JSON.parse(map) as { sources: string[]; sourcesContent: string[] };
  assert.deepEqual(sources, names);
  sources.forEach((source, i) => {
    assert.equal(fs.readFileSync(path.join(fs.realpathSync(mapDir), source), 'utf8'), sourcesContent[i], source);
  });
}

test('--sourcemap with --outdir names the sources relative to the map', () => {
  const dir = project('sm-cli');
  for (const [entry, outdir, up] of [['src/entry.ts', 'out', '..'], [path.join(dir, 'src/entry.ts'), 'out/deep/er', '../../..'], ['./src/entry.ts', path.join(dir, 'abs'), '..']]) {
    for (const flags of [[], ['--minify']]) {
      const run = spawnSync(process.execPath, [bin, entry, '--outdir', outdir, '--sourcemap', ...flags], { cwd: dir, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const mapDir = path.resolve(dir, outdir);
      const map = fs.readFileSync(path.join(mapDir, 'entry.js.map'), 'utf8');
      const names = ['lib/a.ts', 'lazy.ts', 'entry.ts'].map((name) => `${up}/src/${name}`);
      assert.deepEqual([...JSON.parse(map).sources].sort(), names.sort());
      assertSourcesFrom(mapDir, map, JSON.parse(map).sources);
    }
  }
});

test('every chunk of a split or repeated bundle has relative sources', () => {
  const dir = project('sm-split');
  for (const splitting of [true, false]) {
    const outDir = path.join(dir, splitting ? 'split' : 'each');
    const { chunks } = bundle({ entries: ['src/entry.ts', 'src/lazy.ts'], cwd: dir, splitting, sourceMap: true, outDir, write: true });
    let maps = 0;
    for (const chunk of chunks) {
      if (!chunk.map) continue;
      maps++;
      assert.equal(fs.readFileSync(path.join(outDir, `${chunk.fileName}.map`), 'utf8'), chunk.map);
      const { sources } = JSON.parse(chunk.map) as { sources: string[] };
      assert.ok(sources.length > 0);
      for (const source of sources) assert.match(source, /^\.\.\/src\/(?:lib\/a|entry|lazy)\.ts$/);
      assertSourcesFrom(outDir, chunk.map, sources);
    }
    assert.ok(maps >= 2, String(maps));
  }
});

test('without an output directory the sources are relative to the working directory', () => {
  const dir = project('sm-cwd');
  const { map } = bundle({ entry: 'src/lazy.ts', cwd: dir, sourceMap: true });
  assertSourcesFrom(dir, map!, ['src/lib/a.ts', 'src/lazy.ts']);
});

test('a path through a symbolic link still leads from the map to the source', { skip: process.platform === 'win32' }, () => {
  const dir = project('sm-link');
  fs.mkdirSync(path.join(dir, 'real/inner'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'real/inner'), path.join(dir, 'linked'));
  const outDir = path.join(dir, 'linked/out');
  const { map } = bundle({ entry: path.join(dir, 'src/lazy.ts'), sourceMap: true, outDir, write: true });
  assertSourcesFrom(outDir, map!, ['../../../src/lib/a.ts', '../../../src/lazy.ts']);
});

test('names of sources that look like JSON, and virtual files, survive', { skip: process.platform === 'win32' }, () => {
  const dir = project('sm-names');
  const odd = 'odd "],"sourcesContent":[ 値.ts';
  fs.writeFileSync(path.join(dir, odd), 'export const odd: number = 1;\n');
  const { map } = bundle({ entry: odd, cwd: dir, sourceMap: true, outDir: path.join(dir, 'out') });
  assertSourcesFrom(dir + '/src', map!, [`../${odd}`]);

  const files = { '/virtual/entry.ts': 'export const v: number = 1;\n' };
  const virtual = bundle({ entry: '/virtual/entry.ts', files, sourceMap: true, outDir: path.join(dir, 'out') });
  assert.deepEqual(JSON.parse(virtual.map!).sources, ['/virtual/entry.ts']);
});

test('--version and -V print the name and the version', () => {
  const pkg = createRequire(import.meta.url)('../package.json');
  for (const args of [['--version'], ['-V'], ['missing.ts', '--version']]) {
    const run = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, `${pkg.name} ${pkg.version}\n`, '']);
  }
  assert.match(spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' }).stdout, /-V, --version/);
});
