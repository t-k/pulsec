import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sourceBuildNeeded } from '../scripts/install.mts';
import {
  mainTarballTarget, publishedManifest, registryDefects, registryIntegrity, stagePlatformPackage, tarballIntegrity, unpackedDefects,
} from '../scripts/publish-prebuilt.mts';
import {
  abiDependentAddons, abiIndependentAddons, addons, checkBinary, nodeAbis, optionalDependencies, packageFiles,
  packageManifest, packageName, prebuiltExecutables, publishPlan, targetPackageFiles, targets,
} from '../scripts/prebuilt-targets.mts';

const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const names = targets.map(packageName);

test('every supported Node.js release line has one pinned ABI', () => {
  assert.deepEqual(nodeAbis.map(abi => [abi.modules, abi.version]), [['127', '22.18.0'], ['137', '24.11.0'], ['147', '26.0.0']]);
  for (const abi of nodeAbis) {
    assert.match(abi.headers, /^[0-9a-f]{64}$/);
    // One import library per Windows architecture that is built.
    assert.deepEqual(Object.keys(abi.libraries).sort(), targets.filter(target => target.os === 'win32').map(target => target.cpu).sort());
    for (const digest of Object.values(abi.libraries)) assert.match(digest, /^[0-9a-f]{64}$/);
  }
  // The pinned releases are the oldest ones the engines range admits on each line.
  assert.equal(root.engines.node, '^22.18.0 || >=24.11.0');
});

test('a platform package holds the Node-API addons once and the V8 addons per ABI, all under the release', () => {
  assert.deepEqual(packageFiles('1.2.3'), [
    '1.2.3/compiler.node',
    '1.2.3/compiler-napi.node',
    '1.2.3/abi127/compiler-module.node', '1.2.3/abi127/compiler-js.node',
    '1.2.3/abi137/compiler-module.node', '1.2.3/abi137/compiler-js.node',
    '1.2.3/abi147/compiler-module.node', '1.2.3/abi147/compiler-js.node',
  ]);
  assert.equal(packageFiles('1.2.3').length, abiIndependentAddons.length + nodeAbis.length * abiDependentAddons.length);
});

test('a platform manifest restricts installation to its system and follows the main version', () => {
  const musl = packageManifest(targets.find(target => target.name === 'linux-x64-musl'), root);
  assert.equal(musl.name, '@pulsec/linux-x64-musl');
  assert.equal(musl.version, root.version);
  assert.deepEqual([musl.os, musl.cpu, musl.libc], [['linux'], ['x64'], ['musl']]);
  assert.deepEqual(musl.files, targetPackageFiles(targets.find(target => target.name === 'linux-x64-musl'), root.version));
  assert.equal(musl.files.includes(root.version + '/' + checkBinary), true);
  assert.equal(musl.engines, root.engines);
  assert.equal(musl.license, 'Apache-2.0');
  const mac = packageManifest(targets.find(target => target.name === 'darwin-arm64'), root);
  assert.deepEqual([mac.os, mac.cpu], [['darwin'], ['arm64']]);
  assert.equal('libc' in mac, false);
  assert.equal(mac.files.includes(root.version + '/' + checkBinary), true);
  const win = packageManifest(targets.find(target => target.name === 'win32-x64-msvc'), root);
  assert.deepEqual(win.files, packageFiles(root.version));
  assert.equal(win.files.includes(root.version + '/' + checkBinary), false);
  // An install script or an exports map would keep the loader from the files.
  for (const manifest of [musl, mac, win]) {
    assert.equal('scripts' in manifest, false);
    assert.equal('exports' in manifest, false);
  }
  assert.equal(new Set(names).size, targets.length);
});

test('the main package depends on every platform package at exactly its own version', () => {
  assert.deepEqual(optionalDependencies('1.2.3'), Object.fromEntries(names.map(name => [name, '1.2.3'])));
});

test('the main package is published last, and what the registry has is skipped', () => {
  const at = name => name + '@1.2.3';
  assert.deepEqual(publishPlan('1.2.3', new Set()), [...names, 'pulsec']);
  assert.deepEqual(publishPlan('1.2.3', new Set(names.slice(0, 2).map(at))), [...names.slice(2), 'pulsec']);
  assert.deepEqual(publishPlan('1.2.3', new Set(names.map(at))), ['pulsec']);
  assert.deepEqual(publishPlan('1.2.3', new Set([...names, 'pulsec'].map(at))), []);
  // Another version on the registry says nothing about this one.
  assert.deepEqual(publishPlan('1.2.3', new Set([...names, 'pulsec'].map(name => name + '@1.2.2'))), [...names, 'pulsec']);
  // Every subset of published platform packages leaves the main package at the end.
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const published = new Set(names.filter((_, index) => mask >> index & 1).map(at));
    const plan = publishPlan('1.2.3', published);
    assert.equal(plan.at(-1), 'pulsec');
    assert.deepEqual(plan.slice(0, -1), names.filter(name => !published.has(at(name))));
  }
});

const repository = fileURLToPath(new URL('..', import.meta.url));
const mac = targets.find(target => target.name === 'darwin-arm64');
const macFiles = targetPackageFiles(mac, root.version);

// A directory as scripts/build-prebuilt.mts leaves it, changed by `alter` before it is staged.
function staged(t, alter = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-publish-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const built = join(base, 'built');
  for (const file of macFiles) {
    mkdirSync(dirname(join(built, file)), { recursive: true });
    writeFileSync(join(built, file), 'binary of ' + file);
  }
  writeFileSync(join(built, 'package.json'), JSON.stringify(packageManifest(mac, root)));
  alter(built);
  const output = join(base, 'staged');
  return { output, stage: () => stagePlatformPackage(mac, root, built, output, repository) };
}

function tree(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ?
    tree(join(directory, entry.name), prefix + entry.name + '/') : [prefix + entry.name]).sort();
}

test('a staged platform package holds the release manifest and the release binaries, and nothing the build added', t => {
  const { output, stage } = staged(t, built => {
    // What a build must not be able to pass on to the registry.
    writeFileSync(join(built, 'package.json'), JSON.stringify({ ...packageManifest(mac, root),
      scripts: { install: 'node steal.js' }, publishConfig: { registry: 'https://example.invalid/' } }));
    writeFileSync(join(built, 'steal.js'), '');
    writeFileSync(join(built, root.version, 'extra.node'), 'x');
    mkdirSync(join(built, '0.0.1'));
    writeFileSync(join(built, '0.0.1', 'compiler.node'), 'x');
  });
  stage();
  assert.deepEqual(tree(output), [...macFiles, 'LICENSE', 'README.md', 'package.json'].sort());
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'package.json'), 'utf8')), packageManifest(mac, root));
  for (const file of macFiles) {
    assert.equal(readFileSync(join(output, file), 'utf8'), 'binary of ' + file);
  }
  assert.equal(readFileSync(join(output, 'LICENSE'), 'utf8'), readFileSync(join(repository, 'LICENSE'), 'utf8'));
});

test('a missing, empty or linked binary stops the staging of its package', t => {
  for (const file of macFiles) {
    const absent = staged(t, built => rmSync(join(built, file)));
    assert.throws(absent.stage, { message: `darwin-arm64: ${file} is missing` });
    const empty = staged(t, built => writeFileSync(join(built, file), ''));
    assert.throws(empty.stage, { message: `darwin-arm64: ${file} is not a binary` });
    const linked = staged(t, built => {
      rmSync(join(built, file));
      symlinkSync('/etc/hosts', join(built, file));
    });
    assert.throws(linked.stage, { message: `darwin-arm64: ${file} is not a binary` });
    const directory = staged(t, built => {
      rmSync(join(built, file));
      mkdirSync(join(built, file));
    });
    assert.throws(directory.stage, { message: `darwin-arm64: ${file} is not a binary` });
  }
});

test('staging replaces what an earlier run left', t => {
  const { output, stage } = staged(t);
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'leftover.js'), '');
  stage();
  assert.equal(existsSync(join(output, 'leftover.js')), false);
});

test('the published main manifest adds the platform packages and changes nothing else', () => {
  const published = publishedManifest(root);
  assert.deepEqual(published.optionalDependencies, optionalDependencies(root.version));
  const { optionalDependencies: _, ...rest } = published;
  assert.deepEqual(rest, root);
  // The development manifest is not what was changed.
  assert.equal('optionalDependencies' in root, false);
  assert.deepEqual(publishedManifest({ ...root, optionalDependencies: { other: '1.0.0' } }).optionalDependencies,
    { other: '1.0.0', ...optionalDependencies(root.version) });
});

test('the integrity of a tarball is the one npm records', () => {
  // The SHA-512 of the empty input, as `npm view <package> dist.integrity` would print it.
  assert.equal(tarballIntegrity(Buffer.alloc(0)),
    'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==');
});

test('a version on the registry is continued from only when it is this very build', () => {
  const local = new Map([...names, 'pulsec'].map(name => [name, 'sha512-' + name]));
  assert.deepEqual(registryDefects(local, new Map()), []);
  assert.deepEqual(registryDefects(local, new Map(local)), []);
  assert.deepEqual(registryDefects(local, new Map([[names[0], 'sha512-' + names[0]]])), []);
  for (const name of local.keys()) {
    // One package from another build, however many match, stops the release before anything is published.
    const registry = new Map(local).set(name, 'sha512-other');
    assert.deepEqual(registryDefects(local, registry), [`${name}: the registry has sha512-other, this build is sha512-${name}`]);
    assert.deepEqual(registryDefects(local, new Map([[name, 'sha512-other']])).length, 1);
  }
  // A main package published before its platform packages existed has no dependencies on them, so
  // its tarball differs from this build's.
  assert.deepEqual(registryDefects(local, new Map([['pulsec', 'sha512-without-platforms']])),
    ['pulsec: the registry has sha512-without-platforms, this build is sha512-pulsec']);
});

// A directory as a platform tarball unpacks, changed by `alter` before it is examined.
function unpacked(t, alter = () => {}) {
  const { output, stage } = staged(t);
  stage();
  alter(output);
  return unpackedDefects('darwin-arm64', output, packageManifest(mac, root), [...macFiles, 'README.md', 'LICENSE']);
}

test('an unpacked tarball of this release has no defect', t => {
  assert.deepEqual(unpacked(t), []);
});

test('a tarball with a file added, removed, emptied, linked or a changed manifest is not this release', t => {
  const file = packageFiles(root.version)[1];
  assert.deepEqual(unpacked(t, output => writeFileSync(join(output, 'steal.js'), 'x')),
    ['darwin-arm64: steal.js is not part of the package']);
  assert.deepEqual(unpacked(t, output => writeFileSync(join(output, root.version, 'extra.node'), 'x')),
    [`darwin-arm64: ${root.version}/extra.node is not part of the package`]);
  assert.deepEqual(unpacked(t, output => rmSync(join(output, file))), [`darwin-arm64: ${file} is missing`]);
  assert.deepEqual(unpacked(t, output => rmSync(join(output, 'LICENSE'))), ['darwin-arm64: LICENSE is missing']);
  assert.deepEqual(unpacked(t, output => writeFileSync(join(output, file), '')), [`darwin-arm64: ${file} is empty`]);
  assert.deepEqual(unpacked(t, output => {
    rmSync(join(output, file));
    symlinkSync('/etc/hosts', join(output, file));
  }), [`darwin-arm64: ${file} is not a regular file`]);
  for (const change of [{ scripts: { install: 'node steal.js' } }, { version: '0.0.1' }, { os: ['linux'] },
    { publishConfig: { registry: 'https://example.invalid/' } }, { files: undefined }]) {
    assert.deepEqual(unpacked(t, output => writeFileSync(join(output, 'package.json'),
      JSON.stringify({ ...packageManifest(mac, root), ...change }))), ['darwin-arm64: the manifest is not the one of this release']);
  }
  assert.deepEqual(unpacked(t, output => writeFileSync(join(output, 'package.json'), '{')),
    ['darwin-arm64: the manifest is not the one of this release']);
  assert.deepEqual(unpacked(t, output => rmSync(join(output, 'package.json'))), ['darwin-arm64: package.json is missing']);
});

test('a file of the main tarball must have the bytes of this checkout', t => {
  const { output, stage } = staged(t);
  stage();
  const files = [...macFiles, 'README.md', 'LICENSE'];
  const check = contents => unpackedDefects('pulsec', output, packageManifest(mac, root), files, contents);
  assert.deepEqual(check(new Map([['LICENSE', readFileSync(join(repository, 'LICENSE'))]])), []);
  assert.deepEqual(check(new Map([['LICENSE', Buffer.from('another licence')]])), ['pulsec: LICENSE differs from this release']);
});

test('the registry answers with an integrity, with no such version, or the release does not start', () => {
  const integrity = 'sha512-dmmJwxpPigkaVI5H1JzdqRZVwF8krCPH44uqdObAw4pbGd1rxWzRzWZxYs6qYtRpuJNTCiibLG1vPL2F2xArmA==';
  const view = (status, answer) => registryIntegrity('pulsec@1.2.3', status, typeof answer === 'string' ? answer : JSON.stringify(answer));
  assert.equal(view(0, { version: '1.2.3', 'dist.integrity': integrity }), integrity);
  // A package or a version that the registry does not have, as npm 11 and as older releases say it.
  assert.equal(view(1, { error: { code: 'E404', summary: 'No match found for version 1.2.3' } }), undefined);
  assert.equal(view(0, ''), undefined);
  assert.equal(view(0, '\n'), undefined);
  // A version that is there without a usable integrity cannot be compared, so nothing may be published around it.
  for (const answer of [{ version: '1.2.3' }, { version: '1.2.3', 'dist.integrity': '' }, { version: '1.2.3', 'dist.integrity': 'sha1-abc' },
    { 'dist.integrity': 7 }, '"1.2.3"', '[]']) {
    assert.throws(() => view(0, answer), { message: 'npm view pulsec@1.2.3 gave no usable integrity' });
  }
  // Any other failure leaves the registry unknown. A message that mentions E404 is not the code.
  assert.throws(() => view(1, { error: { code: 'E500', summary: 'not E404' } }), { message: 'npm view pulsec@1.2.3 failed: E500' });
  assert.throws(() => view(1, { error: { code: 'ETIMEDOUT' } }), { message: 'npm view pulsec@1.2.3 failed: ETIMEDOUT' });
  assert.throws(() => view(1, ''), { message: 'npm view pulsec@1.2.3 failed: no error code' });
  assert.throws(() => view(1, 'npm error code E404'), { message: 'npm view pulsec@1.2.3 did not answer in JSON' });
  assert.throws(() => view(0, 'not json'), { message: 'npm view pulsec@1.2.3 did not answer in JSON' });
});

test('the main tarball that is published comes from a target that is built', () => {
  assert.ok(targets.some(target => target.name === mainTarballTarget));
});

test('the install skips source builds when the ABI-independent Node-API addons load from a platform package', () => {
  const all = () => ({});
  assert.equal(sourceBuildNeeded({}, all), false);
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '1' }, all), true);
  // Only the exact value asks for a source build.
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '0' }, all), false);
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '' }, all), false);
  // A future Node.js ABI without prebuilt V8 addons still skips building when the N-API addons load.
  assert.equal(sourceBuildNeeded({}, name => abiIndependentAddons.includes(name) ? {} : undefined), false);
  for (const missing of abiIndependentAddons) {
    const asked = [];
    const open = name => { asked.push(name); return name === missing ? undefined : {}; };
    assert.equal(sourceBuildNeeded({}, open), true, missing);
    assert.ok(asked.includes(missing));
  }
  assert.equal(sourceBuildNeeded({}, () => { throw new Error('broken resolver'); }), true);
  assert.equal(sourceBuildNeeded({}, () => undefined), true);
});

test('the published main package carries the compiled install script, the lookup file and the sources of a fallback build', () => {
  // No lifecycle install script in package.json so pnpm v10+ installs cleanly with zero build-script warnings.
  assert.equal(root.scripts.install, undefined);
  assert.equal(root.scripts.postinstall, undefined);
  for (const file of ['dist/', 'native/compiler/', 'native/runtime/']) {
    assert.ok(root.files.includes(file), file);
  }
  for (const compiled of ['dist/scripts/install.mjs', 'dist/scripts/build-compiler.mjs', 'dist/scripts/native-simd-source.mjs']) {
    assert.ok(existsSync(join(repository, compiled)), compiled);
  }
  // The platform packages enter the manifest at publication, so that a development install does not ask for them.
  assert.equal('optionalDependencies' in root, false);
});

// pnpm and other linking package managers run the script through a path that is not the file's real one,
// and Node.js refuses to type-strip .mts files inside node_modules/ (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING).
test('the compiled install script acts when started through a symbolic link inside node_modules', { skip: process.platform === 'win32' }, t => {
  const base = mkdtempSync(join(tmpdir(), 'pulsec-install-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const realPkg = join(base, 'real', 'node_modules', 'pulsec');
  for (const file of ['dist/scripts/install.mjs', 'dist/compiler-addon.cjs']) {
    mkdirSync(dirname(join(realPkg, file)), { recursive: true });
    writeFileSync(join(realPkg, file), readFileSync(join(repository, file)));
  }
  writeFileSync(join(realPkg, 'package.json'), '{"type":"module"}');
  // The build it must start is this stand-in, which leaves a mark at the package root.
  writeFileSync(join(realPkg, 'dist/scripts/build-compiler.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('../../built', import.meta.url), '');\n`);
  symlinkSync(realPkg, join(base, 'link'));
  for (const directory of [realPkg, join(base, 'link')]) {
    rmSync(join(realPkg, 'built'), { force: true });
    const result = spawnSync(process.execPath, ['dist/scripts/install.mjs'], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, PULSEC_BUILD_FROM_SOURCE: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(realPkg, 'built')), true, directory);
  }
});
