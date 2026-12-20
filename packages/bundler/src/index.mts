import { createRequire } from 'node:module';
import type * as BundlerApi from '../index.js';

const require = createRequire(import.meta.url);
const mod = require('./index.cjs') as typeof BundlerApi;

export const { bundle, createBundler, createHmrRuntime, createDevServer, FORMAT, FLAG } = mod;
export default mod;
