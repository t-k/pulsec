import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { bundle, createBundler } from '../dist/index.mjs';

const compIdx = process.argv.indexOf('--competitors-dir');
const competitorsDir = compIdx >= 0 ? process.argv[compIdx + 1] : '/tmp/pulsec-bundler-competitors';
const roundsIdx = process.argv.indexOf('--rounds');
const ROUNDS = roundsIdx >= 0 ? Number(process.argv[roundsIdx + 1]) : 5;
const summaryIdx = process.argv.indexOf('--summary');
const summaryPath = summaryIdx >= 0 ? process.argv[summaryIdx + 1] : null;
const enforce = process.argv.includes('--enforce');

const compRequire = createRequire(path.join(path.resolve(competitorsDir), 'package.json'));
const esbuild = compRequire('esbuild');
const rolldown = compRequire('rolldown');
const { rspack } = compRequire('@rspack/core');

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Create a realistic 250-module TypeScript application on disk (with dead exports for Tree Shaking)
const MOD_COUNT = 250;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundler-bench-'));
const srcDir = path.join(tmpDir, 'src');
fs.mkdirSync(srcDir, { recursive: true });

const filler = Array.from({ length: 12 }, (_, k) =>
  `  const step_${k}: number = (acc + ${k}) * 3;\n  if (step_${k} > 50) acc += step_${k} % 7;\n`
).join('');

for (let i = 0; i < MOD_COUNT; i++) {
  const dep1 = i > 0 ? `./mod_${i - 1}.ts` : null;
  const dep2 = i > 1 && i % 3 === 0 ? `./mod_${i - 2}.ts` : null;
  const code = [
    dep1 ? `import { compute_${i - 1}, VAL_${i - 1} } from '${dep1}';` : '',
    dep2 ? `import { VAL_${i - 2} } from '${dep2}';` : '',
    `export const VAL_${i}: number = ${i + 1};`,
    `export const UNUSED_DATA_${i}: number = ${i * 1000};`,
    `export function unusedFn_${i}(x: number): number { return x * ${i + 2}; }`,
    `export function compute_${i}(seed: number): number {`,
    `  let acc: number = seed + VAL_${i}${dep1 ? ` + VAL_${i - 1}` : ''}${dep2 ? ` + VAL_${i - 2}` : ''};`,
    filler,
    dep1 ? `  return acc + compute_${i - 1}(seed % 11);` : '  return acc;',
    `}`,
  ].filter(Boolean).join('\n') + '\n';
  fs.writeFileSync(path.join(srcDir, `mod_${i}.ts`), code, 'utf8');
}

const entryFile = path.join(srcDir, 'entry.ts');
fs.writeFileSync(
  entryFile,
  `import { compute_${MOD_COUNT - 1} } from './mod_${MOD_COUNT - 1}.ts';\nexport const answer: number = compute_${MOD_COUNT - 1}(7);\n`,
  'utf8'
);

async function runScenario(title, cases) {
  // Warmup
  for (const c of cases) await c.fn();
  const samples = cases.map(() => []);
  for (let r = 0; r < ROUNDS; r++) {
    for (let i = 0; i < cases.length; i++) {
      const idx = (i + r) % cases.length;
      const t0 = performance.now();
      await cases[idx].fn();
      samples[idx].push(performance.now() - t0);
    }
  }
  const results = cases.map((c, i) => ({ name: c.name, ms: median(samples[i]) }));
  const fastest = Math.min(...results.map(r => r.ms));
  console.log(`\n=== ${title} (${MOD_COUNT} TS modules, ${ROUNDS} interleaved rounds, median) ===`);
  for (const r of results) {
    console.log(`  ${r.name.padEnd(36)} ${r.ms.toFixed(3).padStart(8)} ms  (${(r.ms / fastest).toFixed(2)}x)`);
  }
  return results;
}

function runRspack(minify) {
  return new Promise((resolve, reject) => {
    const outDir = path.join(tmpDir, minify ? 'out-rspack-min' : 'out-rspack');
    const compiler = rspack({
      mode: minify ? 'production' : 'development',
      devtool: false,
      entry: entryFile,
      output: { path: outDir, filename: 'bundle.js', module: true },
      experiments: { outputModule: true },
      optimization: { minimize: minify },
      resolve: { extensions: ['.ts', '.js'] },
      module: {
        rules: [{ test: /\.ts$/, loader: 'builtin:swc-loader', options: { jsc: { parser: { syntax: 'typescript' } } } }],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {
        if (err) reject(err);
        else if (stats && stats.hasErrors()) reject(new Error(stats.toString()));
        else resolve();
      });
    });
  });
}

try {
  // Scenario 1: Bundle Only (Scope Hoisting + Tree Shaking, no minify)
  const r1 = await runScenario('1. Bundle Only (ESM, Tree Shaking + Scope Hoisting)', [
    {
      name: '@pulsec/bundler',
      fn: () => bundle({ entry: entryFile, format: 'esm', treeshake: true, minify: false }),
    },
    {
      name: 'esbuild',
      fn: () => esbuild.build({ entryPoints: [entryFile], bundle: true, format: 'esm', write: false }),
    },
    {
      name: 'rolldown',
      fn: async () => {
        const b = await rolldown.rolldown({ input: entryFile });
        await b.generate({ format: 'esm' });
        await b.close();
      },
    },
    {
      name: '@rspack/core',
      fn: () => runRspack(false),
    },
  ]);

  // Scenario 2: Production Bundle + Minify
  const r2 = await runScenario('2. Production Bundle + Minify (ESM)', [
    {
      name: '@pulsec/bundler (minify)',
      fn: () => bundle({ entry: entryFile, format: 'esm', treeshake: true, minify: true }),
    },
    {
      name: 'esbuild (minify)',
      fn: () => esbuild.build({ entryPoints: [entryFile], bundle: true, format: 'esm', minify: true, write: false }),
    },
    {
      name: 'rolldown (minify)',
      fn: async () => {
        const b = await rolldown.rolldown({ input: entryFile });
        await b.generate({ format: 'esm', minify: true });
        await b.close();
      },
    },
    {
      name: '@rspack/core (minify)',
      fn: () => runRspack(true),
    },
  ]);

  // Scenario 3: Incremental 1-file HMR accepted update latency (verifies patch.type === 'update')
  const hmrLeafPath = path.join(srcDir, 'mod_0.ts');
  const origLeaf = fs.readFileSync(hmrLeafPath, 'utf8');
  const hmrLeafCode = origLeaf + '\nif (import.meta.hot) import.meta.hot.accept();\n';
  fs.writeFileSync(hmrLeafPath, hmrLeafCode, 'utf8');
  const hmrCtx = createBundler({ entry: entryFile, format: 'esm' });
  hmrCtx.build();
  const hmrSamples = [];
  for (let r = 0; r < ROUNDS; r++) {
    fs.writeFileSync(hmrLeafPath, hmrLeafCode + `// edit ${r}\n`, 'utf8');
    const t0 = performance.now();
    const patch = hmrCtx.update(hmrLeafPath);
    hmrSamples.push(performance.now() - t0);
    if (patch.type !== 'update') {
      throw new Error(`Expected accepted HMR update patch, got ${patch.type}`);
    }
  }
  const hmrMs = median(hmrSamples);
  hmrCtx.dispose();
  console.log(`\n=== 3. Incremental 1-file HMR Accepted Update (${MOD_COUNT} TS modules) ===`);
  console.log(`  @pulsec/bundler createBundler.update  ${hmrMs.toFixed(3).padStart(8)} ms`);

  if (summaryPath) {
    const fmtTable = (heading, rows) => {
      const f = Math.min(...rows.map(x => x.ms));
      return [
        `### ${heading}`,
        '',
        '| Bundler | Median (ms) | Relative |',
        '| --- | ---: | ---: |',
        ...rows.map(x => `| ${x.name} | ${x.ms.toFixed(3)} | ${(x.ms / f).toFixed(2)}x |`),
        '',
      ].join('\n');
    };
    const md = [
      `## @pulsec/bundler Benchmark (${MOD_COUNT} TS modules, ${ROUNDS} rounds median)`,
      '',
      fmtTable('Bundle Only (ESM, Tree Shaking + Scope Hoisting)', r1),
      fmtTable('Production Bundle + Minify (ESM)', r2),
      `- Incremental 1-file HMR update: **${hmrMs.toFixed(3)} ms**`,
      '',
    ].join('\n');
    fs.appendFileSync(summaryPath, md, 'utf8');
  }

  const p1 = r1[0].ms;
  const c1 = Math.min(...r1.slice(1).map(x => x.ms));
  const p2 = r2[0].ms;
  const c2 = Math.min(...r2.slice(1).map(x => x.ms));
  console.log(`\nSummary speedup vs fastest competitor:`);
  console.log(`  Bundle Only:     ${(c1 / p1).toFixed(2)}x`);
  console.log(`  Bundle + Minify: ${(c2 / p2).toFixed(2)}x`);

  if (enforce && (p1 > c1 || p2 > c2)) {
    console.error('FAIL: @pulsec/bundler did not beat fastest competitor in all scenarios');
    process.exit(1);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
