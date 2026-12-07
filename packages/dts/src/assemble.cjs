'use strict';

const path = require('node:path');

function loadSharedAssemble(loadPulsecDts) {
  if (!loadPulsecDts && !__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../src/dts-assemble.cjs');
    } catch (err) {
      if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  try {
    const pulsecDts = loadPulsecDts ? loadPulsecDts() : require('pulsec/dts');
    const internal = pulsecDts && pulsecDts.__internal;
    if (internal && internal.symbolGraphVersion === 2 && typeof internal.assembleBundle === 'function') {
      return internal;
    }
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  return require('./assemble-core.cjs');
}

const shared = loadSharedAssemble();
module.exports = {
  ...shared,
  loadSharedAssemble,
};
