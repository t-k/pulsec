import { createRequire } from 'node:module';
import type { PulsecViteOptions, PulsecVitePlugin } from './index.cjs';
import type { PulsecTransformEngine, PulsecTransformOptions } from './transform.cjs';

const require = createRequire(import.meta.url);
const pulsecCjs = require('./index.cjs') as {
  pulsec(options?: PulsecViteOptions): PulsecVitePlugin;
  createPulsecTransform(options?: PulsecTransformOptions): PulsecTransformEngine;
};

export const { createPulsecTransform, pulsec } = pulsecCjs;
export default pulsec;
