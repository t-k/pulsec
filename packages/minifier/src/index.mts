import { createRequire } from 'node:module';
import type * as MinifierApi from '../index.js';

const require = createRequire(import.meta.url);
const mod = require('./index.cjs') as typeof MinifierApi;

export const { minify, minifyCode, FLAG } = mod;
export default mod;
