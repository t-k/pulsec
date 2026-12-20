// Compare LPT estimators using the production IPC path on repeated builds.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { compile, disposeCompilePool } from '../dist/compiler.mjs';
import { compileBatch } from '../dist/compiler-batch.cjs';
import { ensureRealworldCorpus } from './fetch-realworld-benchmarks.mjs';
import { measureInterleaved } from './bench-metrics.mjs';

const { values } = parseArgs({ options: {
  suite: { type: 'string', multiple: true },
  'cache-dir': { type: 'string' },
  rounds: { type: 'string', default: '15' },
  concurrency: { type: 'string' },
  'source-map': { type: 'boolean' },
} });
const rounds = Number(values.rounds);
assert.ok(Number.isInteger(rounds) && rounds > 0, '--rounds must be a positive integer');
const corpus = await ensureRealworldCorpus({
  suiteIds: values.suite ?? ['excalidraw-tsx', 'vuejs-core', 'noble-curves', 'vscode-base'],
  cacheDir: values['cache-dir'],
});
try {
  for (const { suite, entries } of corpus.values()) {
    if (!suite.benchmarks.includes('compile') || entries.length < 2) continue;
    const batch = entries.map(({ path, bytes }) => ({
      file: path, source: bytes, options: { sourceMap: Boolean(values['source-map']) },
    }));
    const settings = values.concurrency ? { concurrency: Number(values.concurrency) } : {};
    const run = estimator => compileBatch(batch, settings, compile, estimator);
    const reference = batch.map(x => compile(x.source, { ...x.options, file: x.file }));
    const byKind = x => (x.byteLen + 256) * (/\.[jt]sx$/i.test(x.file) ? 3 : 1) * (x.options.sourceMap ? 2 : 1);
    const byHistory = () => compileBatch(batch, { ...settings, scheduling: 'history' }, compile);
    const engines = { bytes: () => run(), byKind: () => run(byKind), byHistory };
    for (const [name, engine] of Object.entries(engines)) {
      assert.deepEqual(await engine(), reference, `${suite.id} ${name} differs from single-file compile`);
    }
    const { profiles } = await measureInterleaved(engines, rounds);
    console.log(JSON.stringify({ suite: suite.id, files: batch.length, profiles }));
  }
} finally {
  await disposeCompilePool();
}
