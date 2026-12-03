'use strict';

const bundler = require('./bundler.cjs');
const { loadTsconfig, parseJsonc, stripJsonc } = require('./tsconfig.cjs');
const { FastModuleResolver, extractModuleSpecifiers } = require('./resolver.cjs');

module.exports = {
  ...bundler,
  loadTsconfig,
  parseJsonc,
  stripJsonc,
  FastModuleResolver,
  extractModuleSpecifiers,
};
