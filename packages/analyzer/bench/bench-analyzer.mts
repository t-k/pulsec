import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import {
  analyzeModule,
  analyzeModuleRaw,
  extractSpecifiers,
  analyzeBatch,
  analyzeFiles,
  buildDependencyGraph,
  createAnalyzerCache,
} from '../dist/index.mjs';

const compIdx = process.argv.indexOf('--competitors-dir');
const competitorsDir = compIdx >= 0 ? process.argv[compIdx + 1] : '/tmp/pulsec-analyzer-competitors';
const roundsIdx = process.argv.indexOf('--rounds');
const ROUNDS = roundsIdx >= 0 ? Number(process.argv[roundsIdx + 1]) : 7;
const summaryIdx = process.argv.indexOf('--summary');
const summaryPath = summaryIdx >= 0 ? process.argv[summaryIdx + 1] : null;
const summarySections = [];

const compRequire = createRequire(path.join(path.resolve(competitorsDir), 'package.json'));

const esModuleLexer = compRequire('es-module-lexer');
await esModuleLexer.init;
const rsModuleLexer = compRequire('rs-module-lexer');
const oxcParser = compRequire('oxc-parser');
const { ResolverFactory } = compRequire('oxc-resolver');

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function runInterleaved(title, cases, rounds = ROUNDS) {
  // Warmup
  for (const c of cases) c.fn();
  const samples = cases.map(() => []);
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < cases.length; i++) {
      const idx = (i + r) % cases.length;
      const t0 = performance.now();
      cases[idx].fn();
      samples[idx].push(performance.now() - t0);
    }
  }
  console.log(`\n=== ${title} (${rounds} interleaved rounds, median) ===`);
  const results = cases.map((c, i) => ({ name: c.name, ms: median(samples[i]) }));
  const fastest = Math.min(...results.map(r => r.ms));
  for (const r of results) {
    const rel = (r.ms / fastest).toFixed(2);
    console.log(`  ${r.name.padEnd(46)} ${r.ms.toFixed(3).padStart(9)} ms  (${rel}x)`);
  }
  summarySections.push({ title, rounds, results, fastest });
  return results;
}

// Generate realistic JS corpus (200 files, ~1.2 MB total)
const N = 200;
const jsFiles = [];
const jsBufs = [];
const tsFiles = [];
const tsBufs = [];

const fillerBody = Array.from({ length: 40 }, (_, k) =>
  `  const v${k} = items[${k} % items.length] * (${k} + 1) + "item_${k}";\n` +
  `  if (v${k}.length > 10) { acc += v${k}.charCodeAt(0); }\n`
).join('');

for (let i = 0; i < N; i++) {
  const prev1 = i > 0 ? `./m${i - 1}.js` : null;
  const prev2 = i > 1 ? `./m${i - 2}.js` : null;
  const js =
    (prev1 ? `import { fn${i - 1}, val${i - 1} } from '${prev1}';\n` : '') +
    (prev2 ? `import * as ns${i - 2} from '${prev2}';\n` : '') +
    `export const val${i} = ${i};\n` +
    `export function fn${i}(items) {\n` +
    `  let acc = ${prev1 ? `val${i - 1}` : '0'};\n` +
    fillerBody +
    `  return acc;\n}\n` +
    (i % 10 === 0 && prev1 ? `export async function lazy${i}() { return import('${prev1}'); }\n` : '') +
    (i % 5 === 0 && prev2 ? `export { val${i - 2} as reVal${i} } from '${prev2}';\n` : '');
  jsFiles.push({ file: `m${i}.js`, source: js });
  jsBufs.push({ file: `m${i}.js`, source: Buffer.from(js, 'utf8') });

  const ts =
    (prev1 ? `import { fn${i - 1}, val${i - 1}, type Item${i - 1} } from '${prev1}';\n` : '') +
    (prev2 ? `import type { Meta${i - 2} } from '${prev2}';\n` : '') +
    `export interface Item${i} { id: number; name: string; ${prev1 ? `prev?: Item${i - 1};` : ''} }\n` +
    `export type Meta${i} = { tag: string; count: number };\n` +
    `export const val${i}: number = ${i};\n` +
    `export function fn${i}(items: number[]): number {\n` +
    `  let acc: number = ${prev1 ? `val${i - 1}` : '0'};\n` +
    fillerBody +
    `  return acc;\n}\n` +
    (i % 10 === 0 && prev1 ? `export async function lazy${i}(): Promise<unknown> { return import('${prev1}'); }\n` : '') +
    (i % 5 === 0 && prev2 ? `export { val${i - 2} as reVal${i} } from '${prev2}';\n` : '');
  tsFiles.push({ file: `m${i}.ts`, source: ts });
  tsBufs.push({ file: `m${i}.ts`, source: Buffer.from(ts, 'utf8') });
}

const totalJsKB = (jsBufs.reduce((s, f) => s + f.source.byteLength, 0) / 1024).toFixed(0);
const totalTsKB = (tsBufs.reduce((s, f) => s + f.source.byteLength, 0) / 1024).toFixed(0);

// 1. JS in-memory benchmark
runInterleaved(`1. JS In-Memory (${N} files, ~${totalJsKB} KB)`, [
  {
    name: '@pulsec/analyzer analyzeModuleRaw (Buffer)',
    fn: () => { for (let i = 0; i < N; i++) analyzeModuleRaw(jsBufs[i].source); },
  },
  {
    name: '@pulsec/analyzer extractSpecifiers (Buffer)',
    fn: () => { for (let i = 0; i < N; i++) extractSpecifiers(jsBufs[i].source); },
  },
  {
    name: '@pulsec/analyzer analyzeModule (Buffer)',
    fn: () => { for (let i = 0; i < N; i++) analyzeModule(jsBufs[i].source); },
  },
  {
    name: '@pulsec/analyzer analyzeModule (string)',
    fn: () => { for (let i = 0; i < N; i++) analyzeModule(jsFiles[i].source); },
  },
  {
    name: '@pulsec/analyzer analyzeBatch (Buffer, 8T)',
    fn: () => { analyzeBatch(jsBufs, { concurrency: 8 }); },
  },
  {
    name: 'rs-module-lexer parse (batch API)',
    fn: () => {
      rsModuleLexer.parse({
        input: jsFiles.map(f => ({ filename: f.file, code: f.source })),
      });
    },
  },
  {
    name: 'es-module-lexer parse (loop)',
    fn: () => { for (let i = 0; i < N; i++) esModuleLexer.parse(jsFiles[i].source); },
  },
  {
    name: 'oxc-parser parseSync (loop)',
    fn: () => { for (let i = 0; i < N; i++) oxcParser.parseSync(jsFiles[i].file, jsFiles[i].source); },
  },
]);

// 2. TS in-memory benchmark
runInterleaved(`2. TS In-Memory (${N} files, ~${totalTsKB} KB)`, [
  {
    name: '@pulsec/analyzer analyzeBatch (Buffer, 8T)',
    fn: () => { analyzeBatch(tsBufs, { concurrency: 8 }); },
  },
  {
    name: '@pulsec/analyzer analyzeModule (Buffer)',
    fn: () => { for (let i = 0; i < N; i++) analyzeModule(tsBufs[i].source, { file: tsBufs[i].file }); },
  },
  {
    name: '@pulsec/analyzer analyzeModule (string)',
    fn: () => { for (let i = 0; i < N; i++) analyzeModule(tsFiles[i].source, { file: tsFiles[i].file }); },
  },
  {
    name: 'rs-module-lexer parse (batch API)',
    fn: () => {
      rsModuleLexer.parse({
        input: tsFiles.map(f => ({ filename: f.file, code: f.source })),
      });
    },
  },
  {
    name: 'oxc-parser parseSync (loop)',
    fn: () => { for (let i = 0; i < N; i++) oxcParser.parseSync(tsFiles[i].file, tsFiles[i].source); },
  },
]);

// 3 & 4. Disk I/O + Full Dependency Graph benchmark
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-an-bench-'));
try {
  const srcDir = path.join(tmp, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const diskPaths = [];
  for (let i = 0; i < N; i++) {
    const p = path.join(srcDir, `m${i}.ts`);
    fs.writeFileSync(p, tsFiles[i].source);
    diskPaths.push(p);
  }
  // Entry point importing top 20 modules (creates wide BFS frontier!)
  const entryPath = path.join(srcDir, 'entry.ts');
  const entryImports = Array.from({ length: 20 }, (_, k) => {
    const idx = N - 1 - k * 10;
    return `import { fn${idx} } from './m${idx}.js';`;
  }).join('\n') + '\nexport const ok = true;\n';
  fs.writeFileSync(entryPath, entryImports);

  runInterleaved(`3. Disk Read + Parse (${N} TS files, ~${totalTsKB} KB)`, [
    {
      name: '@pulsec/analyzer analyzeFiles (C11 8T)',
      fn: () => { analyzeFiles(diskPaths, { concurrency: 8 }); },
    },
    {
      name: 'fs.readFileSync + rs-module-lexer',
      fn: () => {
        const input = diskPaths.map(p => ({ filename: p, code: fs.readFileSync(p, 'utf8') }));
        rsModuleLexer.parse({ input });
      },
    },
    {
      name: 'fs.readFileSync + oxc-parser',
      fn: () => {
        for (let i = 0; i < diskPaths.length; i++) {
          oxcParser.parseSync(diskPaths[i], fs.readFileSync(diskPaths[i], 'utf8'));
        }
      },
    },
  ]);

  // Competitor graph builder using oxc-resolver + rs-module-lexer / oxc-parser
  function buildGraphWithOxc(useOxcParser) {
    const resolver = new ResolverFactory({
      extensions: ['.ts', '.tsx', '.js', '.jsx'],
      extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
    });
    const visited = new Set();
    const stack = [entryPath];
    visited.add(entryPath);
    while (stack.length > 0) {
      const file = stack.pop();
      const code = fs.readFileSync(file, 'utf8');
      const dir = path.dirname(file);
      let specs = [];
      if (useOxcParser) {
        const parsed = oxcParser.parseSync(file, code);
        for (const imp of parsed.module.staticImports) specs.push(imp.moduleRequest.value);
        for (const exp of parsed.module.staticExports) {
          for (const e of exp.entries) {
            if (e.moduleRequest) specs.push(e.moduleRequest.value);
          }
        }
      } else {
        const { output } = rsModuleLexer.parse({ input: [{ filename: file, code }] });
        for (const imp of output[0].imports) {
          if (imp.n) specs.push(imp.n);
        }
      }
      for (const s of specs) {
        const r = resolver.sync(dir, s);
        if (r.path && !visited.has(r.path)) {
          visited.add(r.path);
          stack.push(r.path);
        }
      }
    }
    return visited.size;
  }

  const warmCache = createAnalyzerCache();
  buildDependencyGraph({ entry: entryPath, cache: warmCache });

  runInterleaved(`4. Full Dependency Graph (${N + 1} TS files from disk)`, [
    {
      name: '@pulsec/analyzer buildDependencyGraph (cold)',
      fn: () => { buildDependencyGraph({ entry: entryPath, concurrency: 8 }); },
    },
    {
      name: '@pulsec/analyzer buildDependencyGraph (warm)',
      fn: () => { buildDependencyGraph({ entry: entryPath, cache: warmCache }); },
    },
    {
      name: 'oxc-resolver + rs-module-lexer',
      fn: () => { buildGraphWithOxc(false); },
    },
    {
      name: 'oxc-resolver + oxc-parser',
      fn: () => { buildGraphWithOxc(true); },
    },
  ]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (summaryPath) {
  const md = [
    `## \`@pulsec/analyzer\` Benchmarks (${process.platform}/${process.arch}, Node ${process.version}, ${ROUNDS} interleaved rounds)`,
    '',
  ];
  for (const sec of summarySections) {
    md.push(`### ${sec.title}`);
    md.push('| Engine | Median | vs Fastest |');
    md.push('| --- | ---: | ---: |');
    for (const r of sec.results) {
      const rel = `${(r.ms / sec.fastest).toFixed(2)}x`;
      const isPulsec = r.name.startsWith('@pulsec/analyzer');
      const nameCell = isPulsec ? `**${r.name}**` : r.name;
      const msCell = isPulsec ? `**${r.ms.toFixed(3)} ms**` : `${r.ms.toFixed(3)} ms`;
      const relCell = r.ms === sec.fastest ? `**${rel}**` : rel;
      md.push(`| ${nameCell} | ${msCell} | ${relCell} |`);
    }
    md.push('');
  }
  fs.appendFileSync(summaryPath, `${md.join('\n')}\n`, 'utf8');
}
