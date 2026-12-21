// Runs on `npm install pulsec`. A prebuilt platform package whose ABI-independent Node-API addons
// load on this Node.js needs no source build (V8 addons for supported ABIs are loaded automatically
// when present, and newer Node.js ABIs fall back to compiler-napi.node without a C++ toolchain).
// Any system without a matching platform package builds from source, as does PULSEC_BUILD_FROM_SOURCE=1.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreAddons = ['compiler.node', 'compiler-napi.node'];

export function sourceBuildNeeded(environment, openPrebuilt) {
  if (environment.PULSEC_BUILD_FROM_SOURCE === '1') return true;
  return !coreAddons.every(name => {
    try {
      return openPrebuilt(name) !== undefined;
    } catch {
      return false;
    }
  });
}

// Not a comparison of paths: a package manager can start this file through a link.
if (import.meta.main) {
  const selfPath = fileURLToPath(import.meta.url);
  const here = dirname(selfPath);
  const rootDir = basename(dirname(here)) === 'dist' ? resolve(here, '..', '..') : resolve(here, '..');
  const addonLoaderPath = join(rootDir, 'dist', 'compiler-addon.cjs');
  const buildTsScript = join(rootDir, 'scripts', 'build-ts.mts');
  const addonLoaderSource = join(rootDir, 'src', 'compiler-addon.cts');
  if (!existsSync(addonLoaderPath) && existsSync(buildTsScript) && existsSync(addonLoaderSource)) {
    execFileSync(process.execPath, [buildTsScript], {
      cwd: rootDir,
      env: { ...process.env, PULSEC_TS_BOOTSTRAP: '1' },
      stdio: 'inherit',
    });
  }
  const { openPrebuilt } = createRequire(import.meta.url)(addonLoaderPath);
  if (sourceBuildNeeded(process.env, openPrebuilt)) {
    await import(selfPath.endsWith('.mjs') ? './build-compiler.mjs' : './build-compiler.mts');
  }
}
