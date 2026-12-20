import { createRequire } from 'node:module';
import type * as MinifierApi from '../minifier.js';

const require = createRequire(import.meta.url);
const mod = require('./minifier.cjs') as typeof MinifierApi;

export const { minifyJs, FLAG } = mod;
export default mod;
