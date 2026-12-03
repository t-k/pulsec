import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import {
  bundleEntries,
  createDtsCache,
  emitProject,
} from '../src/index.mjs';

const require = createRequire(import.meta.url);
const { bundleDeclarations: coreBundleDeclarations } = require('../../../src/dts.cjs');

const compIdx = process.argv.indexOf('--competitors-dir');
const competitorsDir = compIdx >= 0 ? process.argv[compIdx + 1] : null;
const compRequire = competitorsDir ? createRequire(path.join(path.resolve(competitorsDir), 'package.json')) : null;

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function bench(label, rounds, fn) {
  await fn(); // warmup
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  const med = median(times);
  console.log(`${label.padEnd(48)} ${med.toFixed(2).padStart(8)} ms`);
  return med;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-bench-'));
try {
  const srcDir = path.join(tmp, 'src');
  const outDir = path.join(tmp, 'dist');
  fs.mkdirSync(srcDir, { recursive: true });

  const N = 120;
  for (let i = 0; i < N; i++) {
    const imp = i > 0 ? `import type { Item${i - 1} } from "./m${i - 1}.js";\n` : '';
    const ref = i > 0 ? `prev?: Item${i - 1};` : '';
    fs.writeFileSync(
      path.join(srcDir, `m${i}.ts`),
      `${imp}export interface Item${i} { id: number; name: string; ${ref} }\n` +
      `export function make${i}(id: number): Item${i} { return { id, name: "m${i}" }; }\n`,
    );
  }
  fs.writeFileSync(
    path.join(srcDir, 'entryA.ts'),
    `export * from "./m${N - 1}.js";\nexport const entryA: string = "A";\n`,
  );
  fs.writeFileSync(
    path.join(srcDir, 'entryB.ts'),
    `export * from "./m${N - 1}.js";\nexport const entryB: string = "B";\n`,
  );

  const entryA = path.join(srcDir, 'entryA.ts');
  const entryB = path.join(srcDir, 'entryB.ts');

  console.log(`\n=== @pulsec/dts Benchmark (${N + 2} TS modules on disk, 5 rounds median) ===`);

  const coreMs = await bench('pulsec/dts bundleDeclarations (2 entries seq)', 5, async () => {
    await coreBundleDeclarations({ entry: entryA });
    await coreBundleDeclarations({ entry: entryB });
  });

  const coldMultiMs = await bench('@pulsec/dts bundleEntries (2 entries cold)', 5, async () => {
    await bundleEntries({ entries: { a: entryA, b: entryB } });
  });

  const warmCache = createDtsCache();
  await bundleEntries({ entries: { a: entryA, b: entryB }, cache: warmCache });
  const warmMultiMs = await bench('@pulsec/dts bundleEntries (2 entries warm cache)', 5, async () => {
    await bundleEntries({ entries: { a: entryA, b: entryB }, cache: warmCache });
  });

  const projColdMs = await bench('@pulsec/dts emitProject (122 files cold)', 5, async () => {
    await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, skipUnchanged: false });
  });

  const projCache = createDtsCache();
  await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache: projCache });
  const projWarmMs = await bench('@pulsec/dts emitProject (122 files warm cache)', 5, async () => {
    await emitProject({ inputs: [srcDir], outDir, rootDir: srcDir, cache: projCache });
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
    const fileContents = fs.readdirSync(srcDir).map(f => ({
      file: path.join(srcDir, f),
      text: fs.readFileSync(path.join(srcDir, f), 'utf8'),
    }));
    const tsMs = await bench('typescript transpileDeclaration (122 files)', 3, () => {
      for (const item of fileContents) {
        ts.transpileDeclaration(item.text, {
          fileName: item.file,
          compilerOptions: { isolatedDeclarations: true, declaration: true },
        });
      }
    });
    console.log(`\nSpeedup vs typescript transpileDeclaration: ${(tsMs / projColdMs).toFixed(1)}x (cold), ${(tsMs / projWarmMs).toFixed(1)}x (warm)`);
  }
  if (compRequire) {
    try {
      const oxc = compRequire('oxc-transform');
      const fileContents = fs.readdirSync(srcDir).map(f => ({
        file: path.join(srcDir, f),
        source: fs.readFileSync(path.join(srcDir, f), 'utf8'),
      }));
      const { emitDeclarationsSync } = await import('../src/index.mjs');
      const pulsecMemMs = await bench('@pulsec/dts emitDeclarationsSync (122 mem)', 5, () => {
        emitDeclarationsSync(fileContents);
      });
      const oxcMs = await bench('oxc-transform isolatedDeclarationSync (122 mem)', 5, () => {
        for (const item of fileContents) {
          oxc.isolatedDeclarationSync(item.file, item.source);
        }
      });
      console.log(`Speedup vs oxc-transform (in-memory emit):  ${(oxcMs / pulsecMemMs).toFixed(2)}x`);
    } catch {
      // ignore if oxc-transform not installed
    }
  }
  console.log(`Speedup vs pulsec/dts sequential 2-entry:   ${(coreMs / coldMultiMs).toFixed(2)}x (cold), ${(coreMs / warmMultiMs).toFixed(2)}x (warm)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
