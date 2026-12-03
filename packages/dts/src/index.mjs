import dts from './index.cjs';

export const {
  emitDeclaration,
  emitDeclarations,
  emitDeclarationsSync,
  bundleDeclarations,
  bundleDeclarationsSync,
  bundleEntries,
  emitProject,
  buildDeclarations,
  createDtsCache,
  loadTsconfig,
  parseJsonc,
  stripJsonc,
  FastModuleResolver,
  extractModuleSpecifiers,
} = dts;

export default dts;
