'use strict';

import type { LoaderRegistration, NodeLoaderOptions } from './loader.cjs';

const { register } = require('./loader.cjs') as {
  register(options?: NodeLoaderOptions): LoaderRegistration;
};

register({
  mode: process.env.PULSEC_NODE_MODE === 'strip' ? 'strip' : 'transform',
  // 指定がなければ、Node.jsの`--enable-source-maps`に合わせる。
  sourceMap: process.env.PULSEC_NODE_SOURCEMAP === '1' || process.env.PULSEC_NODE_SOURCEMAP === 'true' || undefined,
});
