#!/usr/bin/env node
/**
 * Idempotently publishes the `@pulsec/*` workspace packages to npm in dependency order:
 *   1. @pulsec/vite
 *   2. @pulsec/vitest (depends on @pulsec/vite)
 *   3. @pulsec/node
 *   4. @pulsec/dts
 *
 * Skips any package whose exact `<name>@<version>` is already present on the npm registry,
 * making reruns safe under GitHub Actions Trusted Publisher (OIDC) or token-based initial publishes.
 *
 * Usage:
 *   node scripts/publish-packages.mjs [--provenance] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const useProvenance = process.argv.includes('--provenance');
const dryRun = process.argv.includes('--dry-run');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

// Order matters: @pulsec/vitest depends on @pulsec/vite.
// Note: @pulsec/minifier and @pulsec/bundler are added after their initial token-based npm publish
// (Trusted Publisher OIDC requires packages to already exist on npm).
const PACKAGES = [
  'packages/vite',
  'packages/vitest',
  'packages/node',
  'packages/dts',
  'packages/analyzer',
];

function isAlreadyPublished(name, version) {
  const spec = `${name}@${version}`;
  const res = spawnSync(npmBin, ['view', spec, 'version', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const text = (res.stdout || '').trim();
  if (res.status !== 0) {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.code === 'E404') return false;
    } catch {
      // fall through
    }
    throw new Error(`npm view ${spec} failed (exit ${res.status}): ${res.stderr || text}`);
  }
  return text.length > 0;
}

for (const rel of PACKAGES) {
  const pkgDir = path.join(rootDir, rel);
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const { name, version } = manifest;
  if (!name || !version) {
    throw new Error(`Invalid package.json in ${rel}`);
  }
  if (!fs.existsSync(path.join(pkgDir, 'LICENSE'))) {
    throw new Error(`Missing LICENSE in ${rel}`);
  }
  if (isAlreadyPublished(name, version)) {
    console.log(`[publish-packages] skip ${name}@${version} (already on npm)`);
    continue;
  }
  const args = ['publish', '--access', 'public'];
  if (useProvenance) args.push('--provenance');
  if (dryRun) args.push('--dry-run');
  console.log(`[publish-packages] publishing ${name}@${version}${dryRun ? ' (dry-run)' : ''} ...`);
  const res = spawnSync(npmBin, args, {
    cwd: pkgDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
