'use strict';

const path = require('node:path') as typeof import('node:path');

function loadCss(): typeof import('../index.cjs') {
  if (!__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      return require('../../../dist/css.cjs');
    } catch (err: unknown) {
      if (!(err instanceof Error && 'code' in err && err.code === 'MODULE_NOT_FOUND')) throw err;
    }
  }
  return require('pulsec/css');
}

module.exports = loadCss();
