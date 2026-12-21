/**
 * Value canonicalization and the three-way verdict shared by every suite.
 *
 * An observation is compared with the oracle (the unbundled program run by Node, or TypeScript checking
 * the unbundled sources). Each engine (baseline, candidate) gets an outcome:
 *   - 'match'    : the observation equals the oracle.
 *   - 'rejected' : the build failed with an agreed diagnostic (counts as acceptable).
 *   - 'mismatch' : anything else.
 * The verdict combines the two outcomes (see `classify`).
 */

export const VERDICT = Object.freeze({
  PASS: 'pass',
  REGRESSION: 'regression',
  IMPROVEMENT: 'improvement',
  PREEXISTING: 'preexisting',
  // No baseline (two-way mode): the candidate differs from the oracle, but we cannot tell whether this is new.
  MISMATCH: 'mismatch',
  // The oracle itself could not produce a usable answer (the generated input is invalid). Not counted.
  SKIP: 'skip',
});

/** Sets an own property: an assignment to the key `__proto__` would set the prototype and lose the key. */
export function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Build failures that the project agreed to accept instead of a matching value. */
export const AGREED_DIAGNOSTICS = [
  /calls eval\(\) directly/,
];

export function isAgreedDiagnostic(message) {
  return AGREED_DIAGNOSTICS.some((re) => re.test(String(message ?? '')));
}

function acceptable(outcome) {
  return outcome === 'match' || outcome === 'rejected';
}

/**
 * @param {{ oracleValid?: boolean, base?: 'match'|'rejected'|'mismatch'|null, cand: 'match'|'rejected'|'mismatch' }} r
 */
export function classify({ oracleValid = true, base = null, cand }) {
  if (!oracleValid) return VERDICT.SKIP;
  const candOk = acceptable(cand);
  if (base == null) return candOk ? VERDICT.PASS : VERDICT.MISMATCH;
  const baseOk = acceptable(base);
  if (baseOk && candOk) return VERDICT.PASS;
  if (baseOk) return VERDICT.REGRESSION;
  if (candOk) return VERDICT.IMPROVEMENT;
  return VERDICT.PREEXISTING;
}

/** Whether a verdict fails the run. Pre-existing errors fail only with --strict; two-way mismatches always fail. */
export function verdictFails(verdict, { strict = false } = {}) {
  if (verdict === VERDICT.REGRESSION || verdict === VERDICT.MISMATCH) return true;
  if (verdict === VERDICT.PREEXISTING) return strict;
  return false;
}

/**
 * Canonical, JSON-safe form of a runtime value. Distinguishes NaN, -0, undefined, +/-Infinity and BigInt.
 * Functions are reduced to their kind (a minified or renamed function may change `.name`). Reading a value
 * that throws (a Proxy trap, a getter) is recorded instead of propagating.
 */
export function canon(v, depth = 0, seen = new Set()) {
  if (v === undefined) return { $t: 'undef' };
  if (v === null) return null;
  const t = typeof v;
  if (t === 'number') {
    if (Number.isNaN(v)) return { $t: 'NaN' };
    if (Object.is(v, -0)) return { $t: '-0' };
    if (v === Infinity) return { $t: '+Inf' };
    if (v === -Infinity) return { $t: '-Inf' };
    return v;
  }
  if (t === 'bigint') return { $t: 'bigint', v: v.toString() };
  if (t === 'symbol') return { $t: 'sym', v: String(v) };
  if (t === 'function') return { $t: 'fn' };
  if (t !== 'object') return v;
  if (depth > 6) return { $t: 'deep' };
  if (seen.has(v)) return { $t: 'cycle' };
  seen.add(v);
  try {
    if (typeof v.then === 'function') return { $t: 'thenable' };
    if (Array.isArray(v)) {
      const out = [];
      for (let i = 0; i < v.length; i++) out.push(i in v ? canon(v[i], depth + 1, seen) : { $t: 'hole' });
      return out;
    }
    const tag = Object.prototype.toString.call(v);
    if (tag === '[object Error]' || (v instanceof Error)) return { $t: 'error', name: String(v.name) };
    const out = {};
    for (const k of Object.keys(v).sort()) {
      let x;
      try { x = v[k]; } catch (err) { setOwn(out, k, { $t: 'throws', name: String(err?.name) }); continue; }
      setOwn(out, k, canon(x, depth + 1, seen));
    }
    return out;
  } catch (err) {
    return { $t: 'throws', name: String(err?.name) };
  } finally {
    seen.delete(v);
  }
}

export function stableStringify(v) {
  return JSON.stringify(v);
}

/**
 * Compare two JS observations. Returns null when equal, else a short description of the first difference.
 * Observation: { phase, error, value, exports, log }.
 */
export function diffObservations(oracle, obs) {
  const show = (o) => `${o.phase}${o.error ? `(${o.error}${o.message ? `: ${o.message}` : ''})` : ''}`;
  if (oracle.phase !== obs.phase) return `phase ${show(obs)} != ${show(oracle)}`;
  if ((oracle.error ?? null) !== (obs.error ?? null)) return `error ${show(obs)} != ${show(oracle)}`;
  if (stableStringify(oracle.value) !== stableStringify(obs.value)) return `value ${trim(stableStringify(obs.value))} != ${trim(stableStringify(oracle.value))}`;
  if (oracle.exports != null && stableStringify(oracle.exports) !== stableStringify(obs.exports)) {
    return `exports ${trim(stableStringify(obs.exports))} != ${trim(stableStringify(oracle.exports))}`;
  }
  if (stableStringify(oracle.log) !== stableStringify(obs.log)) return `log ${trim(stableStringify(obs.log))} != ${trim(stableStringify(oracle.log))}`;
  return null;
}

function trim(s, n = 300) {
  return s && s.length > n ? `${s.slice(0, n)}...` : s;
}

const isPlainValue = (v) => v != null && typeof v === 'object' && !Array.isArray(v) && !('$t' in v);

/**
 * Compare per component, so that a regression in one probe is not hidden by a pre-existing error in another
 * probe of the same program. Components: `phase` (phase and exception kind), `value.<key>` for each probe
 * of an object result (else `value`), `exports`, `log`. Returns { component: diff | null }.
 */
export function compareComponents(oracle, obs) {
  const show = (o) => `${o.phase}${o.error ? `(${o.error}${o.message ? `: ${o.message}` : ''})` : ''}`;
  const out = {};
  out.phase = oracle.phase !== obs.phase || (oracle.error ?? null) !== (obs.error ?? null) ? `phase ${show(obs)} != ${show(oracle)}` : null;
  if (isPlainValue(oracle.value)) {
    for (const k of Object.keys(oracle.value)) {
      const a = stableStringify(oracle.value[k]);
      const b = isPlainValue(obs.value) && Object.hasOwn(obs.value, k) ? stableStringify(obs.value[k]) : undefined;
      out[`value.${k}`] = a === b ? null : `value.${k} ${trim(b ?? '(missing)')} != ${trim(a)}`;
    }
    if (isPlainValue(obs.value)) {
      for (const k of Object.keys(obs.value)) if (!Object.hasOwn(oracle.value, k)) out[`value.${k}`] = `value.${k} unexpected`;
    }
  } else {
    const a = stableStringify(oracle.value);
    const b = stableStringify(obs.value);
    out.value = a === b ? null : `value ${trim(b)} != ${trim(a)}`;
  }
  if (oracle.exports != null) {
    const a = stableStringify(oracle.exports);
    const b = stableStringify(obs.exports);
    out.exports = a === b ? null : `exports ${trim(b)} != ${trim(a)}`;
  }
  const la = stableStringify(oracle.log);
  const lb = stableStringify(obs.log);
  out.log = la === lb ? null : `log ${trim(lb)} != ${trim(la)}`;
  return out;
}

const VERDICT_RANK = [VERDICT.SKIP, VERDICT.PASS, VERDICT.IMPROVEMENT, VERDICT.PREEXISTING, VERDICT.MISMATCH, VERDICT.REGRESSION];

/** The most severe verdict of a set (regression first). */
export function worstVerdict(verdicts) {
  let worst = VERDICT.SKIP;
  for (const v of verdicts) if (VERDICT_RANK.indexOf(v) > VERDICT_RANK.indexOf(worst)) worst = v;
  return worst;
}

/**
 * Classify per component and return the most severe verdict.
 * @param {{ oracleValid: boolean, base: null | { rejected?: boolean, comps?: object }, cand: { rejected?: boolean, comps?: object } }} r
 *   `comps` from compareComponents; a side with `rejected` failed the build with an agreed diagnostic;
 *   a side without comps (and not rejected) failed in a way that affects every component.
 */
export function classifyComponents({ oracleValid, base, cand }) {
  if (!oracleValid) return VERDICT.SKIP;
  const keys = new Set([...Object.keys(base?.comps ?? {}), ...Object.keys(cand.comps ?? {})]);
  if (keys.size === 0) keys.add('all');
  const outcome = (side, k) => {
    if (side.rejected) return 'rejected';
    if (!side.comps) return 'mismatch';
    return side.comps[k] ? 'mismatch' : 'match';
  };
  return worstVerdict([...keys].map((k) => classify({ oracleValid, base: base ? outcome(base, k) : null, cand: outcome(cand, k) })));
}

/** Short text of the failing components. */
export function describeComponents(comps, max = 3) {
  const bad = Object.values(comps ?? {}).filter(Boolean);
  if (!bad.length) return null;
  return bad.slice(0, max).join('; ') + (bad.length > max ? ` (+${bad.length - max} more)` : '');
}
