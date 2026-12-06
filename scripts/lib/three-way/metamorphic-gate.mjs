/**
 * Oracle-side precondition for metamorphic variants. A transform that claims to preserve meaning is kept only
 * when Node gives the same observation for the program before and after it; otherwise the variant is dropped
 * (and counted), so a generator quirk is never reported as an engine error. Control transforms (preserves:
 * false) are always kept; whether Node saw a change is only counted.
 */
import fs from 'node:fs';
import { makeTempDir, runJobs } from './exec.mjs';
import { TRANSFORMS } from './metamorphic.mjs';
import { stableStringify } from './judge.mjs';

/** What the oracle observes, per suite, reduced to what the suite compares. */
const OBSERVE = {
  minifier: {
    job: (it, code) => ({ kind: 'program', programKind: it.kind, code }),
    text: (it) => it.code,
    key: (o) => stableStringify({ phase: o.phase, error: o.error ?? null, value: o.value }),
  },
  analyzer: {
    job: (it, source) => ({ kind: 'analyzer', source }),
    text: (it) => it.source,
    key: (o) => stableStringify({ phase: o.phase, error: o.error ?? null, exports: o.exports, effects: o.effects, loaded: o.loaded }),
  },
};

const usable = (o) => o && o.phase !== 'crash' && o.phase !== 'timeout' && o.phase !== 'syntax';

/**
 * @param {'minifier'|'analyzer'} suite
 * @param {object[]} items  variants carry `transform` and `original` (the text before the transform)
 * @returns {Promise<{ items: object[], stats: { checked: number, dropped: Record<string, number>, unusable: number, controlsChanged: Record<string, number>, controls: Record<string, number> } }>}
 */
export async function gateMetamorphic(suite, items, { batch = 400 } = {}) {
  const obsSpec = OBSERVE[suite];
  const stats = { checked: 0, dropped: {}, unusable: 0, controlsChanged: {}, controls: {}, examples: [], unusableBy: {} };
  const variants = items.filter((it) => it.transform && it.original != null);
  if (!variants.length) return { items, stats };
  const verdict = new Map();
  const dir = makeTempDir('pulsec-3way-meta-');
  try {
    for (let i = 0; i < variants.length; i += batch) {
      const slice = variants.slice(i, i + batch);
      const jobs = [];
      slice.forEach((it, k) => {
        jobs.push({ id: `a:${k}`, ...obsSpec.job(it, it.original) });
        jobs.push({ id: `b:${k}`, ...obsSpec.job(it, obsSpec.text(it)) });
      });
      const results = await runJobs(jobs, { workDir: dir, timeoutMs: 60000 });
      slice.forEach((it, k) => {
        const a = results.get(`a:${k}`);
        const b = results.get(`b:${k}`);
        const preserved = usable(a) && usable(b) && obsSpec.key(a) === obsSpec.key(b);
        const t = it.transform;
        if (TRANSFORMS[t]?.preserves === false) {
          stats.controls[t] = (stats.controls[t] ?? 0) + 1;
          if (!preserved) stats.controlsChanged[t] = (stats.controlsChanged[t] ?? 0) + 1;
          verdict.set(it, true);
          return;
        }
        stats.checked++;
        if (!usable(a) || !usable(b)) {
          stats.unusable++;
          const why = `${a?.phase}->${b?.phase}`;
          stats.unusableBy[why] = (stats.unusableBy[why] ?? 0) + 1;
          verdict.set(it, false);
        } else if (!preserved) {
          stats.dropped[t] = (stats.dropped[t] ?? 0) + 1;
          if (stats.examples.length < 5) stats.examples.push({ name: it.name, before: obsSpec.key(a), after: obsSpec.key(b) });
          verdict.set(it, false);
        } else {
          verdict.set(it, true);
        }
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { items: items.filter((it) => !verdict.has(it) || verdict.get(it)), stats };
}

export function describeGate(suite, stats) {
  const dropped = Object.values(stats.dropped).reduce((a, b) => a + b, 0);
  const parts = Object.entries(stats.dropped).map(([t, n]) => `${t}=${n}`);
  const controls = Object.entries(stats.controls).map(([t, n]) => `${t} ${stats.controlsChanged[t] ?? 0}/${n} changed`);
  return `metamorphic ${suite}: checked ${stats.checked} variant(s) on Node, dropped ${dropped} not preserved${parts.length ? ` (${parts.join(', ')})` : ''}`
    + `${stats.unusable ? `, ${stats.unusable} unusable (${Object.entries(stats.unusableBy).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}${controls.length ? `; controls: ${controls.join(', ')}` : ''}`;
}
