import { createRequire } from 'node:module';
import type { PulsecVitestOptions, PulsecVitestPlugin } from './index.cjs';

const require = createRequire(import.meta.url);
const vitestCjs = require('./index.cjs') as {
  pulsecVitest(options?: PulsecVitestOptions): PulsecVitestPlugin;
};

export const { pulsecVitest } = vitestCjs;
export default pulsecVitest;
