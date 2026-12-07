// Tests of the three-way verification harness itself (scripts/verify-three-way.mjs and scripts/lib/three-way).
// They use stand-in engines for the verdict wiring, so they do not depend on which pulsec bugs are open.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERDICT, canon, classify, classifyComponents, compareComponents, verdictFails, isAgreedDiagnostic } from '../../../scripts/lib/three-way/judge.mjs';
import { checkBundlerCase3 } from '../../../scripts/lib/three-way/suite-bundler.mjs';
import { checkMinifierCase3, runProgram } from '../../../scripts/lib/three-way/suite-minifier.mjs';
import { checkAnalyzerItems } from '../../../scripts/lib/three-way/suite-analyzer.mjs';
import { checkDtsCase3 } from '../../../scripts/lib/three-way/suite-dts.mjs';
import { generateBundlerCase3, CONFIG_VALUES, FEATURE_VALUES } from '../../../scripts/lib/three-way/gen-bundler.mjs';
import { generateDtsCase, DTS_TARGETS } from '../../../scripts/lib/three-way/gen-dts.mjs';
import { fuzz3Program } from '../../../scripts/lib/three-way/gen-minifier.mjs';
import { TRANSFORMS } from '../../../scripts/lib/three-way/metamorphic.mjs';
import { describeGate, gateMetamorphic } from '../../../scripts/lib/three-way/metamorphic-gate.mjs';
import { judgeTraps } from '../../../scripts/lib/three-way/trap-contract.mjs';
import { createRng } from '../../../scripts/verify-differential.mjs';
import { main as threeWayMain } from '../../../scripts/verify-three-way.mjs';

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/lib/three-way');

describe('three-way verdicts', () => {
  it('classify covers every combination of baseline and candidate outcomes', () => {
    assert.equal(classify({ base: 'match', cand: 'match' }), VERDICT.PASS);
    assert.equal(classify({ base: 'match', cand: 'mismatch' }), VERDICT.REGRESSION);
    assert.equal(classify({ base: 'mismatch', cand: 'match' }), VERDICT.IMPROVEMENT);
    assert.equal(classify({ base: 'mismatch', cand: 'mismatch' }), VERDICT.PREEXISTING);
    assert.equal(classify({ base: 'match', cand: 'rejected' }), VERDICT.PASS);
    assert.equal(classify({ base: 'rejected', cand: 'mismatch' }), VERDICT.REGRESSION);
    assert.equal(classify({ base: null, cand: 'match' }), VERDICT.PASS);
    assert.equal(classify({ base: null, cand: 'mismatch' }), VERDICT.MISMATCH);
    assert.equal(classify({ oracleValid: false, base: 'match', cand: 'mismatch' }), VERDICT.SKIP);
  });

  it('only regressions and two-way mismatches fail by default; pre-existing errors fail with --strict', () => {
    assert.equal(verdictFails(VERDICT.REGRESSION), true);
    assert.equal(verdictFails(VERDICT.MISMATCH), true);
    assert.equal(verdictFails(VERDICT.PREEXISTING), false);
    assert.equal(verdictFails(VERDICT.PREEXISTING, { strict: true }), true);
    assert.equal(verdictFails(VERDICT.IMPROVEMENT, { strict: true }), false);
  });

  it('a regression in one probe is not hidden by a pre-existing error in another probe', () => {
    const oracle = { phase: 'ok', error: null, value: { a: 1, b: 2 }, exports: {}, log: [] };
    const base = { comps: compareComponents(oracle, { ...oracle, value: { a: 0, b: 2 } }) };
    const cand = { comps: compareComponents(oracle, { ...oracle, value: { a: 0, b: 3 } }) };
    assert.equal(classifyComponents({ oracleValid: true, base, cand }), VERDICT.REGRESSION);
    const fixed = { comps: compareComponents(oracle, oracle) };
    assert.equal(classifyComponents({ oracleValid: true, base, cand: fixed }), VERDICT.IMPROVEMENT);
    // A build that fails with the agreed diagnostic counts as acceptable for every component.
    assert.equal(classifyComponents({ oracleValid: true, base, cand: { rejected: true } }), VERDICT.IMPROVEMENT);
    assert.equal(classifyComponents({ oracleValid: true, base: fixed, cand: { rejected: true } }), VERDICT.PASS);
  });

  it('canon distinguishes NaN, -0, undefined and BigInt, hides function names and records throwing reads', () => {
    assert.deepEqual(canon([NaN, -0, 0, undefined, 1n]), [{ $t: 'NaN' }, { $t: '-0' }, 0, { $t: 'undef' }, { $t: 'bigint', v: '1' }]);
    assert.deepEqual(canon(function named() {}), { $t: 'fn' });
    // `__proto__` is an own key like any other: it is neither lost nor taken for the prototype.
    const proto = canon({ ['__proto__']: 17, a: 1 });
    assert.deepEqual(Object.keys(proto), ['__proto__', 'a']);
    assert.equal(Object.getPrototypeOf(proto), Object.prototype);
    assert.notEqual(JSON.stringify(proto), JSON.stringify(canon({ a: 1 })));
    // A key that only the candidate has is a difference, also when the name is inherited by every object.
    for (const key of ['__proto__', 'constructor', 'toString']) {
      const base = { phase: 'ok', value: canon({}) };
      const extra = { phase: 'ok', value: canon({ [key]: 17 }) };
      assert.equal(compareComponents(base, extra)[`value.${key}`], `value.${key} unexpected`, key);
      assert.match(compareComponents(extra, base)[`value.${key}`], /\(missing\)/, key);
    }
    const o = { get bad() { throw new TypeError('x'); }, ok: 1 };
    assert.deepEqual(canon(o), { bad: { $t: 'throws', name: 'TypeError' }, ok: 1 });
    const p = new Proxy({}, { ownKeys() { throw new RangeError('k'); } });
    assert.deepEqual(canon(p), { $t: 'throws', name: 'RangeError' });
  });

  it('accepts the agreed direct-eval build diagnostic only', () => {
    assert.equal(isAgreedDiagnostic("Module 'a.mjs' calls eval() directly, which may read 'x' by name, but the bundle cannot keep that name"), true);
    assert.equal(isAgreedDiagnostic('Code splitting is only supported for format esm'), false);
  });
});

describe('three-way wiring with stand-in engines', () => {
  const echo = { bundle: ({ entry }) => ({ chunks: [{ fileName: 'e.js', code: fs.readFileSync(entry, 'utf8'), isEntry: true }] }) };
  const wrong = { bundle: () => ({ chunks: [{ fileName: 'e.js', code: 'globalThis.__fz = 2;\n', isEntry: true }] }) };
  const reject = { bundle: () => { throw new Error("Module 'e.mjs' calls eval() directly, which may read 'x' by name"); } };
  const tc = { name: 't', files: { 'e.mjs': 'globalThis.__obs.log.push("e");\nglobalThis.__fz = 1;\n' }, entry: 'e.mjs' };
  const configs = [
    { format: 'esm', splitting: false, treeshake: true, minify: false },
    { format: 'iife', splitting: false, treeshake: true, minify: false, runModes: ['host', 'empty'] },
  ];

  it('bundler: baseline right and candidate wrong is a regression in every format and run mode', async () => {
    const r = await checkBundlerCase3(tc, configs, { base: echo, cand: wrong });
    assert.deepEqual(r.oracle.value, 1);
    assert.deepEqual(r.oracle.log, ['e']);
    assert.deepEqual(r.variants.map((v) => `${v.label}:${v.verdict}`), ['esm/host:regression', 'iife/host:regression', 'iife/empty:regression']);
    const swapped = await checkBundlerCase3(tc, configs, { base: wrong, cand: echo });
    assert.deepEqual(swapped.variants.map((v) => v.verdict), ['improvement', 'improvement', 'improvement']);
    const rejected = await checkBundlerCase3(tc, configs.slice(0, 1), { base: echo, cand: reject });
    assert.equal(rejected.variants[0].verdict, VERDICT.PASS);
    assert.equal(rejected.variants[0].cand.outcome, 'rejected');
  });

  it('bundler: an iife runs as a script, so a top-level var becomes a global of the empty context', async () => {
    const script = { name: 's', files: { 'e.mjs': 'export {};\nglobalThis.__fz = eval("typeof arguments");\n' }, entry: 'e.mjs' };
    const asFunction = { bundle: ({ entry }) => ({ chunks: [{ fileName: 'e.js', code: `(function () {\n${fs.readFileSync(entry, 'utf8').replace('export {};', '')}\n})();`, isEntry: true }] }) };
    const asArrow = { bundle: ({ entry }) => ({ chunks: [{ fileName: 'e.js', code: `(() => {\n${fs.readFileSync(entry, 'utf8').replace('export {};', '')}\n})();`, isEntry: true }] }) };
    const r = await checkBundlerCase3(script, [{ format: 'iife', splitting: false, treeshake: true, minify: false, runModes: ['host', 'empty'] }], { base: asArrow, cand: asFunction });
    assert.equal(r.oracle.value, 'undefined');
    assert.deepEqual(r.variants.map((v) => v.verdict), ['regression', 'regression']);
  });

  it('minifier, analyzer and dts suites use the same verdicts', async () => {
    const id = { minify: (s) => ({ code: s }) };
    const broken = { minify: () => ({ code: 'return 0' }) };
    const m = await checkMinifierCase3({ name: 'm', kind: 'body', code: 'return [1, typeof undefined]' }, { base: id, cand: broken });
    assert.equal(m.verdict, VERDICT.REGRESSION);

    const good = { analyzeModule: () => ({ exports: [{ name: 'a', kind: 'value' }], sideEffectStatus: 'unknown', imports: [], dynamicImports: [] }) };
    const blind = { analyzeModule: () => ({ exports: [], sideEffectStatus: 'pure', imports: [], dynamicImports: [] }) };
    const [a] = await checkAnalyzerItems([{ name: 'a', source: 'export const a = f();' }], { base: good, cand: blind });
    assert.equal(a.oracle.effects, 1);
    assert.equal(a.verdict, VERDICT.REGRESSION);
    assert.match(a.cand.diff, /export dropped \["a"\]; pure but 1 call/);

    const dtsCase = { name: 'd', files: { 'e.ts': 'export interface A { a: string }\n' }, entry: 'e.ts', consumer: 'import type { A } from "__MOD__";\nconst a: A = { a: "x" };\nexport { a };\n' };
    const passThrough = { dts: { root: () => ({ code: 'export interface A { a: string }\n' }), pkg: () => ({ code: 'export interface A { a: string }\n' }) } };
    const lossy = { dts: { root: () => ({ code: 'export interface A { b: number }\n' }), pkg: () => ({ code: null, diagnostics: [{ code: 'X', message: 'y' }] }) } };
    const d = checkDtsCase3(dtsCase, { base: passThrough, cand: lossy });
    assert.deepEqual(d.variants.map((v) => `${v.label}:${v.verdict}`), ['root:regression', 'pkg:regression']);
  });

  it('bundler: Proxy traps are judged by the interop contract, not by equality with Node', async () => {
    // Node's trace for a named import of px.cjs (lexer names pa, pb, pg): gopd + get per name, the getter once.
    const at1 = (t, k) => ({ m: 'px', t, k, at: 1 });
    const node = { phase: 'ok', log: ['eval:px', 'eval:pxu'], traps: ['pa', 'pb', 'pg'].flatMap((k) => [at1('gopd', k), at1('get', k)]).concat(at1('getter', 'pg')) };
    const contract = (use) => ({ module: 'px', use, importer: 'eval:pxu', cjsMarker: 'eval:px' });
    const run = (traps, extra = {}) => ({ phase: 'ok', log: ['eval:px', 'eval:pxu'], traps, ...extra });
    // esbuild's __toESM at the import position: getPrototypeOf, ownKeys, a descriptor per key, lazy reads.
    const toEsm = [at1('getPrototypeOf'), at1('ownKeys'), at1('gopd', 'pa'), at1('gopd', 'pb'), at1('gopd', 'pg'), at1('get', '__esModule'), { m: 'px', t: 'get', k: 'pa', at: 2 }, { m: 'px', t: 'getter', k: 'pg', at: 2 }];
    assert.equal(judgeTraps(contract('named'), node, node), null);
    assert.equal(judgeTraps(contract('named'), node, run(toEsm)), null);
    assert.equal(judgeTraps(contract('default'), node, run([{ m: 'px', t: 'get', k: 'pa', at: 2 }])), null);
    assert.match(judgeTraps(contract('unused'), node, run(toEsm)), /ownKeys 1x \(contract: at most 0/);
    assert.match(judgeTraps(contract('default'), node, run(toEsm)), /getPrototypeOf 1x/);
    assert.match(judgeTraps(contract('named'), node, run([...toEsm, at1('ownKeys')])), /ownKeys 2x/);
    assert.match(judgeTraps(contract('named'), node, run([{ m: 'px', t: 'ownKeys', at: 2 }])), /not at the import position/);
    assert.match(judgeTraps(contract('named'), node, run([{ m: 'px', t: 'ownKeys', at: 0 }])), /before eval:px ran/);
    assert.match(judgeTraps(contract('named'), node, run([at1('has', 'pa')])), /traps Node never ran: has pa/);
    assert.equal(judgeTraps(contract('named'), node, run([at1('has', '__esModule')])), null);
    assert.match(judgeTraps(contract('default'), node, run([at1('get', 'then')])), /get then/);
    assert.match(judgeTraps(contract('default'), node, run([at1('gopd', 'zz')])), /getOwnPropertyDescriptor zz/);
    // A different failure is reported by the phase, not twice.
    assert.equal(judgeTraps(contract('unused'), node, run(toEsm, { phase: 'load' })), null);
  });

  it('bundler: the cjsProxy generator records traps in Node, and an enumerating bundle of an unused import is a regression', async () => {
    const tc = generateBundlerCase3(7, { cjsProxy: 'unused' });
    assert.deepEqual(tc.trapContract, { module: 'px', use: 'unused', importer: 'eval:pxu', cjsMarker: 'eval:px' });
    // Stand-ins: run the sources as they are (Node's behaviour) or enumerate px.cjs's exports first, as __toESM does.
    const viaNode = { bundle: ({ entry }) => ({ chunks: [{ fileName: 'e.js', code: `export * from ${JSON.stringify(pathToFileURL(entry).href)};\n`, isEntry: true }] }) };
    const enumerating = { bundle: ({ entry }) => ({ chunks: [{ fileName: 'e.js', code: `import ${JSON.stringify(pathToFileURL(path.join(path.dirname(entry), 'enum.mjs')).href)};\nexport * from ${JSON.stringify(pathToFileURL(entry).href)};\n`, isEntry: true }] }) };
    const files = { ...tc.files, 'enum.mjs': 'import { createRequire } from "node:module";\nconst p = createRequire(import.meta.url)("./px.cjs");\nObject.keys(p);\n' };
    const withEnum = { ...tc, files };
    const r = await checkBundlerCase3(withEnum, [{ format: 'esm', splitting: false, treeshake: true, minify: false }], { base: viaNode, cand: enumerating });
    assert.equal(r.oracleValid, true);
    assert.ok(r.oracle.traps.some((e) => e.t === 'getter' && e.k === 'pg'), JSON.stringify(r.oracle.traps));
    assert.ok(!r.oracle.traps.some((e) => e.t === 'ownKeys'));
    assert.equal(r.variants[0].base.comps.traps, null);
    assert.match(r.variants[0].cand.comps.traps, /ownKeys 1x/);
    assert.equal(r.variants[0].verdict, VERDICT.REGRESSION);
  });

  it('metamorphic variants are kept only when Node gives the same result before and after', async () => {
    const original = 'return [typeof undefined, 1 + 1];';
    const items = [
      { name: 'p', kind: 'body', code: original },
      { name: 'p~escapeIdentifiers', kind: 'body', code: 'return [typeof undefin\\u0065d, 1 + 1];', transform: 'escapeIdentifiers', original },
      { name: 'p~unicodeSpace', kind: 'body', code: 'return [typeof undefined, 1 + 2];', transform: 'unicodeSpace', original },
      { name: 'p~evalIndirect', kind: 'body', code: 'return [typeof undefined, 3];', transform: 'evalIndirect', original },
    ];
    const { items: kept, stats } = await gateMetamorphic('minifier', items);
    assert.deepEqual(kept.map((x) => x.name), ['p', 'p~escapeIdentifiers', 'p~evalIndirect']);
    assert.deepEqual(stats.dropped, { unicodeSpace: 1 });
    assert.deepEqual(stats.controlsChanged, { evalIndirect: 1 });
    assert.match(describeGate('minifier', stats), /dropped 1 not preserved \(unicodeSpace=1\)/);
    // The analyzer oracle runs the same source twice without the module cache hiding its effects.
    const src = 'export const a = f();';
    const an = await gateMetamorphic('analyzer', [{ name: 'a~unicodeSpace', source: `export const a = f(); `, transform: 'unicodeSpace', original: src }, { name: 'a~escapeIdentifiers', source: 'export const a = \\u0066();', transform: 'escapeIdentifiers', original: src }]);
    assert.equal(an.items.length, 2, JSON.stringify(an.stats));
  });

  it('dts consumers are checked in an independent project: an inlined-away import cannot reach the sources', () => {
    const tcase = { name: 'iso', files: { 'a.ts': 'export interface A { a: string }\n', 'e.ts': 'export type { A } from "./a";\n' }, entry: 'e.ts', consumer: 'import type { A } from "__MOD__";\nconst a: A = { a: "x" };\nexport { a };\n' };
    const leaky = { dts: { root: () => ({ code: 'export type { A } from "./a";\n' }), pkg: () => ({ code: 'export type { A } from "./a";\n' }) } };
    const d = checkDtsCase3(tcase, { base: null, cand: leaky });
    assert.equal(d.oracleValid, true);
    assert.deepEqual(d.variants.map((v) => v.verdict), ['mismatch', 'mismatch']);
  });
});

describe('three-way generators and transforms', () => {
  it('the bundler generator is deterministic and every PICT row satisfies the model constraints', () => {
    const f = { cjsEdge: 'uncalledRequire', evalForm: 'paren', unusedImport: 'on', topThisArgs: 'on', genNames: 'on', braceAfterOp: 'on' };
    assert.deepEqual(generateBundlerCase3(7, f), generateBundlerCase3(7, f));
    const lines = fs.readFileSync(path.join(LIB, 'bundler-configs.tsv'), 'utf8').trim().split('\n');
    const head = lines[0].split('\t');
    assert.deepEqual(head, [...Object.keys(CONFIG_VALUES), ...Object.keys(FEATURE_VALUES)]);
    const rows = lines.slice(1);
    for (const line of rows) {
      const row = Object.fromEntries(line.split('\t').map((v, i) => [head[i], v]));
      for (const [k, v] of Object.entries(row)) assert.ok([...(CONFIG_VALUES[k] ?? FEATURE_VALUES[k])].includes(v), `${k}=${v}`);
      if (row.format !== 'esm') assert.equal(row.splitting, 'off');
      if (row.format === 'esm') assert.equal(row.runMode, 'host');
      if (row.legacy === 'on') assert.equal(row.entry, 'esm');
    }
    // The required combinations (seed file) are all in the generated table.
    // A blank seed value leaves the factor to PICT.
    const seeds = fs.readFileSync(path.join(LIB, 'bundler-configs.seed.tsv'), 'utf8').replace(/\n+$/, '').split('\n').slice(1);
    for (const s of seeds) {
      const want = s.split('\t');
      const hit = rows.some((r) => r.split('\t').every((v, i) => !want[i] || want[i] === v));
      assert.ok(hit, `seed row missing from bundler-configs.tsv: ${s}`);
    }
  });

  it('dts cases type-check against their unbundled sources', () => {
    for (const t of DTS_TARGETS) {
      for (let i = 0; i < 2; i++) {
        const d = checkDtsCase3(generateDtsCase(i, t), { base: null, cand: { dts: { root: () => ({ code: '' }), pkg: () => ({ code: '' }) } } });
        assert.equal(d.oracleValid, true, `${t} ${i}: ${d.oracle.join(' | ')}`);
      }
    }
  });

  it('meaning-preserving transforms keep Node results; the (0, eval) control can change them', async () => {
    const src = 'var out = []; function q(x) { var local = 3; out.push(eval("typeof local"), x); return out; } return q(1).concat([typeof q]);';
    const before = await runProgram('body', src);
    assert.equal(before.phase, 'ok');
    for (const name of ['escapeIdentifiers', 'unicodeSpace', 'unicodeSpaceStraddle', 'evalParen']) {
      const text = TRANSFORMS[name].fn(src, createRng(5), { module: false });
      assert.notEqual(text, src, name);
      assert.deepEqual(await runProgram('body', text), before, `${name}: ${text}`);
    }
    const control = TRANSFORMS.evalIndirect.fn(src, createRng(5), { module: false });
    assert.match(control, /\(0, eval\)\("typeof local"\)/);
    assert.notDeepEqual(await runProgram('body', control), before);
  });

  it('the straddling Unicode space crosses a 16-byte boundary', () => {
    const text = TRANSFORMS.unicodeSpaceStraddle.fn('export const a = 1;', createRng(1), { space: ' ' });
    const bytes = Buffer.from(text);
    const at = bytes.indexOf(Buffer.from(' '));
    assert.ok(at >= 0);
    assert.equal(at % 16, 15);
  });

  it('the ported minifier fuzzer is deterministic per seed', () => {
    assert.equal(fuzz3Program(3).code, fuzz3Program(3).code);
    assert.notEqual(fuzz3Program(3).code, fuzz3Program(4).code);
  });
});

describe('verify-three-way CLI', () => {
  it('replays a fixture file in two-way mode and exits 0 when the candidate agrees with Node', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-3way-cli-'));
    try {
      const file = path.join(dir, 'ok.json');
      fs.writeFileSync(file, JSON.stringify({
        suite: 'bundler', name: 'plain-live-binding', files: { 'e.mjs': 'import { v, inc } from "./d.mjs";\ninc();\nglobalThis.__fz = v;\nexport { v };\n', 'd.mjs': 'export let v = 1;\nexport function inc() { v++; }\n' },
        entry: 'e.mjs', configs: [{ format: 'esm', splitting: false, treeshake: true, minify: false }], expect: 'pass',
      }));
      const saved = process.env.PULSEC_BASELINE;
      delete process.env.PULSEC_BASELINE;
      const log = console.log;
      const lines = [];
      console.log = (...a) => lines.push(a.join(' '));
      let code;
      try { code = await threeWayMain(['--fixture', file, '--check-expect']); } finally { console.log = log; if (saved !== undefined) process.env.PULSEC_BASELINE = saved; }
      assert.equal(code, 0, lines.join('\n'));
      assert.ok(lines.some((l) => /pass\s+bundler\/plain-live-binding \(expect pass\)/.test(l)), lines.join('\n'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
