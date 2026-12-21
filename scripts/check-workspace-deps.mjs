#!/usr/bin/env node
/**
 * Verifies that every internal dependency on `pulsec` or `@pulsec/*` in
 * `packages/<name>/package.json` specifies a range matching the current workspace
 * version (`^<version>` or exact `<version>`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEP_SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

/**
 * Checks workspace internal dependency versions under `rootDir`.
 * Returns `{ ok, checked, errors }`.
 */
export function checkWorkspaceDeps(rootDir) {
  const rootPkgPath = path.join(rootDir, 'package.json');
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const versions = new Map();
  if (rootPkg?.name && rootPkg?.version) {
    versions.set(rootPkg.name, rootPkg.version);
  }

  const packagesDir = path.join(rootDir, 'packages');
  const entries = fs.existsSync(packagesDir)
    ? fs.readdirSync(packagesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
    : [];

  const manifests = [];
  for (const entry of entries) {
    const manifestPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest?.name && manifest?.version) {
      versions.set(manifest.name, manifest.version);
    }
    manifests.push({ rel: ['packages', entry.name, 'package.json'].join('/'), manifest });
  }

  const errors = [];
  let checked = 0;

  for (const { rel, manifest } of manifests) {
    for (const section of DEP_SECTIONS) {
      const deps = manifest[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [depName, range] of Object.entries(deps)) {
        if (!versions.has(depName)) {
          if (depName.startsWith('@pulsec/')) {
            checked++;
            errors.push(`${rel} (${section}): unknown internal package "${depName}"`);
          }
          continue;
        }
        checked++;
        const expected = versions.get(depName);
        if (range !== `^${expected}` && range !== expected) {
          errors.push(
            `${rel} (${section}): "${depName}" is "${range}", expected "^${expected}" or "${expected}"`
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, checked, errors };
}

function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkWorkspaceDeps(rootDir);
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`[check-workspace-deps] ${err}`);
    }
    process.exit(1);
  }
  console.log(`[check-workspace-deps] OK: verified ${result.checked} internal workspace dependencies`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
