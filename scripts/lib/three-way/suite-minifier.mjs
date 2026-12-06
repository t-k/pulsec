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
import fs from 'node:fs';
import { canon, classify, stableStringify } from './judge.mjs';
import { makeTempDir, runJobs } from './exec.mjs';

const SCRIPT_TIMEOUT_MS = 300;
const ASYNC_TIMEOUT_MS = 300;

function wrap(kind, code) {
  if (kind === 'body') return `(function(){${code}\n})()`;
  if (kind === 'module') return `"use strict"; (function(){${code}\n})(); R_`;
  return code;
}

/** In-process run (tests only; the suite runs programs in child processes). */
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

function minifyWith(engine, tc) {
  try {
    return { code: engine.minify(tc.code, tc.options ?? { module: tc.kind === 'module' }).code };
  } catch (err) {
    return { error: `minify threw: ${String(err?.message ?? err).split('\n')[0]}` };
  }
}

/**
 * Programs run in child processes (a program can crash Node itself; see the nightly notes), in batches.
 * @param {Array<{ name: string, kind: 'script'|'body'|'module', code: string, options?: object }>} items
 */
export async function checkMinifierItems(items, engines, { batch = 300 } = {}) {
  const dir = makeTempDir('pulsec-3way-min-');
  const out = [];
  try {
    for (let i = 0; i < items.length; i += batch) {
      const slice = items.slice(i, i + batch);
      const jobs = [];
      const outputs = slice.map((tc, k) => {
        jobs.push({ id: `o:${k}`, kind: 'program', programKind: tc.kind, code: tc.code });
        const o = {};
        for (const [label, engine] of [['base', engines.base], ['cand', engines.cand]]) {
          if (!engine) continue;
          o[label] = minifyWith(engine, tc);
          if (o[label].code != null) jobs.push({ id: `${label}:${k}`, kind: 'program', programKind: tc.kind, code: o[label].code });
        }
        return o;
      });
      const results = await runJobs(jobs, { workDir: dir, timeoutMs: 60000 });
      slice.forEach((tc, k) => {
        const oracle = results.get(`o:${k}`);
        const oracleValid = (oracle.phase === 'ok' || oracle.phase === 'run') && !leaksSource(oracle);
        const rec = { name: tc.name, origin: tc.origin, kind: tc.kind, code: tc.code, options: tc.options, transform: tc.transform, oracle, oracleValid };
        for (const label of ['base', 'cand']) {
          const o = outputs[k][label];
          if (!o) continue;
          if (!oracleValid) { rec[label] = { outcome: 'match' }; continue; }
          if (o.error) { rec[label] = { outcome: 'mismatch', diff: o.error }; continue; }
          const obs = results.get(`${label}:${k}`);
          const ok = same(oracle, obs);
          rec[label] = { outcome: ok ? 'match' : 'mismatch', diff: ok ? null : `${JSON.stringify(obs)} != ${JSON.stringify(oracle)}`, output: ok ? undefined : o.code };
        }
        rec.verdict = classify({ oracleValid, base: rec.base ? rec.base.outcome : null, cand: rec.cand.outcome });
        out.push(rec);
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** One case (used by the tests and shrinking). */
export async function checkMinifierCase3(tc, engines) {
  return (await checkMinifierItems([tc], engines))[0];
}
