import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sourceBuildNeeded } from '../scripts/install.mjs';
import { packageDefects } from '../scripts/publish-prebuilt.mjs';
import {
  addons, nodeAbis, optionalDependencies, packageFiles, packageManifest, packageName, publishPlan, targets,
} from '../scripts/prebuilt-targets.mjs';

const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const names = targets.map(packageName);

test('every supported Node.js release line has one pinned ABI', () => {
  assert.deepEqual(nodeAbis.map(abi => [abi.modules, abi.version]), [['127', '22.18.0'], ['137', '24.11.0'], ['147', '26.0.0']]);
  for (const abi of nodeAbis) assert.match(abi.headers, /^[0-9a-f]{64}$/);
  // The pinned releases are the oldest ones the engines range admits on each line.
  assert.equal(root.engines.node, '^22.18.0 || >=24.11.0');
});

test('a platform package holds the Node-API addon once and the V8 addons per ABI', () => {
  assert.deepEqual(packageFiles(), [
    'compiler.node',
    'abi127/compiler-module.node', 'abi127/compiler-js.node',
    'abi137/compiler-module.node', 'abi137/compiler-js.node',
    'abi147/compiler-module.node', 'abi147/compiler-js.node',
  ]);
  assert.equal(packageFiles().length, 1 + nodeAbis.length * (addons.length - 1));
});

test('a platform manifest restricts installation to its system and follows the main version', () => {
  const musl = packageManifest(targets.find(target => target.name === 'linux-x64-musl'), root);
  assert.equal(musl.name, '@pulsec/linux-x64-musl');
  assert.equal(musl.version, root.version);
  assert.deepEqual([musl.os, musl.cpu, musl.libc], [['linux'], ['x64'], ['musl']]);
  assert.deepEqual(musl.files, packageFiles());
  assert.equal(musl.engines, root.engines);
  assert.equal(musl.license, 'Apache-2.0');
  const mac = packageManifest(targets.find(target => target.name === 'darwin-arm64'), root);
  assert.deepEqual([mac.os, mac.cpu], [['darwin'], ['arm64']]);
  assert.equal('libc' in mac, false);
  // An install script or an exports map would keep the loader from the files.
  for (const manifest of [musl, mac]) {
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

function builtPackages() {
  const files = new Map();
  for (const target of targets) {
    files.set(target.name + '/package.json', JSON.stringify(packageManifest(target, root)));
    for (const file of packageFiles()) files.set(target.name + '/' + file, '');
  }
  return files;
}

test('complete packages of this version have no defect', () => {
  const files = builtPackages();
  assert.deepEqual(packageDefects(root, file => files.get(file)), []);
});

test('a missing package, a missing binary and a stale manifest each stop the release', () => {
  const absent = builtPackages();
  for (const key of [...absent.keys()]) if (key.startsWith('linux-x64-gnu/')) absent.delete(key);
  assert.deepEqual(packageDefects(root, file => absent.get(file)), ['linux-x64-gnu: no package was built']);

  for (const file of packageFiles()) {
    const partial = builtPackages();
    partial.delete('darwin-x64/' + file);
    assert.deepEqual(packageDefects(root, name => partial.get(name)), [`darwin-x64: ${file} is missing`]);
  }

  for (const [field, value] of [['version', '0.0.1'], ['name', '@pulsec/darwin-x64'], ['os', ['linux']],
    ['cpu', ['x64']], ['libc', ['glibc']], ['files', ['compiler.node']]]) {
    const stale = builtPackages();
    const target = targets.find(target => target.name === 'darwin-arm64');
    stale.set('darwin-arm64/package.json', JSON.stringify({ ...packageManifest(target, root), [field]: value }));
    const defects = packageDefects(root, file => stale.get(file));
    assert.equal(defects.length, 1, field);
    assert.match(defects[0], new RegExp('^darwin-arm64: ' + field + ' is '));
  }
});

test('the install builds from source unless every addon loads from a platform package', () => {
  const all = () => ({});
  assert.equal(sourceBuildNeeded({}, all), false);
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '1' }, all), true);
  // Only the exact value asks for a source build.
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '0' }, all), false);
  assert.equal(sourceBuildNeeded({ PULSEC_BUILD_FROM_SOURCE: '' }, all), false);
  for (const missing of addons) {
    const asked = [];
    const open = name => { asked.push(name); return name === missing ? undefined : {}; };
    assert.equal(sourceBuildNeeded({}, open), true, missing);
    assert.ok(asked.includes(missing));
  }
  assert.equal(sourceBuildNeeded({}, () => { throw new Error('broken resolver'); }), true);
  assert.equal(sourceBuildNeeded({}, () => undefined), true);
});

test('the published main package carries the install script, the lookup file and the sources of a fallback build', () => {
  assert.equal(root.scripts.install, 'node scripts/install.mjs');
  for (const file of ['scripts/install.mjs', 'scripts/build-compiler.mjs', 'scripts/native-simd-source.mjs',
    'src/compiler*.cjs', 'native/compiler/', 'native/runtime/']) {
    assert.ok(root.files.includes(file), file);
  }
  // The platform packages enter the manifest at publication, so that a development install does not ask for them.
  assert.equal('optionalDependencies' in root, false);
});
