/**
 * Fixed cases (fixtures) and shrinking.
 *
 * A fixture is one JSON file under test/fixtures/three-way/<suite>/<name>.json:
 *   { suite, name, description, origin, expect?, ...case fields }
 * `expect` is the aggregated verdict recorded when the fixture was added, against the baseline named in
 * `expectAgainst` (e.g. "main d0340c5"). `--check-expect` compares with it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CANDIDATE_ROOT } from './engines.mjs';
import { worstVerdict } from './judge.mjs';
import { deltaMinimizeBundlerCase, deltaMinimizeLines } from '../../verify-differential.mjs';

export const FIXTURE_ROOT = path.join(CANDIDATE_ROOT, 'test/fixtures/three-way');

export { worstVerdict };

export function loadFixtures(root = FIXTURE_ROOT) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.json')) out.push({ ...JSON.parse(fs.readFileSync(full, 'utf8')), file: full });
    }
  };
  walk(root);
  return out;
}

export function loadFixture(file) {
  return { ...JSON.parse(fs.readFileSync(file, 'utf8')), file: path.resolve(file) };
}

export function saveFixture(dir, fixture) {
  const sub = path.join(dir, fixture.suite);
  fs.mkdirSync(sub, { recursive: true });
  const safe = fixture.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
  const file = path.join(sub, `${safe}.json`);
  const { file: _drop, ...rest } = fixture;
  fs.writeFileSync(file, JSON.stringify(rest, null, 2) + '\n');
  return file;
}

/** First word of a difference ("phase", "value", "log", "exports", "build", ...): kept equal while shrinking. */
export function diffCategory(diff) {
  return String(diff ?? '').split(/[\s:(]/)[0];
}

/** Stop shrinking after `budget` predicate calls (shrinking is best effort). */
export function budgeted(pred, budget = 150) {
  let calls = 0;
  return async (x) => (++calls > budget ? false : pred(x));
}

export async function shrinkFiles(tc, stillFails, budget) {
  return deltaMinimizeBundlerCase(tc, budgeted(stillFails, budget));
}

export async function shrinkText(text, stillFails, budget) {
  const lines = await deltaMinimizeLines(text.split('\n'), budgeted((ls) => stillFails(ls.join('\n')), budget));
  return lines.join('\n');
}
