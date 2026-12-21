import { createRequire } from 'node:module';
import type * as CssApi from '../index.js';

const require = createRequire(import.meta.url);
const mod = require('./index.cjs') as typeof CssApi;

export const { parseCss, minifyCss, bundleCss, FLAG } = mod;
export default mod;
