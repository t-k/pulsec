#!/usr/bin/env node
/**
 * Interleaved CI benchmark suite for @pulsec/vite, @pulsec/vitest, @pulsec/node, and @pulsec/dts.
 * Compares against oxc-transform, @swc-next/core, esbuild, tsx, Node native --experimental-transform-types,
 * typescript.transpileModule, and typescript.transpileDeclaration.
 *
 * Usage:
 *   node scripts/bench-packages.mjs --competitors-dir /tmp/comp --rounds 7 --enforce --summary "$GITHUB_STEP_SUMMARY"
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import pulsecVite from '../packages/vite/src/index.mjs';
import pulsecVitest from '../packages/vitest/src/index.mjs';
import {
  bundleEntries,
  createDtsCache,
  emitDeclarationsSync,
  emitProject,
} from '../packages/dts/src/index.mjs';

const require = createRequire(import.meta.url);
const { bundleDeclarations: coreBundleDeclarations } = require('../src/dts.cjs');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../packages/node/src/register.mjs')).href;

function argVal(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const competitorsDir = argVal('--competitors-dir');
const rounds = Number(argVal('--rounds', '7'));
const minRatio = Number(argVal('--min-ratio', '0.90'));
const enforce = process.argv.includes('--enforce');
const summaryFile = argVal('--summary');

const compRequire = competitorsDir
  ? createRequire(path.join(path.resolve(competitorsDir), 'package.json'))
  : null;

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function runInterleaved(entries, numRounds, warmupRounds = 3) {
  for (let w = 0; w < warmupRounds; w++) {
    for (const e of entries) await e.fn();
  }
  const buckets = entries.map(() => []);
  for (let r = 0; r < numRounds; r++) {
    // Alternate execution order across rounds to eliminate thermal/JIT ordering bias.
    const order = r % 2 === 0
      ? entries.map((_, i) => i)
      : entries.map((_, i) => entries.length - 1 - i);
    for (const idx of order) {
      const t0 = performance.now();
      await entries[idx].fn();
      buckets[idx].push(performance.now() - t0);
    }
  }
  const out = {};
  for (let i = 0; i < entries.length; i++) {
    out[entries[i].key] = median(buckets[i]);
  }
  return out;
}

// Load optional competitors
let oxc = null;
let swcNext = null;
let esbuild = null;
let ts = null;
let tsxBin = null;

try {
  ts = require('typescript');
} catch {
  ts = null;
}

if (compRequire) {
  try { oxc = compRequire('oxc-transform'); } catch (e) { if (enforce) throw new Error(`Failed to load oxc-transform: ${e.message}`); }
  try { esbuild = compRequire('esbuild'); } catch (e) { if (enforce) throw new Error(`Failed to load esbuild: ${e.message}`); }
  try {
    const swcEntry = path.join(path.resolve(competitorsDir), 'node_modules/@swc-next/core/dist/index.js');
    if (fs.existsSync(swcEntry)) {
      swcNext = await import(pathToFileURL(swcEntry).href);
    } else if (enforce) {
      throw new Error(`Missing @swc-next/core at ${swcEntry}`);
    }
  } catch (e) {
    if (enforce) throw new Error(`Failed to load @swc-next/core: ${e.message}`);
  }
  const candTsx = path.join(path.resolve(competitorsDir), 'node_modules/.bin/tsx');
  if (fs.existsSync(candTsx)) tsxBin = candTsx;
  else if (enforce) throw new Error(`Missing tsx binary at ${candTsx}`);
}

const failures = [];
const md = [];
md.push(`## Workspace Package Benchmarks (${process.platform} ${process.arch}, Node ${process.version})`);
md.push('');

// ---------------------------------------------------------------------------
// 1. @pulsec/vite & @pulsec/vitest (200 TS modules: enum + parameter properties, map=on)
// ---------------------------------------------------------------------------
const N = 200;
const enumSamples = Array.from({ length: N }, (_, i) => ({
  id: `/app/src/mod${i}.ts`,
  code:
    `export interface Config${i} { id: number; tags: string[]; }\n` +
    `export enum State${i} { Idle = 0, Active = 1 }\n` +
    `export class Service${i} {\n` +
    `  constructor(public cfg: Config${i}, private state: State${i} = State${i}.Idle) {}\n` +
    `  compute(x: number, y: number): number { return (x + y) * this.cfg.id + this.state; }\n` +
    `}\n`,
}));

const stripSamples = Array.from({ length: N }, (_, i) => ({
  id: `/app/src/strip${i}.ts`,
  code:
    `export interface Config${i} { id: number; tags: string[]; }\n` +
    `export type State${i} = 0 | 1;\n` +
    `export class Service${i} {\n` +
    `  cfg: Config${i};\n` +
    `  constructor(cfg: Config${i}) { this.cfg = cfg; }\n` +
    `  compute(x: number, y: number): number { return (x + y) * this.cfg.id; }\n` +
    `}\n`,
}));

function buildTransformSuites(samples) {
  const viteCold = pulsecVite({ sourceMap: true, maxCacheSize: 0 });
  const viteWarm = pulsecVite({ sourceMap: true, maxCacheSize: 512 });
  const vitestCold = pulsecVitest({ maxCacheSize: 0 });
  for (const s of samples) viteWarm.transform(s.code, s.id);

  // Interleave fast native engines separately from heavy JS/IPC compilers (esbuild, ts.transpileModule)
  // so TypeScript's large V8 AST allocations do not trigger major GC pauses inside 1ms native windows.
  const fastRunners = [
    { key: 'viteCold', fn: () => { for (let i = 0; i < samples.length; i++) viteCold.transform(samples[i].code, samples[i].id); } },
    { key: 'viteWarm', fn: () => { for (let i = 0; i < samples.length; i++) viteWarm.transform(samples[i].code, samples[i].id); } },
    { key: 'vitestCold', fn: () => { for (let i = 0; i < samples.length; i++) vitestCold.transform(samples[i].code, samples[i].id); } },
  ];
  if (oxc) {
    fastRunners.push({
      key: 'oxc',
      fn: () => { for (let i = 0; i < samples.length; i++) oxc.transformSync(samples[i].id, samples[i].code, { sourcemap: true }); },
    });
  }
  if (swcNext) {
    fastRunners.push({
      key: 'swcNext',
      fn: () => {
        for (let i = 0; i < samples.length; i++) {
          swcNext.transformSync(samples[i].code, {
            filename: samples[i].id,
            sourceMap: true,
            parser: { lang: 'ts' },
            transformer: { target: 'esnext' },
          });
        }
      },
    });
  }
  const slowRunners = [];
  if (esbuild) {
    slowRunners.push({
      key: 'esbuild',
      fn: () => {
        for (let i = 0; i < samples.length; i++) {
          esbuild.transformSync(samples[i].code, {
            sourcefile: samples[i].id,
            loader: 'ts',
            target: 'esnext',
            sourcemap: true,
          });
        }
      },
    });
  }
  if (ts) {
    slowRunners.push({
      key: 'ts',
      fn: () => {
        for (let i = 0; i < samples.length; i++) {
          ts.transpileModule(samples[i].code, {
            fileName: samples[i].id,
            compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, sourceMap: true },
          });
        }
      },
    });
  }
  return { fastRunners, slowRunners };
}

async function runTransformSuite(samples) {
  const { fastRunners, slowRunners } = buildTransformSuites(samples);
  const fast = await runInterleaved(fastRunners, rounds, 3);
  const slow = slowRunners.length > 0 ? await runInterleaved(slowRunners, Math.min(rounds, 3), 1) : {};
  return { ...fast, ...slow };
}

const enumRes = await runTransformSuite(enumSamples);
const stripRes = await runTransformSuite(stripSamples);

const transformRows = [
  { name: 'TS Enum+ParamProp 200f (map=on)', r: enumRes },
  { name: 'TS Type-Strip 200f (map=on)', r: stripRes },
];

console.log('\n=== @pulsec/vite & @pulsec/vitest Transform Benchmarks (median ms, interleaved) ===');
md.push('### `@pulsec/vite` & `@pulsec/vitest` Transform (200 TS modules, `sourceMap: true`)');
md.push('| Suite | `@pulsec/vite` cold | `@pulsec/vitest` cold | `@pulsec/vite` warm | `oxc-transform` | `@swc-next/core` | `esbuild` | `ts.transpileModule` | vs fastest competitor | Status |');
md.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');

for (const row of transformRows) {
  const { r } = row;
  const competitors = [r.oxc, r.swcNext, r.esbuild, r.ts].filter(v => typeof v === 'number');
  const fastestComp = competitors.length > 0 ? Math.min(...competitors) : null;
  const worstPulsec = Math.max(r.viteCold, r.vitestCold);
  const ratio = fastestComp !== null ? fastestComp / worstPulsec : null;
  const pass = ratio === null || ratio >= minRatio;
  if (!pass) failures.push(`${row.name}: @pulsec/vite=${r.viteCold.toFixed(2)}ms @pulsec/vitest=${r.vitestCold.toFixed(2)}ms vs fastest ${fastestComp.toFixed(2)}ms (${ratio.toFixed(2)}x < ${minRatio}x)`);
  const fmt = v => (typeof v === 'number' ? `${v.toFixed(2)} ms` : 'n/a');
  console.log(
    `${row.name.padEnd(34)} vite=${fmt(r.viteCold)} vitest=${fmt(r.vitestCold)} warm=${fmt(r.viteWarm)} oxc=${fmt(r.oxc)} swc-next=${fmt(r.swcNext)} esbuild=${fmt(r.esbuild)} ts=${fmt(r.ts)} ratio=${ratio ? `${ratio.toFixed(2)}x` : 'n/a'}`,
  );
  md.push(
    `| ${row.name} | ${fmt(r.viteCold)} | ${fmt(r.vitestCold)} | ${fmt(r.viteWarm)} | ${fmt(r.oxc)} | ${fmt(r.swcNext)} | ${fmt(r.esbuild)} | ${fmt(r.ts)} | **${ratio ? `${ratio.toFixed(2)}x` : 'n/a'}** | ${pass ? 'PASS' : 'FAIL'} |`,
  );
}
md.push('');

// ---------------------------------------------------------------------------
// 2. @pulsec/node Loader Startup + Execution (40 TS modules on disk)
// ---------------------------------------------------------------------------
const nodeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-ci-node-'));
try {
  fs.writeFileSync(path.join(nodeTmp, 'package.json'), JSON.stringify({ type: 'module' }));
  const files = [];
  for (let i = 0; i < 40; i++) {
    const f = path.join(nodeTmp, `m${i}.ts`);
    fs.writeFileSync(f, enumSamples[i].code);
    files.push(f);
  }
  const entry = path.join(nodeTmp, 'entry.ts');
  fs.writeFileSync(
    entry,
    files.map((_, i) => `import { Service${i}, State${i} } from "./m${i}.ts";`).join('\n') +
    '\nconst total: number = ' +
    files.map((_, i) => `new Service${i}({ id: ${i + 1}, tags: [] }, State${i}.Active).compute(1, 2)`).join(' + ') +
    ';\nif (total !== 2500) throw new Error("bad: " + total);\n',
  );

  const nodeRunners = [
    {
      key: 'pulsecNode',
      fn: () => execFileSync(process.execPath, ['--import', registerUrl, entry], { stdio: 'pipe' }),
    },
  ];
  // Node.js 26 removed --experimental-transform-types; probe before adding to runners.
  let hasNodeTransformTypes = false;
  try {
    execFileSync(process.execPath, ['--experimental-transform-types', '--no-warnings', entry], { stdio: 'pipe' });
    hasNodeTransformTypes = true;
  } catch {
    hasNodeTransformTypes = false;
  }
  if (hasNodeTransformTypes) {
    nodeRunners.push({
      key: 'nodeNative',
      fn: () => execFileSync(process.execPath, ['--experimental-transform-types', '--no-warnings', entry], { stdio: 'pipe' }),
    });
  }
  if (tsxBin) {
    nodeRunners.push({
      key: 'tsx',
      fn: () => execFileSync(tsxBin, [entry], { stdio: 'pipe' }),
    });
  }
  const nodeRes = await runInterleaved(nodeRunners, Math.min(rounds, 5), 1);
  const compTimes = [nodeRes.nodeNative, nodeRes.tsx].filter(v => typeof v === 'number');
  const fastestNodeComp = compTimes.length > 0 ? Math.min(...compTimes) : null;
  const nodeRatio = fastestNodeComp !== null ? fastestNodeComp / nodeRes.pulsecNode : null;
  const nodePass = nodeRatio === null || nodeRatio >= minRatio;
  if (!nodePass) failures.push(`@pulsec/node loader: ${nodeRes.pulsecNode.toFixed(2)}ms vs fastest ${fastestNodeComp.toFixed(2)}ms (${nodeRatio.toFixed(2)}x)`);

  console.log('\n=== @pulsec/node Startup + Exec (40 TS modules, median ms) ===');
  console.log(
    `@pulsec/node=${nodeRes.pulsecNode.toFixed(2)}ms  node--experimental-transform-types=${nodeRes.nodeNative ? `${nodeRes.nodeNative.toFixed(2)}ms` : 'n/a'}  tsx=${nodeRes.tsx ? `${nodeRes.tsx.toFixed(2)}ms` : 'n/a'}  ratio=${nodeRatio ? `${nodeRatio.toFixed(2)}x` : 'n/a'}`,
  );
  md.push('### `@pulsec/node` Loader Startup + Execution (40 TS modules)');
  md.push('| `@pulsec/node/register` | `node --experimental-transform-types` | `tsx` (esbuild) | vs fastest competitor | Status |');
  md.push('| ---: | ---: | ---: | ---: | :---: |');
  md.push(
    `| ${nodeRes.pulsecNode.toFixed(2)} ms | ${nodeRes.nodeNative ? `${nodeRes.nodeNative.toFixed(2)} ms` : 'n/a (Node 26+)'} | ${nodeRes.tsx ? `${nodeRes.tsx.toFixed(2)} ms` : 'n/a'} | **${nodeRatio ? `${nodeRatio.toFixed(2)}x` : 'n/a'}** | ${nodePass ? 'PASS' : 'FAIL'} |`,
  );
  md.push('');
} finally {
  fs.rmSync(nodeTmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 3. @pulsec/dts Declaration Emission & Bundling (122 TS modules)
// ---------------------------------------------------------------------------
const dtsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-ci-dts-'));
try {
  const srcDir = path.join(dtsTmp, 'src');
  const outDir = path.join(dtsTmp, 'dist');
  fs.mkdirSync(srcDir, { recursive: true });
  const M = 120;
  for (let i = 0; i < M; i++) {
    const imp = i > 0 ? `import type { Item${i - 1} } from "./m${i - 1}.js";\n` : '';
    const ref = i > 0 ? `prev?: Item${i - 1};` : '';
    fs.writeFileSync(
      path.join(srcDir, `m${i}.ts`),
      `${imp}export interface Item${i} { id: number; name: string; ${ref} }\n` +
      `export function make${i}(id: number): Item${i} { return { id, name: "m${i}" }; }\n`,
    );
  }
  const entryA = path.join(srcDir, 'entryA.ts');
  const entryB = path.join(srcDir, 'entryB.ts');
  fs.writeFileSync(entryA, `export * from "./m${M - 1}.js";\nexport const entryA: string = "A";\n`);
  fs.writeFileSync(entryB, `export * from "./m${M - 1}.js";\nexport const entryB: string = "B";\n`);

  const memItems = fs.readdirSync(srcDir).map(f => ({
    file: path.join(srcDir, f),
    source: fs.readFileSync(path.join(srcDir, f), 'utf8'),
  }));

  const dtsMemRunners = [
    { key: 'pulsecDtsMem', fn: () => emitDeclarationsSync(memItems) },
  ];
  if (oxc) {
    dtsMemRunners.push({
      key: 'oxcDts',
      fn: () => { for (let i = 0; i < memItems.length; i++) oxc.isolatedDeclarationSync(memItems[i].file, memItems[i].source); },
    });
  }
  if (ts) {
    dtsMemRunners.push({
      key: 'tsDts',
      fn: () => {
        for (let i = 0; i < memItems.length; i++) {
          ts.transpileDeclaration(memItems[i].source, {
            fileName: memItems[i].file,
            compilerOptions: { isolatedDeclarations: true, declaration: true },
          });
        }
      },
    });
  }
  const dtsMemRes = await runInterleaved(dtsMemRunners, rounds);

  const warmBundleCache = createDtsCache();
  await bundleEntries({ entries: { a: entryA, b: entryB }, cache: warmBundleCache });
  const warmProjCache = createDtsCache();
  await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache: warmProjCache });
  const outDirTs = path.join(dtsTmp, 'dist-ts');
  fs.mkdirSync(outDirTs, { recursive: true });
  const srcFiles = fs.readdirSync(srcDir).map(f => ({
    src: path.join(srcDir, f),
    dest: path.join(outDirTs, f.replace(/\.ts$/, '.d.ts')),
  }));

  const dtsDiskRunners = [
    {
      key: 'coreSeq',
      fn: async () => {
        await coreBundleDeclarations({ entry: entryA });
        await coreBundleDeclarations({ entry: entryB });
      },
    },
    { key: 'bundleCold', fn: () => bundleEntries({ entries: { a: entryA, b: entryB } }) },
    { key: 'bundleWarm', fn: () => bundleEntries({ entries: { a: entryA, b: entryB }, cache: warmBundleCache }) },
    { key: 'projCold', fn: () => emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, skipUnchanged: false }) },
    { key: 'projWarm', fn: () => emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache: warmProjCache }) },
  ];
  if (ts) {
    dtsDiskRunners.push({
      key: 'tsProjDisk',
      fn: async () => {
        await Promise.all(srcFiles.map(async item => {
          const text = await fs.promises.readFile(item.src, 'utf8');
          const res = ts.transpileDeclaration(text, {
            fileName: item.src,
            compilerOptions: { isolatedDeclarations: true, declaration: true },
          });
          await fs.promises.writeFile(item.dest, res.outputText, 'utf8');
        }));
      },
    });
  }
  const dtsDiskRes = await runInterleaved(dtsDiskRunners, Math.min(rounds, 5), 1);

  const dtsComp = [dtsMemRes.oxcDts, dtsMemRes.tsDts].filter(v => typeof v === 'number');
  const fastestDtsComp = dtsComp.length > 0 ? Math.min(...dtsComp) : null;
  const dtsRatio = fastestDtsComp !== null ? fastestDtsComp / dtsMemRes.pulsecDtsMem : null;
  const dtsPass = dtsRatio === null || dtsRatio >= minRatio;
  if (!dtsPass) failures.push(`@pulsec/dts emitDeclarationsSync: ${dtsMemRes.pulsecDtsMem.toFixed(2)}ms vs fastest ${fastestDtsComp.toFixed(2)}ms (${dtsRatio.toFixed(2)}x)`);

  const bundleRatio = dtsDiskRes.coreSeq / dtsDiskRes.bundleCold;
  const bundlePass = bundleRatio >= minRatio;
  if (!bundlePass) failures.push(`@pulsec/dts bundleEntries cold: ${dtsDiskRes.bundleCold.toFixed(2)}ms vs sequential ${dtsDiskRes.coreSeq.toFixed(2)}ms (${bundleRatio.toFixed(2)}x)`);

  console.log('\n=== @pulsec/dts Benchmarks (122 TS modules, median ms) ===');
  console.log(
    `in-mem emit: @pulsec/dts=${dtsMemRes.pulsecDtsMem.toFixed(2)}ms  oxc=${dtsMemRes.oxcDts ? `${dtsMemRes.oxcDts.toFixed(2)}ms` : 'n/a'}  ts.transpileDeclaration=${dtsMemRes.tsDts ? `${dtsMemRes.tsDts.toFixed(2)}ms` : 'n/a'}  ratio=${dtsRatio ? `${dtsRatio.toFixed(2)}x` : 'n/a'}`,
  );
  console.log(
    `bundleEntries: cold=${dtsDiskRes.bundleCold.toFixed(2)}ms  warm=${dtsDiskRes.bundleWarm.toFixed(2)}ms  vs seq=${dtsDiskRes.coreSeq.toFixed(2)}ms (${bundleRatio.toFixed(2)}x)`,
  );
  const projRatio = typeof dtsDiskRes.tsProjDisk === 'number' ? dtsDiskRes.tsProjDisk / dtsDiskRes.projCold : null;
  const projPass = projRatio === null || projRatio >= minRatio;
  if (!projPass) failures.push(`@pulsec/dts emitProject cold: ${dtsDiskRes.projCold.toFixed(2)}ms vs ts.transpileDeclaration (disk) ${dtsDiskRes.tsProjDisk.toFixed(2)}ms (${projRatio.toFixed(2)}x)`);
  console.log(
    `emitProject: cold=${dtsDiskRes.projCold.toFixed(2)}ms  warm=${dtsDiskRes.projWarm.toFixed(2)}ms  vs ts.transpileDeclaration (disk)=${dtsDiskRes.tsProjDisk ? `${dtsDiskRes.tsProjDisk.toFixed(2)}ms (${projRatio.toFixed(2)}x)` : 'n/a'}`,
  );

  md.push('### `@pulsec/dts` Declaration Emission & Bundling (122 TS modules)');
  md.push('| Workload | `@pulsec/dts` | Competitor / Baseline | Speedup | Status |');
  md.push('| --- | ---: | ---: | ---: | :---: |');
  md.push(
    `| \`emitDeclarationsSync\` (122 mem) | ${dtsMemRes.pulsecDtsMem.toFixed(2)} ms | \`oxc\` ${dtsMemRes.oxcDts ? `${dtsMemRes.oxcDts.toFixed(2)} ms` : 'n/a'} / \`ts.transpileDeclaration\` ${dtsMemRes.tsDts ? `${dtsMemRes.tsDts.toFixed(2)} ms` : 'n/a'} | **${dtsRatio ? `${dtsRatio.toFixed(2)}x` : 'n/a'}** | ${dtsPass ? 'PASS' : 'FAIL'} |`,
  );
  md.push(
    `| \`bundleEntries\` (2 entries, 122-mod graph) | ${dtsDiskRes.bundleCold.toFixed(2)} ms (cold) / ${dtsDiskRes.bundleWarm.toFixed(2)} ms (warm) | sequential ${dtsDiskRes.coreSeq.toFixed(2)} ms | **${bundleRatio.toFixed(2)}x** (cold) | ${bundlePass ? 'PASS' : 'FAIL'} |`,
  );
  md.push(
    `| \`emitProject\` (122 files on disk) | ${dtsDiskRes.projCold.toFixed(2)} ms (cold) / ${dtsDiskRes.projWarm.toFixed(2)} ms (warm) | \`ts.transpileDeclaration\` (disk) ${dtsDiskRes.tsProjDisk ? `${dtsDiskRes.tsProjDisk.toFixed(2)} ms` : 'n/a'} | **${projRatio ? `${projRatio.toFixed(2)}x` : 'n/a'}** (cold) | ${projRatio !== null ? (projPass ? 'PASS' : 'FAIL') : 'INFO'} |`,
  );
  md.push('');
} finally {
  fs.rmSync(dtsTmp, { recursive: true, force: true });
}

if (summaryFile) {
  fs.appendFileSync(summaryFile, `${md.join('\n')}\n`);
}

if (enforce && failures.length > 0) {
  console.error('\nBenchmark regression(s) detected:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
