'use strict';

const { emitDeclarations, emitDeclarationsSync } = require('./dts-batch.cjs');
const {
  symbolGraphVersion,
  assembleBundle,
  discoverGraph,
  extractRelativeSpecifiers,
  normalizeVirtualPath,
  normalizeFileMap,
  isRelativeSpec,
  DTS_FILE_RE,
} = require('./dts-assemble.cjs');

function bundleDeclarationsSync(options) {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarationsSync requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const diagnostics = [];
  const dtsByFile = new Map();
  const toEmit = [];
  for (const file of order) {
    const raw = sources.get(file);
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

async function bundleDeclarations(options) {
  if (!options || typeof options !== 'object' || typeof options.entry !== 'string') {
    throw new TypeError('bundleDeclarations requires { entry: string }');
  }
  const fileMap = normalizeFileMap(options.files);
  const { entry, order, sources, diagnostics: graphDiags } = discoverGraph(options.entry, fileMap);
  if (graphDiags.length > 0) {
    return { code: null, files: order, diagnostics: graphDiags };
  }

  const diagnostics = [];
  const dtsByFile = new Map();
  const toEmit = [];
  for (const file of order) {
    const raw = sources.get(file);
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
