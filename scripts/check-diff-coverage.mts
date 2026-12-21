#!/usr/bin/env node
/**
 * Diff line coverage gate using Node.js built-in coverage (LCOV reporter)
 * with zero external dependencies.
 *
 * Usage:
 *   node scripts/check-diff-coverage.mts [--base <ref>] [--head <ref>] [--min-lines 80]
 *   node scripts/check-diff-coverage.mts --staged [--min-lines 80]
 *   node scripts/check-diff-coverage.mts --lcov coverage.lcov --base <ref>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const JS_PRODUCTION_PATTERNS = [
  /^src\/.*\.(?:mjs|cjs|js|mts|cts|ts)$/,
  /^bin\/.*\.(?:mjs|cjs|js|mts|cts|ts)$/,
  /^packages\/[^/]+\/src\/.*\.(?:mjs|cjs|js|mts|cts|ts)$/,
  /^packages\/[^/]+\/bin\/.*\.(?:mjs|cjs|js|mts|cts|ts)$/,
];

const JS_PRODUCTION_EXCLUDE_PATTERNS = [
  /(?:^|\/)test\//,
  /(?:^|\/)generated\//,
  /\.d\.[mc]?ts$/,
];

export function normalizePath(filePath, rootDir = null) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  let resolved = raw;
  if (rootDir && path.isAbsolute(raw)) {
    let rel = path.relative(rootDir, raw);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      try {
        const realRoot = fs.realpathSync(rootDir);
        const realFile = fs.realpathSync(raw);
        rel = path.relative(realRoot, realFile);
      } catch {
        // Ignore if paths do not exist on disk (e.g. synthetic unit-test paths).
      }
    }
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      resolved = rel;
    }
  }
  return resolved.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isJsProductionFile(filePath) {
  const normalized = normalizePath(filePath);
  if (!normalized) return false;
  if (JS_PRODUCTION_EXCLUDE_PATTERNS.some((re) => re.test(normalized))) {
    return false;
  }
  return JS_PRODUCTION_PATTERNS.some((re) => re.test(normalized));
}

export function toDistPath(filePath) {
  const normalized = normalizePath(filePath);
  const mappedExt = normalized
    .replace(/\.mts$/, '.mjs')
    .replace(/\.cts$/, '.cjs')
    .replace(/\.ts$/, '.js');
  if (mappedExt === normalized) return null;
  if (mappedExt.startsWith('src/')) return `dist/${mappedExt.slice(4)}`;
  if (mappedExt.startsWith('bin/')) return `dist/bin/${mappedExt.slice(4)}`;
  const pkgSrc = /^packages\/([^/]+)\/src\/(.*)$/.exec(mappedExt);
  if (pkgSrc) return `packages/${pkgSrc[1]}/dist/${pkgSrc[2]}`;
  const pkgBin = /^packages\/([^/]+)\/bin\/(.*)$/.exec(mappedExt);
  if (pkgBin) return `packages/${pkgBin[1]}/dist/bin/${pkgBin[2]}`;
  return null;
}

/**
 * Parse LCOV text into Map<normalizedFilePath, Map<lineNumber, hits>>.
 * Multiple records for the same file are merged by summing hit counts.
 */
export function parseLcov(lcovText, { rootDir = null } = {}) {
  const files = new Map();
  let currentFile = null;
  let currentLines = null;

  for (const rawLine of String(lcovText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('SF:')) {
      const sfPath = normalizePath(line.slice(3), rootDir);
      currentFile = sfPath || null;
      if (currentFile) {
        if (!files.has(currentFile)) {
          files.set(currentFile, new Map());
        }
        currentLines = files.get(currentFile);
      } else {
        currentLines = null;
      }
      continue;
    }

    if (line === 'end_of_record') {
      currentFile = null;
      currentLines = null;
      continue;
    }

    if (currentLines && line.startsWith('DA:')) {
      const rest = line.slice(3);
      const parts = rest.split(',');
      if (parts.length >= 2) {
        const lineNo = Number.parseInt(parts[0], 10);
        const hits = Number.parseInt(parts[1], 10);
        if (Number.isInteger(lineNo) && lineNo > 0 && Number.isInteger(hits) && hits >= 0) {
          currentLines.set(lineNo, (currentLines.get(lineNo) ?? 0) + hits);
        }
      }
    }
  }

  return files;
}

/**
 * Parse unified diff output (e.g. `git diff -U0`) into
 * Map<normalizedFilePath, Set<addedOrModifiedLineNumber>>.
 */
export function parseDiffAddedLines(diffText) {
  const addedByFile = new Map();
  let currentFile = null;
  let currentLine = 0;
  let inHunk = false;

  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      inHunk = false;
      continue;
    }

    if (line.startsWith('+++ ')) {
      inHunk = false;
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
      } else {
        const unquoted = target.startsWith('"') && target.endsWith('"')
          ? target.slice(1, -1)
          : target;
        const stripped = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
        currentFile = normalizePath(stripped);
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m && currentFile) {
        currentLine = Number.parseInt(m[1], 10);
        const count = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
        inHunk = count > 0;
      } else {
        inHunk = false;
      }
      continue;
    }

    if (!inHunk || !currentFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (!addedByFile.has(currentFile)) {
        addedByFile.set(currentFile, new Set());
      }
      addedByFile.get(currentFile).add(currentLine);
      currentLine++;
    } else if (line.startsWith(' ')) {
      currentLine++;
    }
    // Lines starting with '-' or '\' do not advance the new-file line counter.
  }

  return addedByFile;
}

/**
 * Intersect diff added/modified lines with LCOV executable line records
 * for JS/MJS/CJS production files.
 */
export function computeDiffCoverage({
  diffLinesByFile,
  lcovByFile,
  minLines = 80,
}) {
  const fileReports = [];
  let totalExecutable = 0;
  let totalCovered = 0;
  let totalUncovered = 0;

  const sortedFiles = [...(diffLinesByFile?.keys() || [])].sort();

  for (const file of sortedFiles) {
    if (!isJsProductionFile(file)) continue;
    const diffLines = diffLinesByFile.get(file);
    if (!diffLines || diffLines.size === 0) continue;

    const distFile = toDistPath(file);
    const lcovLines = lcovByFile?.get(file) || (distFile ? lcovByFile?.get(distFile) : null) || null;
    const coveredLines = [];
    const uncoveredLines = [];

    if (lcovLines) {
      const sortedLineNos = [...diffLines].sort((a, b) => a - b);
      for (const lineNo of sortedLineNos) {
        if (!lcovLines.has(lineNo)) continue;
        const hits = lcovLines.get(lineNo);
        if (hits > 0) {
          coveredLines.push(lineNo);
        } else {
          uncoveredLines.push(lineNo);
        }
      }
    }

    const executable = coveredLines.length + uncoveredLines.length;
    const covered = coveredLines.length;
    const uncovered = uncoveredLines.length;
    const percent = executable === 0 ? 100 : (covered / executable) * 100;

    totalExecutable += executable;
    totalCovered += covered;
    totalUncovered += uncovered;

    fileReports.push({
      file,
      inLcov: lcovLines !== null,
      diffLineCount: diffLines.size,
      executable,
      covered,
      uncovered,
      percent,
      coveredLines,
      uncoveredLines,
    });
  }

  const percent = totalExecutable === 0 ? 100 : (totalCovered / totalExecutable) * 100;
  const ok = totalExecutable === 0 || percent >= minLines;

  return {
    ok,
    minLines,
    totalExecutable,
    totalCovered,
    totalUncovered,
    percent,
    files: fileReports,
  };
}

function collectDefaultTestFiles(rootDir) {
  const testFiles = [];
  const rootTestDir = path.join(rootDir, 'test');
  if (fs.existsSync(rootTestDir)) {
    for (const entry of fs.readdirSync(rootTestDir, { withFileTypes: true })) {
      if (entry.isFile() && /^compiler.*\.test\.m[jt]s$/.test(entry.name)) {
        testFiles.push(path.join(rootTestDir, entry.name));
      }
    }
  }
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const pkgTestDir = path.join(packagesDir, pkg.name, 'test');
      if (!fs.existsSync(pkgTestDir)) continue;
      for (const entry of fs.readdirSync(pkgTestDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.test\.m[jt]s$/.test(entry.name)) {
          testFiles.push(path.join(pkgTestDir, entry.name));
        }
      }
    }
  }
  testFiles.sort();
  return testFiles;
}

function runGit(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout || '';
}

function runNodeLcovCoverage(rootDir, explicitTestFiles) {
  const testFiles = explicitTestFiles?.length ? explicitTestFiles : collectDefaultTestFiles(rootDir);
  if (testFiles.length === 0) {
    throw new Error('No test files found to run coverage.');
  }
  const res = spawnSync(
    process.execPath,
    ['--test', '--experimental-test-coverage', '--test-reporter=lcov', ...testFiles],
    {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (res.status !== 0) {
    throw new Error(`node --test coverage run failed (rc=${res.status}): ${(res.stderr || '').slice(0, 2000)}`);
  }
  return res.stdout || '';
}

function parseArgs(argv) {
  const opts = {
    base: null,
    head: 'HEAD',
    staged: false,
    minLines: 80,
    lcov: null,
    testFiles: [],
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
    } else if (arg === '--min-lines' && i + 1 < argv.length) {
      opts.minLines = Number.parseFloat(argv[++i]);
      if (!Number.isFinite(opts.minLines) || opts.minLines < 0 || opts.minLines > 100) {
        throw new Error(`Invalid --min-lines value: ${argv[i]}`);
      }
    } else if (arg === '--lcov' && i + 1 < argv.length) {
      opts.lcov = argv[++i];
    } else if (arg === '--test-file' && i + 1 < argv.length) {
      opts.testFiles.push(argv[++i]);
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
        'Usage: node scripts/check-diff-coverage.mts [options]',
        '',
        'Options:',
        '  --base <ref>         Base git ref for diff (default: GITHUB_BASE_SHA or HEAD~1)',
        '  --head <ref>         Head git ref for diff (default: HEAD)',
        '  --staged             Inspect staged changes (git diff --cached -U0)',
        '  --min-lines <pct>    Minimum required diff line coverage % (default: 80)',
        '  --lcov <path>        Use an existing LCOV file instead of running node --test',
        '  --test-file <path>   Explicit test file to run (repeatable)',
        '  -h, --help           Show this help message',
      ].join('\n'),
    );
    return;
  }

  const rootDir = process.cwd();
  const diffArgs = opts.staged
    ? ['diff', '--cached', '-U0']
    : ['diff', '-U0', `${opts.base || process.env.GITHUB_BASE_SHA || 'HEAD~1'}..${opts.head}`];
  const diffText = runGit(diffArgs, rootDir);
  const diffLinesByFile = parseDiffAddedLines(diffText);

  const hasJsProdChanges = [...diffLinesByFile.keys()].some(isJsProductionFile);
  if (!hasJsProdChanges) {
    console.log('[check-diff-coverage] OK: 0 JS/MJS/CJS production lines changed.');
    return;
  }

  const lcovText = opts.lcov
    ? fs.readFileSync(path.resolve(rootDir, opts.lcov), 'utf8')
    : runNodeLcovCoverage(rootDir, opts.testFiles);

  const lcovByFile = parseLcov(lcovText, { rootDir });
  const report = computeDiffCoverage({
    diffLinesByFile,
    lcovByFile,
    minLines: opts.minLines,
  });

  for (const item of report.files) {
    const status = !item.inLcov
      ? 'not-loaded'
      : `${item.covered}/${item.executable} (${item.percent.toFixed(1)}%)`;
    const uncoveredSummary =
      item.uncoveredLines.length > 0
        ? ` uncovered=[${item.uncoveredLines.slice(0, 20).join(',')}${item.uncoveredLines.length > 20 ? ',...' : ''}]`
        : '';
    console.log(`[check-diff-coverage]   ${item.file}: ${status}${uncoveredSummary}`);
  }

  if (report.totalExecutable === 0) {
    console.log('[check-diff-coverage] OK: 0 executable JS/MJS/CJS production lines changed.');
    return;
  }

  const summary =
    `${report.totalCovered}/${report.totalExecutable} executable diff lines covered ` +
    `(${report.percent.toFixed(1)}%, threshold=${report.minLines}%)`;

  if (!report.ok) {
    console.error(`[check-diff-coverage] FAIL: ${summary}`);
    process.exit(1);
  }

  console.log(`[check-diff-coverage] OK: ${summary}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`[check-diff-coverage] ERROR: ${err.message}`);
    process.exit(2);
  }
}
