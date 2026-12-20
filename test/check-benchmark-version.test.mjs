import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolveCompiler, compilerVersion } from '../packages/check/bench/reference.mjs';

test('benchmark rejects unrelated binaries and unknown reference versions', () => {
  assert.throws(() => compilerVersion(process.execPath), /TypeScript 7/);
  assert.throws(() => compilerVersion('missing-tsc-7'), /TypeScript 7/);
});

test('the TS7 executable must come from the platform package or an explicit binary', () => {
  assert.equal(resolveCompiler(process.execPath), process.execPath);
  assert.throws(() => resolveCompiler(undefined, '/missing-check-reference'), /TypeScript 7/);
  const workflow = readFileSync(new URL('../.github/workflows/bench.yml', import.meta.url), 'utf8');
  assert.match(workflow, /typescript@7\b/);
  assert.doesNotMatch(workflow, /ts7\/node_modules\/\.bin\/tsc/);
});
