#!/usr/bin/env node
/**
 * Test companion gate: ensures production code changes are accompanied by
 * at least one test or formal verification change.
 *
 * Usage:
 *   node scripts/check-test-companion.mjs [--base <ref>] [--head <ref>]
 *   node scripts/check-test-companion.mjs --staged
 *   node scripts/check-test-companion.mjs --files a.mjs,b.mjs [--commit-msg "..."]
 *   node scripts/check-test-companion.mjs --allow-no-test
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PRODUCTION_PATTERNS = [
  /^src\//,
  /^packages\/[^/]+\/src\//,
  /^packages\/[^/]+\/bin\//,
  /^native\//,
  /^packages\/check\/c-native\//,
];

const PRODUCTION_EXCLUDE_PATTERNS = [
  /(?:^|\/)test\//,
  /(?:^|\/)generated\//,
];

const TEST_VERIFICATION_PATTERNS = [
  /^test\//,
  /^packages\/[^/]+\/test\//,
  /^packages\/check\/c-native\/test\//,
  /^verification\/cbmc\//,
  /^verification\/pequiv\.json$/,
];

const SKIP_MARKER_RE = /\[skip-test-check\]/i;

export function normalizeRepoPath(filePath) {
  return String(filePath || '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function isTestOrVerificationPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return false;
  return TEST_VERIFICATION_PATTERNS.some((re) => re.test(normalized));
}

export function isProductionCodePath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return false;
  if (PRODUCTION_EXCLUDE_PATTERNS.some((re) => re.test(normalized))) {
    return false;
  }
  return PRODUCTION_PATTERNS.some((re) => re.test(normalized));
}

export function classifyChangedFiles(files) {
  const production = [];
  const tests = [];
  const other = [];
  const seen = new Set();

  for (const raw of files || []) {
    const file = normalizeRepoPath(raw);
    if (!file || seen.has(file)) continue;
    seen.add(file);

    if (isTestOrVerificationPath(file)) {
      tests.push(file);
    } else if (isProductionCodePath(file)) {
      production.push(file);
    } else {
      other.push(file);
    }
  }

  return { production, tests, other };
}

export function evaluateTestCompanion({
  files,
  commitMessage = '',
  allowNoTest = false,
}) {
  const classification = classifyChangedFiles(files);
  const { production, tests } = classification;
  const hasSkipMarker = SKIP_MARKER_RE.test(String(commitMessage || ''));

  if (production.length === 0) {
    return {
      ok: true,
      skipped: false,
      reason: 'No production code files changed.',
      ...classification,
    };
  }

  if (tests.length > 0) {
    return {
      ok: true,
      skipped: false,
      reason: `${production.length} production file(s) accompanied by ${tests.length} test/verification file(s).`,
      ...classification,
    };
  }

  if (allowNoTest) {
    return {
      ok: true,
      skipped: true,
      reason: 'Bypassed via --allow-no-test.',
      ...classification,
    };
  }

  if (hasSkipMarker) {
    return {
      ok: true,
      skipped: true,
      reason: 'Bypassed via [skip-test-check] in commit message.',
      ...classification,
    };
  }

  return {
    ok: false,
    skipped: false,
    reason:
      `Production code changed (${production.length} file(s)) without any test or verification changes. ` +
      'Add/update a test under test/, packages/*/test/, packages/check/c-native/test/, or verification/cbmc/, ' +
      'or include [skip-test-check] in the commit message for non-behavioral refactors.',
    ...classification,
  };
}

function runGit(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout || '';
}

function parseArgs(argv) {
  const opts = {
    base: null,
    head: 'HEAD',
    staged: false,
    files: null,
    commitMsg: null,
    allowNoTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base' && i + 1 < argv.length) {
      opts.base = argv[++i];
    } else if (arg === '--head' && i + 1 < argv.length) {
      opts.head = argv[++i];
    } else if (arg === '--staged') {
      opts.staged = true;
    } else if (arg === '--files' && i + 1 < argv.length) {
      const next = argv[++i];
      opts.files = [...(opts.files || []), ...next.split(',').map((s) => s.trim()).filter(Boolean)];
    } else if (arg === '--commit-msg' && i + 1 < argv.length) {
      opts.commitMsg = argv[++i];
    } else if (arg === '--allow-no-test') {
      opts.allowNoTest = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/check-test-companion.mjs [options]',
        '',
        'Options:',
        '  --base <ref>         Base git ref for diff (default: GITHUB_BASE_SHA or HEAD~1)',
        '  --head <ref>         Head git ref for diff (default: HEAD)',
        '  --staged             Inspect staged changes (git diff --cached)',
        '  --files <a,b,...>    Inspect explicit comma-separated file list',
        '  --commit-msg <text>  Override commit message used for [skip-test-check]',
        '  --allow-no-test      Bypass gate even when production files lack tests',
        '  -h, --help           Show this help message',
      ].join('\n'),
    );
    return;
  }

  const cwd = process.cwd();
  let files;
  let commitMessage = opts.commitMsg ?? '';

  if (opts.files !== null) {
    files = opts.files;
  } else if (opts.staged) {
    const out = runGit(['diff', '--cached', '--name-only'], cwd);
    files = out.split(/\r?\n/).filter(Boolean);
  } else {
    const base = opts.base || process.env.GITHUB_BASE_SHA || 'HEAD~1';
    const range = `${base}..${opts.head}`;
    const out = runGit(['diff', '--name-only', range], cwd);
    files = out.split(/\r?\n/).filter(Boolean);
    if (opts.commitMsg === null) {
      commitMessage = runGit(['log', '--format=%B', range], cwd);
    }
  }

  const result = evaluateTestCompanion({
    files,
    commitMessage,
    allowNoTest: opts.allowNoTest,
  });

  if (!result.ok) {
    console.error(`[check-test-companion] FAIL: ${result.reason}`);
    console.error('[check-test-companion] Changed production files:');
    for (const f of result.production) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }

  const tag = result.skipped ? 'SKIP' : 'OK';
  console.log(
    `[check-test-companion] ${tag}: ${result.reason} ` +
      `(production=${result.production.length}, tests=${result.tests.length}, other=${result.other.length})`,
  );
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`[check-test-companion] ERROR: ${err.message}`);
    process.exit(2);
  }
}
