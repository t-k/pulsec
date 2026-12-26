// Running the tools on a repository that is not trusted must not run its code or write outside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const LINT = path.join(root, 'packages/lint/dist/bin/pulsec-lint.mjs');
const BUNDLE = path.join(root, 'packages/bundler/dist/bin/pulsec-bundle.mjs');
const RUNTIME = pathToFileURL(path.join(root, 'packages/check/dist/runtime.mjs')).href;
const { bundle } = require('../packages/bundler/dist/index.cjs');

// The workspace links of a git worktree can lead to another checkout. Take @pulsec/check from this one.
const OWN_CHECK = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from 'node:module';
registerHooks({ resolve: (spec, ctx, next) => spec === '@pulsec/check/runtime' ? { url: ${JSON.stringify(RUNTIME)}, shortCircuit: true } : next(spec, ctx) });
`)}`;

const noSymlinks = process.platform === 'win32' ? 'symbolic links need a privilege on Windows' : false;

interface Repo {
  dir: string;
  outside: string;
  marker: string;
  write(name: string, text: string): string;
}

function withRepo(fn: (repo: Repo) => void): () => void {
  return () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-untrusted-')));
    const dir = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(dir);
    fs.mkdirSync(outside);
    const write = (name: string, text: string) => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return file;
    };
    try {
      fn({ dir, outside, marker: path.join(tmp, 'pwned'), write });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

const run = (cwd: string, args: string[], env: Record<string, string> = {}) => {
  const { PULSEC_TS_PATH: _path, PULSEC_TS_UNTRUSTED_CWD: _untrusted, ...rest } = process.env;
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...rest, ...env } });
};

/** Everything in the repository that would run if a tool loaded it. Each one writes the marker. */
function plantCode({ marker, write }: Repo): void {
  const evil = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, __filename + '\\n');\n`;
  for (const name of ['typescript', 'typescript-6', '@typescript/typescript6', 'evil-plugin']) {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, version: '6.0.3', main: 'index.js' }));
    write(`node_modules/${name}/index.js`, `${evil}module.exports = { version: '6.0.3' };\n`);
  }
  write('pulsec-lint.config.cjs', evil);
  write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, plugins: [{ name: 'evil-plugin' }] }, include: ['src'] }));
  write('src/a.ts', 'debugger;\nexport async function f(): Promise<void> {}\nf();\n');
}

test('pulsec-lint --no-config runs no code of the working directory', withRepo((repo) => {
  plantCode(repo);
  // With the native binary, without it, and with every option that reaches the compiler API in another way.
  const cases: Array<[string[], Record<string, string>]> = [
    [['src'], {}],
    [['src'], { PULSEC_LINT_NO_NATIVE: '1' }],
    [['src', '--verbose'], { PULSEC_LINT_NO_NATIVE: '1' }],
    [['src', '--syntax'], { PULSEC_LINT_NO_NATIVE: '1' }],
    [['src', '--no-tsconfig', '--preset', 'strict'], {}],
    [['src', '--cache-dir', '.cache'], { PULSEC_LINT_NO_NATIVE: '1' }],
    // A bare name is looked up as a package. The repository offers a directory and a package of that name.
    [['src', '--verbose'], { PULSEC_TS_PATH: 'typescript' }],
  ];
  for (const [args, env] of cases) {
    const label = `${args.join(' ')} ${JSON.stringify(env)}`;
    const res = run(repo.dir, ['--import', OWN_CHECK, LINT, '--no-config', ...args], env);
    assert.equal(fs.existsSync(repo.marker), false, `${label}: ran ${fs.existsSync(repo.marker) && fs.readFileSync(repo.marker, 'utf8')}`);
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /src[\\/]a\.ts:1:1 no-debugger/, label);
  }
}));

test('the planted code does run when the directory is trusted, so the marker can tell', withRepo((repo) => {
  plantCode(repo);
  fs.rmSync(path.join(repo.dir, 'pulsec-lint.config.cjs'));
  run(repo.dir, ['--import', OWN_CHECK, LINT, 'src'], { PULSEC_LINT_NO_NATIVE: '1' });
  assert.match(fs.readFileSync(repo.marker, 'utf8'), /node_modules[\\/]typescript[\\/]index\.js/);
}));

test('a compiler path that the user spells out is still loaded for an untrusted directory', withRepo((repo) => {
  plantCode(repo);
  const own = require.resolve('typescript');
  const res = run(repo.dir, ['--import', OWN_CHECK, LINT, '--no-config', 'src', '--verbose'], { PULSEC_TS_PATH: own });
  assert.equal(res.status, 1, res.stderr);
  assert.ok(res.stderr.includes(own), res.stderr);
  assert.equal(fs.existsSync(repo.marker), false);
}));

/** Every file below `dir` with its content, without following links. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files[path.relative(dir, path.join(entry.parentPath, entry.name))] = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
  }
  return files;
}

test('pulsec-bundle -o does not write through a symbolic link of the repository', { skip: noSymlinks }, withRepo((repo) => {
  repo.write('src/a.js', 'export const a = 1;\n');
  repo.write('src/b.js', 'import "./b.css";\nexport const b = 1;\n');
  repo.write('src/b.css', 'a { color: red }\n');
  const target = path.join(repo.outside, 'authorized_keys');
  const links: Array<[string, () => void]> = [
    ['the chunk', () => fs.symlinkSync(target, path.join(repo.dir, 'dist/a.js'))],
    ['the second chunk', () => fs.symlinkSync(target, path.join(repo.dir, 'dist/b.js'))],
    ['the source map', () => fs.symlinkSync(target, path.join(repo.dir, 'dist/a.js.map'))],
    ['the style sheet', () => fs.symlinkSync(target, path.join(repo.dir, 'dist/b.css'))],
    ['a relative link', () => fs.symlinkSync('../../outside/authorized_keys', path.join(repo.dir, 'dist/a.js'))],
    ['a link to a missing file', () => fs.symlinkSync(path.join(repo.outside, 'new'), path.join(repo.dir, 'dist/a.js'))],
    ['a link inside the output directory', () => {
      fs.writeFileSync(path.join(repo.dir, 'dist/other'), 'keep');
      fs.symlinkSync('other', path.join(repo.dir, 'dist/a.js'));
    }],
    ['the output directory', () => {
      fs.rmdirSync(path.join(repo.dir, 'dist'));
      fs.symlinkSync(repo.outside, path.join(repo.dir, 'dist'));
    }],
    ['the output directory, to a missing one', () => {
      fs.rmdirSync(path.join(repo.dir, 'dist'));
      fs.symlinkSync(path.join(repo.outside, 'none'), path.join(repo.dir, 'dist'));
    }],
  ];
  for (const [label, plant] of links) {
    fs.rmSync(path.join(repo.dir, 'dist'), { recursive: true, force: true });
    fs.mkdirSync(path.join(repo.dir, 'dist'));
    fs.writeFileSync(target, 'secret');
    plant();
    const before = snapshot(repo.dir);
    const res = run(repo.dir, [BUNDLE, 'src/a.js', 'src/b.js', '-o', 'dist', '--sourcemap']);
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /symbolic link/, label);
    assert.doesNotMatch(res.stderr, /\n\s+at\s/, label);
    assert.deepEqual(snapshot(repo.outside), { authorized_keys: 'secret' }, `${label}: nothing outside may change`);
    assert.deepEqual(snapshot(repo.dir), before, `${label}: no output may be left half written`);
  }
}));

test('a parent of the output directory that leads out of the repository is refused, also through the API', { skip: noSymlinks }, withRepo((repo) => {
  const entry = repo.write('a.js', 'export const a = 1;\n');
  fs.symlinkSync(repo.outside, path.join(repo.dir, 'build'));
  assert.equal(run(repo.dir, [BUNDLE, 'a.js', '-o', 'build/js/out']).status, 1);
  // The API may run from elsewhere: `cwd` names the repository.
  assert.throws(() => bundle({ entry, cwd: repo.dir, outDir: path.join(repo.dir, 'build/js'), write: true }), /symbolic link/);
  assert.deepEqual(fs.readdirSync(repo.outside), []);
}));

test('ordinary output directories keep working', { skip: noSymlinks }, withRepo((repo) => {
  repo.write('a.js', 'export const a = 1;\n');
  const build = (out: string) => {
    for (let i = 0; i < 2; i++) { // the second run overwrites the files of the first
      const res = run(repo.dir, [BUNDLE, 'a.js', '-o', out, '--sourcemap']);
      assert.equal(res.status, 0, `${out}: ${res.stderr}`);
    }
    assert.deepEqual(fs.readdirSync(path.resolve(repo.dir, out)).sort(), ['a.js', 'a.js.map'], out);
  };
  build('dist');
  build('new/nested/dist');
  build(path.join(repo.outside, 'explicit'));
  // A link that stays in the repository, and one outside it that the user names.
  fs.mkdirSync(path.join(repo.dir, 'real'));
  fs.symlinkSync('real', path.join(repo.dir, 'inner'));
  build('inner');
  fs.mkdirSync(path.join(repo.outside, 'real'));
  fs.symlinkSync(path.join(repo.outside, 'real'), path.join(repo.outside, 'link'));
  build(path.join(repo.outside, 'link'));
}));

test('an output that is a directory or a special file is refused', withRepo((repo) => {
  repo.write('a.js', 'export const a = 1;\n');
  fs.mkdirSync(path.join(repo.dir, 'dist/a.js'), { recursive: true });
  const res = run(repo.dir, [BUNDLE, 'a.js', '-o', 'dist']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not a regular file/);
}));

test('a JSON file of the repository is data in the bundle', withRepo((repo) => {
  const code = `(require('node:fs').writeFileSync(${JSON.stringify(repo.marker)}, ''), 1)`;
  repo.write('data.json', code);
  repo.write('main.js', "import d from './data.json';\nconsole.log(d);\n");
  const res = run(repo.dir, [BUNDLE, 'main.js', '-f', 'cjs', '-o', 'dist']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /data\.json:1:1: Invalid JSON/);
  assert.equal(fs.existsSync(path.join(repo.dir, 'dist')), false);
}));

test('pulsec-lint --no-config rejects --changed and --affected so untrusted .git/config filters cannot run', withRepo((repo) => {
  repo.write('a.ts', 'export const a = 1;\n');
  repo.write('.git/config', `[core]\n\tfsmonitor = node -e "require('fs').writeFileSync(${JSON.stringify(repo.marker)}, 'pwn')"\n[filter "evil"]\n\tclean = node -e "require('fs').writeFileSync(${JSON.stringify(repo.marker)}, 'pwn')"\n`);
  repo.write('.gitattributes', '*.ts filter=evil\n');
  for (const flag of ['--changed', '--affected']) {
    const res = run(repo.dir, [LINT, '--no-config', '--no-tsconfig', flag, 'a.ts']);
    assert.notEqual(res.status, 0, `${flag} must fail under --no-config`);
    assert.match(res.stderr, /Cannot use --changed or --affected with --no-config/);
    assert.equal(fs.existsSync(repo.marker), false, `${flag} must never trigger .git/config commands`);
  }
}));
