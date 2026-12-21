import { createRequire } from 'node:module';
import type * as CssApi from '../css.js';

const require = createRequire(import.meta.url);
const mod = require('./css.cjs') as typeof CssApi;

export const { parseCss, minifyCss, bundleCss, FLAG } = mod;
export default mod;
