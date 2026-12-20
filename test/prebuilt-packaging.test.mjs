import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  addons, checkBinary, optionalDependencies, packageFiles, packageManifest, packageName,
  prebuiltExecutables, targetPackageFiles, targets,
} from '../scripts/prebuilt-targets.mjs';
import { publishedManifest } from '../scripts/publish-prebuilt.mjs';

const require = createRequire(import.meta.url);
const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const checkPkg = JSON.parse(readFileSync(new URL('../packages/check/package.json', import.meta.url), 'utf8'));
const { version: addonLoaderVersion } = require('../src/compiler-addon.cjs');

test('all POSIX targets include pulsec-check-c while win32 targets omit it and packageFiles stays .node-only', () => {
  const posixTargets = targets.filter(target => target.os !== 'win32');
  const winTargets = targets.filter(target => target.os === 'win32');
  assert.equal(posixTargets.length, 6);
  assert.equal(winTargets.length, 2);

  // packageFiles() is passed to process.dlopen() and must only ever contain .node addons.
  const addonFiles = packageFiles(root.version);
  assert.ok(addonFiles.every(file => file.endsWith('.node')));
  assert.ok(addons.every(name => name.endsWith('.node')));
  assert.equal(addonFiles.some(file => file.endsWith('/' + checkBinary)), false);

  const checkRelPath = `${root.version}/${checkBinary}`;
  for (const target of posixTargets) {
    assert.deepEqual(prebuiltExecutables(target), [checkBinary], target.name);
    const files = targetPackageFiles(target, root.version);
    assert.equal(files.includes(checkRelPath), true, `${target.name} missing ${checkRelPath}`);
    assert.deepEqual(packageManifest(target, root).files, files, target.name);
  }
  for (const target of winTargets) {
    assert.deepEqual(prebuiltExecutables(target), [], target.name);
    const files = targetPackageFiles(target, root.version);
    assert.equal(files.includes(checkRelPath), false, `${target.name} should not include ${checkRelPath}`);
    assert.deepEqual(packageManifest(target, root).files, addonFiles, target.name);
  }
});

test('release versions and optionalDependencies stay in sync across root, loaders, and @pulsec/check', () => {
  // Root package.json version matches loader constants.
  assert.equal(addonLoaderVersion, root.version);
  const compilerEntry = readFileSync(new URL('../src/compiler.cjs', import.meta.url), 'utf8');
  assert.equal(/^const version = '([^']+)';$/m.exec(compilerEntry)?.[1], root.version);

  // Published root manifest includes all 8 platform packages at root.version.
  assert.deepEqual(publishedManifest(root).optionalDependencies, optionalDependencies(root.version));

  // @pulsec/check optionalDependencies includes exactly the 6 POSIX platform packages at root.version.
  const expectedCheckOptional = Object.fromEntries(
    targets
      .filter(target => prebuiltExecutables(target).includes(checkBinary))
      .map(target => [packageName(target), root.version]),
  );
  assert.deepEqual(checkPkg.optionalDependencies, expectedCheckOptional);
});
