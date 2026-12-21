import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clusterFailures,
  formatClusterSummary,
  formatMatrixTsv,
  loadTypeScript,
  type MatrixRow,
  parseArgs,
  validateJsSyntax,
} from '../scripts/realworld-matrix.mts';

test('parseArgs parses positional projects, flags, and rejects invalid engine', () => {
  const opts = parseArgs([
    'mitt',
    'hono',
    '--engines',
    'compile,dts,check',
    '--out',
    'tmp/out.tsv',
    '--max-files',
    '10',
  ]);
  assert.deepEqual(opts.projects, ['mitt', 'hono']);
  assert.deepEqual(opts.engines, ['compile', 'dts', 'check']);
  assert.equal(opts.out, 'tmp/out.tsv');
  assert.equal(opts.maxFiles, 10);
  assert.equal(opts.all, false);

  assert.throws(() => parseArgs(['--engines', 'bogus']), /Unknown engine/);
  assert.throws(() => parseArgs(['--max-files', '0']), /Invalid --max-files/);
});

test('formatMatrixTsv emits exact header and sanitizes tabs/newlines', () => {
  const rows: MatrixRow[] = [
    {
      project: 'mitt',
      engine: 'compile',
      status: 'PASS',
      passed: 1,
      total: 1,
      ms: 12.34,
      first_file: '',
      error_code: '',
      summary: 'all native (1 files)',
    },
    {
      project: 'hono',
      engine: 'check',
      status: 'FAIL',
      passed: 0,
      total: 1,
      ms: 99.5,
      first_file: 'tsconfig.build.json',
      error_code: 'TS2322',
      summary: 'line1\twith tab\nline2',
    },
  ];

  const tsv = formatMatrixTsv(rows);
  const lines = tsv.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(
    lines[0],
    'project\tengine\tstatus\tpassed\ttotal\tms\tfirst_file\terror_code\tsummary',
  );
  const cols = lines[2].split('\t');
  assert.equal(cols.length, 9);
  assert.equal(cols[0], 'hono');
  assert.equal(cols[7], 'TS2322');
  assert.equal(cols[8], 'line1 with tab line2');
});

test('clusterFailures ignores PASS/SKIP, normalizes reasons, and sorts by frequency', () => {
  const rows: MatrixRow[] = [
    {
      project: 'mitt',
      engine: 'compile',
      status: 'PASS',
      passed: 1,
      total: 1,
      ms: 5,
      first_file: '',
      error_code: '',
      summary: 'ok',
    },
    {
      project: 'yaml',
      engine: 'bundler',
      status: 'SKIP',
      passed: 0,
      total: 0,
      ms: 0,
      first_file: '',
      error_code: 'NO_ENTRY',
      summary: 'no entry file detected',
    },
    {
      project: 'zod',
      engine: 'dts',
      status: 'FAIL',
      passed: 10,
      total: 12,
      ms: 20,
      first_file: 'src/a.ts',
      error_code: 'TS9010',
      summary: 'Unsupported inference in /tmp/fixtures/zod/src/a.ts:12:4 at line 12',
    },
    {
      project: 'hono',
      engine: 'dts',
      status: 'FAIL',
      passed: 5,
      total: 8,
      ms: 15,
      first_file: 'src/b.ts',
      error_code: 'TS9010',
      summary: 'Unsupported inference in /tmp/fixtures/hono/src/b.ts:99:1 at line 99',
    },
    {
      project: 'ufo',
      engine: 'check',
      status: 'FAIL',
      passed: 0,
      total: 1,
      ms: 30,
      first_file: 'tsconfig.pulsec.json',
      error_code: 'DECLINE',
      summary: 'declined: unsupported conditional type',
    },
  ];

  const clusters = clusterFailures(rows);
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].engine, 'dts');
  assert.equal(clusters[0].error_code, 'TS9010');
  assert.equal(clusters[0].count, 2);
  assert.deepEqual(clusters[0].projects, ['zod', 'hono']);
  assert.equal(clusters[1].engine, 'check');
  assert.equal(clusters[1].count, 1);

  const summary = formatClusterSummary(clusters);
  assert.match(summary, /\[2\] dts \| TS9010/);
  assert.match(summary, /projects: zod,hono/);
  assert.match(formatClusterSummary([]), /0 non-PASS clusters/);
});

test('validateJsSyntax accepts valid ESM and rejects broken JS syntax', async () => {
  const tsModule = await loadTypeScript();
  assert.equal(validateJsSyntax('const x = 1 + 2;', 'a.js', tsModule), null);
  assert.equal(
    validateJsSyntax('export const url = import.meta.url;\nexport const data = await Promise.resolve(1);', 'a.mjs', tsModule),
    null,
  );
  assert.equal(
    validateJsSyntax('const url = import.meta.url;', 'b.mjs', tsModule),
    null,
  );
  assert.notEqual(validateJsSyntax('const x = ;', 'bad.js', tsModule), null);
  assert.notEqual(validateJsSyntax('export const x = ;', 'bad.mjs', tsModule), null);
});
