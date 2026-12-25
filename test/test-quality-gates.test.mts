import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classifyChangedFiles,
  evaluateTestCompanion,
  isProductionCodePath,
  isTestOrVerificationPath,
} from '../scripts/check-test-companion.mts';
import {
  computeDiffCoverage,
  isJsProductionFile,
  parseDiffAddedLines,
  parseLcov,
  toDistPath,
} from '../scripts/check-diff-coverage.mts';
import {
  DEFAULT_PROJECT_NAMES,
  PROJECTS,
  selectProjects,
} from '../scripts/corpus-smoke.mts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// 1. check-test-companion.mjs
// ---------------------------------------------------------------------------

test('classifyChangedFiles classifies production, test/verification, and other paths', () => {
  const result = classifyChangedFiles([
    'src/compiler.mjs',
    'packages/check/src/index.mjs',
    'packages/lint/bin/pulsec-lint.mjs',
    'native/compiler/parse.c',
    'packages/check/c-native/src/checker.c',
    // Exclusions from production:
    'packages/check/src/generated/keywords.mjs',
    'native/compiler/generated/parser.c',
    // Test / verification paths:
    'test/compiler.test.mjs',
    'packages/check/test/api.test.mjs',
    'packages/check/c-native/test/run.mjs',
    'verification/cbmc/harness.c',
    'verification/pequiv.json',
    // Other paths:
    'README.md',
    'scripts/check-deps.mjs',
    '.github/workflows/ci.yml',
    'package.json',
  ]);

  assert.deepEqual(result.production, [
    'src/compiler.mjs',
    'packages/check/src/index.mjs',
    'packages/lint/bin/pulsec-lint.mjs',
    'native/compiler/parse.c',
    'packages/check/c-native/src/checker.c',
  ]);
  assert.deepEqual(result.tests, [
    'test/compiler.test.mjs',
    'packages/check/test/api.test.mjs',
    'packages/check/c-native/test/run.mjs',
    'verification/cbmc/harness.c',
    'verification/pequiv.json',
  ]);
  assert.deepEqual(result.other, [
    'packages/check/src/generated/keywords.mjs',
    'native/compiler/generated/parser.c',
    'README.md',
    'scripts/check-deps.mjs',
    '.github/workflows/ci.yml',
    'package.json',
  ]);
});

test('classifyChangedFiles normalizes Windows separators, leading ./, and duplicates', () => {
  const result = classifyChangedFiles([
    './src\\compiler.mjs',
    'src/compiler.mjs',
    'packages\\check\\test\\smoke.test.mjs',
    '',
    '   ',
  ]);
  assert.deepEqual(result.production, ['src/compiler.mjs']);
  assert.deepEqual(result.tests, ['packages/check/test/smoke.test.mjs']);
  assert.deepEqual(result.other, []);
  assert.equal(isProductionCodePath('packages/check/c-native/test/run.mjs'), false);
  assert.equal(isTestOrVerificationPath('packages/check/c-native/test/run.mjs'), true);
});

test('evaluateTestCompanion fails when production changes lack tests', () => {
  const res = evaluateTestCompanion({
    files: ['src/compiler.mjs', 'README.md'],
  });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, false);
  assert.match(res.reason, /Production code changed/i);
  assert.deepEqual(res.production, ['src/compiler.mjs']);
});

test('evaluateTestCompanion passes with companion test or formal verification change', () => {
  const withUnitTest = evaluateTestCompanion({
    files: ['packages/check/c-native/src/type.c', 'packages/check/c-native/test/run.mjs'],
  });
  assert.equal(withUnitTest.ok, true);
  assert.equal(withUnitTest.skipped, false);

  const withCbmc = evaluateTestCompanion({
    files: ['native/compiler/parse.c', 'verification/cbmc/parse_harness.c'],
  });
  assert.equal(withCbmc.ok, true);

  const withPequiv = evaluateTestCompanion({
    files: ['native/compiler/simd.c', 'verification/pequiv.json'],
  });
  assert.equal(withPequiv.ok, true);
});

test('evaluateTestCompanion passes when no production files changed', () => {
  const res = evaluateTestCompanion({
    files: ['README.md', 'scripts/corpus-smoke.mjs', '.github/workflows/ci.yml'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
});

test('evaluateTestCompanion honors [skip-test-check] and allowNoTest', () => {
  const byTag = evaluateTestCompanion({
    files: ['src/compiler.mjs'],
    commitMessage: 'refactor: rename internal helper [SKIP-TEST-CHECK]',
  });
  assert.equal(byTag.ok, true);
  assert.equal(byTag.skipped, true);

  const byFlag = evaluateTestCompanion({
    files: ['src/compiler.mjs'],
    allowNoTest: true,
  });
  assert.equal(byFlag.ok, true);
  assert.equal(byFlag.skipped, true);
});

test('check-test-companion.mjs CLI exits 1 on missing tests and 0 when accompanied or bypassed', () => {
  const script = path.join(rootDir, 'scripts/check-test-companion.mts');

  const fail = spawnSync(process.execPath, [script, '--files', 'src/compiler.mjs'], {
    encoding: 'utf8',
  });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /FAIL:/);

  const pass = spawnSync(
    process.execPath,
    [script, '--files', 'src/compiler.mjs,test/compiler.test.mjs'],
    { encoding: 'utf8' },
  );
  assert.equal(pass.status, 0);
  assert.match(pass.stdout, /OK:/);

  const skip = spawnSync(
    process.execPath,
    [script, '--files', 'src/compiler.mjs', '--commit-msg', 'chore: comment [skip-test-check]'],
    { encoding: 'utf8' },
  );
  assert.equal(skip.status, 0);
  assert.match(skip.stdout, /SKIP:/);

  const allow = spawnSync(
    process.execPath,
    [script, '--files', 'src/compiler.mjs', '--allow-no-test'],
    { encoding: 'utf8' },
  );
  assert.equal(allow.status, 0);
  assert.match(allow.stdout, /SKIP:/);
});

// ---------------------------------------------------------------------------
// 2. check-diff-coverage.mjs
// ---------------------------------------------------------------------------

test('parseLcov parses SF/DA records, normalizes rootDir, and merges duplicate SF blocks', () => {
  const lcov = [
    'TN:',
    'SF:/repo/src/compiler.mjs',
    'DA:1,2',
    'DA:2,0',
    'DA:3,1,deadbeef',
    'end_of_record',
    'SF:/repo/src/compiler.mjs',
    'DA:2,3',
    'DA:4,0',
    'end_of_record',
    'SF:packages\\check\\bin\\pulsec-check.mjs',
    'DA:10,5',
    'end_of_record',
  ].join('\n');

  const map = parseLcov(lcov, { rootDir: '/repo' });
  assert.equal(map.size, 2);
  const comp = map.get('src/compiler.mjs');
  assert.equal(comp.get(1), 2);
  assert.equal(comp.get(2), 3);
  assert.equal(comp.get(3), 1);
  assert.equal(comp.get(4), 0);
  assert.equal(map.get('packages/check/bin/pulsec-check.mjs').get(10), 5);
});

test('parseDiffAddedLines extracts added/modified lines from -U0 and -U3 diffs', () => {
  const diff = [
    'diff --git a/src/a.mjs b/src/a.mjs',
    '--- a/src/a.mjs',
    '+++ b/src/a.mjs',
    '@@ -5,0 +6 @@',
    '+const addedSingle = 1;',
    '@@ -10,2 +11,3 @@',
    '-const old1 = 1;',
    '-const old2 = 2;',
    '+const new1 = 1;',
    '+const new2 = 2;',
    '+const new3 = 3;',
    '@@ -30,2 +33,0 @@',
    '-const deletedOnly1 = 1;',
    '-const deletedOnly2 = 2;',
    'diff --git a/src/deleted.mjs b/src/deleted.mjs',
    '--- a/src/deleted.mjs',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-export const gone = 1;',
    'diff --git a/packages/dts/src/emit.mjs b/packages/dts/src/emit.mjs',
    '--- a/packages/dts/src/emit.mjs',
    '+++ b/packages/dts/src/emit.mjs',
    '@@ -1,3 +1,4 @@',
    ' const keep1 = 1;',
    '+const inserted = 2;',
    ' const keep2 = 3;',
    '\\ No newline at end of file',
  ].join('\n');

  const added = parseDiffAddedLines(diff);
  assert.deepEqual([...added.get('src/a.mjs')], [6, 11, 12, 13]);
  assert.equal(added.has('src/deleted.mjs'), false);
  assert.deepEqual([...added.get('packages/dts/src/emit.mjs')], [2]);
});

test('computeDiffCoverage enforces thresholds and filters to JS production files', () => {
  const diffLinesByFile = new Map([
    ['src/a.mjs', new Set([1, 2, 3, 4, 5, 99])], // line 99 is non-executable (comment)
    ['native/compiler/parse.c', new Set([1, 2])], // ignored (non-JS)
    ['test/a.test.mjs', new Set([1, 2])], // ignored (test)
    ['src/generated/table.mjs', new Set([1, 2])], // ignored (generated)
    ['scripts/check-deps.mjs', new Set([1, 2])], // ignored (script)
  ]);

  const lcovByFile = new Map([
    [
      'src/a.mjs',
      new Map([
        [1, 1],
        [2, 2],
        [3, 1],
        [4, 1],
        [5, 0],
      ]),
    ],
  ]);

  const pass80 = computeDiffCoverage({ diffLinesByFile, lcovByFile, minLines: 80 });
  assert.equal(pass80.ok, true);
  assert.equal(pass80.totalExecutable, 5);
  assert.equal(pass80.totalCovered, 4);
  assert.equal(pass80.totalUncovered, 1);
  assert.equal(pass80.percent, 80);
  assert.deepEqual(pass80.files[0].uncoveredLines, [5]);

  const fail90 = computeDiffCoverage({ diffLinesByFile, lcovByFile, minLines: 90 });
  assert.equal(fail90.ok, false);
  assert.equal(fail90.percent, 80);
});

test('computeDiffCoverage passes cleanly when 0 executable JS lines changed', () => {
  const report = computeDiffCoverage({
    diffLinesByFile: new Map([
      ['src/a.mjs', new Set([10, 11])], // comments only, not in LCOV DA
      ['native/compiler/parse.c', new Set([1])],
    ]),
    lcovByFile: new Map([['src/a.mjs', new Map([[1, 1]])]]),
    minLines: 80,
  });
  assert.equal(report.ok, true);
  assert.equal(report.totalExecutable, 0);
  assert.equal(report.percent, 100);
  assert.equal(isJsProductionFile('packages/check/bin/pulsec-check.mjs'), true);
  assert.equal(isJsProductionFile('packages/check/test/api.test.mjs'), false);
  assert.equal(isJsProductionFile('bin/pulsec.mts'), true);
  assert.equal(isJsProductionFile('src/compiler.cts'), true);
  assert.equal(isJsProductionFile('src/helper.ts'), true);
  assert.equal(isJsProductionFile('src/types.d.ts'), false);
  assert.equal(isJsProductionFile('src/types.d.cts'), false);
  assert.equal(isJsProductionFile('src/types.d.mts'), false);
  assert.equal(toDistPath('src/foo.cts'), 'dist/foo.cjs');
  assert.equal(toDistPath('src/foo.mts'), 'dist/foo.mjs');
  assert.equal(toDistPath('src/foo.ts'), 'dist/foo.js');
  assert.equal(toDistPath('bin/pulsec.mts'), 'dist/bin/pulsec.mjs');
  assert.equal(toDistPath('packages/check/src/index.mts'), 'packages/check/dist/index.mjs');
  assert.equal(toDistPath('packages/check/bin/pulsec-check.mts'), 'packages/check/dist/bin/pulsec-check.mjs');
  assert.equal(toDistPath('src/foo.mjs'), null);
});

test('computeDiffCoverage maps TS source diffs to emitted dist/ LCOV records', () => {
  const diffLinesByFile = new Map([
    ['src/foo.cts', new Set([1, 2])],
    ['src/bar.mts', new Set([1])],
    ['src/types.d.ts', new Set([1])],
  ]);
  const lcovByFile = new Map([
    ['dist/foo.cjs', new Map([[1, 1], [2, 0]])],
    ['dist/bar.mjs', new Map([[1, 2]])],
  ]);
  const report = computeDiffCoverage({ diffLinesByFile, lcovByFile, minLines: 60 });
  assert.equal(report.ok, true);
  assert.equal(report.totalExecutable, 3);
  assert.equal(report.totalCovered, 2);
  assert.equal(report.totalUncovered, 1);
});

test('check-diff-coverage.mjs CLI runs end-to-end with --lcov on a temp git repo', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-diff-cov-test-'));
  try {
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: tmp, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'commit.gpgsign', 'false']);

    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);

    fs.writeFileSync(
      path.join(tmp, 'src/math.mjs'),
      'export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n',
    );
    git(['add', '.']);
    git(['commit', '-q', '-m', 'add sub']);

    const lcovPass = path.join(tmp, 'pass.lcov');
    fs.writeFileSync(
      lcovPass,
      `SF:${path.join(tmp, 'src/math.mjs')}\nDA:4,1\nDA:5,1\nend_of_record\n`,
    );

    const script = path.join(rootDir, 'scripts/check-diff-coverage.mts');
    const okRes = spawnSync(
      process.execPath,
      [script, '--base', 'HEAD~1', '--lcov', lcovPass, '--min-lines', '80'],
      { cwd: tmp, encoding: 'utf8' },
    );
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.match(okRes.stdout, /100\.0%/);

    const lcovFail = path.join(tmp, 'fail.lcov');
    fs.writeFileSync(
      lcovFail,
      `SF:${path.join(tmp, 'src/math.mjs')}\nDA:4,1\nDA:5,0\nend_of_record\n`,
    );
    const failRes = spawnSync(
      process.execPath,
      [script, '--base', 'HEAD~1', '--lcov', lcovFail, '--min-lines', '80'],
      { cwd: tmp, encoding: 'utf8' },
    );
    assert.equal(failRes.status, 1);
    assert.match(failRes.stderr, /FAIL:.*50\.0%/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. corpus-smoke.mjs
// ---------------------------------------------------------------------------

test('corpus-smoke.mjs pins all 39 projects and selects subsets cleanly', () => {
  assert.equal(PROJECTS.length, 39);
  for (const p of PROJECTS) {
    assert.match(p.sha, /^[0-9a-f]{40}$/, `invalid sha for ${p.name}`);
    assert.match(p.repo, /^https:\/\/github\.com\/.+\.git$/);
    assert.ok(p.tsconfig);
  }

  const def = selectProjects();
  assert.equal(def.length, DEFAULT_PROJECT_NAMES.length);

  const all = selectProjects({ all: true });
  assert.equal(all.length, PROJECTS.length);

  const custom = selectProjects({ projects: ['mitt', 'superjson'] });
  assert.deepEqual(
    custom.map((p) => p.name),
    ['mitt', 'superjson'],
  );

  assert.throws(() => selectProjects({ projects: ['does-not-exist'] }), /Unknown project/);
});

test('Wave 1 scoped check and lint inputs agree', () => {
  const projects = selectProjects({ projects: ['yaml', 'date-fns', 'rxjs'] });
  for (const [i, spec] of projects.entries()) {
    const { files } = JSON.parse(spec.extraFiles[spec.tsconfig]);
    assert.equal(files.length, [2, 23, 12][i]);
    assert.deepEqual(files, spec.lintTarget);
    assert.equal(new Set(files).size, files.length);
  }
});
