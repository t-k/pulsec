'use strict';

const path = require('node:path') as typeof import('node:path');

type NodeError = Error & { code?: string };

export interface AssembleBundleResult {
  code: string | null;
  diagnostics: Array<{
    file: string;
    code: string;
    severity: string;
    message: string;
    start: number;
    end: number;
  }>;
}

export interface SharedAssembleModule {
  symbolGraphVersion?: number;
  assembleBundle(
    entry: string,
    order: string[],
    dtsByFile: Map<string, string>,
    fileMap: Record<string, string | Uint8Array> | null,
    resolveSpec?: (from: string, spec: string) => { path: string | null; external: boolean },
  ): AssembleBundleResult;
  discoverGraph(entry: string, fileMap: Record<string, string | Uint8Array> | null): unknown;
  extractRelativeSpecifiers(sourceText: string): string[];
  normalizeVirtualPath(p: string): string;
  normalizeFileMap(rawFiles: Record<string, string | Uint8Array> | null | undefined): Record<string, string | Uint8Array> | null;
  isRelativeSpec(spec: string): boolean;
  DTS_FILE_RE: RegExp;
}

function loadSharedAssemble(loadPulsecDts?: () => { __internal?: Partial<SharedAssembleModule> }): SharedAssembleModule {
  if (!loadPulsecDts && !__dirname.includes(`${path.sep}node_modules${path.sep}`)) {
    try {
      const local = require('../../../dist/dts-assemble.cjs') as SharedAssembleModule;
      if ((local.symbolGraphVersion ?? 0) >= 3) return local;
    } catch (err) {
      if (!err || (err as NodeError).code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  try {
    const pulsecDts = loadPulsecDts
      ? loadPulsecDts()
      : (require('pulsec/dts') as { __internal?: Partial<SharedAssembleModule> });
    const internal = pulsecDts && pulsecDts.__internal;
    if (internal && (internal.symbolGraphVersion ?? 0) >= 3 && typeof internal.assembleBundle === 'function') {
      return internal as SharedAssembleModule;
    }
  } catch (err) {
    if (!err || (err as NodeError).code !== 'MODULE_NOT_FOUND') throw err;
  }
  return require('./assemble-core.cjs') as SharedAssembleModule;
}

const shared = loadSharedAssemble();
module.exports = {
  ...shared,
  loadSharedAssemble,
};
