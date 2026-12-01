// Runs on `npm install pulsec`. A prebuilt platform package that loads on this Node.js needs nothing
// more; any other system builds the addons from source, as does PULSEC_BUILD_FROM_SOURCE=1.
import { createRequire } from 'node:module';

const addons = ['compiler.node', 'compiler-module.node', 'compiler-js.node'];

// A package that lacks one addon, for this ABI say, is not used in part: the build makes all three.
export function sourceBuildNeeded(environment, openPrebuilt) {
  if (environment.PULSEC_BUILD_FROM_SOURCE === '1') return true;
  return !addons.every(name => {
    try {
      return openPrebuilt(name) !== undefined;
    } catch {
      return false;
    }
  });
}

// Not a comparison of paths: a package manager can start this file through a link.
if (import.meta.main) {
  const { openPrebuilt } = createRequire(import.meta.url)('../src/compiler-addon.cjs');
  if (sourceBuildNeeded(process.env, openPrebuilt)) await import('./build-compiler.mjs');
}
