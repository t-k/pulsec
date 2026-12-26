import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { abiDependentAddons, abiIndependentAddons, addons, targets } from '../scripts/prebuilt-targets.mts';

const require = createRequire(import.meta.url);
const { addonFile, createOpener, prebuiltPackage, version } = require('../dist/compiler-addon.cjs');
const rows = readFileSync(new URL('../verification/pict/compiler-addon-loader.tsv', import.meta.url), 'utf8')
  .trimEnd().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const fallbackRows = readFileSync(new URL('../verification/pict/compiler-module-fallback.tsv', import.meta.url), 'utf8')
  .trimEnd().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const addonNames = { Direct: 'compiler.node', Napi: 'compiler-napi.node', Module: 'compiler-module.node', Text: 'compiler-js.node' };
const platforms = {
  Darwin: { platform: 'darwin', arch: 'arm64', musl: false, holder: '@pulsec/darwin-arm64' },
  LinuxGnu: { platform: 'linux', arch: 'x64', musl: false, holder: '@pulsec/linux-x64-gnu' },
  LinuxMusl: { platform: 'linux', arch: 'arm64', musl: true, holder: '@pulsec/linux-arm64-musl' },
  Win32: { platform: 'win32', arch: 'x64', musl: false, holder: '@pulsec/win32-x64-msvc' },
  Other: { platform: 'freebsd', arch: 'x64', musl: false, holder: '@pulsec/freebsd-x64' },
};
const directory = '/app/node_modules/pulsec/dist';
const hoistRoot = '/hoisted/node_modules/';

// A file system of three kinds of path: loadable, present but not loadable, and absent. dlopen gives
// both failures the same code, as Node.js does, so only the file's presence tells them apart.
function host(row, index) {
  const [addon, platformName, build, beside, hoisted] = row;
  const { platform, arch, musl, holder } = platforms[platformName];
  const modules = ['127', '137', '147'][index % 3];
  const name = addonNames[addon];
  const file = addonFile(name, modules);
  const paths = {
    build: directory + '/../build/' + name,
    beside: directory + '/../../' + holder + '/' + file,
    hoisted: hoistRoot + holder + '/' + file,
  };
  const states = { [paths.build]: build, [paths.beside]: beside, [paths.hoisted]: hoisted };
  const opened = [];
  let libcAsked = 0;
  const opener = createOpener({
    platform, arch, modules, directory,
    dlopen(addon, path) {
      opened.push(path);
      if (states[path] !== 'Loads') {
        throw Object.assign(new Error((states[path] ?? 'Missing') + ' ' + path), { code: 'ERR_DLOPEN_FAILED', at: path });
      }
      addon.exports = { path };
    },
    resolve(specifier) {
      if (hoisted === 'Missing' || specifier !== holder + '/package.json') {
        throw Object.assign(new Error(specifier), { code: 'MODULE_NOT_FOUND' });
      }
      return hoistRoot + specifier;
    },
    exists: path => (states[path] ?? 'Missing') !== 'Missing',
    musl() {
      libcAsked++;
      return musl;
    },
  });
  return { name, paths, states: { build, beside, hoisted }, opened, opener, platform, libcAsked: () => libcAsked };
}

const order = ['build', 'beside', 'hoisted'];

for (const [index, row] of rows.entries()) {
  test('addon lookup: ' + row.join(' '), () => {
    const { name, paths, states, opened, opener, platform, libcAsked } = host(row, index);
    const source = order.find(place => states[place] === 'Loads');
    const broken = ['beside', 'hoisted', 'build'].find(place => states[place] === 'Broken');
    if (source !== undefined) {
      assert.deepEqual(opener.openAddon(name), { path: paths[source] });
    } else if (broken !== undefined) {
      // An installed binary that does not load is reported with its own failure and path.
      assert.throws(() => opener.openAddon(name),
        { code: 'ERR_DLOPEN_FAILED', at: paths[broken], addonPath: paths[broken], addonPackaged: broken !== 'build' });
    } else {
      // Nothing is installed: the absent local build stands for all, with no path to blame.
      assert.throws(() => opener.openAddon(name), error => {
        assert.equal(error.code, 'ERR_DLOPEN_FAILED');
        assert.equal(error.at, paths.build);
        assert.equal('addonPath' in error, false);
        return true;
      });
    }
    // The local build comes first, then the platform package beside this one, then the resolver's.
    const expected = [];
    for (const place of order) {
      if (place === 'hoisted' && states.hoisted === 'Missing') break;
      expected.push(paths[place]);
      if (states[place] === 'Loads') break;
    }
    assert.deepEqual(opened, expected);
    // The libc decides the package on Linux alone, and is asked for only when a package is needed.
    assert.equal(libcAsked(), platform === 'linux' && states.build !== 'Loads' ? 1 : 0);
  });

  test('prebuilt lookup ignores the local build: ' + row.join(' '), () => {
    const { name, paths, states, opened, opener } = host(row, index);
    const source = order.slice(1).find(place => states[place] === 'Loads');
    assert.deepEqual(opener.openPrebuilt(name), source === undefined ? undefined : { path: paths[source] });
    assert.equal(opened.includes(paths.build), false);
  });
}

test('every published target is the package the loader asks for on that system', () => {
  for (const target of targets) {
    assert.equal(prebuiltPackage(target.os, target.cpu, target.libc === 'musl'), '@pulsec/' + target.name);
  }
  assert.equal(prebuiltPackage('linux', 'x64', false), '@pulsec/linux-x64-gnu');
  assert.equal(prebuiltPackage('linux', 'x64', true), '@pulsec/linux-x64-musl');
  // The libc is a Linux matter.
  assert.equal(prebuiltPackage('darwin', 'arm64', true), '@pulsec/darwin-arm64');
  assert.equal(prebuiltPackage('win32', 'arm64', false), '@pulsec/win32-arm64-msvc');
});

test('binaries live under the release, and only the addons that call V8 under an ABI', () => {
  assert.deepEqual(addons.map(name => addonFile(name, '137')),
    [version + '/compiler.node', version + '/compiler-napi.node', version + '/abi137/compiler-module.node', version + '/abi137/compiler-js.node']);
});

for (const row of fallbackRows) {
  test('module addon fallback: ' + row.join(' '), () => {
    const [modLocal, modPkg, napiLocal, napiPkg] = row;
    const holder = '@pulsec/darwin-arm64';
    const modBuild = directory + '/../build/compiler-module.node';
    const modBeside = directory + '/../../' + holder + '/' + addonFile('compiler-module.node', '137');
    const napiBuild = directory + '/../build/compiler-napi.node';
    const napiBeside = directory + '/../../' + holder + '/' + addonFile('compiler-napi.node', '137');
    const states = { [modBuild]: modLocal, [modBeside]: modPkg, [napiBuild]: napiLocal, [napiBeside]: napiPkg };
    const opener = createOpener({
      platform: 'darwin', arch: 'arm64', modules: '137', directory,
      dlopen(addon, path) {
        if (states[path] !== 'Loads') {
          throw Object.assign(new Error((states[path] ?? 'Missing') + ' ' + path), { code: 'ERR_DLOPEN_FAILED', at: path });
        }
        addon.exports = { path };
      },
      resolve(specifier) {
        throw Object.assign(new Error(specifier), { code: 'MODULE_NOT_FOUND' });
      },
      exists: path => (states[path] ?? 'Missing') !== 'Missing',
      musl: () => false,
    });
    if (modLocal === 'Loads') {
      assert.deepEqual(opener.openModuleAddon(), { path: modBuild });
    } else if (modPkg === 'Loads') {
      assert.deepEqual(opener.openModuleAddon(), { path: modBeside });
    } else if (modPkg === 'Broken') {
      // A packaged V8 addon that exists for this release and ABI but fails to load is a defect,
      // even when a stale local build also failed to load earlier in the search order.
      assert.throws(() => opener.openModuleAddon(),
        { code: 'ERR_DLOPEN_FAILED', at: modBeside, addonPath: modBeside, addonPackaged: true });
    } else if (napiLocal === 'Loads') {
      assert.deepEqual(opener.openModuleAddon(), { path: napiBuild });
    } else if (napiPkg === 'Loads') {
      assert.deepEqual(opener.openModuleAddon(), { path: napiBeside });
    } else if (napiPkg === 'Broken') {
      assert.throws(() => opener.openModuleAddon(),
        { code: 'ERR_DLOPEN_FAILED', at: napiBeside, addonPath: napiBeside, addonPackaged: true });
    } else if (napiLocal === 'Broken') {
      assert.throws(() => opener.openModuleAddon(),
        { code: 'ERR_DLOPEN_FAILED', at: napiBuild, addonPath: napiBuild, addonPackaged: false });
    } else {
      assert.throws(() => opener.openModuleAddon(), error =>
        error.code === 'ERR_DLOPEN_FAILED' && error.at === napiBuild && !('addonPath' in error));
    }
  });
}

test('the loaders name the release of the package they ship in', () => {
  assert.equal(version, manifest.version);
  const entry = readFileSync(new URL('../dist/compiler.cjs', import.meta.url), 'utf8');
  assert.deepEqual(/^const version = '([^']+)';$/m.exec(entry)?.[1], manifest.version);
});

test('a resolver failure of any kind leaves the platform package unfound', () => {
  const opener = createOpener({
    platform: 'linux', arch: 'x64', modules: '137', directory,
    dlopen(addon, path) {
      throw Object.assign(new Error(path), { code: 'ERR_DLOPEN_FAILED' });
    },
    resolve() {
      throw new TypeError('resolver hook failed');
    },
    exists: () => false,
    musl: () => false,
  });
  assert.equal(opener.openPrebuilt('compiler.node'), undefined);
  assert.throws(() => opener.openAddon('compiler.node'), { code: 'ERR_DLOPEN_FAILED' });
});

// The remaining tests load real binaries from the layouts a package manager produces.
const root = fileURLToPath(new URL('..', import.meta.url));
const built = addons.every(name => existsSync(join(root, 'build', name)));
const musl = process.platform === 'linux' && process.report.getReport().header.glibcVersionRuntime === undefined;
const hostPackage = prebuiltPackage(process.platform, process.arch, musl);

function installed(t, { hoisted }) {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-layout-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, hoisted ? 'node_modules/consumer/node_modules/pulsec' : 'node_modules/pulsec');
  const platform = join(base, 'node_modules', hostPackage);
  mkdirSync(join(platform, version, 'abi' + process.versions.modules), { recursive: true });
  mkdirSync(main, { recursive: true });
  cpSync(join(root, 'dist'), join(main, 'dist'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  writeFileSync(join(platform, 'package.json'), JSON.stringify({ name: hostPackage, version }));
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
  skip: !built || musl,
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
    const { compile } = await import('./dist/compiler.mjs');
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
    const { openAddon, openPrebuilt } = require('./dist/compiler-addon.cjs');
    for (const name of ${JSON.stringify(addons)}) {
      assert.equal(typeof openPrebuilt(name), 'object', name);
      assert.equal(typeof openAddon(name), 'object', name);
    }
    const { compile } = await import('./dist/compiler.mjs');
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
  cpSync(join(root, 'dist'), join(main, 'dist'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { openAddon, openPrebuilt } = require('./dist/compiler-addon.cjs');
    assert.equal(openPrebuilt('compiler.node'), undefined);
    assert.throws(() => openAddon('compiler.node'), { code: 'ERR_DLOPEN_FAILED' });
    const { compile } = await import('./dist/compiler.mjs');
    const result = compile('export const answer: number = 42;');
    assert.equal(result.code, null);
    assert.equal(result.diagnostics[0].code, 'TYPESCRIPT_REQUIRED');
  `);
  assert.equal(result.status, 0, result.stderr);
});

// The addons a fresh process has open after a compile on each native route, as paths relative to `base`.
const loadedAddons = `
  const { compile } = await import('./dist/compiler.mjs');
  const { realpathSync } = await import('node:fs');
  const outcomes = [
    compile('export const answer: number = 42;').backend,
    compile(Buffer.from('export const answer = 42; ' + ' '.repeat(2048)), { file: 'a.mjs' }).backend,
    compile('export enum State { Ready }', { file: 'a.ts', module: 'cjs' }).backend,
  ];
  // Windows reports its own separators.
  const real = path => realpathSync(path).replaceAll('\\\\', '/');
  const base = real(process.argv[1]) + '/';
  const addons = process.report.getReport().sharedObjects.filter(path => path.endsWith('.node'))
    .map(path => real(path).replace(base, '')).sort();
  console.log(JSON.stringify({ outcomes, addons }));
`;

function layout(t) {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-layout-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, 'node_modules/pulsec');
  mkdirSync(main, { recursive: true });
  cpSync(join(root, 'dist'), join(main, 'dist'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  // Puts the built addons, or files that are no addons, where a platform package of a release keeps them.
  const place = (packageDirectory, release, { broken = () => false } = {}) => {
    const directory = join(base, packageDirectory);
    mkdirSync(join(directory, release, 'abi' + process.versions.modules), { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: hostPackage, version: release }));
    for (const name of addons) {
      const file = join(directory, addonFile(name, process.versions.modules).replace(version, release));
      if (broken(name)) writeFileSync(file, 'not an addon');
      else cpSync(join(root, 'build', name), file);
    }
  };
  const report = () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', loadedAddons, base], {
      cwd: main, encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { base, main, place, report };
}

const prefix = 'node_modules/' + hostPackage + '/' + version + '/';
const fromPackage = at => [at + 'abi' + process.versions.modules + '/compiler-js.node',
  at + 'abi' + process.versions.modules + '/compiler-module.node', at + 'compiler.node'].sort();
const native = ['pulse', 'javascript', 'pulse'];

test('a platform package of another release beside the main package is passed over for the one the main package resolves', {
  skip: !built,
}, t => {
  const { place, report } = layout(t);
  place('node_modules/' + hostPackage, '0.0.1');
  place('node_modules/pulsec/node_modules/' + hostPackage, version);
  assert.deepEqual(report(), { outcomes: native, addons: fromPackage('node_modules/pulsec/' + prefix) });
});

test('a platform package of another release alone serves nothing', { skip: !built }, t => {
  const { main, place } = layout(t);
  place('node_modules/' + hostPackage, '0.0.1');
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { openPrebuilt } = createRequire(import.meta.url)('./dist/compiler-addon.cjs');
    for (const name of ${JSON.stringify(addons)}) assert.equal(openPrebuilt(name), undefined, name);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a build from source is used whole, whatever platform package is installed', { skip: !built }, t => {
  const { main, place, report } = layout(t);
  place('node_modules/' + hostPackage, version);
  mkdirSync(join(main, 'build'));
  for (const name of addons) cpSync(join(root, 'build', name), join(main, 'build', name));
  // On a supported ABI, compiler-napi.node is not opened when compiler-module.node loads.
  assert.deepEqual(report(), {
    outcomes: native,
    addons: ['compiler.node', ...abiDependentAddons].map(name => 'node_modules/pulsec/build/' + name).sort(),
  });
});

test('the entry and the router open the same platform package', { skip: !built || musl }, t => {
  const { place, report } = layout(t);
  place('node_modules/' + hostPackage, version);
  assert.deepEqual(report(), { outcomes: native, addons: fromPackage(prefix) });
});

test('an installed binary that does not load is an error that names it, not a missing addon', { skip: !built }, t => {
  const { main, place } = layout(t);
  place('node_modules/' + hostPackage, version, { broken: () => true });
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { openAddon, openPrebuilt } = require('./dist/compiler-addon.cjs');
    for (const name of ${JSON.stringify(addons)}) {
      assert.equal(openPrebuilt(name), undefined, name);
      assert.throws(() => openAddon(name), error =>
        error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true &&
        error.addonPath.includes(${JSON.stringify(hostPackage)}) && error.addonPath.endsWith(name));
    }
    // A broken packaged addon reaches the caller immediately instead of a TypeScript fallback.
    assert.throws(() => require('./dist/compiler.cjs').compile('export const answer: number = 42;'),
      error => error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true &&
        /compiler(?:-js|-module|-napi)?\\.node$/.test(error.addonPath));
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a packaged V8 addon that does not load is reported, while a local one of another Node.js is done without', {
  skip: !built,
}, t => {
  const packaged = layout(t);
  packaged.place('node_modules/' + hostPackage, version, { broken: name => !abiIndependentAddons.includes(name) });
  const typed = 'import { x } from "./x.js";\nexport function f(a: number) { return <i>{a + x}</i>; }\n';
  const thrown = run(packaged.main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { compile } = createRequire(import.meta.url)('./dist/compiler.cjs');
    assert.throws(() => compile(${JSON.stringify(typed)}, { file: 'a.tsx', module: 'cjs' }), error =>
      error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true && /compiler-(module|js)\\.node$/.test(error.addonPath));
  `);
  assert.equal(thrown.status, 0, thrown.stderr);

  const local = layout(t);
  mkdirSync(join(local.main, 'build'));
  for (const name of abiIndependentAddons) cpSync(join(root, 'build', name), join(local.main, 'build', name));
  for (const name of abiDependentAddons) writeFileSync(join(local.main, 'build', name), 'not an addon');
  const tolerated = run(local.main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { compile } = createRequire(import.meta.url)('./dist/compiler.cjs');
    assert.equal(typeof compile(${JSON.stringify(typed)}, { file: 'a.tsx', module: 'cjs' }), 'object');
  `);
  assert.equal(tolerated.status, 0, tolerated.stderr);

  // Even when a stale local build exists alongside a broken packaged V8 addon, the packaged defect is reported.
  const bothBroken = layout(t);
  bothBroken.place('node_modules/' + hostPackage, version, { broken: name => name === 'compiler-module.node' });
  mkdirSync(join(bothBroken.main, 'build'));
  writeFileSync(join(bothBroken.main, 'build/compiler-module.node'), 'not an addon');
  const bothThrown = run(bothBroken.main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { compile } = createRequire(import.meta.url)('./dist/compiler.cjs');
    assert.throws(() => compile('export const answer: number = 42;\\n', { file: 'a.ts' }), error =>
      error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true && error.addonPath.endsWith('compiler-module.node'));
  `);
  assert.equal(bothThrown.status, 0, bothThrown.stderr);

  // A broken packaged compiler-js.node is reported from the public entry even if a stale local build exists too.
  const brokenText = layout(t);
  brokenText.place('node_modules/' + hostPackage, version, { broken: name => name === 'compiler-js.node' });
  mkdirSync(join(brokenText.main, 'build'));
  writeFileSync(join(brokenText.main, 'build/compiler-js.node'), 'not an addon');
  const textThrown = run(brokenText.main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { compile } = createRequire(import.meta.url)('./dist/compiler.cjs');
    assert.throws(() => compile('export const answer: number = 42;\\n', { file: 'a.mts' }), error =>
      error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true && error.addonPath.endsWith('compiler-js.node'));
  `);
  assert.equal(textThrown.status, 0, textThrown.stderr);

  // A broken packaged compiler-napi.node is reported when V8 addons are absent even if a stale local build exists.
  const brokenNapi = layout(t);
  const napiPkgDir = join(brokenNapi.base, 'node_modules', hostPackage);
  mkdirSync(join(napiPkgDir, version), { recursive: true });
  writeFileSync(join(napiPkgDir, 'package.json'), JSON.stringify({ name: hostPackage, version }));
  cpSync(join(root, 'build/compiler.node'), join(napiPkgDir, version, 'compiler.node'));
  writeFileSync(join(napiPkgDir, version, 'compiler-napi.node'), 'not an addon');
  mkdirSync(join(brokenNapi.main, 'build'));
  writeFileSync(join(brokenNapi.main, 'build/compiler-napi.node'), 'not an addon');
  const napiThrown = run(brokenNapi.main, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const { compile } = createRequire(import.meta.url)('./dist/compiler.cjs');
    assert.throws(() => compile('export const answer: number = 42;\\n', { file: 'a.ts' }), error =>
      error.code === 'ERR_DLOPEN_FAILED' && error.addonPackaged === true && error.addonPath.endsWith('compiler-napi.node'));
  `);
  assert.equal(napiThrown.status, 0, napiThrown.stderr);
});

test('the ABI-independent Node-API module addon loads regardless of process.versions.modules', { skip: !built }, () => {
  const result = spawnSync(process.execPath, ['-e', `
    const versions = process.versions;
    for (const modules of ['157', '167', '999', '', undefined]) {
      Object.defineProperty(process, 'versions', { value: { ...versions, modules }, configurable: true });
      const addon = { exports: {} };
      process.dlopen(addon, ${JSON.stringify(join(root, 'build/compiler-napi.node'))});
      if (typeof addon.exports.emitTypeScript !== 'function' ||
          typeof addon.exports.emitDeclarationNative !== 'function' ||
          typeof addon.exports.emitDeclarationsBatchSync !== 'function' ||
          typeof addon.exports.emitDeclarationsBatchAsync !== 'function') {
        throw new Error('missing exports on ABI ' + String(modules));
      }
    }
    console.log('ok');
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.stdout.trim(), 'ok', result.stderr);
});

test('a platform package without the running ABI runs natively via compiler-napi.node', { skip: !built }, t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-future-abi-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, 'node_modules/pulsec');
  const platform = join(base, 'node_modules', hostPackage);
  mkdirSync(join(platform, version), { recursive: true });
  mkdirSync(main, { recursive: true });
  cpSync(join(root, 'dist'), join(main, 'dist'), { recursive: true });
  cpSync(join(root, 'package.json'), join(main, 'package.json'));
  writeFileSync(join(platform, 'package.json'), JSON.stringify({ name: hostPackage, version }));
  // Only the ABI-independent addons exist (simulating Node.js 28 / ABI 157 before V8 prebuilts exist).
  for (const name of abiIndependentAddons) {
    cpSync(join(root, 'build', name), join(platform, version, name));
  }
  const result = run(main, `
    import assert from 'node:assert/strict';
    import { realpathSync } from 'node:fs';
    import { compile, emitDeclaration } from './dist/compiler.mjs';
    import { emitDeclarations, emitDeclarationsSync } from './dist/dts.mjs';
    assert.equal(compile('export const answer: number = 42;\\n').backend, 'pulse');
    assert.equal(compile('import { x } from "./x.js";\\nexport const n: number = x;\\n', { file: 'a.mts' }).backend, 'pulse');
    assert.equal(compile('export const View = () => <i/>;\\n', { file: 'a.tsx' }).backend, 'pulse');
    assert.equal(compile('export enum State { Ready }\\n', { file: 'a.ts', module: 'cjs' }).backend, 'pulse');
    const mapped = compile('export const answer: number = 42;\\n', { file: 'a.mts', sourceMap: true });
    assert.equal(mapped.backend, 'pulse');
    assert.ok(mapped.sourceMap.mappings);
    assert.equal(compile(Buffer.from('export const answer = 42;\\n'), { file: 'a.mjs' }).backend, 'javascript');
    assert.equal(emitDeclaration('export const version: string = "0.1.0";\\n', { file: 'version.ts' }).backend, 'native');
    assert.equal(emitDeclarationsSync([{ file: 'a.ts', source: 'export const x: number = 1;\\n' }])[0].backend, 'native');
    assert.equal((await emitDeclarations([{ file: 'a.ts', source: 'export const x: number = 1;\\n' }]))[0].backend, 'native');
    const loaded = process.report.getReport().sharedObjects
      .filter(p => p.endsWith('.node'))
      .map(p => realpathSync(p).replaceAll('\\\\', '/').split('/').at(-1))
      .sort();
    assert.deepEqual(loaded, ['compiler-napi.node', 'compiler.node']);
  `);
  assert.equal(result.status, 0, result.stderr);
});

// A package built by scripts/build-prebuilt.mts holds the full parser for the other ABIs as well.
const packaged = join(root, 'build/prebuilt', hostPackage.slice('@pulsec/'.length), version);
const otherAbi = ['127', '137', '147'].find(modules => modules !== process.versions.modules &&
  existsSync(join(packaged, 'abi' + modules, 'compiler-module.node')));

test('the full parser built for another Node.js ABI refuses to load', { skip: otherAbi === undefined }, () => {
  const result = spawnSync(process.execPath, ['-e', `
    try {
      process.dlopen({ exports: {} }, ${JSON.stringify(join(packaged, 'abi' + otherAbi, 'compiler-module.node'))});
    } catch (error) {
      console.log(error.code + ' ' + /built for Node\\.js ABI \\d+/.test(error.message));
    }
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.stdout.trim(), 'ERR_DLOPEN_FAILED true', result.stderr);
});

// An embedder can keep the Node.js major and change the ABI, which the local build's path does not name.
test('the full parser refuses an ABI other than the one it was built for, on the same Node.js release', { skip: !built }, () => {
  const result = spawnSync(process.execPath, ['-e', `
    const open = () => process.dlopen({ exports: {} }, ${JSON.stringify(join(root, 'build/compiler-module.node'))});
    const versions = process.versions;
    for (const modules of [String(Number(versions.modules) + 1), versions.modules + '0', '', undefined, 137n]) {
      Object.defineProperty(process, 'versions', { value: { ...versions, modules }, configurable: true });
      try {
        open();
        console.log('opened as ' + String(modules));
      } catch (error) {
        if (error.code !== 'ERR_DLOPEN_FAILED' || !/built for Node\\.js ABI \\d+/.test(error.message)) console.log(error.message);
      }
    }
    Object.defineProperty(process, 'versions', { value: versions, configurable: true });
    open();
    console.log('opened');
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.stdout.trim(), 'opened', result.stderr);
});
