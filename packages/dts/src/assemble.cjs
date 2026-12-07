'use strict';

const path = require('node:path');

function loadSharedAssemble() {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../src/dts-bundle.cjs').__internal;
    } catch (err) {
      if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return require('pulsec/dts').__internal;
}

module.exports = loadSharedAssemble();
