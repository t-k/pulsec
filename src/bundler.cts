'use strict';

import type * as BundlerApi from '../bundler.js';

interface FormatSuspect {
  kind: string;
  code: string;
  message: string;
  isExpression?: boolean;
  isEsm?: boolean;
}

type NativeBundleRawResult = BundlerApi.NativeBundleResult & {
  formatSuspects?: FormatSuspect[];
};

interface NativeBundlerAddon {
  bundleNative: (config: BundlerApi.NativeBundleConfig) => NativeBundleRawResult;
}

let cachedAddon: NativeBundlerAddon | null | undefined;
function loadAddon(): NativeBundlerAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  try {
    const addon = (require('./compiler-addon.cjs') as { openModuleAddon: () => NativeBundlerAddon | null }).openModuleAddon();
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

function bundleNative(config: BundlerApi.NativeBundleConfig): BundlerApi.NativeBundleResult {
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

function parsesAsScript(code: string): boolean {
  const { Script } = require('node:vm') as typeof import('node:vm');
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
// (not the bundle, whose wrappers change what `await` means) is parsed in pairs of contexts that
// differ in nothing but the construct in question, so that a SyntaxError with another cause (an arrow
// that reads `arguments` is one inside a class) can never count as confirmation:
// - `import.meta`: an async function body accepts every statement of a module except one using it.
// - `await` with an operand that cannot continue an identifier (`await p`, `for await`): the statement
//   parses in an async function body and not in a plain one. The two differ only in what `await` is.
// - `await` written so that it also reads as an identifier (`await(1)`, `await +1`, `await [0]`): in a
//   module it is the operator all the same. A class static block rejects `await` as an identifier
//   outside the functions nested in the statement; an arrow body in a field initializer is under the
//   same restrictions as the static block except that one, so it must accept the statement. When both
//   reject it, the cause is something else and nothing is known about `await`: the build goes on.
//   `arguments`, a free identifier at the top level of a module but an error in both class arms, would be
//   such a cause; the native side renames it in the copy of an ES module statement (same length, harmless).
// A file that is not known to be an ES module may be a script that uses `await` as a name; like Node,
// treat it as one unless the statement only parses with `await` as the operator.
function confirmsFormatSuspect(suspect: FormatSuspect): boolean {
  const body = suspect.isExpression ? `(${suspect.code}\n)` : suspect.code;
  const parsesInAsyncFunction = parsesAsScript(`async function f(){${body}\n}`);
  if (suspect.kind === 'import.meta') return !parsesInAsyncFunction;
  if (parsesInAsyncFunction && !parsesAsScript(`function f(){${body}\n}`)) return true;
  if (!suspect.isEsm) return false;
  return !parsesAsScript(`class C{static{${body}\n}}`) && parsesAsScript(`class C{x=()=>{${body}\n}}`);
}

module.exports = {
  bundleNative,
  FORMAT,
  FLAG,
};
