import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { compile, compileBatch } from '../src/compiler.mjs';
import { emitDeclaration, emitDeclarations, emitDeclarationsSync } from '../src/dts.mjs';
import { minify as pulsecMinify } from '../packages/minifier/src/index.mjs';
import { bundle as pulsecBundle } from '../packages/bundler/src/index.mjs';
import { ensureRealworldCorpus } from './fetch-realworld-benchmarks.mjs';

const { values } = parseArgs({
  options: {
    'competitors-dir': { type: 'string' },
    'cache-dir': { type: 'string' },
    suite: { type: 'string', multiple: true },
    rounds: { type: 'string' },
    summary: { type: 'string' },
    json: { type: 'string' },
    verbose: { type: 'boolean' },
  },
});

const rounds = values.rounds ? Number(values.rounds) : 7;
assert.ok(Number.isInteger(rounds) && rounds >= 1, '--rounds must be a positive integer');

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
const oxcMinify = await tryLoad('oxc-minify');
const esbuild = await tryLoad('esbuild');
const rolldown = await tryLoad('rolldown');

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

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

function formatPct(num, den) {
  if (!den) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

function mbPerSec(bytes, ms) {
  if (!ms) return 0;
  return +(bytes / (1024 * 1024) / (ms / 1000)).toFixed(1);
}

const corpus = await ensureRealworldCorpus({
  cacheDir: values['cache-dir'] ? resolve(values['cache-dir']) : undefined,
  suiteIds: values.suite ?? null,
});

const compileResults = [];
const dtsResults = [];
const minifyResults = [];
const bundleResults = [];
const bundleSizeResults = [];
const failedBenchmarks = [];

// ============================================================================
// 1. Real-world Compile Benchmarks
// ============================================================================
for (const { suite, entries } of corpus.values()) {
  if (!suite.benchmarks.includes('compile')) continue;
  const items = entries.map(e => ({ file: e.path, buf: e.bytes, str: e.bytes.toString('utf8') }));

  const backends = Object.create(null);
  const fallbackFiles = [];
  const rejected = { pulsec: [], oxc: [], swcNext: [] };
  const common = [];

  for (const item of items) {
    let okPulsec = false;
    try {
      const r = compile(item.buf, { file: item.file });
      if (r.code !== null && r.diagnostics.length === 0) {
        okPulsec = true;
        backends[r.backend] = (backends[r.backend] ?? 0) + 1;
        if (r.backend !== 'pulse') fallbackFiles.push({ file: item.file, backend: r.backend });
      } else {
        rejected.pulsec.push({ file: item.file, reason: r.diagnostics[0]?.message ?? 'null code' });
      }
    } catch (err) {
      rejected.pulsec.push({ file: item.file, reason: err.message });
    }

    let okOxc = true;
    if (oxc) {
      try {
        const r = oxc.transformSync(item.file, item.str, {
          target: 'esnext',
          sourceType: 'module',
          jsx: /\.tsx$/i.test(item.file) ? { runtime: 'automatic' } : undefined,
        });
        if (r.errors.length > 0) {
          okOxc = false;
          rejected.oxc.push({ file: item.file, reason: r.errors[0]?.message ?? 'error' });
        }
      } catch (err) {
        okOxc = false;
        rejected.oxc.push({ file: item.file, reason: err.message });
      }
    }

    let okSwc = true;
    if (swcNext) {
      try {
        const r = swcNext.transformSync(item.str, { filename: item.file });
        if ((r.diagnostics && r.diagnostics.length > 0) || typeof r.code !== 'string') {
          okSwc = false;
          rejected.swcNext.push({ file: item.file, reason: r.diagnostics?.[0]?.message ?? 'error' });
        }
      } catch (err) {
        okSwc = false;
        rejected.swcNext.push({ file: item.file, reason: err.message });
      }
    }

    if (okPulsec && okOxc && okSwc) common.push(item);
  }

  if (values.verbose) {
    console.error(`\n[compile:${suite.id}] total=${items.length}, common=${common.length}, backends=${JSON.stringify(backends)}`);
    if (fallbackFiles.length > 0) {
      console.error(`  pulsec non-pulse files (${fallbackFiles.length}):`, fallbackFiles.slice(0, 10));
    }
    for (const [eng, list] of Object.entries(rejected)) {
      if (list.length > 0) console.error(`  ${eng} rejected (${list.length}):`, list.slice(0, 5));
    }
  }

  const commonBytes = common.reduce((acc, x) => acc + x.buf.length, 0);
  const pulseCount = backends.pulse ?? 0;
  const acceptedPulsec = items.length - rejected.pulsec.length;

  let m = null;
  if (common.length > 0) {
    const batchEntries = common.map(x => ({ file: x.file, source: x.buf }));
    const engines = {
      pulsec: () => {
        for (const x of common) {
          const r = compile(x.buf, { file: x.file });
          if (r.code === null || r.diagnostics.length > 0) throw new Error(`pulsec failed on ${x.file}`);
        }
      },
      pulsecStr: () => {
        for (const x of common) {
          const r = compile(x.str, { file: x.file });
          if (r.code === null || r.diagnostics.length > 0) throw new Error(`pulsec (string) failed on ${x.file}`);
        }
      },
    };
    if (common.length > 1) {
      // Verify compileBatch matches single-file compile() in exact order outside the timed loop.
      const refCompile = common.map(x => compile(x.buf, { file: x.file }));
      const verifyBatch = await compileBatch(batchEntries);
      assert.equal(verifyBatch.length, common.length, `${suite.id}: compileBatch length mismatch`);
      for (let i = 0; i < common.length; i++) {
        assert.equal(verifyBatch[i].code, refCompile[i].code, `${suite.id}[${i}]: compileBatch code mismatch`);
        assert.equal(verifyBatch[i].diagnostics.length, 0, `${suite.id}[${i}]: unexpected compileBatch diagnostics`);
      }
      engines.pulsecBatch = () => compileBatch(batchEntries);
    }
    if (oxc) {
      engines.oxc = () => {
        for (const x of common) {
          const r = oxc.transformSync(x.file, x.str, {
            target: 'esnext',
            sourceType: 'module',
            jsx: /\.tsx$/i.test(x.file) ? { runtime: 'automatic' } : undefined,
          });
          if (r.errors.length > 0) throw new Error(`oxc failed on ${x.file}`);
        }
      };
    }
    if (swcNext) {
      engines.swcNext = () => {
        for (const x of common) {
          const r = swcNext.transformSync(x.str, { filename: x.file });
          if ((r.diagnostics && r.diagnostics.length > 0) || typeof r.code !== 'string') {
            throw new Error(`@swc-next/core failed on ${x.file}`);
          }
        }
      };
    }
    m = await measureInterleaved(engines);
  }

  const compBest = m ? Math.min(...[m.oxc, m.swcNext].filter(v => v !== undefined)) : Infinity;
  const ratio = m && Number.isFinite(compBest) ? compBest / m.pulsec : null;
  const batchRatio = m && m.pulsecBatch !== undefined && Number.isFinite(compBest) ? compBest / m.pulsecBatch : null;

  compileResults.push({
    suite: `${suite.name} (${suite.tag})`,
    id: suite.id,
    files: `${common.length}/${items.length} (${formatPct(common.length, items.length)})`,
    sizeKB: +(commonBytes / 1024).toFixed(1),
    nativeHit: `${pulseCount}/${acceptedPulsec} (${formatPct(pulseCount, acceptedPulsec)})`,
    backends,
    pulsecMs: m ? +m.pulsec.toFixed(2) : null,
    pulsecStrMs: m?.pulsecStr !== undefined ? +m.pulsecStr.toFixed(2) : null,
    pulsecBatchMs: m?.pulsecBatch !== undefined ? +m.pulsecBatch.toFixed(2) : null,
    pulsecMBs: m ? mbPerSec(commonBytes, m.pulsec) : null,
    oxcMs: m?.oxc !== undefined ? +m.oxc.toFixed(2) : null,
    swcNextMs: m?.swcNext !== undefined ? +m.swcNext.toFixed(2) : null,
    ratioVsBest: ratio !== null ? +ratio.toFixed(2) : null,
    batchRatioVsBest: batchRatio !== null ? +batchRatio.toFixed(2) : null,
  });
}

// ============================================================================
// 2. Real-world isolatedDeclarations (.d.ts) Benchmarks
// ============================================================================
for (const { suite, entries } of corpus.values()) {
  if (!suite.benchmarks.includes('dts')) continue;
  const items = entries.map(e => ({ file: e.path, buf: e.bytes, str: e.bytes.toString('utf8') }));

  const backends = Object.create(null);
  const fallbackFiles = [];
  const rejected = { pulsec: [], oxc: [] };
  const common = [];

  for (const item of items) {
    let okPulsec = false;
    try {
      const r = emitDeclaration(item.buf, { file: item.file });
      if (r.code !== null && r.diagnostics.length === 0) {
        okPulsec = true;
        backends[r.backend] = (backends[r.backend] ?? 0) + 1;
        if (r.backend !== 'native') fallbackFiles.push({ file: item.file, backend: r.backend });
      } else {
        rejected.pulsec.push({ file: item.file, reason: r.diagnostics[0]?.message ?? 'null code' });
      }
    } catch (err) {
      rejected.pulsec.push({ file: item.file, reason: err.message });
    }

    let okOxc = true;
    if (oxc) {
      try {
        const r = oxc.isolatedDeclarationSync(item.file, item.str);
        if (r.errors.length > 0) {
          okOxc = false;
          rejected.oxc.push({ file: item.file, reason: r.errors[0]?.message ?? 'error' });
        }
      } catch (err) {
        okOxc = false;
        rejected.oxc.push({ file: item.file, reason: err.message });
      }
    }

    if (okPulsec && okOxc) common.push(item);
  }

  if (values.verbose) {
    console.error(`\n[dts:${suite.id}] total=${items.length}, common=${common.length}, backends=${JSON.stringify(backends)}`);
    if (fallbackFiles.length > 0) {
      console.error(`  pulsec non-native dts files (${fallbackFiles.length}):`, fallbackFiles.slice(0, 10));
    }
    for (const [eng, list] of Object.entries(rejected)) {
      if (list.length > 0) console.error(`  ${eng} rejected (${list.length}):`, list.slice(0, 5));
    }
  }

  const commonBytes = common.reduce((acc, x) => acc + x.buf.length, 0);
  const nativeCount = backends.native ?? 0;
  const acceptedPulsec = items.length - rejected.pulsec.length;

  let m = null;
  if (common.length > 0) {
    const batchEntries = common.map(x => ({ file: x.file, source: x.buf }));
    // Verify all batch outputs (sync & async) against single-file reference outside the timed loop.
    const refSingle = common.map(x => emitDeclaration(x.buf, { file: x.file }));
    const verifySync = emitDeclarationsSync(batchEntries);
    const verifyAsync = await emitDeclarations(batchEntries);
    assert.equal(verifySync.length, common.length, `${suite.id}: sync dts batch length mismatch`);
    assert.equal(verifyAsync.length, common.length, `${suite.id}: async dts batch length mismatch`);
    for (let i = 0; i < common.length; i++) {
      assert.equal(verifySync[i].code, refSingle[i].code, `${suite.id}[${i}]: sync dts batch code mismatch`);
      assert.equal(verifySync[i].diagnostics.length, 0, `${suite.id}[${i}]: unexpected sync dts diagnostics`);
      assert.equal(verifyAsync[i].code, refSingle[i].code, `${suite.id}[${i}]: async dts batch code mismatch`);
      assert.equal(verifyAsync[i].diagnostics.length, 0, `${suite.id}[${i}]: unexpected async dts diagnostics`);
    }
    const engines = {
      pulsecSync: () => emitDeclarationsSync(batchEntries),
      pulsecAsync: () => emitDeclarations(batchEntries),
    };
    if (oxc) {
      engines.oxcSync = () => {
        for (const x of common) oxc.isolatedDeclarationSync(x.file, x.str);
      };
      engines.oxcAsync = () => Promise.all(common.map(x => oxc.isolatedDeclaration(x.file, x.str)));
    }
    m = await measureInterleaved(engines);
  }

  const pulsecBest = m ? Math.min(m.pulsecSync, m.pulsecAsync) : null;
  const oxcBest = m && oxc ? Math.min(m.oxcSync, m.oxcAsync) : null;
  const ratio = pulsecBest !== null && oxcBest !== null ? oxcBest / pulsecBest : null;
  const asyncRatio = m && oxc ? m.oxcAsync / m.pulsecAsync : null;

  dtsResults.push({
    suite: `${suite.name} (${suite.tag})`,
    id: suite.id,
    files: `${common.length}/${items.length} (${formatPct(common.length, items.length)})`,
    sizeKB: +(commonBytes / 1024).toFixed(1),
    nativeHit: `${nativeCount}/${acceptedPulsec} (${formatPct(nativeCount, acceptedPulsec)})`,
    backends,
    pulsecSyncMs: m ? +m.pulsecSync.toFixed(2) : null,
    pulsecAsyncMs: m ? +m.pulsecAsync.toFixed(2) : null,
    oxcSyncMs: m?.oxcSync !== undefined ? +m.oxcSync.toFixed(2) : null,
    oxcAsyncMs: m?.oxcAsync !== undefined ? +m.oxcAsync.toFixed(2) : null,
    ratioVsOxc: ratio !== null ? +ratio.toFixed(2) : null,
    asyncRatioVsOxc: asyncRatio !== null ? +asyncRatio.toFixed(2) : null,
  });
}

// ============================================================================
// 3. Real-world Minify Benchmarks (@pulsec/minifier vs oxc-minify, esbuild)
// ============================================================================
for (const { suite, entries } of corpus.values()) {
  if (!suite.benchmarks.includes('minify')) continue;
  const jsItems = [];
  for (const e of entries) {
    if (e.path.endsWith('.json')) continue;
    if (e.path.endsWith('.js')) {
      jsItems.push({ file: e.path, str: e.bytes.toString('utf8'), buf: e.bytes });
      continue;
    }
    try {
      const r = compile(e.bytes, { file: e.path });
      if (r.code && r.diagnostics.length === 0) {
        jsItems.push({ file: e.path.replace(/\.tsx?$/, '.js'), str: r.code, buf: Buffer.from(r.code, 'utf8') });
      }
    } catch {
      // skip
    }
  }
  if (jsItems.length === 0) continue;
  const totalBytes = jsItems.reduce((s, x) => s + x.buf.length, 0);
  const engines = {
    pulsecBuf: () => { for (const x of jsItems) pulsecMinify(x.buf, { module: true }); },
    pulsecStr: () => { for (const x of jsItems) pulsecMinify(x.str, { module: true }); },
  };
  if (oxcMinify) {
    engines.oxcMinify = () => { for (const x of jsItems) oxcMinify.minifySync(x.file, x.str); };
  }
  if (esbuild) {
    engines.esbuild = () => { for (const x of jsItems) esbuild.transformSync(x.str, { minify: true, loader: 'js' }); };
  }
  const m = await measureInterleaved(engines);
  const comps = [m.oxcMinify, m.esbuild].filter(v => v !== undefined);
  const bestComp = comps.length > 0 ? Math.min(...comps) : null;
  minifyResults.push({
    suite: `${suite.name} (${suite.tag})`,
    files: jsItems.length,
    sizeKB: +(totalBytes / 1024).toFixed(1),
    pulsecBufMs: +m.pulsecBuf.toFixed(2),
    pulsecStrMs: +m.pulsecStr.toFixed(2),
    oxcMinifyMs: m.oxcMinify !== undefined ? +m.oxcMinify.toFixed(2) : null,
    esbuildMs: m.esbuild !== undefined ? +m.esbuild.toFixed(2) : null,
    ratioVsBest: bestComp !== null ? +(bestComp / m.pulsecStr).toFixed(2) : null,
  });
}

// ============================================================================
// 4. Real-world Bundle Benchmarks (@pulsec/bundler vs rolldown, esbuild on Zod & Three.js)
// ============================================================================
const bundleTargets = [
  {
    id: 'zod',
    label: 'Zod',
    candidates: [
      'packages/zod/src/v4/classic/index.ts',
      'packages/zod/src/v4/index.ts',
      'packages/zod/src/index.ts',
    ],
  },
  {
    id: 'hono',
    label: 'Hono',
    candidates: ['src/index.ts'],
  },
  {
    id: 'valibot',
    label: 'Valibot',
    candidates: ['library/src/index.ts'],
  },
  {
    id: 'solidjs-core',
    label: 'SolidJS',
    candidates: ['packages/solid/src/index.ts'],
  },
  {
    id: 'react-cjs',
    label: 'React CJS/ESM',
    virtualEntry: {
      path: '__react_esm_entry.mjs',
      code: 'import _React from "./cjs/react.production.js";\nimport { jsx as _jsx } from "./cjs/react-jsx-runtime.production.js";\nexport const React = _React;\nexport const jsx = _jsx;\n',
    },
  },
  {
    id: 'threejs',
    label: 'Three.js',
    candidates: ['src/Three.js'],
  },
  {
    id: 'date-fns',
    label: 'date-fns',
    candidates: ['pkgs/core/src/index.ts'],
  },
  {
    id: 'rxjs',
    label: 'RxJS',
    candidates: ['src/index.ts'],
  },
  {
    id: 'effect',
    label: 'Effect',
    candidates: ['packages/effect/src/Effect.ts'],
  },
  {
    id: 'tanstack-query',
    label: 'TanStack Query',
    candidates: ['packages/query-core/src/index.ts'],
  },
];

for (const target of bundleTargets) {
  const bSuite = corpus.get(target.id);
  if (!bSuite || bSuite.entries.length === 0) continue;
  const tmpRoot = mkdtempSync(join(tmpdir(), `pulsec-realworld-${target.id}-`));
  try {
    for (const e of bSuite.entries) {
      const dest = join(tmpRoot, e.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, e.bytes);
    }
    let entryRel = null;
    if (target.virtualEntry) {
      entryRel = target.virtualEntry.path;
      writeFileSync(join(tmpRoot, entryRel), target.virtualEntry.code, 'utf8');
    } else {
      entryRel = target.candidates.find(c => bSuite.entries.some(e => e.path === c));
    }
    if (entryRel) {
      const entryAbs = join(tmpRoot, entryRel);
      const totalBytes = bSuite.entries.reduce((s, e) => s + e.bytes.length, 0);
      for (const isMin of [false, true]) {
        const engines = {
          pulsec: () => pulsecBundle({ entry: entryAbs, format: 'esm', treeshake: true, minify: isMin }),
        };
        if (esbuild) {
          engines.esbuild = () => esbuild.build({ entryPoints: [entryAbs], bundle: true, format: 'esm', minify: isMin, write: false });
        }
        if (rolldown) {
          engines.rolldown = async () => {
            const b = await rolldown.rolldown({
              input: entryAbs,
              shimMissingExports: target.id === 'rxjs',
              onwarn: () => {},
            });
            await b.generate({ format: 'esm', minify: isMin });
            await b.close();
          };
        }
        if (['zod', 'hono', 'valibot', 'solidjs-core', 'react-cjs', 'date-fns', 'rxjs', 'effect', 'tanstack-query'].includes(target.id)) {
          try {
            const { deepStrictEqual } = await import('node:assert/strict');
            const compat = await import('./verify-realworld-compat.mjs');
            const bundled = pulsecBundle({ entry: entryAbs, format: 'esm', treeshake: true, minify: isMin });
            const outMjs = join(tmpRoot, `__${target.id}_verify_${isMin ? 'min' : 'raw'}.mjs`);
            writeFileSync(outMjs, bundled.chunks[0].code);
            const mod = await import(pathToFileURL(outMjs).href);
            if (target.id === 'zod') {
              const zOut = await compat.runZodSuite(mod.z || mod.default || mod);
              deepStrictEqual(zOut, {
                str: 'pulsec',
                num: 42,
                coerce: 123,
                bool: true,
                user: { id: 7, name: 'ALICE', role: 'user' },
                ev1: { kind: 'click', x: 10, y: 20 },
                ev2: { kind: 'key', code: 'Enter' },
                evenOk: { success: true, data: 8 },
                evenBad: { success: false, message: 'must be even' },
                asyncOk: 'ok:done',
                asyncBad: { success: false, message: 'bad prefix' },
              });
            } else if (target.id === 'hono') {
              const hOut = await compat.runHonoSuite(mod);
              deepStrictEqual(hOut, {
                r1Status: 200,
                r1Header: 'pulsec',
                r1Body: { msg: 'Hello, world!', q: '42' },
                r2Status: 201,
                r2Body: { ok: true, sum: 42 },
                r3Status: 404,
                r3Body: 'nope',
              });
            } else if (target.id === 'valibot') {
              const vOut = compat.runValibotSuite(mod);
              deepStrictEqual(vOut, {
                ok: { id: 7, name: 'ALICE', tags: [] },
                badSuccess: false,
                badIssueCount: 2,
              });
            } else if (target.id === 'solidjs-core') {
              const sOut = compat.runSolidSuite(mod);
              deepStrictEqual(sOut, {
                count: 21,
                doubled: 42,
                log: [20, 42],
              });
            } else if (target.id === 'react-cjs') {
              const rOut = compat.runReactCjsSuite(mod);
              deepStrictEqual(rOut, {
                version: '19.3.1',
                el1Type: 'div',
                el1Props: { id: 'root', className: 'box', children: 'hello' },
                el2Type: 'span',
                el2Props: { children: 'world' },
                isValid: true,
              });
            } else if (target.id === 'date-fns') {
              const dOut = compat.runDateFnsSuite(mod);
              deepStrictEqual(dOut, {
                day: 25,
                diff: 10,
                fmt: '2026-01-15',
                parsed: true,
                leap: true,
              });
            } else if (target.id === 'rxjs') {
              const rxOut = compat.runRxjsSuite(mod);
              deepStrictEqual(rxOut, {
                sum: 90,
                seen: [7, 42],
              });
            } else if (target.id === 'effect') {
              const efOut = await compat.runEffectSuite(mod);
              deepStrictEqual(efOut, {
                syncVal: 42,
                asyncVal: 'ok',
              });
            } else if (target.id === 'tanstack-query') {
              const tqOut = await compat.runTanstackQuerySuite(mod);
              deepStrictEqual(tqOut, {
                fetched: { id: 1, name: 'alice' },
                updated: { id: 1, name: 'bob' },
                status: 'success',
              });
            }
          } catch (err) {
            console.error(`[bundle:${target.id} minify=${isMin}] VERIFICATION FAILED:`, err);
            process.exitCode = 1;
            throw err;
          }
        }
        try {
          const m = await measureInterleaved(engines);
          const comps = [m.rolldown, m.esbuild].filter(v => v !== undefined);
          const bestComp = comps.length > 0 ? Math.min(...comps) : null;
          const suiteTitle = `${target.label} ${bSuite.suite.tag} (${isMin ? 'Bundle + Minify' : 'Bundle Only'})`;
          bundleResults.push({
            suite: suiteTitle,
            files: bSuite.entries.length,
            sizeKB: +(totalBytes / 1024).toFixed(1),
            pulsecMs: +m.pulsec.toFixed(2),
            rolldownMs: m.rolldown !== undefined ? +m.rolldown.toFixed(2) : null,
            esbuildMs: m.esbuild !== undefined ? +m.esbuild.toFixed(2) : null,
            ratioVsBest: bestComp !== null ? +(bestComp / m.pulsec).toFixed(2) : null,
          });
          /* Measure output bundle sizes (Raw / Gzip / Brotli KB) across ALL emitted chunks in an isolated try/catch */
          try {
            const sumKB = (bufs) => +(bufs.reduce((acc, b) => acc + b.byteLength, 0) / 1024).toFixed(2);
            const sumGzipKB = (bufs) => sumKB(bufs.map(b => gzipSync(b)));
            const sumBrotliKB = (bufs) => sumKB(bufs.map(b => brotliCompressSync(b)));
            const pBufs = pulsecBundle({ entry: entryAbs, format: 'esm', treeshake: true, minify: isMin }).chunks.map(c => Buffer.from(c.code, 'utf8'));
            let rBufs = null;
            if (rolldown) {
              const rb = await rolldown.rolldown({ input: entryAbs, shimMissingExports: target.id === 'rxjs', onwarn: () => {} });
              const rg = await rb.generate({ format: 'esm', minify: isMin });
              await rb.close();
              rBufs = rg.output.filter(o => o.type === 'chunk').map(o => Buffer.from(o.code, 'utf8'));
            }
            let eBufs = null;
            if (esbuild) {
              const eb = await esbuild.build({ entryPoints: [entryAbs], bundle: true, format: 'esm', minify: isMin, write: false });
              eBufs = eb.outputFiles.map(f => Buffer.from(f.contents));
            }
            bundleSizeResults.push({
              suite: suiteTitle,
              pulsecRawKB: sumKB(pBufs),
              pulsecGzipKB: sumGzipKB(pBufs),
              pulsecBrotliKB: sumBrotliKB(pBufs),
              rolldownRawKB: rBufs ? sumKB(rBufs) : null,
              rolldownGzipKB: rBufs ? sumGzipKB(rBufs) : null,
              rolldownBrotliKB: rBufs ? sumBrotliKB(rBufs) : null,
              esbuildRawKB: eBufs ? sumKB(eBufs) : null,
              esbuildGzipKB: eBufs ? sumGzipKB(eBufs) : null,
              esbuildBrotliKB: eBufs ? sumBrotliKB(eBufs) : null,
            });
          } catch (sizeErr) {
            failedBenchmarks.push({
              category: 'bundle-size',
              suite: suiteTitle,
              error: sizeErr?.message ?? String(sizeErr),
            });
            console.error(`[bundle-size:${target.id} minify=${isMin}] FAILED:`, sizeErr?.message ?? sizeErr);
          }
        } catch (err) {
          failedBenchmarks.push({
            category: 'bundle',
            suite: `${target.label} ${bSuite.suite.tag} (${isMin ? 'Bundle + Minify' : 'Bundle Only'})`,
            error: err?.message ?? String(err),
          });
          console.error(`[bundle:${target.id} minify=${isMin}] FAILED:`, err?.message ?? err);
        }
      }
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('\n=== Real-world Compile Benchmarks ===');
console.table(compileResults.map(({ backends: _b, id: _i, ...rest }) => rest));
if (dtsResults.length > 0) {
  console.log('\n=== Real-world isolatedDeclarations (.d.ts) Benchmarks ===');
  console.table(dtsResults.map(({ backends: _b, id: _i, ...rest }) => rest));
}
if (minifyResults.length > 0) {
  console.log('\n=== Real-world Minify Benchmarks (@pulsec/minifier vs oxc-minify, esbuild) ===');
  console.table(minifyResults);
}
if (bundleResults.length > 0) {
  console.log('\n=== Real-world Bundle Benchmarks (@pulsec/bundler vs rolldown, esbuild) ===');
  console.table(bundleResults);
}
if (bundleSizeResults.length > 0) {
  console.log('\n=== Real-world Bundle Output Sizes (Raw / Gzip / Brotli KB) ===');
  console.table(bundleSizeResults);
}
const allCompared = [
  ...compileResults.filter(r => r.ratioVsBest !== null),
  ...dtsResults.filter(r => r.ratioVsOxc !== null),
  ...minifyResults.filter(r => r.ratioVsBest !== null),
  ...bundleResults.filter(r => r.ratioVsBest !== null),
];
const totalItems = compileResults.length + dtsResults.length + minifyResults.length + bundleResults.length;
console.log(`\nSummary: ${totalItems} benchmark items completed (${allCompared.length} compared vs competitors, ${failedBenchmarks.length} failed).`);
if (failedBenchmarks.length > 0) {
  console.error('Failed benchmark items:');
  console.table(failedBenchmarks);
}

const mdLines = [
  `## Real-World Codebase Benchmarks (${process.platform} ${process.arch}, Node.js ${process.versions.node}, rounds=${rounds})`,
  '',
  '### Compile (`compile()` / `compileBatch()` — common accepted files vs corpus; Native Hit is of pulsec-accepted files and includes verified Pulse & native C fast-strip)',
  '| Suite | Common Accepted / Corpus | Size (KB) | pulsec Native Hit (of pulsec Accepted) | `pulsec` Buf (ms) | `pulsec` Str (ms) | `pulsec` Batch (ms) | `pulsec` (MB/s) | `oxc-transform` (ms) | `@swc-next/core` (ms) | Ratio vs Best | Batch Ratio |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...compileResults.map(r =>
    `| ${r.suite} | ${r.files} | ${r.sizeKB} | ${r.nativeHit} | **${r.pulsecMs ?? '-'}** | ${r.pulsecStrMs ?? '-'} | ${r.pulsecBatchMs !== null ? `**${r.pulsecBatchMs}**` : '-'} | ${r.pulsecMBs ?? '-'} | ${r.oxcMs ?? '-'} | ${r.swcNextMs ?? '-'} | ${r.ratioVsBest !== null ? `**${r.ratioVsBest}x**` : '-'} | ${r.batchRatioVsBest !== null ? `**${r.batchRatioVsBest}x**` : '-'} |`,
  ),
  '',
];

if (dtsResults.length > 0) {
  mdLines.push(
    '### `isolatedDeclarations` `.d.ts` Emission (`emitDeclarations`)',
    '| Suite | Common Accepted / Corpus | Size (KB) | pulsec Native Hit (of pulsec Accepted) | `pulsec` Sync (ms) | `pulsec` Async (ms) | `oxc` Sync (ms) | `oxc` Async (ms) | Ratio vs OXC | Async Ratio vs OXC |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...dtsResults.map(r =>
      `| ${r.suite} | ${r.files} | ${r.sizeKB} | ${r.nativeHit} | **${r.pulsecSyncMs ?? '-'}** | **${r.pulsecAsyncMs ?? '-'}** | ${r.oxcSyncMs ?? '-'} | ${r.oxcAsyncMs ?? '-'} | ${r.ratioVsOxc !== null ? `**${r.ratioVsOxc}x**` : '-'} | ${r.asyncRatioVsOxc !== null ? `**${r.asyncRatioVsOxc}x**` : '-'} |`,
    ),
    '',
  );
}

if (minifyResults.length > 0) {
  mdLines.push(
    '### Real-World Minify (`@pulsec/minifier` vs `oxc-minify`, `esbuild`)',
    '| Suite | Files | Size (KB) | `@pulsec/minifier` Buf (ms) | `@pulsec/minifier` Str (ms) | `oxc-minify` (ms) | `esbuild` (ms) | Ratio vs Best (Str) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...minifyResults.map(r =>
      `| ${r.suite} | ${r.files} | ${r.sizeKB} | **${r.pulsecBufMs}** | **${r.pulsecStrMs}** | ${r.oxcMinifyMs ?? '-'} | ${r.esbuildMs ?? '-'} | ${r.ratioVsBest !== null ? `**${r.ratioVsBest}x**` : '-'} |`,
    ),
    '',
  );
}

if (bundleResults.length > 0) {
  mdLines.push(
    '### Real-World Bundle (`@pulsec/bundler` vs `rolldown`, `esbuild`)',
    '| Suite | Files | Size (KB) | `@pulsec/bundler` (ms) | `rolldown` (ms) | `esbuild` (ms) | Ratio vs Best |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...bundleResults.map(r =>
      `| ${r.suite} | ${r.files} | ${r.sizeKB} | **${r.pulsecMs}** | ${r.rolldownMs ?? '-'} | ${r.esbuildMs ?? '-'} | ${r.ratioVsBest !== null ? `**${r.ratioVsBest}x**` : '-'} |`,
    ),
    '',
  );
}

if (bundleSizeResults.length > 0) {
  mdLines.push(
    '### Real-World Bundle Output Sizes (Raw / Gzip / Brotli KB)',
    '| Suite | `pulsec` Raw | `pulsec` Gzip | `pulsec` Brotli | `rolldown` Raw | `rolldown` Gzip | `rolldown` Brotli | `esbuild` Raw | `esbuild` Gzip | `esbuild` Brotli |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...bundleSizeResults.map(r =>
      `| ${r.suite} | ${r.pulsecRawKB} | ${r.pulsecGzipKB} | ${r.pulsecBrotliKB} | ${r.rolldownRawKB ?? '-'} | ${r.rolldownGzipKB ?? '-'} | ${r.rolldownBrotliKB ?? '-'} | ${r.esbuildRawKB ?? '-'} | ${r.esbuildGzipKB ?? '-'} | ${r.esbuildBrotliKB ?? '-'} |`,
    ),
    '',
  );
}

if (values.summary) {
  appendFileSync(values.summary, mdLines.join('\n') + '\n', 'utf8');
}
if (values.json) {
  writeFileSync(values.json, JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    rounds,
    compile: compileResults,
    dts: dtsResults,
    minify: minifyResults,
    bundle: bundleResults,
    bundleSizes: bundleSizeResults,
    failed: failedBenchmarks,
  }, null, 2) + '\n', 'utf8');
}
