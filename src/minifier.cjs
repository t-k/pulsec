'use strict';

let cachedAddon;
function loadAddon() {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = require('./compiler-addon.cjs').openModuleAddon();
    cachedAddon = addon && typeof addon.minifyJs === 'function' ? addon : null;
  } catch {
    cachedAddon = null;
  }
  return cachedAddon;
}

const FLAG = {
  WHITESPACE: 1 << 0,
  SYNTAX: 1 << 1,
  IDENTIFIERS: 1 << 2,
  KEEP_LEGAL: 1 << 3,
  MODULE: 1 << 4,
  KEEP_NAMES: 1 << 5,
};

function minifyJs(source, flags = FLAG.WHITESPACE | FLAG.SYNTAX | FLAG.IDENTIFIERS, defineKeys, defineVals) {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native minifier addon is unavailable; rebuild pulsec with `npm run build`');
  }
  // Node's Buffer encoder is faster than writing UTF-8 through Node-API for large strings.
  const input = typeof source === 'string' && source.length >= 16384 ? Buffer.from(source) : source;
  if (defineKeys && defineVals && defineKeys.length > 0) {
    return addon.minifyJs(input, flags, defineKeys, defineVals);
  }
  return addon.minifyJs(input, flags);
}

module.exports = {
  minifyJs,
  FLAG,
};
