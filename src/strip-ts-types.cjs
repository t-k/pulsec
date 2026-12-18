'use strict';

const { stripTypeScriptTypes: rawStripTypeScriptTypes } = require('node:module');

let warningSuppressedOnce = false;
let callCount = 0;

function stripTypeScriptTypes(code, options) {
  callCount++;
  if (warningSuppressedOnce) {
    return rawStripTypeScriptTypes(code, options);
  }
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function patchedEmitWarning(warning, ...args) {
    const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
    const type = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].type) || (warning && warning.name) || '';
    if (
      msg.includes('stripTypeScriptTypes') &&
      (type === 'ExperimentalWarning' || (warning && warning.name === 'ExperimentalWarning'))
    ) {
      return;
    }
    return origEmitWarning.call(this, warning, ...args);
  };
  try {
    return rawStripTypeScriptTypes(code, options);
  } finally {
    warningSuppressedOnce = true;
    process.emitWarning = origEmitWarning;
  }
}

function getStripTypeScriptTypesCount() {
  return callCount;
}

module.exports = {
  stripTypeScriptTypes,
  getStripTypeScriptTypesCount,
};
