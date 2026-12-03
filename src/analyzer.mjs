import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mod = require('./analyzer.cjs');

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
