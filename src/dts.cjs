'use strict';

const { emitDeclaration } = require('./compiler-dts.cjs');
const { emitDeclarations, emitDeclarationsSync } = require('./dts-batch.cjs');
const { bundleDeclarations, bundleDeclarationsSync, __internal } = require('./dts-bundle.cjs');

module.exports = {
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
  bundleDeclarations,
  bundleDeclarationsSync,
  __internal,
};
