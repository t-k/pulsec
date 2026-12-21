// Compare full per-file transforms and unchanged project rebuilds on a prepared corpus.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { compile, createProject } from '../dist/compiler.mjs';
import { measureInterleaved } from './bench-metrics.mts';

const cwd = resolve(process.argv[2] ?? 'build/benchmarks/realworld/vscode-base/files');
const files = readdirSync(cwd, { recursive: true }).filter(file => /\.[cm]?tsx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file));
assert.ok(files.length > 0, 'Prepare a TypeScript corpus first');
const project = await createProject({ cwd, files });
try {
  const full = () => files.map(name => {
    const file = resolve(cwd, name);
    return { ...compile(readFileSync(file), { file }), file };
  });
  const reuse = () => project.build();
  const reference = full();
  assert.deepEqual(await reuse(), reference);
  const { profiles } = await measureInterleaved({ full, reuse }, 15);
  assert.deepEqual(await reuse(), reference);
  console.log(JSON.stringify({ files: files.length, stats: project.stats, profiles }));
} finally {
  await project.dispose();
}
