import { register } from './index.mjs';

register({
  mode: process.env.PULSEC_NODE_MODE === 'strip' ? 'strip' : 'transform',
  // 指定がなければ、Node.jsの`--enable-source-maps`に合わせる。
  sourceMap: process.env.PULSEC_NODE_SOURCEMAP === '1' || process.env.PULSEC_NODE_SOURCEMAP === 'true' || undefined,
});
