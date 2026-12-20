'use strict';

import type * as MinifierApi from '../minifier.js';

interface NativeMinifierAddon {
  minifyJs: (
    source: string | Uint8Array,
    flags?: number,
    defineKeys?: readonly string[],
    defineVals?: readonly string[],
  ) => string;
}

let cachedAddon: NativeMinifierAddon | null | undefined;
function loadAddon(): NativeMinifierAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = (require('./compiler-addon.cjs') as { openModuleAddon: () => NativeMinifierAddon | null }).openModuleAddon();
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

function minifyJs(
  source: string | Uint8Array,
  flags: number = FLAG.WHITESPACE | FLAG.SYNTAX | FLAG.IDENTIFIERS,
  defineKeys?: readonly string[],
  defineVals?: readonly string[],
): string {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native minifier addon is unavailable; rebuild pulsec with `npm run build`');
  }
  // Use Node's faster Buffer encoder when the UTF-8 result is guaranteed to fit the native size limit.
  // Each UTF-16 code unit contributes at most three bytes, including unpaired surrogates.
  const input = typeof source === 'string' && source.length >= 16384 && source.length <= (0x3fffffff / 3)
    ? Buffer.from(source)
    : source;
  if (defineKeys && defineVals && defineKeys.length > 0) {
    return addon.minifyJs(input, flags, defineKeys, defineVals);
  }
  return addon.minifyJs(input, flags);
}

module.exports = {
  minifyJs,
  FLAG,
};
