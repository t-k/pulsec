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

const css = loadCss();
const { explainBundleError } = require('./diagnose.cjs') as {
  explainBundleError(error: unknown, options: Parameters<typeof css.bundleCss>[0], parseCss: typeof css.parseCss): unknown;
};

/** A successful bundle goes straight through; only a failure is examined for its cause. */
function bundleCss(options: Parameters<typeof css.bundleCss>[0]): { code: string } {
  try {
    return css.bundleCss(options);
  } catch (error) {
    throw explainBundleError(error, options, css.parseCss);
  }
}

module.exports = { ...css, bundleCss };
