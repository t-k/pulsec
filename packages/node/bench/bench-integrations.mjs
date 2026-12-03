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

// Node.js loader startup + execution benchmark
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-bench-'));
try {
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));
  const files = [];
  for (let i = 0; i < 40; i++) {
    const f = path.join(tmp, `m${i}.ts`);
    fs.writeFileSync(f, samples[i].code);
    files.push(f);
  }
  const entry = path.join(tmp, 'entry.ts');
  fs.writeFileSync(
    entry,
    files.map((_, i) => `import { Service${i}, State${i} } from "./m${i}.ts";`).join('\n') +
    '\nconst total: number = ' +
    files.map((_, i) => `new Service${i}({ id: ${i + 1}, tags: [] }, State${i}.Active).compute(1, 2)`).join(' + ') +
    ';\nif (total <= 0) throw new Error("bad");\n',
  );

  const nodeCache = new LoaderFsCache();
  benchSync('@pulsec/node transformFile (40 disk files cold)', 5, () => {
    const c = new LoaderFsCache();
    for (const f of files) transformFile(f, { format: 'module' }, c);
  });
  for (const f of files) transformFile(f, { format: 'module' }, nodeCache);
  benchSync('@pulsec/node transformFile (40 disk files warm)', 5, () => {
    for (const f of files) transformFile(f, { format: 'module' }, nodeCache);
  });

  const pulsecNodeMs = benchSync('node --import @pulsec/node/register (40 mods)', 5, () => {
    execFileSync(process.execPath, ['--import', registerUrl, entry], { stdio: 'pipe' });
  });

  const nodeNativeMs = benchSync('node --experimental-transform-types (40 mods)', 5, () => {
    execFileSync(process.execPath, ['--experimental-transform-types', '--no-warnings', entry], { stdio: 'pipe' });
  });
  console.log(`Speedup vs Node 24 --experimental-transform:    ${(nodeNativeMs / pulsecNodeMs).toFixed(2)}x`);

  if (competitorsDir) {
    const tsxBin = path.join(path.resolve(competitorsDir), 'node_modules/.bin/tsx');
    if (fs.existsSync(tsxBin)) {
      const tsxMs = benchSync('tsx (esbuild) startup+exec (40 mods)', 5, () => {
        execFileSync(tsxBin, [entry], { stdio: 'pipe' });
      });
      console.log(`Speedup vs tsx:                                 ${(tsxMs / pulsecNodeMs).toFixed(2)}x`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
