#!/usr/bin/env node
/**
 * Three-way differential verification: the oracle (the unbundled program run by Node, or TypeScript checking
 * the unbundled declarations), a baseline pulsec build, and the candidate (this checkout).
 *
 * Verdict per variant:
 *   pass         baseline and candidate agree with the oracle (or fail the build with an agreed diagnostic)
 *   regression   only the baseline agrees                -> fails the run
 *   improvement  only the candidate agrees               -> reported
 *   preexisting  neither agrees                          -> reported; fails the run with --strict
 *   mismatch     no baseline given and the candidate disagrees -> fails the run
 *
 * Usage:
 *   PULSEC_BASELINE=<built pulsec checkout> node scripts/verify-three-way.mjs [options]
 *
 * Options:
 *   --profile pr|nightly   pr (default): fixtures + fixed seeds (PICT rows for the bundler); nightly: random exploration
 *   --suite <list>         comma list of fixtures,bundler,minifier,analyzer,dts (default: all)
 *   --baseline <dir>       baseline checkout (overrides PULSEC_BASELINE); omit for a two-way run (candidate vs oracle)
 *   --seed <n>             base seed of the nightly exploration (default: today's date as YYYYMMDD)
 *   --scale <x>            multiply the nightly case counts (default 1)
 *   --strict               also fail on pre-existing errors
 *   --check-expect         fail when a fixture's verdict differs from the `expect` recorded in it
 *   --fixture <file.json>  run one fixture (replay a saved failure); repeatable
 *   --save-failures <dir>  shrink every regression/mismatch (and pre-existing with --strict) and save it as a fixture
 *   --save-preexisting     also shrink and save pre-existing errors (without failing the run)
 *   --max-saved <n>        stop saving after n cases (default 20)
 *   --json <file>          write the full report as JSON
 *   --concurrency <n>      bundler cases run in parallel (default 4)
 *   --verbose              print passing fixtures too
 *
 * Replaying a saved failure:
 *   1. Inspect the saved JSON (files/code/source, the variant, both diffs).
 *   2. node scripts/verify-three-way.mjs --fixture <dir>/<suite>/<name>.json [--baseline <dir>]
 *   3. To keep it as a fixed case, move it to test/fixtures/three-way/<suite>/, give it a descriptive `name`,
 *      `description` and `origin`, and set `expect` (with `expectAgainst`) to the verdict it should have now.
 *      The PR profile runs every fixture under test/fixtures/three-way.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEngines } from './lib/three-way/engines.mjs';
import { VERDICT, verdictFails } from './lib/three-way/judge.mjs';
import { createRng } from './verify-differential.mjs';
import { checkBundlerCase3, configLabel } from './lib/three-way/suite-bundler.mjs';
import { generateBundlerCase3, randomRow, splitRow } from './lib/three-way/gen-bundler.mjs';
import { checkMinifierItems } from './lib/three-way/suite-minifier.mjs';
import { describeGate, gateMetamorphic } from './lib/three-way/metamorphic-gate.mjs';
import { fuzz3Program, legacyProgram, methodProgram } from './lib/three-way/gen-minifier.mjs';
import { checkAnalyzerItems } from './lib/three-way/suite-analyzer.mjs';
import { ATTACKS, grammarModules } from './lib/three-way/gen-analyzer.mjs';
import { checkDtsCase3 } from './lib/three-way/suite-dts.mjs';
import { DTS_TARGETS, generateDtsCase } from './lib/three-way/gen-dts.mjs';
import { TRANSFORMS } from './lib/three-way/metamorphic.mjs';
import { diffCategory, loadFixture, loadFixtures, saveFixture, shrinkFiles, shrinkText, worstVerdict } from './lib/three-way/fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ['fixtures', 'bundler', 'minifier', 'analyzer', 'dts'];

export function parseArgs(argv) {
  const o = { profile: 'pr', suites: SUITES, baseline: process.env.PULSEC_BASELINE || null, seed: null, scale: 1, strict: false,
    checkExpect: false, fixtures: [], saveDir: null, savePreexisting: false, maxSaved: 20, json: null, concurrency: 4, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--profile') o.profile = next();
    else if (a === '--suite') o.suites = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--baseline') o.baseline = next();
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--scale') o.scale = Number(next());
    else if (a === '--strict') o.strict = true;
    else if (a === '--check-expect') o.checkExpect = true;
    else if (a === '--fixture') o.fixtures.push(next());
    else if (a === '--save-failures') o.saveDir = path.resolve(next());
    else if (a === '--max-saved') o.maxSaved = Number(next());
    else if (a === '--save-preexisting') o.savePreexisting = true;
    else if (a === '--json') o.json = path.resolve(next());
    else if (a === '--concurrency') o.concurrency = Math.max(1, Number(next()));
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!['pr', 'nightly'].includes(o.profile)) throw new Error(`unknown profile ${o.profile}`);
  for (const s of o.suites) if (!SUITES.includes(s)) throw new Error(`unknown suite ${s}`);
  if (o.seed == null) o.seed = o.profile === 'nightly' ? Number(new Date().toISOString().slice(0, 10).replaceAll('-', '')) : 1;
  if (o.fixtures.length) o.suites = ['fixtures'];
  return o;
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

/* ------------------------------------------------------------------ case sets ------------------------------------------------------------------ */

function readPictRows() {
  const text = fs.readFileSync(path.join(HERE, 'lib/three-way/bundler-configs.tsv'), 'utf8').trim().split('\n');
  const head = text[0].split('\t');
  return text.slice(1).map((line) => Object.fromEntries(line.split('\t').map((v, i) => [head[i], v])));
}

function bundlerSet(opts) {
  if (opts.profile === 'pr') {
    return readPictRows().map((row, i) => {
      const { config, features } = splitRow(row);
      const tc = generateBundlerCase3(5000 + i, features);
      tc.name = `bundler-pict-row${i + 1}`;
      return { tc, configs: [{ ...config, runModes: [config.runMode] }], row };
    });
  }
  const rng = createRng(opts.seed);
  const count = Math.round(300 * opts.scale);
  return Array.from({ length: count }, (_, i) => {
    const row = randomRow(rng);
    const { features } = splitRow(row);
    const seed = opts.seed * 1000 + i;
    const tc = generateBundlerCase3(seed, features);
    tc.name = `bundler-nightly-${seed}`;
    const minify = rng() < 0.5;
    const treeshake = rng() < 0.8;
    const configs = [
      { format: 'esm', splitting: rng() < 0.5, treeshake, minify },
      { format: 'cjs', splitting: false, treeshake, minify, runModes: ['host', 'empty'] },
      { format: 'iife', splitting: false, treeshake, minify, runModes: ['host', 'empty'] },
    ];
    return { tc, configs, row };
  });
}

function withTransforms(items, rng, names, getText, setText, extra = {}) {
  const out = [];
  for (const it of items) {
    for (const t of names) {
      const text = getText(it);
      let changed;
      try { changed = TRANSFORMS[t].fn(text, rng, { module: it.kind !== 'body' && it.kind !== 'script', ...extra }); } catch { continue; }
      if (changed === text) continue;
      out.push({ ...setText(it, changed), name: `${it.name}~${t}`, transform: t, untransformed: it.name, original: text });
    }
  }
  return out;
}

function minifierSet(opts) {
  const pr = opts.profile === 'pr';
  const s = opts.seed;
  const n = (k) => (pr ? k : Math.round(k * 25 * opts.scale));
  const base = [];
  for (let i = 0; i < n(40); i++) base.push(legacyProgram((pr ? 9000 : s * 10) + i));
  for (let i = 0; i < n(60); i++) base.push(fuzz3Program((pr ? 100 : s * 100) + i, 'sloppy'));
  for (let i = 0; i < n(30); i++) base.push(fuzz3Program((pr ? 200 : s * 100 + 50000) + i, 'async'));
  for (let i = 0; i < n(30); i++) base.push(fuzz3Program((pr ? 300 : s * 100 + 90000) + i, 'module'));
  for (let i = 0; i < n(20); i++) base.push(fuzz3Program((pr ? 400 : s * 100 + 130000) + i, 'sloppy', true));
  for (let i = 0; i < n(30); i++) base.push(methodProgram((pr ? 500 : s * 100 + 170000) + i, i % 2 ? 'async' : 'sloppy'));
  const rng = createRng(s + 7);
  const sample = base.filter((x) => x.origin === 'fuzz3').slice(0, pr ? 40 : base.length);
  const meta = withTransforms(sample, rng, ['escapeIdentifiers', 'unicodeSpace', 'unicodeSpaceStraddle', 'evalParen', 'evalIndirect'],
    (it) => it.code, (it, code) => ({ ...it, code }),
    // Replace every space: programs compare function source text (`f < g`), which a partial replacement changes.
    { p: 1 });
  return [...base, ...meta];
}

function sampleList(list, k, rng) {
  if (list.length <= k) return list.slice();
  const out = [];
  const seen = new Set();
  while (out.length < k) {
    const i = Math.floor(rng() * list.length);
    if (seen.has(i)) continue;
    seen.add(i);
    out.push(list[i]);
  }
  return out;
}

function analyzerSet(opts) {
  const pr = opts.profile === 'pr';
  const rng = createRng(opts.seed + 11);
  const items = [];
  for (const [name, gen] of Object.entries(ATTACKS)) {
    const all = gen();
    const k = pr ? 30 : Math.round(1500 * opts.scale);
    sampleList(all, k, rng).forEach((source, i) => items.push({ name: `analyzer-${name}-${i}`, origin: name, source, kind: 'module' }));
  }
  grammarModules(pr ? 1 : opts.seed, pr ? 100 : Math.round(3000 * opts.scale))
    .forEach((source, i) => items.push({ name: `analyzer-grammar-${i}`, origin: 'grammar', source, kind: 'module' }));
  const meta = withTransforms(sampleList(items, pr ? 120 : items.length, rng), rng,
    ['escapeIdentifiers', 'unicodeSpace', 'unicodeSpaceStraddle'], (it) => it.source, (it, source) => ({ ...it, source }));
  return [...items, ...meta];
}

function dtsSet(opts) {
  const pr = opts.profile === 'pr';
  const out = [];
  for (const t of DTS_TARGETS) {
    const k = pr ? 8 : Math.round(60 * opts.scale);
    for (let i = 0; i < k; i++) out.push(generateDtsCase((pr ? 0 : opts.seed * 1000) + i, t));
  }
  return out;
}

/* ------------------------------------------------------------------ running ------------------------------------------------------------------ */

function rec(suite, name, variant, verdict, extra = {}) {
  return { suite, name, variant, verdict, ...extra };
}

async function runBundler(entries, engines, opts) {
  const results = await pool(entries, opts.concurrency, async ({ tc, configs, row }) => {
    const r = await checkBundlerCase3(tc, configs, engines);
    return r.variants.map((v) => rec('bundler', tc.name, v.label, v.verdict, {
      base: v.base ? { outcome: v.base.outcome, diff: v.base.diff } : null,
      cand: { outcome: v.cand.outcome, diff: v.cand.diff },
      replay: { suite: 'bundler', files: tc.files, entry: tc.entry, features: tc.features, row, limits: tc.limits, oracleMayThrow: tc.oracleMayThrow, trapContract: tc.trapContract,
        configs: [{ ...v.config, runModes: [v.mode] }] },
    }));
  });
  return results.flat();
}

async function runMinifier(items, engines) {
  const res = await checkMinifierItems(items, engines);
  return res.map((r) => rec('minifier', r.name, r.kind, r.verdict, {
    base: r.base ? { outcome: r.base.outcome, diff: r.base.diff } : null,
    cand: { outcome: r.cand.outcome, diff: r.cand.diff },
    transform: r.transform,
    oracleCrash: r.oracle.phase === 'crash' ? true : undefined,
    replay: { suite: 'minifier', kind: r.kind, code: r.code, options: r.options },
  }));
}

async function runAnalyzer(items, engines) {
  const res = await checkAnalyzerItems(items, engines);
  return res.map((r, i) => rec('analyzer', r.name, items[i].origin, r.verdict, {
    base: r.base ? { outcome: r.base.outcome, diff: r.base.diff } : null,
    cand: { outcome: r.cand.outcome, diff: r.cand.diff },
    transform: items[i].transform,
    replay: { suite: 'analyzer', source: items[i].source },
  }));
}

function runDts(items, engines) {
  const out = [];
  for (const tc of items) {
    const r = checkDtsCase3(tc, engines);
    for (const v of r.variants) {
      out.push(rec('dts', tc.name, v.label, v.verdict, {
        base: v.base ? { outcome: v.base.outcome, diff: v.base.diff } : null,
        cand: { outcome: v.cand.outcome, diff: v.cand.diff },
        replay: { suite: 'dts', files: tc.files, entry: tc.entry, consumer: tc.consumer, libs: tc.libs, ambient: tc.ambient, apis: [v.label] },
      }));
    }
  }
  return out;
}

/** Run one fixture; returns the records of all its variants. */
async function runFixture(fx, engines, opts) {
  let records;
  if (fx.suite === 'bundler') {
    const tc = { name: fx.name, files: fx.files, entry: fx.entry, limits: fx.limits, oracleMayThrow: fx.oracleMayThrow, trapContract: fx.trapContract };
    records = await runBundler([{ tc, configs: fx.configs }], engines, opts);
  } else if (fx.suite === 'minifier') {
    records = await runMinifier([{ name: fx.name, kind: fx.kind, code: fx.code, options: fx.options }], engines);
  } else if (fx.suite === 'analyzer') {
    records = await runAnalyzer([{ name: fx.name, source: fx.source, origin: 'fixture' }], engines);
  } else if (fx.suite === 'dts') {
    records = runDts([{ name: fx.name, files: fx.files, entry: fx.entry, consumer: fx.consumer, libs: fx.libs, ambient: fx.ambient }], engines);
    if (fx.apis) records = records.filter((r) => fx.apis.includes(r.variant));
  } else {
    throw new Error(`${fx.file}: unknown suite ${fx.suite}`);
  }
  // Without a baseline, a recorded pre-existing error stays pre-existing instead of an unknown mismatch.
  if (!engines.base && fx.expect === VERDICT.PREEXISTING) {
    for (const r of records) if (r.verdict === VERDICT.MISMATCH) r.verdict = VERDICT.PREEXISTING;
  }
  for (const r of records) { r.fixture = path.relative(process.cwd(), fx.file); r.suite = 'fixtures'; r.fixtureSuite = fx.suite; }
  return records;
}

/* ------------------------------------------------------------------ shrinking ------------------------------------------------------------------ */

async function shrinkRecord(r, engines, opts) {
  const replay = r.replay;
  const same = (r2) => r2 && r2.verdict === r.verdict && diffCategory(r2.cand.diff) === diffCategory(r.cand.diff);
  if (replay.suite === 'bundler') {
    const tc = { name: r.name, files: replay.files, entry: replay.entry, limits: replay.limits, oracleMayThrow: replay.oracleMayThrow, trapContract: replay.trapContract };
    const min = await shrinkFiles(tc, async (cand) => {
      const out = await runBundler([{ tc: { ...tc, files: cand.files }, configs: replay.configs }], engines, { ...opts, concurrency: 1 });
      return same(out[0]);
    }, 200);
    return { ...replay, files: min.files };
  }
  if (replay.suite === 'minifier') {
    const code = await shrinkText(replay.code, async (c) => same((await runMinifier([{ name: r.name, kind: replay.kind, code: c, options: replay.options }], engines))[0]), 200);
    return { ...replay, code };
  }
  if (replay.suite === 'analyzer') {
    const source = await shrinkText(replay.source, async (s) => same((await runAnalyzer([{ name: r.name, source: s, origin: 'shrink' }], engines))[0]), 100);
    return { ...replay, source };
  }
  if (replay.suite === 'dts') {
    const tc = { name: r.name, files: replay.files, entry: replay.entry };
    const min = await shrinkFiles(tc, async (cand) => {
      const out = runDts([{ ...replay, name: r.name, files: cand.files }], engines).filter((x) => x.variant === r.variant);
      return same(out[0]);
    }, 100);
    return { ...replay, files: min.files };
  }
  return replay;
}

/* ------------------------------------------------------------------ report ------------------------------------------------------------------ */

function summarize(records) {
  const by = {};
  for (const r of records) {
    by[r.suite] ??= {};
    by[r.suite][r.verdict] = (by[r.suite][r.verdict] ?? 0) + 1;
  }
  return by;
}

function printRecord(r) {
  const where = r.fixture ? ` [${r.fixture}]` : '';
  console.log(`  ${r.verdict.toUpperCase().padEnd(11)} ${r.suite === 'fixtures' ? r.fixtureSuite : r.suite} ${r.name} ${r.variant ?? ''}${r.transform ? ` (${r.transform})` : ''}${where}`);
  if (r.base && r.base.outcome !== 'match') console.log(`      baseline : ${r.base.outcome}${r.base.diff ? ` - ${r.base.diff}` : ''}`);
  if (r.cand.outcome !== 'match') console.log(`      candidate: ${r.cand.outcome}${r.cand.diff ? ` - ${r.cand.diff}` : ''}`);
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    console.log(src.slice(src.indexOf('/**') + 3, src.indexOf('*/')).replace(/^ \* ?/gm, ''));
    return 0;
  }
  const engines = loadEngines({ baselineRoot: opts.baseline });
  const mode = engines.base ? `three-way (baseline ${engines.base.root})` : 'two-way (no baseline: candidate vs oracle)';
  console.log(`verify-three-way: profile=${opts.profile} seed=${opts.seed} suites=${opts.suites.join(',')} ${mode}`);
  const t0 = Date.now();
  const records = [];
  const timing = {};
  const fixtureExpect = [];
  const metamorphic = {};
  for (const suite of opts.suites) {
    const t = Date.now();
    if (suite === 'fixtures') {
      const list = opts.fixtures.length ? opts.fixtures.map(loadFixture) : loadFixtures();
      for (const fx of list) {
        const recs = await runFixture(fx, engines, opts);
        records.push(...recs);
        const got = worstVerdict(recs.map((x) => x.verdict));
        fixtureExpect.push({ fixture: fx, got });
      }
    } else if (suite === 'bundler') records.push(...await runBundler(bundlerSet(opts), engines, opts));
    else if (suite === 'minifier' || suite === 'analyzer') {
      // A meaning-preserving transform is used only when Node agrees it preserved the meaning.
      const gated = await gateMetamorphic(suite, suite === 'minifier' ? minifierSet(opts) : analyzerSet(opts));
      metamorphic[suite] = gated.stats;
      console.log(describeGate(suite, gated.stats));
      records.push(...await (suite === 'minifier' ? runMinifier : runAnalyzer)(gated.items, engines));
    }
    else if (suite === 'dts') records.push(...runDts(dtsSet(opts), engines));
    timing[suite] = Date.now() - t;
  }

  let failed = false;
  console.log('\nFixtures:');
  for (const { fixture, got } of fixtureExpect) {
    const exp = fixture.expect;
    const flag = opts.checkExpect && exp && exp !== got ? `  <-- expected ${exp}` : '';
    if (flag) failed = true;
    console.log(`  ${got.padEnd(11)} ${fixture.suite}/${fixture.name}${exp ? ` (expect ${exp})` : ''}${flag}`);
  }
  const notable = records.filter((r) => r.verdict !== VERDICT.PASS && r.verdict !== VERDICT.SKIP);
  console.log(`\nNon-passing variants (${notable.length}):`);
  const order = [VERDICT.REGRESSION, VERDICT.MISMATCH, VERDICT.PREEXISTING, VERDICT.IMPROVEMENT];
  for (const v of order) for (const r of notable.filter((x) => x.verdict === v)) {
    if (opts.verbose || r.verdict !== VERDICT.PREEXISTING || r.suite === 'fixtures' || notable.filter((x) => x.verdict === VERDICT.PREEXISTING).length <= 60) printRecord(r);
  }
  const summary = summarize(records);
  console.log('\nSummary:');
  for (const [suite, counts] of Object.entries(summary)) {
    console.log(`  ${suite.padEnd(9)} ${Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(' ')}  (${((timing[suite] ?? 0) / 1000).toFixed(1)}s)`);
  }
  const failing = records.filter((r) => verdictFails(r.verdict, { strict: opts.strict }));
  if (failing.length) failed = true;

  const toSave = opts.savePreexisting
    ? records.filter((r) => verdictFails(r.verdict, { strict: true }))
    : failing;
  if (opts.saveDir && toSave.length) {
    console.log(`\nShrinking ${toSave.length} variant(s) into ${opts.saveDir} ...`);
    const seen = new Set();
    let saved = 0;
    const perSuite = {};
    // Regressions first, then two-way mismatches, then pre-existing errors.
    const order = [VERDICT.REGRESSION, VERDICT.MISMATCH, VERDICT.PREEXISTING];
    for (const r of [...toSave].sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict))) {
      // One saved case per kind of failure: the same root cause tends to show up in many generated cases.
      const key = `${r.suite}|${r.verdict}|${String(r.variant).split(/[+/]/)[0]}|${String(r.cand.diff ?? '').replace(/\d+/g, 'N').slice(0, 50)}`;
      // Fixed cases are saved again only when replayed explicitly with --fixture (to shrink them further).
      if (seen.has(key) || (r.suite === 'fixtures' && !opts.fixtures.length)) continue;
      seen.add(key);
      // Keep room for every suite: at most a quarter of --max-saved each.
      const suiteKey = r.fixtureSuite ?? r.suite;
      if ((perSuite[suiteKey] ?? 0) >= Math.ceil(opts.maxSaved / 4)) continue;
      perSuite[suiteKey] = (perSuite[suiteKey] ?? 0) + 1;
      let replay = r.replay;
      try { replay = await shrinkRecord(r, engines, opts); } catch (err) { console.log(`  shrink failed for ${r.name}: ${err.message}`); }
      const file = saveFixture(opts.saveDir, {
        ...replay, name: `${r.name}-${r.variant ?? ''}`.replace(/[^A-Za-z0-9._+-]+/g, '-'),
        description: `${r.verdict}: candidate ${r.cand.diff ?? r.cand.outcome}`, origin: `verify-three-way ${opts.profile} seed=${opts.seed}`,
        found: { verdict: r.verdict, variant: r.variant, transform: r.transform, base: r.base, cand: r.cand, date: new Date().toISOString().slice(0, 10) },
      });
      console.log(`  saved ${file}`);
      if (++saved >= opts.maxSaved) { console.log(`  (stopped after ${opts.maxSaved} saved cases; raise with --max-saved)`); break; }
    }
  }
  if (opts.json) {
    fs.mkdirSync(path.dirname(opts.json), { recursive: true });
    fs.writeFileSync(opts.json, JSON.stringify({ opts: { ...opts, baseline: engines.base?.root ?? null }, summary, timing, metamorphic, records: records.map(({ replay, ...r }) => (r.verdict === VERDICT.PASS ? r : { ...r, replay })) }, null, 2));
  }
  console.log(`\n${failed ? 'FAILED' : 'OK'} in ${((Date.now() - t0) / 1000).toFixed(1)}s (${engines.base ? (opts.strict ? 'strict: pre-existing errors fail' : 'regressions fail; pre-existing errors are reported only') : 'two-way: every mismatch fails'})`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(err); process.exitCode = 2; });
}
