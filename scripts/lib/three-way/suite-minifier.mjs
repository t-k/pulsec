/**
 * Minifier three-way check. Oracle: the original program run by Node in a fresh vm context; each engine's
 * minified program must give the same value or exception.
 *
 * Program kinds:
 *   script    a classic script; the result is its completion value (verify-differential's generator)
 *   body      a function body (may `return` a value or a promise), run as (function () { <body> })()
 *   module    a strict script that leaves its result in globalThis.R_ (fuzz3 MODE=module)
 */
import vm from 'node:vm';
import { canon, classify, stableStringify } from './judge.mjs';

const SCRIPT_TIMEOUT_MS = 300;
const ASYNC_TIMEOUT_MS = 300;

function wrap(kind, code) {
  if (kind === 'body') return `(function(){${code}\n})()`;
  if (kind === 'module') return `"use strict"; (function(){${code}\n})(); R_`;
  return code;
}

export async function runProgram(kind, code) {
  let script;
  try {
    script = new vm.Script(wrap(kind, code));
  } catch (err) {
    return { phase: 'syntax', error: String(err?.name), message: String(err?.message) };
  }
  try {
    let v = script.runInNewContext({}, { timeout: SCRIPT_TIMEOUT_MS });
    if (v && typeof v.then === 'function') {
      let timer;
      const res = await Promise.race([
        Promise.resolve(v).then((value) => ({ value }), (err) => ({ err })),
        new Promise((r) => { timer = setTimeout(() => r({ timeout: true }), ASYNC_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      if (res.timeout) return { phase: 'timeout' };
      if ('err' in res) return { phase: 'run', error: String(res.err?.name) };
      v = res.value;
    }
    return { phase: 'ok', value: canon(v) };
  } catch (err) {
    if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { phase: 'timeout' };
    return { phase: 'run', error: String(err?.name) };
  }
}

function same(a, b) {
  return a.phase === b.phase && (a.error ?? null) === (b.error ?? null) && stableStringify(a.value) === stableStringify(b.value);
}

/** Function source text leaking into a value differs after minification by design. */
function leaksSource(obs) {
  return obs.phase === 'ok' && /function[ (*]|=>|class [A-Za-z{]/.test(stableStringify(obs.value) ?? '');
}

/**
 * @param {{ name: string, kind: 'script'|'body'|'module', code: string, options?: object }} tc
 */
export async function checkMinifierCase3(tc, engines) {
  const oracle = await runProgram(tc.kind, tc.code);
  const oracleValid = (oracle.phase === 'ok' || oracle.phase === 'run') && !leaksSource(oracle);
  const rec = { name: tc.name, origin: tc.origin, kind: tc.kind, code: tc.code, options: tc.options, oracle, oracleValid };
  for (const [label, engine] of [['base', engines.base], ['cand', engines.cand]]) {
    if (!engine) continue;
    if (!oracleValid) { rec[label] = { outcome: 'match' }; continue; }
    let out;
    try {
      out = engine.minify(tc.code, tc.options ?? { module: tc.kind === 'module' }).code;
    } catch (err) {
      rec[label] = { outcome: 'mismatch', diff: `minify threw: ${String(err?.message ?? err).split('\n')[0]}` };
      continue;
    }
    const obs = await runProgram(tc.kind, out);
    const ok = same(oracle, obs);
    rec[label] = { outcome: ok ? 'match' : 'mismatch', diff: ok ? null : `${JSON.stringify(obs)} != ${JSON.stringify(oracle)}`, output: ok ? undefined : out };
  }
  rec.verdict = classify({ oracleValid, base: rec.base ? rec.base.outcome : null, cand: rec.cand.outcome });
  return rec;
}
