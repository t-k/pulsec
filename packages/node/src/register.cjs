'use strict';

const { register } = require('./loader.cjs');

register({
  mode: process.env.PULSEC_NODE_MODE === 'strip' ? 'strip' : 'transform',
  sourceMap: process.env.PULSEC_NODE_SOURCEMAP === '1' || process.env.PULSEC_NODE_SOURCEMAP === 'true',
});
