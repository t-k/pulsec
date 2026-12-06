/**
 * Bundler three-way check: run the unbundled graph with Node (oracle), then the bundles of the baseline and
 * the candidate for each output setting, and classify each variant.
 */
import fs from 'node:fs';
import path from 'node:path';
import { judgeTraps } from './trap-contract.mjs';
import { classifyComponents, compareComponents, describeComponents, isAgreedDiagnostic } from './judge.mjs';
import { makeTempDir, runJobs, writeFiles } from './exec.mjs';
import { FORMAT_LIMITS } from './gen-bundler.mjs';

export function configLabel(c) {
  return `${c.format}${c.splitting ? '+split' : ''}${c.treeshake ? '' : '+notreeshake'}${c.minify ? '+min' : ''}`;
}

function jobKinds(format, runModes) {
  if (format === 'esm') return [['host', 'esm']];
  const kinds = [];
  for (const m of runModes) kinds.push([m, `${format}-${m}`]);
  return kinds;
}

function buildOnce(engine, absEntry, config) {
  try {
    const res = engine.bundle({
      entry: absEntry,
      format: config.format,
      splitting: config.splitting,
      treeshake: config.treeshake,
      minify: config.minify,
      keepNames: config.keepNames,
      globalName: config.format === 'iife' ? 'Lib' : undefined,
    });
    return { ok: true, chunks: res.chunks?.length ? res.chunks : [{ fileName: 'bundle.js', code: res.code, isEntry: true }] };
  } catch (err) {
    const message = String(err?.message ?? err).split('\n')[0];
    return { ok: false, message, rejected: isAgreedDiagnostic(message) };
  }
}

function writeBundle(dir, format, chunks) {
  fs.mkdirSync(dir, { recursive: true });
  const entryChunk = chunks.find((c) => c.isEntry) ?? chunks[0];
  if (format === 'esm') {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const c of chunks) {
      fs.mkdirSync(path.dirname(path.join(dir, c.fileName)), { recursive: true });
      fs.writeFileSync(path.join(dir, c.fileName), c.code);
    }
    return path.join(dir, entryChunk.fileName);
  }
  const file = path.join(dir, format === 'cjs' ? 'bundle.cjs' : 'bundle.js');
  fs.writeFileSync(file, entryChunk.code);
  return file;
}

function stripLimited(obs, keys) {
  if (!keys.length || !obs || obs.value == null || typeof obs.value !== 'object' || Array.isArray(obs.value)) return obs;
  const value = { ...obs.value };
  for (const k of keys) delete value[k];
  return { ...obs, value };
}

/**
 * @param {{ name: string, files: Record<string,string>, entry: string, limits?: Record<string,string[]>, oracleMayThrow?: boolean, trapContract?: object }} tc
 * @param {Array<{ format: string, splitting: boolean, treeshake: boolean, minify: boolean, runModes?: string[] }>} configs
 * @param {{ base: object|null, cand: object }} engines
 */
export async function checkBundlerCase3(tc, configs, engines, { timeoutMs = 3000, keepDir = false } = {}) {
  const dir = makeTempDir('pulsec-3way-bnd-');
  try {
    const srcDir = path.join(dir, 'src');
    writeFiles(srcDir, tc.files);
    const absEntry = path.join(srcDir, tc.entry);
    const entryIsEsm = /\.m?js$/.test(tc.entry) && !tc.entry.endsWith('.cjs');
    const jobs = [{ id: 'oracle', kind: entryIsEsm ? 'esm' : 'cjs-entry', file: absEntry, timeoutMs }];
    const variants = [];
    const engineList = [['base', engines.base], ['cand', engines.cand]].filter(([, e]) => e);
    configs.forEach((config, ci) => {
      const runModes = config.runModes ?? ['host', 'empty'];
      for (const [label, engine] of engineList) {
        const built = buildOnce(engine, absEntry, config);
        const outDir = path.join(dir, 'out', `${label}-${ci}`);
        const file = built.ok ? writeBundle(outDir, config.format, built.chunks) : null;
        for (const [mode, kind] of jobKinds(config.format, runModes)) {
          const key = `${ci}:${mode}`;
          let v = variants.find((x) => x.key === key);
          if (!v) {
            v = { key, config, mode, label: `${configLabel(config)}/${mode}` };
            variants.push(v);
          }
          v[label] = { built, file };
          if (built.ok) {
            jobs.push({ id: `${label}:${key}`, kind, file, globalName: config.format === 'iife' ? 'Lib' : undefined, timeoutMs, observeExports: entryIsEsm });
          }
        }
      }
    });
    const results = await runJobs(jobs, { workDir: dir, timeoutMs: Math.max(20000, jobs.length * timeoutMs + 5000) });
    const oracle = results.get('oracle');
    // A generated program may throw on purpose (e.g. the ASI trap of the legacy graph); a SyntaxError means the
    // generator produced something Node does not link, which is not a usable oracle unless the case says so.
    const oracleValid = oracle.phase === 'ok'
      || (['load', 'run'].includes(oracle.phase) && (tc.oracleMayThrow || oracle.error !== 'SyntaxError'));
    for (const v of variants) {
      const limits = [...(FORMAT_LIMITS[v.config.format] ?? []), ...(tc.limits?.[v.config.format] ?? [])];
      const want = stripLimited({ ...oracle, exports: entryIsEsm ? oracle.exports : null }, limits);
      for (const label of ['base', 'cand']) {
        const side = v[label];
        if (!side) continue;
        if (!side.built.ok) {
          side.obs = { phase: 'build', error: 'BuildError', message: side.built.message };
          side.rejected = side.built.rejected;
          side.outcome = side.built.rejected ? 'rejected' : 'mismatch';
          side.diff = `build failed: ${side.built.message}`;
        } else {
          side.obs = stripLimited(results.get(`${label}:${v.key}`), limits);
          if (!entryIsEsm) side.obs = { ...side.obs, exports: null };
          side.comps = compareComponents(want, side.obs);
          // Proxy traps are not compared for equality: Node is the reference within the interop contract.
          if (tc.trapContract) side.comps.traps = judgeTraps(tc.trapContract, oracle, side.obs);
          side.diff = describeComponents(side.comps);
          side.outcome = side.diff ? 'mismatch' : 'match';
        }
        delete side.built;
        if (!keepDir) delete side.file;
      }
      v.verdict = classifyComponents({ oracleValid, base: v.base ?? null, cand: v.cand });
    }
    return { name: tc.name, oracle, oracleValid, variants, dir: keepDir ? dir : null };
  } finally {
    if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
