import { createRequire } from 'node:module';
import type * as AnalyzerApi from '../analyzer.js';

const require = createRequire(import.meta.url);
const mod = require('./analyzer.cjs') as typeof AnalyzerApi;

export const {
  analyzeModuleRaw,
  analyzeBatchRaw,
  analyzeFilesRaw,
  OPT_TSX,
  OPT_UTF16_OFFS,
  OPT_CJS,
  REC_WORDS,
  HEADER_WORDS,
  NONE,
  REC_KIND,
  REC_FLAG,
  DECL_KIND,
  MOD_FLAG,
} = mod;

export default mod;
