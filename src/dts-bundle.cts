'use strict';

import type {
  BundleDeclarationsOptions,
  BundleDeclarationsResult,
  CompileDiagnostic,
  EmitDeclarationResult,
} from '../dts.js';

interface DtsBatchMod {
  emitDeclarations: (
    inputs: Array<{ file: string; source: string | Uint8Array }>,
    options?: { concurrency?: number },
  ) => Promise<EmitDeclarationResult[]>;
  emitDeclarationsSync: (
    inputs: Array<{ file: string; source: string | Uint8Array }>,
    options?: { concurrency?: number },
  ) => EmitDeclarationResult[];
}

interface DtsAssembleMod {
  symbolGraphVersion: number;
  assembleBundle: (
    entry: string,
    order: string[],
    dtsByFile: Map<string, string>,
    fileMap: Record<string, string | Uint8Array> | null,
  ) => { code: string | null; diagnostics: CompileDiagnostic[] };
  discoverGraph: (
    entry: string,
    fileMap: Record<string, string | Uint8Array> | null,
  ) => {
    entry: string;
    order: string[];
    sources: Map<string, string | Uint8Array>;
    diagnostics: CompileDiagnostic[];
  };
  extractRelativeSpecifiers: (code: string) => unknown;
  normalizeVirtualPath: (p: string) => string;
  normalizeFileMap: (files?: Record<string, string | Uint8Array>) => Record<string, string | Uint8Array> | null;
  isRelativeSpec: (spec: string) => boolean;
  DTS_FILE_RE: RegExp;
}

const { emitDeclarations, emitDeclarationsSync } = require('./dts-batch.cjs') as DtsBatchMod;
const {
  symbolGraphVersion,
  assembleBundle,
  discoverGraph,
  extractRelativeSpecifiers,
  normalizeVirtualPath,
  normalizeFileMap,
  isRelativeSpec,
  DTS_FILE_RE,
} = require('./dts-assemble.cjs') as DtsAssembleMod;

function bundleDeclarationsSync(options: BundleDeclarationsOptions): BundleDeclarationsResult {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarationsSync requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const diagnostics: CompileDiagnostic[] = [];
  const dtsByFile = new Map<string, string>();
  const toEmit: Array<{ file: string; source: string | Uint8Array }> = [];
  for (const file of order) {
    const raw = sources.get(file)!;
    if (DTS_FILE_RE.test(file)) {
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      dtsByFile.set(file, text);
    } else {
      toEmit.push({ file, source: raw });
    }
  }
  if (toEmit.length > 0) {
    const results = emitDeclarationsSync(toEmit, { concurrency: options.concurrency });
    for (let i = 0; i < toEmit.length; i++) {
      const r = results[i];
      if (r.code === null || r.diagnostics.length > 0) {
        diagnostics.push(...r.diagnostics);
      } else {
        dtsByFile.set(toEmit[i].file, r.code);
      }
    }
  }
  if (diagnostics.length > 0) {
    return { code: null, files: order, diagnostics };
  }
  const assembled = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code: assembled.code, files: order, diagnostics: assembled.diagnostics };
}

async function bundleDeclarations(options: BundleDeclarationsOptions): Promise<BundleDeclarationsResult> {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarations requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const diagnostics: CompileDiagnostic[] = [];
  const dtsByFile = new Map<string, string>();
  const toEmit: Array<{ file: string; source: string | Uint8Array }> = [];
  for (const file of order) {
    const raw = sources.get(file)!;
    if (DTS_FILE_RE.test(file)) {
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      dtsByFile.set(file, text);
    } else {
      toEmit.push({ file, source: raw });
    }
  }
  if (toEmit.length > 0) {
    const results = await emitDeclarations(toEmit, { concurrency: options.concurrency });
    for (let i = 0; i < toEmit.length; i++) {
      const r = results[i];
      if (r.code === null || r.diagnostics.length > 0) {
        diagnostics.push(...r.diagnostics);
      } else {
        dtsByFile.set(toEmit[i].file, r.code);
      }
    }
  }
  if (diagnostics.length > 0) {
    return { code: null, files: order, diagnostics };
  }
  const assembled = assembleBundle(entry, order, dtsByFile, fileMap);
  return { code: assembled.code, files: order, diagnostics: assembled.diagnostics };
}

module.exports = {
  bundleDeclarations,
  bundleDeclarationsSync,
  __internal: {
    symbolGraphVersion,
    assembleBundle,
    extractRelativeSpecifiers,
    normalizeVirtualPath,
    normalizeFileMap,
    isRelativeSpec,
  },
};
