import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compile } from '../dist/compiler.mjs';
import { emitDeclaration, emitDeclarations, emitDeclarationsSync } from '../dist/dts.mjs';

const { values } = parseArgs({
  options: {
    'competitors-dir': { type: 'string' },
    rounds: { type: 'string' },
    'min-ratio': { type: 'string' },
    enforce: { type: 'boolean' },
    summary: { type: 'string' },
    json: { type: 'string' },
  },
});

const rounds = values.rounds ? Number(values.rounds) : 7;
const minRatio = values['min-ratio'] ? Number(values['min-ratio']) : 0.9;
assert.ok(Number.isInteger(rounds) && rounds >= 1, '--rounds must be a positive integer');
assert.ok(Number.isFinite(minRatio) && minRatio > 0, '--min-ratio must be a positive number');

const compDir = values['competitors-dir'] ? resolve(values['competitors-dir']) : process.cwd();
const compRequire = createRequire(resolve(compDir, 'package.json'));

async function tryLoad(name) {
  try {
    return compRequire(name);
  } catch {
    try {
      const pkgDir = resolve(compDir, 'node_modules', ...name.split('/'));
      const pkg = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
      const entry = pkg.exports?.['.']?.import ?? pkg.exports?.['.']?.default ?? pkg.main ?? 'index.js';
      return await import(pathToFileURL(resolve(pkgDir, entry)).href);
    } catch {
      return null;
    }
  }
}

const oxc = await tryLoad('oxc-transform');
const swcNext = await tryLoad('@swc-next/core');
if (values.enforce) {
  assert.ok(oxc, 'oxc-transform must be loadable when --enforce is set');
  assert.ok(swcNext, '@swc-next/core must be loadable when --enforce is set');
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Interleaved runner to cancel out shared-runner VM jitter across engines.
async function measureInterleaved(engines) {
  const names = Object.keys(engines);
  const samples = Object.fromEntries(names.map(n => [n, []]));
  // Warmup
  for (const name of names) await engines[name]();
  for (let r = 0; r < rounds; r++) {
    for (let k = 0; k < names.length; k++) {
      const name = names[(r + k) % names.length];
      const t0 = performance.now();
      await engines[name]();
      samples[name].push(performance.now() - t0);
    }
  }
  return Object.fromEntries(names.map(n => [n, median(samples[n])]));
}

// ============================================================================
// 1. Compile benchmarks (TS / TSX / Enum / Declarations)
// ============================================================================

const compileCases = [
  {
    name: 'TS synthetic x256',
    items: Array.from({ length: 256 }, (_, i) => ({
      file: 'input.ts',
      str: `export const pick = (x: number): boolean => x >= ${i};\n`,
    })),
  },
  {
    name: 'TS declarations 256',
    items: [{
      file: 'declarations.ts',
      str: Array.from({ length: 256 }, (_, i) => `export const item${i}: number = ${i};\n`).join(''),
    }],
  },
  {
    name: 'TSX jsx x256',
    items: Array.from({ length: 256 }, (_, v) => ({
      file: 'view.tsx',
      str: v % 2
        ? 'export function View(n: number) { return (\n  <section data-id={n}>\n    <b>ready</b>\n    {n}\n  </section>\n); }'
        : 'export const View = (n: number) => <section data-id={n}><b>ready</b>{n}</section>;',
    })),
  },
  {
    name: 'TS enum x256',
    items: Array.from({ length: 256 }, (_, v) => ({
      file: 'flags.ts',
      str: `export enum Flag { Start = ${v}, Next, Off = "off" }`,
    })),
  },
];

const compileResults = [];
for (const c of compileCases) {
  const list = c.items.map(x => ({ ...x, buf: Buffer.from(x.str) }));
  const engines = {
    pulsec: () => {
      for (const x of list) {
        const r = compile(x.buf, { file: x.file });
        if (r.code === null || r.diagnostics.length > 0) throw new Error(`pulsec compile failed on ${c.name}`);
      }
    },
  };
  if (oxc) {
    engines.oxc = () => {
      for (const x of list) {
        const r = oxc.transformSync(x.file, x.str);
        if (r.errors.length > 0) throw new Error(`oxc compile failed on ${c.name}`);
      }
    };
  }
  if (swcNext) {
    engines.swcNext = () => {
      for (const x of list) {
        const r = swcNext.transformSync(x.str, { filename: x.file });
        if (r.diagnostics && r.diagnostics.length > 0) throw new Error(`@swc-next/core compile failed on ${c.name}`);
      }
    };
  }
  const m = await measureInterleaved(engines);
  const compBest = Math.min(...[m.oxc, m.swcNext].filter(v => v !== undefined));
  const ratio = Number.isFinite(compBest) ? compBest / m.pulsec : null;
  compileResults.push({
    case: c.name,
    pulsecMs: +m.pulsec.toFixed(3),
    oxcMs: m.oxc !== undefined ? +m.oxc.toFixed(3) : null,
    swcNextMs: m.swcNext !== undefined ? +m.swcNext.toFixed(3) : null,
    ratioVsBest: ratio !== null ? +ratio.toFixed(2) : null,
    pass: ratio === null || ratio >= minRatio,
  });
}

// ============================================================================
// 2. isolatedDeclarations `.d.ts` benchmarks (single & parallel batch)
// ============================================================================

const tinySrc = 'import type { Foo, Unused } from "./foo";\nexport const version: string = "1.0.0";\nexport function add(a: number, b: number = 0): Foo { return (a + b) as any; }\n';
const tinyBuf = Buffer.from(tinySrc);

const smallFiles = Array.from({ length: 200 }, (_, i) => {
  const str =
    `import type { Base, Unused${i} } from "./base";\n` +
    `const internal${i} = ${i};\n` +
    `function helper${i}(n: number): number { return n + internal${i}; }\n` +
    `export interface Config${i}<T> { id: number; base: Base; payload: T; }\n` +
    `export type Result${i} = Config${i}<string> | null;\n` +
    `export function create${i}(name: string, count: number = 1): Result${i} { return null; }\n`;
  return { file: `pkg_${i}/index.ts`, str, buf: Buffer.from(str) };
});

const medBody = Array.from({ length: 40 }, (_, k) =>
  `export interface Item_${k}<T> { id: number; name: string; data: T; }\n` +
  `export function proc_${k}<T>(x: Item_${k}<T>, opt: number = ${k}): Promise<Item_${k}<T>> { return Promise.resolve(x); }\n`,
).join('');
const medFiles = Array.from({ length: 200 }, (_, i) => {
  const str = `import type { Base } from "./base";\nexport const id_${i}: number = ${i};\nexport type Ref_${i} = Base;\n` + medBody;
  return { file: `med_${i}/mod.ts`, str, buf: Buffer.from(str) };
});

const largeBody = Array.from({ length: 260 }, (_, k) =>
  `const hidden_${k} = { a: ${k}, b: "some long internal implementation payload string value ${k}" };\n` +
  `export interface Entity_${k}<T> { id: number; label: string; value: T; }\n` +
  `export function handle_${k}<T>(input: Entity_${k}<T>, retries: number = 3): Promise<Entity_${k}<T>> { return Promise.resolve(input); }\n`,
).join('');
const largeFiles = Array.from({ length: 50 }, (_, i) => {
  const str = `import type { Core } from "./core";\nexport type Anchor_${i} = Core;\n` + largeBody;
  return { file: `big_${i}/mod.ts`, str, buf: Buffer.from(str) };
});

const privBody = Array.from({ length: 512 }, (_, k) =>
  `const local_${k} = ${k};\nexport const pub_${k}: number = ${k};\n`,
).join('');
const privFiles = Array.from({ length: 20 }, (_, i) => ({
  file: `priv_${i}.ts`, str: privBody, buf: Buffer.from(privBody),
}));

const classFiles = Array.from({ length: 200 }, (_, i) => {
  const str =
    `import type { Logger } from "./logger";\n` +
    `export abstract class Service${i}<T> {\n` +
    `  static readonly version: string = "1.0.${i}";\n` +
    `  protected label?: string;\n` +
    `  constructor(public readonly id: string, protected retries: number = 3) {}\n` +
    `  abstract run(input: T, log: Logger): Promise<T>;\n` +
    `  async fetch<U>(key: string, fallback: U): Promise<U> { return fallback; }\n` +
    `  get current(): string { return this.id; }\n` +
    `  set current(v: string) {}\n` +
    `}\n`;
  return { file: `cls_${i}.ts`, str, buf: Buffer.from(str) };
});

const dtsResults = [];

// Case 1: Tiny x1000
{
  const engines = {
    pulsecSingle: () => {
      for (let i = 0; i < 1000; i++) {
        const r = emitDeclaration(tinyBuf, { file: 'tiny.ts' });
        if (r.backend !== 'native' || r.diagnostics.length > 0) throw new Error('pulsec tiny dts failed');
      }
    },
  };
  if (oxc) {
    engines.oxcSync = () => {
      for (let i = 0; i < 1000; i++) oxc.isolatedDeclarationSync('tiny.ts', tinySrc);
    };
  }
  const m = await measureInterleaved(engines);
  const ratio = m.oxcSync !== undefined ? m.oxcSync / m.pulsecSingle : null;
  dtsResults.push({
    case: 'DTS Tiny x1000',
    pulsecBestMs: +m.pulsecSingle.toFixed(2),
    oxcBestMs: m.oxcSync !== undefined ? +m.oxcSync.toFixed(2) : null,
    ratioVsOxc: ratio !== null ? +ratio.toFixed(2) : null,
    pass: ratio === null || ratio >= minRatio,
  });
}

for (const [label, list] of [
  ['DTS Small 200f (~120KB)', smallFiles],
  ['DTS Medium 200f (~1.4MB)', medFiles],
  ['DTS Large 50f (~2.5MB)', largeFiles],
  ['DTS HeavyPrivate 20f', privFiles],
  ['DTS ClassHeavy 200f', classFiles],
]) {
  const entries = list.map(f => ({ file: f.file, source: f.buf }));
  // Verify all batch outputs (sync & async) against single-file reference outside the timed loop.
  const expectedSingle = list.map(f => emitDeclaration(f.buf, { file: f.file }));
  const verifySync = emitDeclarationsSync(entries);
  const verifyAsync = await emitDeclarations(entries);
  assert.equal(verifySync.length, list.length, `${label}: sync batch length mismatch`);
  assert.equal(verifyAsync.length, list.length, `${label}: async batch length mismatch`);
  for (let i = 0; i < list.length; i++) {
    assert.equal(expectedSingle[i].backend, 'native', `${label}[${i}]: expected native single backend`);
    assert.equal(expectedSingle[i].diagnostics.length, 0, `${label}[${i}]: unexpected single diagnostics`);
    assert.equal(verifySync[i].backend, 'native', `${label}[${i}]: expected native sync batch backend`);
    assert.equal(verifySync[i].code, expectedSingle[i].code, `${label}[${i}]: sync batch code mismatch`);
    assert.equal(verifySync[i].diagnostics.length, 0, `${label}[${i}]: unexpected sync batch diagnostics`);
    assert.equal(verifyAsync[i].backend, 'native', `${label}[${i}]: expected native async batch backend`);
    assert.equal(verifyAsync[i].code, expectedSingle[i].code, `${label}[${i}]: async batch code mismatch`);
    assert.equal(verifyAsync[i].diagnostics.length, 0, `${label}[${i}]: unexpected async batch diagnostics`);
  }

  const engines = {
    pulsecBatchSync: () => emitDeclarationsSync(entries),
    pulsecBatchAsync: () => emitDeclarations(entries),
  };
  if (oxc) {
    engines.oxcSync = () => {
      for (const f of list) oxc.isolatedDeclarationSync(f.file, f.str);
    };
    engines.oxcAsync = () => Promise.all(list.map(f => oxc.isolatedDeclaration(f.file, f.str)));
  }
  const m = await measureInterleaved(engines);
  const pulsecBest = Math.min(m.pulsecBatchSync, m.pulsecBatchAsync);
  const oxcBest = oxc ? Math.min(m.oxcSync, m.oxcAsync) : null;
  const ratio = oxcBest !== null ? oxcBest / pulsecBest : null;
  dtsResults.push({
    case: label,
    pulsecBestMs: +pulsecBest.toFixed(2),
    oxcBestMs: oxcBest !== null ? +oxcBest.toFixed(2) : null,
    ratioVsOxc: ratio !== null ? +ratio.toFixed(2) : null,
    pass: ratio === null || ratio >= minRatio,
  });
}

console.log('\n=== Compile Benchmarks ===');
console.table(compileResults);
console.log('\n=== isolatedDeclarations (.d.ts) Benchmarks ===');
console.table(dtsResults);

const mdLines = [
  `## Performance Benchmarks (${process.platform} ${process.arch}, Node.js ${process.versions.node}, rounds=${rounds})`,
  '',
  '### Compile (`compile()`)',
  '| Case | `pulsec` (ms) | `oxc-transform` (ms) | `@swc-next/core` (ms) | Ratio vs Best Competitor | Status |',
  '| --- | ---: | ---: | ---: | ---: | --- |',
  ...compileResults.map(r =>
    `| ${r.case} | **${r.pulsecMs}** | ${r.oxcMs ?? '-'} | ${r.swcNextMs ?? '-'} | ${r.ratioVsBest !== null ? `**${r.ratioVsBest}x**` : '-'} | ${r.pass ? 'PASS' : 'REGRESSION'} |`,
  ),
  '',
  '### Declarations (`emitDeclaration` / `emitDeclarations`)',
  '| Case | `pulsec` Best (ms) | `oxc-transform` Best (ms) | Ratio vs OXC | Status |',
  '| --- | ---: | ---: | ---: | --- |',
  ...dtsResults.map(r =>
    `| ${r.case} | **${r.pulsecBestMs}** | ${r.oxcBestMs ?? '-'} | ${r.ratioVsOxc !== null ? `**${r.ratioVsOxc}x**` : '-'} | ${r.pass ? 'PASS' : 'REGRESSION'} |`,
  ),
  '',
];

if (values.summary) {
  appendFileSync(values.summary, mdLines.join('\n') + '\n', 'utf8');
}
if (values.json) {
  writeFileSync(values.json, JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    rounds,
    minRatio,
    compile: compileResults,
    dts: dtsResults,
  }, null, 2) + '\n', 'utf8');
}

const failures = [...compileResults, ...dtsResults].filter(r => !r.pass);
if (values.enforce && failures.length > 0) {
  console.error(`Performance regression detected (threshold >= ${minRatio}x):`);
  for (const f of failures) console.error(' -', f);
  process.exitCode = 1;
}
