import { createRequire } from 'node:module';
import type * as BundlerApi from '../bundler.js';

const require = createRequire(import.meta.url);
const mod = require('./bundler.cjs') as typeof BundlerApi;

export const { bundleNative, FORMAT, FLAG } = mod;
export default mod;
