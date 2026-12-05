'use strict';

const path = require('node:path');

function loadNative() {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../src/minifier.cjs');
    } catch (err) {
      if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/minifier');
}

const native = loadNative();
const { FLAG } = native;

function buildFlags(options = {}) {
  let flags = 0;
  if (options.whitespace !== false) flags |= FLAG.WHITESPACE;
  if (options.syntax !== false) flags |= FLAG.SYNTAX;
  if (options.identifiers !== false) flags |= FLAG.IDENTIFIERS;
  if (options.legalComments === 'inline' || options.keepLegalComments === true) flags |= FLAG.KEEP_LEGAL;
  if (options.module === true) flags |= FLAG.MODULE;
  if (options.keepNames === true) flags |= FLAG.KEEP_NAMES;
  return flags;
}

function minify(source, options = {}) {
  const flags = buildFlags(options);
  let code;
  if (options.define && typeof options.define === 'object') {
    const keys = Object.keys(options.define);
    const vals = keys.map(k => String(options.define[k]));
    code = native.minifyJs(source, flags, keys, vals);
  } else {
    code = native.minifyJs(source, flags);
  }
  return { code };
}

function minifyCode(source, options = {}) {
  return minify(source, options).code;
}

module.exports = {
  minify,
  minifyCode,
  FLAG,
};
