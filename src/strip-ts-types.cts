'use strict';

import type { StripTypeScriptTypesOptions } from 'node:module';

const { stripTypeScriptTypes: rawStripTypeScriptTypes } = require('node:module') as {
  stripTypeScriptTypes: (code: string, options?: StripTypeScriptTypesOptions) => string;
};

let warningSuppressedOnce = false;
let callCount = 0;

function stripTypeScriptTypes(code: string, options?: StripTypeScriptTypesOptions): string {
  callCount++;
  if (warningSuppressedOnce) {
    return rawStripTypeScriptTypes(code, options);
  }
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(
    this: NodeJS.Process,
    warning: string | Error,
    ...args: unknown[]
  ): void {
    const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
    const firstArg = args[0] as string | { type?: string } | undefined;
    const type = typeof firstArg === 'string' ? firstArg : (firstArg && firstArg.type) || (warning && typeof warning === 'object' && warning.name) || '';
    if (
      msg.includes('stripTypeScriptTypes') &&
      (type === 'ExperimentalWarning' || (typeof warning === 'object' && warning && warning.name === 'ExperimentalWarning'))
    ) {
      return;
    }
    return (origEmitWarning as (...a: unknown[]) => void).call(this, warning, ...args);
  } as typeof process.emitWarning;
  try {
    return rawStripTypeScriptTypes(code, options);
  } finally {
    warningSuppressedOnce = true;
    process.emitWarning = origEmitWarning;
  }
}

function getStripTypeScriptTypesCount(): number {
  return callCount;
}

module.exports = {
  stripTypeScriptTypes,
  getStripTypeScriptTypesCount,
};
