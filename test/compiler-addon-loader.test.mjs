import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { addons, targets } from '../scripts/prebuilt-targets.mjs';

const require = createRequire(import.meta.url);
const { addonFile, createOpener, prebuiltPackages } = require('../src/compiler-addon.cjs');
const rows = readFileSync(new URL('../verification/pict/compiler-addon-loader.tsv', import.meta.url), 'utf8')
  .trimEnd().split(/\r?\n/).slice(1).map(row => row.split('\t'));

const addonNames = { Direct: 'compiler.node', Module: 'compiler-module.node', Text: 'compiler-js.node' };
// The package that holds the binary, and every package the loader may ask for, in its order.
const platforms = {
  Darwin: { platform: 'darwin', arch: 'arm64', holder: '@pulsec/darwin-arm64', asked: ['@pulsec/darwin-arm64'] },
  LinuxGnu: { platform: 'linux', arch: 'x64', holder: '@pulsec/linux-x64-gnu',
    asked: ['@pulsec/linux-x64-gnu', '@pulsec/linux-x64-musl'] },
  LinuxMusl: { platform: 'linux', arch: 'arm64', holder: '@pulsec/linux-arm64-musl',
    asked: ['@pulsec/linux-arm64-gnu', '@pulsec/linux-arm64-musl'] },
  Win32: { platform: 'win32', arch: 'x64', holder: '@pulsec/win32-x64-msvc', asked: ['@pulsec/win32-x64-msvc'] },
  Other: { platform: 'freebsd', arch: 'x64', holder: '@pulsec/freebsd-x64', asked: ['@pulsec/freebsd-x64'] },
};
const directory = '/app/node_modules/pulsec/src';
const hoistRoot = '/hoisted/node_modules/';

function failure(code, path) {
  return Object.assign(new Error(code + ' ' + path), { code, path });
}

// A file system of three kinds of path: loadable, present but not loadable, and absent.
function host(row, index) {
  const [addon, platformName, beside, build, hoisted] = row;
  const { platform, arch, holder, asked } = platforms[platformName];
  const modules = ['127', '137', '147'][index % 3];
  const name = addonNames[addon];
  const file = name === 'compiler.node' ? name : 'abi' + modules + '/' + name;
  const paths = {
    beside: directory + '/../../' + holder + '/' + file,
    build: directory + '/../build/' + name,
    hoisted: hoistRoot + holder + '/' + file,
  };
  const states = { [paths.beside]: beside, [paths.build]: build, [paths.hoisted]: hoisted };
  const opened = [];
  const opener = createOpener({
    platform, arch, modules, directory,
    dlopen(addon, path) {
      opened.push(path);
      if (states[path] !== 'Loads') throw failure('ERR_DLOPEN_FAILED', path);
      addon.exports = { path };
    },
    resolve(specifier) {
      if (hoisted === 'Missing' || specifier !== holder + '/package.json') throw failure('MODULE_NOT_FOUND', specifier);
      return hoistRoot + specifier;
    },
  });
  const besideOrder = asked.map(name => directory + '/../../' + name + '/' + file);
  return { name, paths, opened, opener, besideOrder, beside, build, hoisted };
}

for (const [index, row] of rows.entries()) {
  test('addon lookup: ' + row.join(' '), () => {
    const { name, paths, opened, opener, besideOrder, beside, build, hoisted } = host(row, index);
    const source = beside === 'Loads' ? 'beside' : build === 'Loads' ? 'build' : hoisted === 'Loads' ? 'hoisted' : null;
    if (source === null) {
      // The local build's failure is the one reported, whatever the platform packages did.
      assert.throws(() => opener.openAddon(name), { code: 'ERR_DLOPEN_FAILED', path: paths.build });
    } else {
      assert.deepEqual(opener.openAddon(name), { path: paths[source] });
    }
    // Platform packages beside this one come first, in libc order, then the local build, then the resolver.
    const expected = [];
    for (const path of besideOrder) {
      expected.push(path);
      if (path === paths.beside && beside === 'Loads') break;
    }
    if (beside !== 'Loads') {
      expected.push(paths.build);
      if (build !== 'Loads' && hoisted !== 'Missing') expected.push(paths.hoisted);
    }
    assert.deepEqual(opened, expected);
  });

  test('prebuilt lookup ignores the local build: ' + row.join(' '), () => {
    const { name, paths, opened, opener, beside, hoisted } = host(row, index);
    const source = beside === 'Loads' ? 'beside' : hoisted === 'Loads' ? 'hoisted' : null;
    assert.deepEqual(opener.openPrebuilt(name), source === null ? undefined : { path: paths[source] });
    assert.equal(opened.includes(paths.build), false);
  });
}

test('every published target is a package the loader asks for on that platform', () => {
  for (const target of targets) {
    assert.ok(prebuiltPackages(target.os, target.cpu).includes('@pulsec/' + target.name), target.name);
    assert.equal(target.name.endsWith('-musl'), target.libc === 'musl', target.name);
    assert.equal(target.name.endsWith('-gnu'), target.libc === 'glibc', target.name);
  }
  // glibc is the commoner libc, so its package is asked for first.
  assert.deepEqual(prebuiltPackages('linux', 'x64'), ['@pulsec/linux-x64-gnu', '@pulsec/linux-x64-musl']);
  assert.deepEqual(prebuiltPackages('darwin', 'arm64'), ['@pulsec/darwin-arm64']);
  assert.deepEqual(prebuiltPackages('win32', 'arm64'), ['@pulsec/win32-arm64-msvc']);
});

test('only the addons that call V8 are per ABI', () => {
  assert.deepEqual(addons.map(name => addonFile(name, '137')),
    ['compiler.node', 'abi137/compiler-module.node', 'abi137/compiler-js.node']);
});

test('a resolver failure of any kind moves on to the next package', () => {
  const opened = [];
  const opener = createOpener({
    platform: 'linux', arch: 'x64', modules: '137', directory,
    dlopen(addon, path) {
      opened.push(path);
      if (!path.startsWith(hoistRoot)) throw failure('ERR_DLOPEN_FAILED', path);
      addon.exports = { path };
    },
    resolve(specifier) {
      if (specifier.includes('-gnu/')) throw new TypeError('resolver hook failed');
      return hoistRoot + specifier;
    },
  });
  assert.deepEqual(opener.openAddon('compiler.node'), { path: hoistRoot + '@pulsec/linux-x64-musl/compiler.node' });
});

// The remaining tests load real binaries from the layouts a package manager produces.
const root = fileURLToPath(new URL('..', import.meta.url));
const built = addons.every(name => existsSync(join(root, 'build', name)));
const [hostPackage] = prebuiltPackages(process.platform, process.arch);

function installed(t, { hoisted }) {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-layout-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, hoisted ? 'node_modules/consumer/node_modules/pulsec' : 'node_modules/pulsec');
  const platform = join(base, 'node_modules', hostPackage);
  mkdirSync(join(platform, 'abi' + process.versions.modules), { recursive: true });
  mkdirSync(main, { recursive: true });
  cpSync(join(root, 'src'), join(main, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  writeFileSync(join(platform, 'package.json'), JSON.stringify({ name: hostPackage, version: '0.0.0' }));
  for (const name of addons) {
    cpSync(join(root, 'build', name), join(platform, addonFile(name, process.versions.modules)));
  }
  return main;
}

function run(main, program) {
  return spawnSync(process.execPath, ['--input-type=module', '--eval', program], {
    cwd: main, encoding: 'utf8', timeout: 15_000,
  });
}

test('a platform package beside the main package serves every route without the lookup file or a local build', {
  // The entry asks for the glibc package itself. The musl one takes the lookup file.
  skip: !built || process.platform === 'linux' && process.report?.getReport().header.glibcVersionRuntime === undefined,
}, t => {
  const main = installed(t, { hoisted: false });
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    let lookups = 0;
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './compiler-addon.cjs') lookups++;
      return next(specifier, context);
    } });
    assert.equal(existsSync('./build'), false);
    const { compile } = await import('./src/compiler.mjs');
    assert.equal(compile('export const answer: number = 42;').backend, 'pulse');
    assert.equal(compile('export const View = () => <i/>;', { file: 'a.tsx' }).backend, 'pulse');
    assert.equal(compile(Buffer.from('export const answer = 42;'), { file: 'a.mjs' }).backend, 'javascript');
    const mapped = compile('export const answer: number = 42;', { file: 'a.mts', sourceMap: true });
    assert.equal(mapped.backend, 'pulse');
    assert.ok(mapped.sourceMap.mappings);
    assert.equal(lookups, 0);
    // The router has its own references to the addons and finds them through the lookup file.
    assert.equal(compile('export enum State { Ready }', { file: 'a.ts', module: 'cjs' }).code.includes('State'), true);
    assert.equal(compile('export async function f() { return 1; }', { module: 'cjs' }).backend, 'pulse');
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a hoisted platform package is found through the resolver', { skip: !built }, t => {
  const main = installed(t, { hoisted: true });
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { openAddon, openPrebuilt } = require('./src/compiler-addon.cjs');
    for (const name of ${JSON.stringify(addons)}) {
      assert.equal(typeof openPrebuilt(name), 'object', name);
      assert.equal(typeof openAddon(name), 'object', name);
    }
    const { compile } = await import('./src/compiler.mjs');
    assert.equal(compile('export const answer: number = 42;').backend, 'pulse');
    assert.equal(compile(Buffer.from('export const answer = 42;'), { file: 'a.mjs' }).backend, 'javascript');
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('without a platform package or a local build the prebuilt lookup finds nothing and the compiler still answers', t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-layout-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, 'node_modules/pulsec');
  mkdirSync(main, { recursive: true });
  cpSync(join(root, 'src'), join(main, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { openAddon, openPrebuilt } = require('./src/compiler-addon.cjs');
    assert.equal(openPrebuilt('compiler.node'), undefined);
    assert.throws(() => openAddon('compiler.node'), { code: 'ERR_DLOPEN_FAILED' });
    const { compile } = await import('./src/compiler.mjs');
    const result = compile('export const answer: number = 42;');
    assert.equal(result.code, null);
    assert.equal(result.diagnostics[0].code, 'TYPESCRIPT_REQUIRED');
  `);
  assert.equal(result.status, 0, result.stderr);
});
