#!/usr/bin/env node
/**
 * Idempotently publishes the `@pulsec/*` workspace packages to npm in dependency order:
 *   1. @pulsec/vite
 *   2. @pulsec/vitest (depends on @pulsec/vite)
 *   3. @pulsec/node
 *   4. @pulsec/dts
 *   5. @pulsec/analyzer
 *   6. @pulsec/minifier
 *   7. @pulsec/css
 *   8. @pulsec/bundler (depends on @pulsec/analyzer, @pulsec/css and @pulsec/minifier)
 *   9. @pulsec/check
 *   10. @pulsec/lint (depends on @pulsec/check)
 *   11. @pulsec/lsp (depends on @pulsec/analyzer, @pulsec/check and @pulsec/lint)
 *
 * Skips any package whose exact `<name>@<version>` is already present on the npm registry
 * with matching `dist.integrity` (failing if the published tarball differs),
 * making reruns safe under GitHub Actions Trusted Publisher (OIDC) or token-based initial publishes.
 *
 * Usage:
 *   node scripts/publish-packages.mts [--provenance] [--dry-run]
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkOptionalDependencies } from './prebuilt-targets.mts';

export function publishedCheckManifest(manifest, rootVersion) {
  return {
    ...manifest,
    optionalDependencies: {
      ...(manifest.optionalDependencies ?? {}),
      ...checkOptionalDependencies(rootVersion),
    },
  };
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const useProvenance = process.argv.includes('--provenance');
const dryRun = process.argv.includes('--dry-run');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

// Order matters: @pulsec/vitest depends on @pulsec/vite; @pulsec/bundler depends on @pulsec/analyzer, @pulsec/css and @pulsec/minifier; @pulsec/lint depends on @pulsec/check.
const PACKAGES = [
  'packages/vite',
  'packages/vitest',
  'packages/node',
  'packages/test',
  'packages/dts',
  'packages/analyzer',
  'packages/minifier',
  'packages/wasm',
  'packages/css',
  'packages/bundler',
  'packages/check',
  'packages/lint',
  'packages/lsp',
];

function publishedIntegrity(name, version) {
  const spec = `${name}@${version}`;
  const res = spawnSync(npmBin, ['view', spec, 'dist.integrity', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const text = (res.stdout || '').trim();
  if (res.status !== 0) {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.code === 'E404') return null;
    } catch {
      // fall through
    }
    throw new Error(`npm view ${spec} failed (exit ${res.status}): ${res.stderr || text}`);
  }
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return text;
  }
}

function localTarballIntegrity(pkgDir) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-pack-'));
  try {
    const res = spawnSync(npmBin, ['pack', '--pack-destination', tmpDir, '--json'], {
      cwd: pkgDir,
      env: { ...process.env, PULSEC_TS_BOOTSTRAP: '1' },
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (res.status !== 0) {
      throw new Error(`npm pack failed in ${pkgDir}: ${res.stderr || res.stdout}`);
    }
    const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tgz'));
    if (files.length !== 1) {
      throw new Error(`Expected 1 tarball from npm pack in ${pkgDir}, got ${files.length}`);
    }
    const bytes = fs.readFileSync(path.join(tmpDir, files[0]));
    return 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const rootManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  for (const rel of PACKAGES) {
    const pkgDir = path.join(rootDir, rel);
    const manifestPath = path.join(pkgDir, 'package.json');
    const originalRaw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(originalRaw);
    const { name, version } = manifest;
    if (!name || !version) {
      throw new Error(`Invalid package.json in ${rel}`);
    }
    if (!fs.existsSync(path.join(pkgDir, 'LICENSE'))) {
      throw new Error(`Missing LICENSE in ${rel}`);
    }
    const injected = name === '@pulsec/check';
    if (injected) {
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(publishedCheckManifest(manifest, rootManifest.version), null, 2) + '\n',
      );
    }
    try {
      const existingIntegrity = publishedIntegrity(name, version);
      if (existingIntegrity !== null) {
        if (name === '@pulsec/wasm') {
          console.log(`[publish-packages] skip ${name}@${version} (already on npm; wasm binary is toolchain-dependent)`);
          continue;
        }
        const expectedIntegrity = localTarballIntegrity(pkgDir);
        if (existingIntegrity !== expectedIntegrity) {
          throw new Error(
            `[publish-packages] integrity mismatch for already-published ${name}@${version}: ` +
            `registry=${existingIntegrity}, local=${expectedIntegrity}`
          );
        }
        console.log(`[publish-packages] skip ${name}@${version} (already on npm with matching integrity)`);
        continue;
      }
      const args = ['publish', '--access', 'public'];
      if (useProvenance) args.push('--provenance');
      if (dryRun) args.push('--dry-run');
      console.log(`[publish-packages] publishing ${name}@${version}${dryRun ? ' (dry-run)' : ''} ...`);
      const res = spawnSync(npmBin, args, {
        cwd: pkgDir,
        env: { ...process.env, PULSEC_TS_BOOTSTRAP: '1' },
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
      if (res.status !== 0) {
        process.exit(res.status ?? 1);
      }
    } finally {
      if (injected) {
        fs.writeFileSync(manifestPath, originalRaw);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
