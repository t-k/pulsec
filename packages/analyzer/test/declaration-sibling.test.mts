import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDependencyGraph, createResolver } from '../dist/index.mjs';

// Packages written in JavaScript (nanostores, wouter) keep a handwritten `b.d.ts` beside `b.js`. `./b.js` is then the
// JavaScript file: the declaration holds no imports of the module, so its graph would lose edges, cycles and uses.

const bin = fileURLToPath(new URL('../dist/bin/pulsec-analyze.mjs', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyze-sibling-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let projects = 0;
function project(files: Record<string, string>): string {
  const dir = path.join(root, String(projects++));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

function cli(dir: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, '--json', ...args], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(stdout, '', stderr);
  return { status, report: JSON.parse(stdout) };
}

const short = (dir: string, file: string) => path.relative(dir, path.resolve(dir, file)).replaceAll('\\', '/');

const extensions = [
  // implementation, declaration
  ['.js', '.d.ts'], ['.jsx', '.d.ts'], ['.mjs', '.d.mts'], ['.cjs', '.d.cts'],
];

for (const [implementation, declaration] of extensions) {
  const specifier = `./b${implementation}`;
  const names = (...suffixes: string[]) => Object.fromEntries(suffixes.map(suffix => [`b${suffix}`, 'export const b = 1;\n']));

  test(`${specifier} is the implementation when ${declaration} stands beside it`, () => {
    const cases: [Record<string, string>, string][] = [
      [names(implementation, declaration), `b${implementation}`],
      [names(declaration), `b${declaration}`],
      [names(implementation), `b${implementation}`],
      [names(implementation, declaration, implementation.replace('j', 't')), `b${implementation.replace('j', 't')}`],
    ];
    for (const [files, expected] of cases) {
      const dir = project(files);
      const onDisk = createResolver().resolve(path.join(dir, 'a.js'), specifier);
      assert.equal(short(dir, onDisk.path!), expected);
      assert.equal(createResolver({ fileMap: files }).resolve('a.js', specifier).path, expected);
    }
  });

  test(`${specifier} in a declaration file is the declaration`, () => {
    const files = names(implementation, declaration);
    const from = `a${declaration}`;
    assert.equal(createResolver({ fileMap: files }).resolve(from, specifier).path, `b${declaration}`);
    // The same specifier in the implementation is answered on its own, whichever was asked first.
    const resolver = createResolver({ fileMap: files });
    assert.equal(resolver.resolve(from, specifier).path, `b${declaration}`);
    assert.equal(resolver.resolve('a.js', specifier).path, `b${implementation}`);
    assert.equal(createResolver({ fileMap: files, runtimeOnly: true }).resolve(from, specifier).path, `b${implementation}`);
  });
}

test('an alias of tsconfig answers a declaration file as a relative path does', () => {
  for (const [implementation, declaration] of extensions) {
    const files = {
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./lib/*'], exact: [`./lib/b${implementation}`] } } }),
      [`lib/b${implementation}`]: 'export const b = 1;\n', [`lib/b${declaration}`]: 'export declare const b: number;\n',
    };
    const dir = project(files);
    for (const specifier of [`@/b${implementation}`, 'exact', `lib/b${implementation}`]) {
      const resolver = createResolver({ tsconfig: path.join(dir, 'tsconfig.json') });
      const from = (name: string, options = resolver) => short(dir, options.resolve(path.join(dir, name), specifier).path!);
      assert.equal(from(`a${declaration}`), `lib/b${declaration}`, specifier);
      assert.equal(from('a.js'), `lib/b${implementation}`, specifier);
      assert.equal(from('a.ts'), `lib/b${implementation}`, specifier);
      assert.equal(from(`a${declaration}`, createResolver({ tsconfig: path.join(dir, 'tsconfig.json'), runtimeOnly: true })), `lib/b${implementation}`, specifier);
    }
  }
});

const chain = {
  'index.js': "export { a } from './a.js';\n",
  'index.d.ts': "export { a } from './a.js';\n",
  'a.js': "import { b } from './b.js';\nexport const a = () => b;\nexport const spare = 1;\n",
  'a.d.ts': 'export declare const a: () => number;\nexport declare const spare: number;\nexport interface Options { x: number }\n',
  'b.js': 'export const b = 2;\n',
  'b.d.ts': 'export declare const b: number;\n',
};

test('the graph follows the JavaScript files, on disk and from memory', () => {
  const dir = project(chain);
  const onDisk = buildDependencyGraph({ entry: path.join(dir, 'index.js') });
  assert.deepEqual([...onDisk.nodes.keys()].map(file => short(dir, file)).sort(), ['a.js', 'b.js', 'index.js']);
  const inMemory = buildDependencyGraph({ entry: 'index.js', files: chain });
  assert.deepEqual([...inMemory.nodes.keys()].sort(), ['a.js', 'b.js', 'index.js']);
  const { report } = cli(dir, path.join(dir, 'index.js'));
  assert.deepEqual(Object.keys(report.nodes).map(file => short(dir, file)).sort(), ['a.js', 'b.js', 'index.js']);
});

test('--cycles finds a cycle that the declarations do not show', () => {
  const dir = project({ ...chain, 'b.js': "import { a } from './a.js';\nexport const b = () => a;\n" });
  const { status, report } = cli(dir, '--cycles', path.join(dir, 'index.js'));
  assert.equal(status, 1);
  assert.equal(report.analyzedModules, 3);
  assert.equal(report.cycles.length, 1);
  assert.deepEqual([...new Set<string>(report.cycles[0].map((file: string) => short(dir, file)))].sort(), ['a.js', 'b.js']);
});

test('--cycles reports none for the acyclic files', () => {
  const dir = project(chain);
  const { status, report } = cli(dir, '--cycles', path.join(dir, 'index.js'));
  assert.equal(status, 0);
  assert.deepEqual(report.cycles, []);
});

test('--unused reports the export of the JavaScript file, and no declaration', () => {
  const dir = project(chain);
  const { report } = cli(dir, '--unused', path.join(dir, 'index.js'));
  assert.deepEqual(report.unused.map((each: { file: string; name: string }) => [short(dir, each.file), each.name]), [['a.js', 'spare']]);
});

test('--affected reaches the entry from a changed JavaScript file', () => {
  const dir = project(chain);
  const { report } = cli(dir, '--affected', path.join(dir, 'b.js'), path.join(dir, 'index.js'));
  assert.deepEqual(report.affected.map((file: string) => short(dir, file)).sort(), ['a.js', 'b.js', 'index.js']);
});

test('a declaration that appears beside an analyzed file does not take its place', () => {
  const { 'b.d.ts': appears, ...files } = chain;
  const graph = buildDependencyGraph({ entry: 'index.js', files });
  graph.update('b.d.ts', { files: { 'b.d.ts': appears } });
  assert.deepEqual(graph.getDependencies('a.js'), ['b.js']);
});
