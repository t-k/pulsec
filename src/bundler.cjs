'use strict';

let cachedAddon;
function loadAddon() {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = require('./compiler-addon.cjs').openModuleAddon();
    cachedAddon = addon && typeof addon.bundleNative === 'function' ? addon : null;
  } catch {
    cachedAddon = null;
  }
  return cachedAddon;
}

const FORMAT = {
  ESM: 0,
  CJS: 1,
  IIFE: 2,
};

const FLAG = {
  TREESHAKE: 1 << 0,
  MINIFY: 1 << 1,
  SPLITTING: 1 << 2,
  SOURCEMAP: 1 << 3,
  KEEP_NAMES: 1 << 4,
  KEEP_LEGAL: 1 << 5,
  RESOLVE_NM: 1 << 6,
  HMR_RUNTIME: 1 << 7,
};

function bundleNative(config) {
  const addon = loadAddon();
  if (!addon) {
    throw new Error('pulsec native bundler addon is unavailable; rebuild pulsec with `npm run build`');
  }
  const result = addon.bundleNative(config);
  if (result.formatSuspects !== undefined) {
    const suspects = result.formatSuspects;
    delete result.formatSuspects;
    for (const suspect of suspects) {
      if (confirmsFormatSuspect(suspect)) throw new Error(suspect.message);
    }
  }
  return result;
}

function parsesAsScript(code) {
  const { Script } = require('node:vm');
  try {
    new Script(code);
    return true;
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
}

// The native scan found top-level `await` or `import.meta` in a statement that reaches a cjs or iife
// bundle. The scan is lexical, so V8 gets a veto: the build fails only when it agrees. The statement
// (not the bundle, whose wrappers change what `await` means) is parsed in a context that isolates
// the construct in question:
// - an async function body accepts every statement of a module, `await` included, except one that
//   uses `import.meta`;
// - a class static block accepts every statement of a module except one that awaits outside the
//   functions nested in it, and there `await` is no identifier either, so `await(1)` and `await +1`
//   are rejected as the await expressions they are in a module.
// A file that is not known to be an ES module may be a script that uses `await` as a name; like Node,
// treat it as one when the statement parses as a script.
function confirmsFormatSuspect(suspect) {
  const body = suspect.isExpression ? `(${suspect.code}\n)` : suspect.code;
  if (suspect.kind === 'import.meta') return !parsesAsScript(`async function f(){${body}\n}`);
  if (parsesAsScript(`class C{static{${body}\n}}`)) return false;
  return suspect.isEsm || !parsesAsScript(`${body}\n`);
}

module.exports = {
  bundleNative,
  FORMAT,
  FLAG,
};
