import { createRequire } from 'node:module';
import type * as AnalyzerApi from '../index.js';

const require = createRequire(import.meta.url);
const mod = require('./index.cjs') as typeof AnalyzerApi;

export const {
  analyzeModule,
  analyzeModuleRaw,
  extractSpecifiers,
  analyzeBatch,
  analyzeFiles,
  analyzeDirectory,
  buildDependencyGraph,
  DependencyGraph,
  FastModuleResolver,
  createResolver,
  createAnalyzerCache,
  loadTsconfig,
  decodeRawAnalysis,
  analyzeModuleSymbolUsage,
  RAW_CONSTANTS,
} = mod;

export default mod;
