'use strict';

const bundler = require('./bundler.cjs') as Record<string, unknown>;
const { loadTsconfig, parseJsonc, stripJsonc } = require('./tsconfig.cjs') as Record<string, unknown>;
const { FastModuleResolver, extractModuleSpecifiers } = require('./resolver.cjs') as Record<string, unknown>;

module.exports = {
  ...bundler,
  loadTsconfig,
  parseJsonc,
  stripJsonc,
  FastModuleResolver,
  extractModuleSpecifiers,
};
