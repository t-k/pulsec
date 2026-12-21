/**
 * Load the public APIs of a built pulsec checkout. Two checkouts (baseline and candidate) can be loaded in
 * one process: each loads its own native addon from its own path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const CANDIDATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export function loadEngine(root, label) {
  const abs = path.resolve(root);
  if (!fs.existsSync(path.join(abs, 'package.json'))) throw new Error(`${label}: ${abs} is not a pulsec checkout`);
  const req = createRequire(path.join(abs, 'package.json'));
  const lazy = (rel) => {
    let mod;
    return () => (mod ??= req(path.join(abs, rel)));
  };
  const bundler = lazy('packages/bundler/dist/index.cjs');
  const minifier = lazy('packages/minifier/dist/index.cjs');
  const analyzer = lazy('packages/analyzer/dist/index.cjs');
  const dtsRoot = lazy('dist/dts.cjs');
  const dtsPkg = lazy('packages/dts/dist/index.cjs');
  return {
    label,
    root: abs,
    bundle: (opts) => bundler().bundle(opts),
    minify: (src, opts) => minifier().minify(src, opts),
    analyzeModule: (src, opts) => analyzer().analyzeModule(src, opts),
    dts: {
      root: (opts) => dtsRoot().bundleDeclarationsSync(opts),
      pkg: (opts) => dtsPkg().bundleDeclarationsSync(opts),
    },
  };
}

/** Candidate = this checkout; baseline = PULSEC_BASELINE (or --baseline) when given. */
export function loadEngines({ baselineRoot = process.env.PULSEC_BASELINE } = {}) {
  const cand = loadEngine(CANDIDATE_ROOT, 'candidate');
  const base = baselineRoot ? loadEngine(baselineRoot, 'baseline') : null;
  if (base && base.root === cand.root) throw new Error('PULSEC_BASELINE points at the candidate checkout itself');
  return { base, cand };
}
