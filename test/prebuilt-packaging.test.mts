import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  addons, checkBinary, checkOptionalDependencies, optionalDependencies, packageFiles,
  packageManifest, prebuiltExecutables, targetPackageFiles, targets,
} from '../scripts/prebuilt-targets.mts';
import { publishedCheckManifest } from '../scripts/publish-packages.mts';
import { publishedManifest } from '../scripts/publish-prebuilt.mts';
import { PREBUILT_RELEASE_VERSION } from '../packages/check/dist/ts7-native.mjs';

const require = createRequire(import.meta.url);
const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const checkPkg = JSON.parse(readFileSync(new URL('../packages/check/package.json', import.meta.url), 'utf8'));
const { version: addonLoaderVersion } = require('../dist/compiler-addon.cjs');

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
  // Root package.json version matches loader constants and @pulsec/check prebuilt constant.
  assert.equal(addonLoaderVersion, root.version);
  assert.equal(PREBUILT_RELEASE_VERSION, root.version);
  const compilerEntry = readFileSync(new URL('../dist/compiler.cjs', import.meta.url), 'utf8');
  assert.equal(/^const version = '([^']+)';$/m.exec(compilerEntry)?.[1], root.version);

  // Published root manifest includes all 8 platform packages at root.version.
  assert.deepEqual(publishedManifest(root).optionalDependencies, optionalDependencies(root.version));

  // On-disk @pulsec/check package.json must NOT list unpublished @pulsec/<platform> packages
  // (npm sbom --package-lock-only rejects unpublished workspace optionalDependencies).
  assert.equal(checkPkg.optionalDependencies, undefined);

  // Published @pulsec/check manifest injects exactly the 6 POSIX platform packages at root.version.
  assert.deepEqual(
    publishedCheckManifest(checkPkg, root.version).optionalDependencies,
    checkOptionalDependencies(root.version),
  );
});

test('npm sbom --package-lock-only succeeds cleanly (release inventory gate)', () => {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmBin, ['sbom', '--package-lock-only', '--sbom-format=cyclonedx'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('release workflow typechecks declarations via tsconfig.declarations.json (avoids TS5112)', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /tsconfig\.declarations\.json/);
  assert.doesNotMatch(workflow, /tsc --noEmit --strict --target esnext --module nodenext/);
});

test('pre-commit hook guards c-native edits with corpus-smoke --all', () => {
  const hook = readFileSync(new URL('../.githooks/pre-commit', import.meta.url), 'utf8');
  assert.match(hook, /corpus-smoke\.mts --all/);
});
