'use strict';

let cachedAddon;
function loadAddon() {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = require('./compiler-addon.cjs').openModuleAddon();
    cachedAddon = addon && typeof addon.bundleNative === 'function' ? addon : null;
  } catch {
    cachedAddon = null;
  }
  return cachedAddon;
}

const FORMAT = {
  ESM: 0,
  CJS: 1,
  IIFE: 2,
};

const FLAG = {
  TREESHAKE: 1 << 0,
  MINIFY: 1 << 1,
  SPLITTING: 1 << 2,
  SOURCEMAP: 1 << 3,
  KEEP_NAMES: 1 << 4,
  KEEP_LEGAL: 1 << 5,
  RESOLVE_NM: 1 << 6,
  HMR_RUNTIME: 1 << 7,
};

function bundleNative(config) {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native bundler addon is unavailable; rebuild pulsec with `npm run build`');
  }
  const result = addon.bundleNative(config);
  if (result.formatSuspect !== undefined) {
    // The native scan only suspects top-level await / import.meta in a cjs or iife build. V8 decides:
    // the build fails only when the emitted code really is no valid script.
    const message = result.formatSuspect;
    delete result.formatSuspect;
    const { Script } = require('node:vm');
    for (const chunk of result.chunks) {
      try {
        new Script(chunk.code);
      } catch (err) {
        if (err instanceof SyntaxError) throw new Error(message);
        throw err;
      }
    }
  }
  return result;
}

module.exports = {
  bundleNative,
  FORMAT,
  FLAG,
};
