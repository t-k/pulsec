import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { minify } from '../dist/index.mjs';

const compIdx = process.argv.indexOf('--competitors-dir');
const competitorsDir = compIdx >= 0 ? process.argv[compIdx + 1] : '/tmp/pulsec-bundler-competitors';
const roundsIdx = process.argv.indexOf('--rounds');
const ROUNDS = roundsIdx >= 0 ? Number(process.argv[roundsIdx + 1]) : 7;
const summaryIdx = process.argv.indexOf('--summary');
const summaryPath = summaryIdx >= 0 ? process.argv[summaryIdx + 1] : null;
const enforce = process.argv.includes('--enforce');

const compRequire = createRequire(path.join(path.resolve(competitorsDir), 'package.json'));
const esbuild = compRequire('esbuild');
const oxcMinify = compRequire('oxc-minify');
let swc = null;
try {
  const swcUrl = new URL('./node_modules/@swc-next/core/index.js', `file://${path.resolve(competitorsDir)}/`);
  swc = await import(swcUrl.href);
} catch {
  try { swc = compRequire('@swc/core'); } catch { swc = null; }
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Generate realistic JS corpus (~400 KB)
const chunks = [];
for (let i = 0; i < 600; i++) {
  chunks.push(`
// Module utility block ${i}
export function computeMetric_${i}(inputArray, thresholdValue, multiplierFactor) {
  let accumulatorTotal = 0;
  for (let indexCounter = 0; indexCounter < inputArray.length; indexCounter++) {
    const currentItem = inputArray[indexCounter];
    if (currentItem > thresholdValue) {
      const scaledValue = currentItem * multiplierFactor + ${i};
      accumulatorTotal += scaledValue > 100 ? scaledValue - 10 : scaledValue + 5;
    } else if (false) {
      console.log("dead branch ${i}");
    }
  }
  const resultObject = { accumulatorTotal, flag: true, empty: false };
  return resultObject;
}
`);
}
const jsStr = chunks.join('\n');
const jsBuf = Buffer.from(jsStr, 'utf8');
const sizeKB = (jsBuf.byteLength / 1024).toFixed(0);

const cases = [
  {
    name: '@pulsec/minifier (Buffer)',
    fn: () => minify(jsBuf, { module: true }).code,
  },
  {
    name: '@pulsec/minifier (string)',
    fn: () => minify(jsStr, { module: true }).code,
  },
  {
    name: 'esbuild transformSync (minify)',
    fn: () => esbuild.transformSync(jsStr, { minify: true, loader: 'js' }).code,
  },
  {
    name: 'oxc-minify minifySync',
    fn: () => oxcMinify.minifySync('corpus.js', jsStr).code,
  },
  ...(swc && typeof swc.minifySync === 'function' ? [{
    name: '@swc-next/core minifySync',
    fn: () => swc.minifySync(jsStr, { compress: true, mangle: true, module: true }).code,
  }] : []),
];

// Warmup & size metrics (raw, gzip, brotli)
const sizeMetrics = cases.map(c => {
  const out = c.fn();
  const buf = Buffer.isBuffer(out) ? out : Buffer.from(out, 'utf8');
  return {
    raw: buf.byteLength,
    gzip: zlib.gzipSync(buf, { level: 9 }).byteLength,
    brotli: zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
    }).byteLength,
  };
});

const samples = cases.map(() => []);
for (let r = 0; r < ROUNDS; r++) {
  for (let i = 0; i < cases.length; i++) {
    const idx = (i + r) % cases.length;
    const t0 = performance.now();
    cases[idx].fn();
    samples[idx].push(performance.now() - t0);
  }
}

const results = cases.map((c, i) => ({
  name: c.name,
  ms: median(samples[i]),
  outKB: (sizeMetrics[i].raw / 1024).toFixed(1),
  gzipKB: (sizeMetrics[i].gzip / 1024).toFixed(1),
  brKB: (sizeMetrics[i].brotli / 1024).toFixed(1),
}));
const fastest = Math.min(...results.map(r => r.ms));

console.log(`\n=== @pulsec/minifier Benchmark (${sizeKB} KB JS, ${ROUNDS} interleaved rounds, median) ===`);
for (const r of results) {
  const rel = (r.ms / fastest).toFixed(2);
  console.log(`  ${r.name.padEnd(36)} ${r.ms.toFixed(3).padStart(8)} ms  (${rel}x)  raw=${r.outKB} KB  gzip=${r.gzipKB} KB  br=${r.brKB} KB`);
}

if (summaryPath) {
  const md = [
    `## @pulsec/minifier Benchmark (${sizeKB} KB JS, ${ROUNDS} rounds median)`,
    '',
    '| Engine | Median (ms) | Relative | Raw | Gzip | Brotli |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...results.map(r => `| ${r.name} | ${r.ms.toFixed(3)} | ${(r.ms / fastest).toFixed(2)}x | ${r.outKB} KB | ${r.gzipKB} KB | ${r.brKB} KB |`),
    '',
  ].join('\n');
  fs.appendFileSync(summaryPath, md, 'utf8');
}

/* Fair apples-to-apples primary comparison: string input vs string input */
const pulsecStrMs = results[1].ms;
const bestCompMs = Math.min(...results.slice(2).map(r => r.ms));
console.log(`\nSpeedup vs fastest competitor (string vs string): ${(bestCompMs / pulsecStrMs).toFixed(2)}x (Buffer: ${(bestCompMs / results[0].ms).toFixed(2)}x)`);
if (enforce && pulsecStrMs > bestCompMs) {
  console.error(`FAIL: @pulsec/minifier string (${pulsecStrMs.toFixed(3)}ms) is slower than fastest competitor (${bestCompMs.toFixed(3)}ms)`);
  process.exit(1);
}
