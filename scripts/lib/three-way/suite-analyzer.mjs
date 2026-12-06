/**
 * Analyzer three-way check. Oracle: Node loads the module and reports its export names and the calls made
 * to instrumented globals while loading. An engine's analysis is correct when
 *   - its runtime export names equal Node's,
 *   - it does not say `pure` when a call or a module load was observed,
 *   - a module load that Node observed appears among its imports or dynamic imports.
 */
import { classify } from './judge.mjs';
import { makeTempDir, runJobs } from './exec.mjs';
import fs from 'node:fs';

export function judgeAnalysis(oracle, analysis) {
  const problems = [];
  const expected = oracle.exports;
  const actual = analysis.exports.filter((e) => e.kind !== 'type').map((e) => e.name).sort();
  const missing = expected.filter((n) => !actual.includes(n));
  const invented = actual.filter((n) => !expected.includes(n));
  if (missing.length) problems.push(`export dropped ${JSON.stringify(missing)}`);
  if (invented.length) problems.push(`export invented ${JSON.stringify(invented)}`);
  if (analysis.sideEffectStatus === 'pure' && (oracle.effects > 0 || oracle.loaded)) {
    problems.push(`pure but ${oracle.effects} call(s)${oracle.loaded ? ' + load' : ''}`);
  }
  if (oracle.loaded) {
    const rt = [...analysis.imports.filter((i) => i.kind !== 'type').map((i) => i.specifier), ...analysis.dynamicImports.map((d) => d.specifier)];
    if (!rt.includes(oracle.spec)) problems.push('dynamic import lost');
  }
  return problems;
}

function analyzeWith(engine, source) {
  try {
    const a = engine.analyzeModule(source);
    return { outcome: null, analysis: a };
  } catch (err) {
    return { outcome: 'mismatch', diff: `analyzer threw: ${String(err?.message ?? err).split('\n')[0]}` };
  }
}

/**
 * @param {Array<{ name: string, source: string, origin?: string }>} items  sources may contain `DEP`
 * @returns {Promise<Array<{ name, source, oracle, oracleValid, base, cand, verdict }>>}
 */
export async function checkAnalyzerItems(items, engines, { batch = 400 } = {}) {
  const dir = makeTempDir('pulsec-3way-an-');
  const out = [];
  try {
    for (let i = 0; i < items.length; i += batch) {
      const slice = items.slice(i, i + batch);
      const jobs = slice.map((it, k) => ({ id: k, kind: 'analyzer', source: it.source }));
      const results = await runJobs(jobs, { workDir: dir, timeoutMs: 60000 });
      slice.forEach((it, k) => {
        const oracle = results.get(k);
        const oracleValid = oracle.phase === 'ok';
        const rec = { name: it.name, origin: it.origin, source: oracle.source ?? it.source, oracle, oracleValid };
        for (const [label, engine] of [['base', engines.base], ['cand', engines.cand]]) {
          if (!engine) continue;
          if (!oracleValid) { rec[label] = { outcome: 'match' }; continue; }
          const r = analyzeWith(engine, rec.source);
          if (r.outcome) { rec[label] = { outcome: r.outcome, diff: r.diff }; continue; }
          const problems = judgeAnalysis(oracle, r.analysis);
          rec[label] = { outcome: problems.length ? 'mismatch' : 'match', diff: problems.join('; ') || null, status: r.analysis.sideEffectStatus };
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
