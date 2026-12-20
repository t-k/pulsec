import { createRequire } from 'node:module';
import type * as DtsApi from '../dts.js';

const require = createRequire(import.meta.url);
const mod = require('./dts.cjs') as typeof DtsApi;

export const {
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
  bundleDeclarations,
  bundleDeclarationsSync,
} = mod;
