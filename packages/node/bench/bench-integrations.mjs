import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pulsecVite from '../../vite/src/index.mjs';
import pulsecVitest from '../../vitest/src/index.mjs';
import { transformFile, LoaderFsCache } from '../src/index.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registerUrl = pathToFileURL(path.resolve(__dirname, '../src/register.mjs')).href;

const compIdx = process.argv.indexOf('--competitors-dir');
const competitorsDir = compIdx >= 0 ? process.argv[compIdx + 1] : null;
const compRequire = competitorsDir ? createRequire(path.join(path.resolve(competitorsDir), 'package.json')) : null;

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function benchSync(label, rounds, fn) {
  fn(); // warmup
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  const med = median(times);
  console.log(`${label.padEnd(48)} ${med.toFixed(2).padStart(8)} ms`);
  return med;
}

const N = 200;
const samples = [];
for (let i = 0; i < N; i++) {
  samples.push({
    id: `/app/src/mod${i}.ts`,
    code:
      `export interface Config${i} { id: number; tags: string[]; }\n` +
      `export enum State${i} { Idle = 0, Active = 1 }\n` +
      `export class Service${i} {\n` +
      `  constructor(public cfg: Config${i}, private state: State${i} = State${i}.Idle) {}\n` +
      `  compute(x: number, y: number): number { return (x + y) * this.cfg.id + this.state; }\n` +
      `}\n`,
  });
}

console.log(`\n=== @pulsec/vite, @pulsec/vitest, @pulsec/node Benchmark (${N} TS modules, 7 rounds median) ===`);

const viteCold = benchSync('@pulsec/vite transform (200 files cold, map=on)', 7, () => {
  const plugin = pulsecVite({ sourceMap: true, maxCacheSize: 0 });
  for (let i = 0; i < samples.length; i++) plugin.transform(samples[i].code, samples[i].id);
});

const vitePluginWarm = pulsecVite({ sourceMap: true, maxCacheSize: 512 });
for (const s of samples) vitePluginWarm.transform(s.code, s.id);
const viteWarm = benchSync('@pulsec/vite transform (200 files warm LRU)', 7, () => {
  for (let i = 0; i < samples.length; i++) vitePluginWarm.transform(samples[i].code, samples[i].id);
});

const vitestCold = benchSync('@pulsec/vitest transform (200 files cold)', 7, () => {
  const plugin = pulsecVitest({ maxCacheSize: 0 });
  for (let i = 0; i < samples.length; i++) plugin.transform(samples[i].code, samples[i].id);
});

const vitestPluginWarm = pulsecVitest({ maxCacheSize: 1024 });
for (const s of samples) vitestPluginWarm.transform(s.code, s.id);
const vitestWarm = benchSync('@pulsec/vitest transform (200 files warm LRU)', 7, () => {
  for (let i = 0; i < samples.length; i++) vitestPluginWarm.transform(samples[i].code, samples[i].id);
});

let ts = null;
try {
  ts = require('typescript');
} catch {
  try {
    ts = require('/Users/tk/work/pulsec/node_modules/typescript');
  } catch {
    ts = null;
  }
}
if (ts) {
  const tsMs = benchSync('typescript transpileModule (200 files)', 5, () => {
    for (let i = 0; i < samples.length; i++) {
      ts.transpileModule(samples[i].code, {
        fileName: samples[i].id,
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, sourceMap: true },
      });
    }
  });
  console.log(`Speedup vs typescript transpileModule:          ${(tsMs / viteCold).toFixed(1)}x (cold), ${(tsMs / viteWarm).toFixed(1)}x (warm LRU)`);
}

if (compRequire) {
  try {
    const esbuild = compRequire('esbuild');
    const esbMs = benchSync('esbuild transformSync (200 files, map=on)', 7, () => {
      for (let i = 0; i < samples.length; i++) {
        esbuild.transformSync(samples[i].code, {
          sourcefile: samples[i].id,
          loader: 'ts',
          target: 'esnext',
          sourcemap: true,
        });
      }
    });
    console.log(`Speedup vs esbuild transformSync:               ${(esbMs / viteCold).toFixed(2)}x (@pulsec/vite cold), ${(esbMs / vitestCold).toFixed(2)}x (@pulsec/vitest cold)`);
  } catch {}
  try {
    const oxc = compRequire('oxc-transform');
    const oxcMs = benchSync('oxc-transform transformSync (200 files, map=on)', 7, () => {
      for (let i = 0; i < samples.length; i++) {
        oxc.transformSync(samples[i].id, samples[i].code, { sourcemap: true });
      }
    });
    console.log(`Speedup vs oxc-transform:                       ${(oxcMs / viteCold).toFixed(2)}x (@pulsec/vite cold), ${(oxcMs / vitestCold).toFixed(2)}x (@pulsec/vitest cold)`);
  } catch {}
  try {
    const swc = compRequire('@swc/core');
    const swcMs = benchSync('@swc/core transformSync (200 files, map=on)', 7, () => {
      for (let i = 0; i < samples.length; i++) {
        swc.transformSync(samples[i].code, {
          filename: samples[i].id,
          sourceMaps: true,
          jsc: { parser: { syntax: 'typescript' }, target: 'esnext' },
        });
      }
    });
    console.log(`Speedup vs @swc/core transformSync:             ${(swcMs / viteCold).toFixed(2)}x (@pulsec/vite cold), ${(swcMs / vitestCold).toFixed(2)}x (@pulsec/vitest cold)`);
  } catch {}
}

function supportsNodeFlag(flag) {
  try {
    execFileSync(process.execPath, [flag, '--no-warnings', '-e', '0'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function measureSubprocess(label, rounds, cmd, args) {
  // warmup
  execFileSync(cmd, args, { stdio: 'pipe', encoding: 'utf8' });
  const times = [];
  const rssList = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    const out = execFileSync(cmd, args, { stdio: 'pipe', encoding: 'utf8' });
    times.push(performance.now() - t0);
    const m = out.match(/__RSS__:(\d+)/);
    if (m) rssList.push(Number(m[1]) / 1024); // KiB -> MiB
  }
  const medMs = median(times);
  const medRss = rssList.length > 0 ? median(rssList) : NaN;
  const rssStr = Number.isFinite(medRss) ? ` | Peak RSS ${medRss.toFixed(1).padStart(6)} MiB` : '';
  console.log(`${label.padEnd(48)} ${medMs.toFixed(2).padStart(8)} ms${rssStr}`);
  return { ms: medMs, rssMiB: medRss };
}

function makeTransformableModule(i) {
  return (
    `export interface Config${i} { id: number; tags: string[]; }\n` +
    `export enum State${i} { Idle = 0, Active = 1 }\n` +
    `export class Service${i} {\n` +
    `  constructor(public cfg: Config${i}, private state: State${i} = State${i}.Idle) {}\n` +
    `  compute(x: number, y: number): number { return (x + y) * this.cfg.id + this.state; }\n` +
    `}\n`
  );
}

function makeStripOnlyModule(i) {
  return (
    `export interface Config${i} { id: number; tags: string[]; }\n` +
    `export type State${i} = 0 | 1;\n` +
    `export class Service${i} {\n` +
    `  cfg: Config${i};\n` +
    `  state: State${i};\n` +
    `  constructor(cfg: Config${i}, state: State${i} = 0) { this.cfg = cfg; this.state = state; }\n` +
    `  compute(x: number, y: number): number { return (x + y) * this.cfg.id + this.state; }\n` +
    `}\n`
  );
}

function writeModuleGraph(dir, count, stripOnly) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const files = [];
  for (let i = 0; i < count; i++) {
    const f = path.join(dir, `m${i}.ts`);
    fs.writeFileSync(f, stripOnly ? makeStripOnlyModule(i) : makeTransformableModule(i));
    files.push(f);
  }
  const entry = path.join(dir, 'entry.ts');
  const imports = files.map((_, i) =>
    stripOnly
      ? `import { Service${i} } from "./m${i}.ts";`
      : `import { Service${i}, State${i} } from "./m${i}.ts";`,
  ).join('\n');
  const exprs = files.map((_, i) =>
    stripOnly
      ? `new Service${i}({ id: ${i + 1}, tags: [] }, 1).compute(1, 2)`
      : `new Service${i}({ id: ${i + 1}, tags: [] }, State${i}.Active).compute(1, 2)`,
  ).join(' +\n  ');
  fs.writeFileSync(
    entry,
    `${imports}\nconst total: number =\n  ${exprs};\nif (total <= 0) throw new Error("bad");\nconsole.log("__RSS__:" + process.resourceUsage().maxRSS);\n`,
  );
  return { files, entry };
}

// Node.js loader startup + execution + Peak RSS benchmark
const scaleMode = process.argv.includes('--scale');
const modulesArgIdx = process.argv.indexOf('--modules');
const moduleCounts = modulesArgIdx >= 0
  ? process.argv[modulesArgIdx + 1].split(',').map(Number).filter(n => Number.isInteger(n) && n > 0)
  : (scaleMode ? [40, 500, 1000, 5000] : [40]);

const hasTransformTypesFlag = supportsNodeFlag('--experimental-transform-types');
const tsxBin = competitorsDir ? path.join(path.resolve(competitorsDir), 'node_modules/.bin/tsx') : null;
const hasTsx = Boolean(tsxBin && fs.existsSync(tsxBin));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-bench-'));
try {
  // 1. Transform-required modules (enum + parameter properties) at 40 modules
  const txDir = path.join(tmp, 'transform-40');
  const { files, entry } = writeModuleGraph(txDir, 40, false);

  const nodeCache = new LoaderFsCache();
  benchSync('@pulsec/node transformFile (40 disk files cold)', 5, () => {
    const c = new LoaderFsCache();
    for (const f of files) transformFile(f, { format: 'module' }, c);
  });
  for (const f of files) transformFile(f, { format: 'module' }, nodeCache);
  benchSync('@pulsec/node transformFile (40 disk files warm)', 5, () => {
    for (const f of files) transformFile(f, { format: 'module' }, nodeCache);
  });

  console.log(`\n=== @pulsec/node Startup & Peak RSS (Transform-required TS: enum + param props, 40 mods, ${process.version}) ===`);
  const pulsecTx = measureSubprocess('node --import @pulsec/node/register (40 mods)', 5, process.execPath, ['--import', registerUrl, entry]);
  if (hasTransformTypesFlag) {
    const nodeTx = measureSubprocess('node --experimental-transform-types (40 mods)', 5, process.execPath, ['--experimental-transform-types', '--no-warnings', entry]);
    console.log(`Speedup vs Node --experimental-transform-types: ${(nodeTx.ms / pulsecTx.ms).toFixed(2)}x`);
  } else {
    console.log(`node --experimental-transform-types             skipped (unsupported on ${process.version})`);
  }
  if (hasTsx) {
    const tsxTx = measureSubprocess('tsx (esbuild) startup+exec (40 mods)', 5, tsxBin, [entry]);
    console.log(`Speedup vs tsx:                                 ${(tsxTx.ms / pulsecTx.ms).toFixed(2)}x`);
  }

  // 2. Pure type-stripping TS modules: compare directly against Node.js built-in type stripping across scales
  console.log(`\n=== Strip-only TS Scaling: Node.js Native Type Stripping vs @pulsec/node (${moduleCounts.join(', ')} mods, ${process.version}) ===`);
  for (const count of moduleCounts) {
    const rounds = count >= 5000 ? 3 : 5;
    const stripDir = path.join(tmp, `strip-${count}`);
    const { entry: stripEntry } = writeModuleGraph(stripDir, count, true);
    const nativeRes = measureSubprocess(`node native strip (${count} mods)`, rounds, process.execPath, ['--no-warnings', stripEntry]);
    const pulsecRes = measureSubprocess(`@pulsec/node/register (${count} mods)`, rounds, process.execPath, ['--import', registerUrl, stripEntry]);
    const ratio = nativeRes.ms / pulsecRes.ms;
    console.log(`  -> [${count} mods] @pulsec/node vs node native: ${ratio.toFixed(2)}x time, RSS delta ${(pulsecRes.rssMiB - nativeRes.rssMiB).toFixed(1)} MiB`);
    if (hasTsx) {
      const tsxRes = measureSubprocess(`tsx (${count} mods)`, rounds, tsxBin, [stripEntry]);
      console.log(`  -> [${count} mods] @pulsec/node vs tsx:         ${(tsxRes.ms / pulsecRes.ms).toFixed(2)}x time, RSS delta ${(pulsecRes.rssMiB - tsxRes.rssMiB).toFixed(1)} MiB`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
