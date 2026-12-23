import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../dist/bin/pulsec-minify.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-minify-cli-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const source = 'function add(first, second) { return first + second; }\nconsole.log(add(1, 2));\n';
const file = path.join(dir, 'in.js');
fs.writeFileSync(file, source);

function cli(args: string[], input = '') {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', input });
  assert.doesNotMatch(stderr, /\n\s+at\s+/, 'an error is shown without a stack trace');
  return { status, stdout, stderr };
}

test('--help and -h print the usage and exit 0, also beside other arguments', () => {
  for (const args of [['--help'], ['-h'], [file, '--help'], ['--module', '-h']]) {
    const { status, stdout, stderr } = cli(args);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^Usage: pulsec-minify \[options\] \[file\|-\]/);
    for (const option of ['--out', '--module', '--no-mangle', '--no-syntax', '--keep-legal', '--define', '--help']) assert.ok(stdout.includes(option), option);
    assert.equal(stderr, '');
  }
});

test('an unknown option exits 2, names the option and writes no code', () => {
  for (const option of ['--bogus', '--no-mangel', '--minify=1', '-x']) {
    for (const args of [[option, file], [file, option]]) {
      const { status, stdout, stderr } = cli(args);
      assert.equal(status, 2, args.join(' '));
      assert.ok(stderr.startsWith('pulsec-minify: ') && stderr.includes(option.replace(/=.*/, '')), stderr);
      assert.equal(stdout, '');
    }
  }
});

test('a malformed call exits 2', () => {
  for (const args of [[file, file], ['--define', 'NAME', file], ['--define==1', file], ['--define:NAME', file], ['--out'], ['--module=yes', file]]) {
    const { status, stdout, stderr } = cli(args);
    assert.equal(status, 2, args.join(' '));
    assert.match(stderr, /^pulsec-minify: /);
    assert.equal(stdout, '');
  }
});

test('an input that cannot be read exits 1 with a message', () => {
  const missing = cli(['nope.js']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^pulsec-minify: ENOENT.*nope\.js/);
  const folder = cli(['.']);
  assert.equal(folder.status, 1);
  assert.match(folder.stderr, /^pulsec-minify: EISDIR/);
});

test('input comes from a file, from stdin and from a name behind --', () => {
  const expected = cli([file]).stdout;
  assert.ok(expected.length > 0 && expected.length < source.length);
  assert.equal(cli([], source).stdout, expected);
  assert.equal(cli(['-'], source).stdout, expected);
  fs.writeFileSync(path.join(dir, '--help'), source);
  assert.equal(cli(['--', '--help']).stdout, expected);
});

test('the options change the output, and -o and --out write it to a file', () => {
  assert.match(cli(['--no-mangle', file]).stdout, /first\+second/);
  assert.doesNotMatch(cli([file]).stdout, /first/);
  assert.match(cli(['--no-syntax'], 'x = true;').stdout, /true/);
  assert.match(cli([], 'x = true;').stdout, /!0/);
  assert.match(cli(['--keep-legal'], '/*! legal */ a();').stdout, /legal/);
  assert.doesNotMatch(cli([], '/*! legal */ a();').stdout, /legal/);
  for (const args of [['-o', 'out/a.js'], ['--out', 'out/b.js'], ['--out=out/c.js']]) {
    const { status, stdout } = cli([...args, file]);
    assert.equal(status, 0);
    assert.equal(stdout, '');
    assert.equal(fs.readFileSync(path.join(dir, args.at(-1)!.replace('--out=', '')), 'utf8'), cli([file]).stdout);
  }
});

test('--define is read in each spelling, and a decided condition leaves one branch', () => {
  const input = 'if (process.env.NODE_ENV === "production") { prod() } else { dev() }';
  for (const args of [['--define:process.env.NODE_ENV="production"'], ['--define', 'process.env.NODE_ENV="production"'], ['--define=process.env.NODE_ENV="production"']]) {
    const { status, stdout, stderr } = cli(args, input);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /prod\(\)/);
    assert.doesNotMatch(stdout, /dev|production/);
  }
});

test('--version and -V print the name and the version without reading an input', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const args of [['--version'], ['-V'], ['nope.js', '--version']]) {
    assert.deepEqual(cli(args), { status: 0, stdout: `${pkg.name} ${pkg.version}\n`, stderr: '' });
  }
  assert.match(cli(['--help']).stdout, /-V, --version/);
});
