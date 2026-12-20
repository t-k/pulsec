// Runs on `npm install pulsec`. A prebuilt platform package whose ABI-independent Node-API addons
// load on this Node.js needs no source build (V8 addons for supported ABIs are loaded automatically
// when present, and newer Node.js ABIs fall back to compiler-napi.node without a C++ toolchain).
// Any system without a matching platform package builds from source, as does PULSEC_BUILD_FROM_SOURCE=1.
import { createRequire } from 'node:module';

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
  const { openPrebuilt } = createRequire(import.meta.url)('../dist/compiler-addon.cjs');
  if (sourceBuildNeeded(process.env, openPrebuilt)) await import('./build-compiler.mjs');
}
