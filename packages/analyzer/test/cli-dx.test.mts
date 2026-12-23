import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../dist/bin/pulsec-analyze.mjs', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyze-dx-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(dir: string, files: Record<string, string>): void {
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
}

function cli(dir: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args], { cwd: path.join(root, dir), encoding: 'utf8' });
  assert.doesNotMatch(stderr, /\n\s+at\s+/, 'an error is shown without a stack trace');
  return { status, stdout, stderr: stderr.replaceAll('\\', '/') };
}

write('cyclic', {
  'entry.ts': 'import { a } from "./a.js"; export const main = a;\n',
  'a.ts': 'import { b } from "./b.js"; export const a = () => b; export const spare = 1;\n',
  'b.ts': 'import { a } from "./a.js"; export const b = () => a;\n',
});
write('clean', {
  'entry.ts': 'import { a } from "./a.js"; export const main = a;\n',
  'a.ts': 'export const a = 1; export const spare = 1;\n',
  'other.ts': 'export const other = 1;\n',
});

test('--version and -V print the name and the version', () => {
  const pkg = createRequire(import.meta.url)('../package.json');
  for (const args of [['--version'], ['-V'], ['missing.ts', '--version']]) {
    assert.deepEqual(cli('clean', ...args), { status: 0, stdout: `${pkg.name} ${pkg.version}\n`, stderr: '' });
  }
  assert.match(cli('clean', '--help').stdout, /-V, --version/);
});

test('--cycles and --unused print both sections, and a cycle sets the exit code', () => {
  for (const flags of [['--unused', '--cycles'], ['--cycles', '--unused']]) {
    const found = cli('cyclic', ...flags, 'entry.ts');
    assert.equal(found.status, 1);
    assert.match(found.stderr, /Found 1 circular dependency group\(s\) \(analyzed 3 modules\)/);
    assert.match(found.stdout, /Found 1 unused export\(s\)[^]*a\.ts: unused value export 'spare'/);

    const none = cli('clean', ...flags, 'entry.ts');
    assert.equal(none.status, 0);
    assert.match(none.stdout, /No circular dependencies found[^]*unused value export 'spare'/);
  }
});

test('combined modes give one JSON document, and a single mode keeps its shape', () => {
  const json = (...args: string[]) => JSON.parse(cli('cyclic', '--json', ...args, 'entry.ts').stdout);
  const all = json('--cycles', '--unused', '--affected', 'b.ts');
  assert.deepEqual(Object.keys(all), ['analyzedModules', 'cycles', 'unused', 'affected']);
  assert.equal(all.cycles.length, 1);
  assert.deepEqual(all.unused.map((each: { name: string }) => each.name), ['spare']);
  assert.equal(all.affected.length, 3);
  assert.deepEqual(Object.keys(json('--cycles')), ['analyzedModules', 'cycles']);
  assert.deepEqual(Object.keys(json('--unused')), ['analyzedModules', 'unused']);
  assert.deepEqual(Object.keys(json('--affected', 'b.ts')), ['affected']);
  assert.equal(cli('cyclic', '--json', '--cycles', '--unused', 'entry.ts').status, 1);
});

test('--affected is not dropped beside another mode', () => {
  const { status, stdout } = cli('clean', '--cycles', '--affected', 'a.ts', 'entry.ts');
  assert.equal(status, 0);
  assert.match(stdout, /No circular dependencies[^]*Found 2 affected module\(s\):\na\.ts\nentry\.ts\n/);
  assert.equal(cli('clean', '--affected', 'a.ts', 'entry.ts').stdout, 'a.ts\nentry.ts\n');
});

test('an --affected file outside the module graph is named in a warning of one line', () => {
  const warning = (file: string) => `Warning: --affected target is not in the analyzed module graph: ${file}\n`;
  assert.deepEqual(cli('clean', '--affected', 'other.ts', 'entry.ts'), { status: 0, stdout: '', stderr: warning('other.ts') });
  assert.deepEqual(cli('clean', '--affected', 'other.ts', '--affected', 'a.ts', 'entry.ts'), { status: 0, stdout: 'a.ts\nentry.ts\n', stderr: warning('other.ts') });
  const json = cli('clean', '--json', '--affected', 'other.ts', 'entry.ts');
  assert.deepEqual(JSON.parse(json.stdout), { affected: [] });
  assert.equal(json.stderr, warning('other.ts'));
  assert.equal(cli('clean', '--affected', 'other.ts', '.').stderr, '');
});

test('a directory stands for the source files below it', () => {
  const names = ['a.ts', 'b.tsx', 'c.mts', 'd.cts', 'e.js', 'f.jsx', 'g.mjs', 'h.cjs', 'deep/er/i.ts', 'dist/j.js'];
  write('tree', Object.fromEntries(names.map((name) => [`src/${name}`, `${/\.c[jt]s$/.test(name) ? 'module.exports = 1' : 'export const x = 1'};\n`])));
  write('tree', {
    'src/k.d.ts': 'export declare const x: 1;\n',
    'src/l.d.mts': 'export declare const x: 1;\n',
    'src/data.json': '{}\n',
    'src/README.md': '# text\n',
    'src/node_modules/dep/index.js': 'export const x = 1;\n',
    'src/deep/node_modules/dep/index.js': 'export const x = 1;\n',
    'src/.git/hook.js': 'export const x = 1;\n',
    'extra.ts': 'export const x = 1;\n',
  });
  const files = (...args: string[]) => {
    const { status, stdout, stderr } = cli('tree', '--json', ...args);
    assert.equal(status, 0, stderr);
    return Object.keys(JSON.parse(stdout).nodes).map((file) => path.posix.relative(root.replaceAll('\\', '/') + '/tree', file)).sort();
  };
  const expected = names.map((name) => `src/${name}`).sort();
  assert.deepEqual(files('src'), expected);
  assert.deepEqual(files(path.join(root, 'tree/src')), expected);
  assert.deepEqual(files('src', 'src/a.ts', 'src/deep', 'extra.ts'), ['extra.ts', ...expected]);
});

test('a directory without source files, or one that is missing, exits 2', () => {
  write('empty', { 'src/README.md': '# text\n' });
  const empty = cli('empty', 'src');
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [2, '', 'No source files found in directory: src\n']);
  const missing = cli('empty', 'nope');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /not found or unreadable: nope/);
});

test('--unused on a directory reports what no file uses, and treats files that nothing imports as entries', () => {
  const unused = (...args: string[]) => JSON.parse(cli('clean', '--json', '--unused', ...args).stdout).unused.map((each: { name: string }) => each.name);
  assert.deepEqual(unused('.'), ['spare']);
  assert.deepEqual(unused('.', 'a.ts'), []);
  assert.equal(cli('cyclic', '--cycles', '--unused', '.').status, 1);
});
