/**
 * Proxy trap and getter observations for a CommonJS module whose `module.exports` is a Proxy (generator feature
 * `cjsProxy`). Node is the reference, but a bundle follows the esbuild convention for CommonJS interop, which
 * differs from Node in ways the project accepts. Only differences outside that tolerance count.
 *
 * What Node does (Node 24, measured): it never calls `ownKeys` or `getPrototypeOf`; when the CommonJS module has
 * finished running it calls `getOwnPropertyDescriptor` and `get` once for every name cjs-module-lexer found
 * (so every getter among them runs once), then `get` again whenever the program reads a property.
 *
 * Contract (docs.local/design/2026-12-06-tobe-frontend-linker.md, 13.1, and esm-semantics.test.mjs R37):
 *   ownKeys / getPrototypeOf  at most OWNKEYS_LIMIT[use] calls in the whole run, each after the CommonJS module
 *                             ran and before the body of the importing module (the import position):
 *                             default-only import 0, used named import 1, unused named import 0, ...
 * Tolerated (esbuild convention; Node differs):
 *   T1  one ownKeys + getPrototypeOf where the limit allows it (__toESM enumerates the exports and copies the
 *       prototype); Node calls neither.
 *   T2  getOwnPropertyDescriptor on any own key after such an ownKeys call (__copyProps); otherwise only on keys
 *       Node also described.
 *   T3  `get` and getters run when the program reads them (live bindings), not once at load: counts and order
 *       are not compared, only that each key read is one Node also read, plus `__esModule` (interop check).
 *   T4  `has` on `__esModule`.
 * Anything else (another trap, another key, an enumeration beyond the limit or at another position) is out of
 * the contract and is reported as a difference.
 */

export const OWNKEYS_LIMIT = Object.freeze({
  default: 0,
  named: 1,
  unused: 0,
  namespace: 1,
  namespaceUnused: 0,
  require: 0,
  reexport: 1,
  bare: 0,
  lazyNamed: 1,
});

const ENUMERATING = new Set(['ownKeys', 'getPrototypeOf']);
const keyOf = (e) => `${e.t}:${e.k ?? ''}`;

/**
 * @param {{ module: string, use: keyof OWNKEYS_LIMIT, importer: string, cjsMarker: string }} contract
 * @param {{ phase: string, traps?: object[], log?: string[] }} oracle  Node's run
 * @param {{ phase: string, traps?: object[], log?: string[] }} obs     a bundle's run
 * @returns {string|null} a description of the out-of-contract differences, or null
 */
export function judgeTraps(contract, oracle, obs) {
  // Only complete runs are compared: a failed run's trace stops at the error (and a different failure is
  // already reported by the phase), so Node's trace would not show what a later step reads.
  if (!obs || oracle.phase !== 'ok' || obs.phase !== 'ok') return null;
  const mine = (list) => (list ?? []).filter((e) => e && e.m === contract.module);
  const node = mine(oracle.traps);
  const got = mine(obs.traps);
  const problems = [];
  const limit = OWNKEYS_LIMIT[contract.use] ?? 0;

  const nodeGet = new Set(node.filter((e) => e.t === 'get' || e.t === 'getter').map((e) => e.k));
  const nodeGopd = new Set(node.filter((e) => e.t === 'gopd').map((e) => e.k));
  const nodeOther = new Set(node.filter((e) => !['get', 'getter', 'gopd'].includes(e.t)).map(keyOf));

  const log = obs.log ?? [];
  const cjsAt = log.indexOf(contract.cjsMarker);
  const importerAt = log.indexOf(contract.importer);
  for (const t of ENUMERATING) {
    const calls = got.filter((e) => e.t === t);
    if (calls.length > limit) problems.push(`${t} ${calls.length}x (contract: at most ${limit} for a ${contract.use} import)`);
    for (const e of calls) {
      if (cjsAt >= 0 && e.at <= cjsAt) problems.push(`${t} before ${contract.cjsMarker} ran`);
      else if (importerAt >= 0 && e.at > importerAt) problems.push(`${t} after ${contract.importer} started (not at the import position)`);
    }
  }
  let enumerated = false;
  const extra = new Set();
  for (const e of got) {
    if (ENUMERATING.has(e.t)) { if (e.t === 'ownKeys') enumerated = true; continue; }
    if (e.t === 'get' || e.t === 'getter') {
      if (!nodeGet.has(e.k) && e.k !== '__esModule') extra.add(`${e.t} ${String(e.k)}`);
    } else if (e.t === 'gopd') {
      if (!nodeGopd.has(e.k) && !enumerated) extra.add(`getOwnPropertyDescriptor ${String(e.k)}`);
    } else if (e.t === 'has' && e.k === '__esModule') {
      // T4
    } else if (!nodeOther.has(keyOf(e))) {
      extra.add(`${e.t} ${String(e.k ?? '')}`.trim());
    }
  }
  if (extra.size) problems.push(`traps Node never ran: ${[...extra].join(', ')}`);
  return problems.length ? `traps ${[...new Set(problems)].join('; ')}` : null;
}
