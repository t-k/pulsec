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
  return addon.bundleNative(config);
}

module.exports = {
  bundleNative,
  FORMAT,
  FLAG,
};
