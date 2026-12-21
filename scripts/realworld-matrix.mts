#!/usr/bin/env node
/**
 * Cross-package real-world matrix scanner across all 7 pulsec engines:
 *   compile, dts, analyzer, minifier, bundler, check, lint
 *
 * Reuses pinned repository definitions from `scripts/corpus-smoke.mts`
 * (which includes `packages/check/bench/wave1.mts`).
 *
 * Usage:
 *   node scripts/realworld-matrix.mts [project...] [options]
 *
 * Example:
 *   node scripts/realworld-matrix.mts mitt hono --engines compile,dts,analyzer,minifier,bundler,check,lint
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { PROJECTS, selectProjects } from './corpus-smoke.mts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const localRootDir = path.resolve(scriptDir, '..');

export const ALL_ENGINES = [
  'compile',
  'dts',
  'analyzer',
  'minifier',
  'bundler',
  'check',
  'lint',
] as const;

export type EngineName = (typeof ALL_ENGINES)[number];
export type MatrixStatus = 'PASS' | 'FALLBACK' | 'FAIL' | 'SKIP';

export interface MatrixRow {
  project: string;
  engine: EngineName;
  status: MatrixStatus;
  passed: number;
  total: number;
  ms: number;
  first_file: string;
  error_code: string;
  summary: string;
}

export interface FailureCluster {
  engine: EngineName;
  error_code: string;
  normalized_reason: string;
  count: number;
  projects: string[];
  sample_file: string;
  sample_summary: string;
}

export interface MatrixCliOptions {
  all: boolean;
  projects: string[];
  engines: EngineName[];
  fixturesDir: string;
  binary: string | null;
  out: string;
  maxFiles: number | null;
  help: boolean;
}

export interface ProjectSpec {
  name: string;
  repo: string;
  sha: string;
  tsconfig: string;
  extraFiles?: Record<string, string>;
  npmPackages?: string[];
  lintTarget?: string | string[];
}

export function resolveArtifactRoot(startDir: string = localRootDir): string {
  if (fs.existsSync(path.join(startDir, 'dist', 'compiler.mjs'))) {
    return startDir;
  }
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: startDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) {
      const resolvedCommon = path.resolve(startDir, commonDir);
      const mainRoot = path.dirname(resolvedCommon);
      if (fs.existsSync(path.join(mainRoot, 'dist', 'compiler.mjs'))) {
        return mainRoot;
      }
    }
  } catch {
    // Fall through to startDir
  }
  return startDir;
}

export function parseArgs(argv: string[]): MatrixCliOptions {
  const opts: MatrixCliOptions = {
    all: false,
    projects: [],
    engines: [...ALL_ENGINES],
    fixturesDir: path.join(os.tmpdir(), 'pulsec-corpus-smoke-fixtures'),
    binary: null,
    out: path.join('docs.local', 'realworld-matrix.tsv'),
    maxFiles: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--projects' && i + 1 < argv.length) {
      const list = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      opts.projects.push(...list);
    } else if (arg === '--engines' && i + 1 < argv.length) {
      const list = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      const validSet = new Set<string>(ALL_ENGINES);
      const engines: EngineName[] = [];
      for (const name of list) {
        if (!validSet.has(name)) {
          throw new Error(`Unknown engine "${name}". Valid: ${ALL_ENGINES.join(', ')}`);
        }
        engines.push(name as EngineName);
      }
      if (engines.length === 0) {
        throw new Error('--engines must specify at least one engine');
      }
      opts.engines = engines;
    } else if (arg === '--fixtures-dir' && i + 1 < argv.length) {
      opts.fixturesDir = argv[++i];
    } else if (arg === '--binary' && i + 1 < argv.length) {
      opts.binary = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (arg === '--max-files' && i + 1 < argv.length) {
      const raw = argv[++i];
      const n = Number.parseInt(raw, 10);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --max-files value: ${raw}`);
      }
      opts.maxFiles = n;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.projects.push(arg);
    }
  }

  return opts;
}

function sanitizeCell(value: string | number): string {
  return String(value).replace(/[\t\r\n]+/g, ' ').trim();
}

export function formatMatrixTsv(rows: readonly MatrixRow[]): string {
  const header = [
    'project',
    'engine',
    'status',
    'passed',
    'total',
    'ms',
    'first_file',
    'error_code',
    'summary',
  ].join('\t');

  const lines = rows.map((row) =>
    [
      sanitizeCell(row.project),
      sanitizeCell(row.engine),
      sanitizeCell(row.status),
      String(row.passed),
      String(row.total),
      row.ms.toFixed(1),
      sanitizeCell(row.first_file),
      sanitizeCell(row.error_code),
      sanitizeCell(row.summary),
    ].join('\t'),
  );

  return [header, ...lines].join('\n') + '\n';
}

export function normalizeReason(summary: string): string {
  return sanitizeCell(summary)
    // Strip file paths with optional line:col
    .replace(/(?:\/[A-Za-z0-9._-]+)+(?::\d+(?::\d+)?)?/g, '<path>')
    .replace(/[A-Za-z0-9._/-]+\.(?:[cm]?ts|[cm]?js|tsx|jsx)(?::\d+(?::\d+)?|\(\d+,\d+\))?/g, '<file>')
    // Strip line:col or (line,col) coordinates
    .replace(/\(\d+,\s*\d+\)/g, '(<loc>)')
    .replace(/\bline\s+\d+\b/gi, 'line <n>')
    // Strip standalone byte/ms/count numbers inside summaries
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|bytes?|files?|chars?)\b/gi, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export function clusterFailures(rows: readonly MatrixRow[]): FailureCluster[] {
  const map = new Map<string, FailureCluster>();

  for (const row of rows) {
    if (row.status === 'PASS' || row.status === 'SKIP') continue;
    const errorCode = sanitizeCell(row.error_code) || 'UNKNOWN';
    const normalizedReason = normalizeReason(row.summary || row.status);
    const key = `${row.engine}\0${errorCode}\0${normalizedReason}`;

    let cluster = map.get(key);
    if (!cluster) {
      cluster = {
        engine: row.engine,
        error_code: errorCode,
        normalized_reason: normalizedReason,
        count: 0,
        projects: [],
        sample_file: row.first_file,
        sample_summary: sanitizeCell(row.summary),
      };
      map.set(key, cluster);
    }
    cluster.count += 1;
    if (!cluster.projects.includes(row.project)) {
      cluster.projects.push(row.project);
    }
  }

  return [...map.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.engine !== b.engine) return a.engine.localeCompare(b.engine);
    if (a.error_code !== b.error_code) return a.error_code.localeCompare(b.error_code);
    return a.normalized_reason.localeCompare(b.normalized_reason);
  });
}

export function formatClusterSummary(clusters: readonly FailureCluster[]): string {
  if (clusters.length === 0) {
    return 'Failure Cluster Summary: 0 non-PASS clusters (all executed cells passed).';
  }
  const lines = ['Failure Cluster Summary (sorted by frequency):'];
  for (const c of clusters) {
    const projList = c.projects.join(',');
    lines.push(
      `  [${c.count}] ${c.engine} | ${c.error_code} | ${c.normalized_reason} (projects: ${projList})`,
    );
  }
  return lines.join('\n');
}

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '__tests__',
  'tests',
  'test',
  'benchmarks',
  'bench',
]);

function isExcludedSourceFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return true;
  if (
    lower.includes('.test.') ||
    lower.includes('.test-d.') ||
    lower.includes('.spec.') ||
    lower.includes('.bench.')
  ) {
    return true;
  }
  return false;
}

function walkSourceFiles(dir: string, rootDir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSourceFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!SOURCE_EXTS.has(ext)) continue;
      const rel = path.relative(rootDir, full);
      if (isExcludedSourceFile(rel)) continue;
      out.push(rel);
    }
  }
}

function readJsonLoose(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    // Strip // and /* */ comments and trailing commas for simple tsconfigs
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
      .replace(/,(\s*[}\]])/g, '$1');
    const parsed: unknown = JSON.parse(stripped);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function collectSourceFiles(projectDir: string, spec: ProjectSpec, maxFiles: number | null): string[] {
  const files: string[] = [];
  const tsconfigPath = path.join(projectDir, spec.tsconfig);
  const tsconfigDir = path.dirname(tsconfigPath);
  const tsconfig = readJsonLoose(tsconfigPath);

  if (tsconfig && Array.isArray(tsconfig.files)) {
    for (const f of tsconfig.files) {
      if (typeof f !== 'string') continue;
      const abs = path.resolve(tsconfigDir, f);
      if (!fs.existsSync(abs)) continue;
      const rel = path.relative(projectDir, abs);
      if (!isExcludedSourceFile(rel) && SOURCE_EXTS.has(path.extname(rel).toLowerCase())) {
        files.push(rel);
      }
    }
  } else {
    const candidates = [
      path.join(tsconfigDir, 'src'),
      path.join(tsconfigDir, 'source'),
      path.join(projectDir, 'src'),
      path.join(projectDir, 'source'),
    ];
    let scanned = false;
    for (const cand of candidates) {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        walkSourceFiles(cand, projectDir, files);
        scanned = true;
        break;
      }
    }
    if (!scanned) {
      walkSourceFiles(tsconfigDir, projectDir, files);
    }
  }

  const unique = [...new Set(files)].sort((a, b) => a.localeCompare(b));
  if (maxFiles !== null && unique.length > maxFiles) {
    return unique.slice(0, maxFiles);
  }
  return unique;
}

function detectEntryFile(projectDir: string, spec: ProjectSpec, sourceFiles: readonly string[]): string | null {
  const tsconfigDir = path.dirname(path.join(projectDir, spec.tsconfig));
  const candidates = [
    path.join(tsconfigDir, 'src/index.ts'),
    path.join(tsconfigDir, 'src/index.tsx'),
    path.join(tsconfigDir, 'source/index.ts'),
    path.join(tsconfigDir, 'src/mod.ts'),
    path.join(projectDir, 'src/index.ts'),
    path.join(projectDir, 'src/index.tsx'),
    path.join(projectDir, 'source/index.ts'),
    path.join(projectDir, 'src/mod.ts'),
    path.join(projectDir, 'src/vanilla.ts'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  if (sourceFiles.length > 0) {
    return path.join(projectDir, sourceFiles[0]);
  }
  return null;
}

interface SpawnResult {
  status: number;
  ms: number;
  stdout: string;
  stderr: string;
}

function spawnAsync(cmd: string, args: string[], cwd?: string): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      resolve({
        status: code ?? -1,
        ms,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function extractCheckSummary(output: string): { code: string; summary: string } {
  const trimmed = output.trim();
  if (!trimmed) return { code: 'OK', summary: '' };

  const declineMatch = trimmed.match(/decline(?:d)?[:\s]+([A-Za-z0-9_.-]+(?:[^\n]{0,120})?)/i);
  const tsCodeMatch = trimmed.match(/\b(TS\d{4,5})\b/);
  const code = tsCodeMatch ? tsCodeMatch[1] : declineMatch ? 'DECLINE' : 'EXIT_NONZERO';

  const firstLine =
    trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  return { code, summary: firstLine.slice(0, 180) };
}

export interface TsSyntaxModule {
  createSourceFile?: (
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ) => {
    parseDiagnostics?: Array<{ code: number; messageText: string | { messageText: string } }>;
  };
  transpileModule: (
    input: string,
    transpileOptions: Record<string, unknown>,
  ) => { diagnostics?: Array<{ code: number; messageText: string | { messageText: string } }> };
  ScriptTarget: { ESNext: number; Latest?: number };
  ModuleKind: { ESNext: number };
  ScriptKind?: { JS: number };
}

export async function loadTypeScript(): Promise<TsSyntaxModule | null> {
  try {
    const tsPkg = (await import('typescript')) as { default?: TsSyntaxModule } & TsSyntaxModule;
    return tsPkg.default ?? tsPkg;
  } catch {
    return null;
  }
}

export function validateJsSyntax(
  code: string,
  filename = 'out.mjs',
  tsModule: TsSyntaxModule | null = null,
): string | null {
  try {
    new vm.Script(code, { filename });
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isModuleOnlySyntax =
      msg.includes('Cannot use import statement outside a module') ||
      msg.includes("Unexpected token 'export'") ||
      msg.includes('Cannot use \'import.meta\' outside a module') ||
      msg.includes('Cannot use import.meta outside a module') ||
      msg.includes('await is only valid in async functions');
    if (!isModuleOnlySyntax) {
      return msg;
    }
    if (tsModule) {
      if (typeof tsModule.createSourceFile === 'function') {
        const sf = tsModule.createSourceFile(
          filename.replace(/\.[cm]?tsx?$/, '.mjs'),
          code,
          tsModule.ScriptTarget.Latest ?? tsModule.ScriptTarget.ESNext,
          false,
          tsModule.ScriptKind?.JS,
        );
        const first = sf.parseDiagnostics?.[0];
        if (first) {
          const text =
            typeof first.messageText === 'string' ? first.messageText : first.messageText.messageText;
          return `TS${first.code}: ${text}`;
        }
        return null;
      }
      const res = tsModule.transpileModule(code, {
        fileName: filename.replace(/\.[cm]?tsx?$/, '.mjs'),
        reportDiagnostics: true,
        compilerOptions: {
          allowJs: true,
          target: tsModule.ScriptTarget.ESNext,
          module: tsModule.ModuleKind.ESNext,
        },
      });
      const first = res.diagnostics?.[0];
      if (first) {
        const text =
          typeof first.messageText === 'string' ? first.messageText : first.messageText.messageText;
        return `TS${first.code}: ${text}`;
      }
    }
    return null;
  }
}

interface LoadedEngines {
  compile: (
    input: string,
    opts?: Record<string, unknown>,
  ) => {
    backend: string;
    code: string | null;
    diagnostics: Array<{ file?: string; code?: string | number; severity?: string; message?: string }>;
    details?: { engine?: string; fallback?: boolean };
  };
  emitDeclaration: (
    input: string,
    opts?: Record<string, unknown>,
  ) => {
    backend: string;
    code: string | null;
    diagnostics: Array<{ file?: string; code?: string | number; severity?: string; message?: string }>;
  };
  analyzeModule: (source: string, opts?: Record<string, unknown>) => unknown;
  buildDependencyGraph: (opts?: Record<string, unknown>) => unknown;
  minify: (source: string, opts?: Record<string, unknown>) => { code: string };
  bundle: (opts: Record<string, unknown>) => { code: string; totalModules: number; liveModules: number };
  ts: TsSyntaxModule | null;
}

async function loadEngines(artifactRoot: string, needed: ReadonlySet<EngineName>): Promise<LoadedEngines> {
  const noopCompile = () => ({ backend: 'input', code: null, diagnostics: [] });
  const loaded: LoadedEngines = {
    compile: noopCompile,
    emitDeclaration: noopCompile,
    analyzeModule: () => null,
    buildDependencyGraph: () => null,
    minify: () => ({ code: '' }),
    bundle: () => ({ code: '', totalModules: 0, liveModules: 0 }),
    ts: null,
  };

  if (needed.has('compile') || needed.has('minifier')) {
    const mod = (await import(pathToFileURL(path.join(artifactRoot, 'dist/compiler.mjs')).href)) as {
      compile: LoadedEngines['compile'];
    };
    loaded.compile = mod.compile;
  }
  if (needed.has('dts')) {
    const mod = (await import(pathToFileURL(path.join(artifactRoot, 'packages/dts/dist/index.mjs')).href)) as {
      emitDeclaration: LoadedEngines['emitDeclaration'];
    };
    loaded.emitDeclaration = mod.emitDeclaration;
  }
  if (needed.has('analyzer')) {
    const mod = (await import(
      pathToFileURL(path.join(artifactRoot, 'packages/analyzer/dist/index.mjs')).href
    )) as {
      analyzeModule: LoadedEngines['analyzeModule'];
      buildDependencyGraph: LoadedEngines['buildDependencyGraph'];
    };
    loaded.analyzeModule = mod.analyzeModule;
    loaded.buildDependencyGraph = mod.buildDependencyGraph;
  }
  if (needed.has('minifier')) {
    const mod = (await import(
      pathToFileURL(path.join(artifactRoot, 'packages/minifier/dist/index.mjs')).href
    )) as {
      minify: LoadedEngines['minify'];
    };
    loaded.minify = mod.minify;
    loaded.ts = await loadTypeScript();
  }
  if (needed.has('bundler')) {
    const mod = (await import(
      pathToFileURL(path.join(artifactRoot, 'packages/bundler/dist/index.mjs')).href
    )) as {
      bundle: LoadedEngines['bundle'];
    };
    loaded.bundle = mod.bundle;
  }

  return loaded;
}

async function runProjectMatrix(
  spec: ProjectSpec,
  projectDir: string,
  engines: readonly EngineName[],
  loaded: LoadedEngines,
  binary: string,
  maxFiles: number | null,
): Promise<MatrixRow[]> {
  const rows: MatrixRow[] = [];
  const sourceFiles = collectSourceFiles(projectDir, spec, maxFiles);
  const sources = new Map<string, string>();
  const compiledCache = new Map<string, string>();

  const getSource = (rel: string): string => {
    let text = sources.get(rel);
    if (text === undefined) {
      text = fs.readFileSync(path.join(projectDir, rel), 'utf8');
      sources.set(rel, text);
    }
    return text;
  };

  for (const engine of engines) {
    if (engine === 'compile') {
      const t0 = process.hrtime.bigint();
      let passed = 0;
      let fallbackFiles = 0;
      let failed = 0;
      let firstFile = '';
      let errorCode = '';
      let summary = '';

      for (const rel of sourceFiles) {
        try {
          const src = getSource(rel);
          const res = loaded.compile(src, { file: rel, details: true, fallback: 'auto' });
          const errDiag = res.diagnostics?.find((d) => d.severity === 'error');
          if (res.code === null || errDiag) {
            failed += 1;
            if (!firstFile) {
              firstFile = rel;
              errorCode = String(errDiag?.code ?? 'COMPILE_ERR');
              summary = errDiag?.message ?? `compile returned null (backend=${res.backend})`;
            }
          } else {
            compiledCache.set(rel, res.code);
            const isFallback =
              res.details?.fallback === true ||
              (res.backend !== 'pulse' && res.backend !== 'javascript' && res.backend !== 'input');
            if (isFallback) {
              fallbackFiles += 1;
              if (!firstFile) {
                firstFile = rel;
                errorCode = `FALLBACK_${res.backend}`;
                summary = `fallback backend=${res.backend} engine=${res.details?.engine ?? 'unknown'}`;
              }
            } else {
              passed += 1;
            }
          }
        } catch (err) {
          failed += 1;
          if (!firstFile) {
            firstFile = rel;
            errorCode = 'THROW';
            summary = err instanceof Error ? err.message : String(err);
          }
        }
      }
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const status: MatrixStatus = failed > 0 ? 'FAIL' : fallbackFiles > 0 ? 'FALLBACK' : 'PASS';
      rows.push({
        project: spec.name,
        engine,
        status,
        passed,
        total: sourceFiles.length,
        ms,
        first_file: status === 'PASS' ? '' : firstFile,
        error_code: status === 'PASS' ? '' : errorCode,
        summary: status === 'PASS' ? `all native (${sourceFiles.length} files)` : summary,
      });
    } else if (engine === 'dts') {
      const t0 = process.hrtime.bigint();
      let passed = 0;
      let fallbackFiles = 0;
      let failed = 0;
      let firstFile = '';
      let errorCode = '';
      let summary = '';

      for (const rel of sourceFiles) {
        try {
          const src = getSource(rel);
          const res = loaded.emitDeclaration(src, { file: rel });
          const errDiag = res.diagnostics?.find((d) => d.severity === 'error');
          if (res.code === null || errDiag) {
            failed += 1;
            if (!firstFile) {
              firstFile = rel;
              errorCode = String(errDiag?.code ?? 'DTS_ERR');
              summary = errDiag?.message ?? `dts returned null (backend=${res.backend})`;
            }
          } else if (res.backend !== 'native') {
            fallbackFiles += 1;
            if (!firstFile) {
              firstFile = rel;
              errorCode = `FALLBACK_${res.backend}`;
              summary = `dts fallback backend=${res.backend}`;
            }
          } else {
            passed += 1;
          }
        } catch (err) {
          failed += 1;
          if (!firstFile) {
            firstFile = rel;
            errorCode = 'THROW';
            summary = err instanceof Error ? err.message : String(err);
          }
        }
      }
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const status: MatrixStatus = failed > 0 ? 'FAIL' : fallbackFiles > 0 ? 'FALLBACK' : 'PASS';
      rows.push({
        project: spec.name,
        engine,
        status,
        passed,
        total: sourceFiles.length,
        ms,
        first_file: status === 'PASS' ? '' : firstFile,
        error_code: status === 'PASS' ? '' : errorCode,
        summary: status === 'PASS' ? `all native (${sourceFiles.length} files)` : summary,
      });
    } else if (engine === 'analyzer') {
      const t0 = process.hrtime.bigint();
      let passed = 0;
      let failed = 0;
      let firstFile = '';
      let errorCode = '';
      let summary = '';

      for (const rel of sourceFiles) {
        try {
          const src = getSource(rel);
          const lower = rel.toLowerCase();
          loaded.analyzeModule(src, {
            file: rel,
            tsx: lower.endsWith('.tsx'),
            jsx: lower.endsWith('.jsx') || lower.endsWith('.tsx'),
          });
          passed += 1;
        } catch (err) {
          failed += 1;
          if (!firstFile) {
            firstFile = rel;
            errorCode = 'ANALYZE_ERR';
            summary = err instanceof Error ? err.message : String(err);
          }
        }
      }

      const entry = detectEntryFile(projectDir, spec, sourceFiles);
      let total = sourceFiles.length;
      let graphNote = '';
      if (entry) {
        total += 1;
        try {
          loaded.buildDependencyGraph({ entry, cwd: projectDir });
          passed += 1;
          graphNote = ', graph=ok';
        } catch (err) {
          failed += 1;
          const msg = err instanceof Error ? err.message : String(err);
          graphNote = ', graph=fail';
          if (!firstFile) {
            firstFile = path.relative(projectDir, entry);
            errorCode = 'GRAPH_ERR';
            summary = msg;
          }
        }
      }

      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const status: MatrixStatus = failed > 0 ? 'FAIL' : 'PASS';
      rows.push({
        project: spec.name,
        engine,
        status,
        passed,
        total,
        ms,
        first_file: status === 'PASS' ? '' : firstFile,
        error_code: status === 'PASS' ? '' : errorCode,
        summary: status === 'PASS' ? `analyzed ${passed}/${total}${graphNote}` : summary,
      });
    } else if (engine === 'minifier') {
      const t0 = process.hrtime.bigint();
      let passed = 0;
      let failed = 0;
      let bytesBefore = 0;
      let bytesAfter = 0;
      let firstFile = '';
      let errorCode = '';
      let summary = '';

      for (const rel of sourceFiles) {
        try {
          let js = compiledCache.get(rel);
          if (js === undefined) {
            const src = getSource(rel);
            const compiled = loaded.compile(src, { file: rel, fallback: 'auto' });
            if (compiled.code === null) {
              failed += 1;
              if (!firstFile) {
                firstFile = rel;
                errorCode = 'PRECOMPILE_FAIL';
                summary = `compile returned null for ${rel}`;
              }
              continue;
            }
            js = compiled.code;
            compiledCache.set(rel, js);
          }
          const minRes = loaded.minify(js, {
            whitespace: true,
            syntax: true,
            identifiers: true,
            module: true,
          });
          bytesBefore += Buffer.byteLength(js, 'utf8');
          bytesAfter += Buffer.byteLength(minRes.code, 'utf8');
          const syntaxErr = validateJsSyntax(minRes.code, rel, loaded.ts);
          if (syntaxErr) {
            failed += 1;
            if (!firstFile) {
              firstFile = rel;
              errorCode = 'SYNTAX_ERR';
              summary = syntaxErr;
            }
          } else {
            passed += 1;
          }
        } catch (err) {
          failed += 1;
          if (!firstFile) {
            firstFile = rel;
            errorCode = 'MINIFY_ERR';
            summary = err instanceof Error ? err.message : String(err);
          }
        }
      }
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const status: MatrixStatus = failed > 0 ? 'FAIL' : 'PASS';
      const pct = bytesBefore > 0 ? ((1 - bytesAfter / bytesBefore) * 100).toFixed(1) : '0.0';
      rows.push({
        project: spec.name,
        engine,
        status,
        passed,
        total: sourceFiles.length,
        ms,
        first_file: status === 'PASS' ? '' : firstFile,
        error_code: status === 'PASS' ? '' : errorCode,
        summary:
          status === 'PASS'
            ? `${bytesBefore}B -> ${bytesAfter}B (-${pct}%)`
            : summary,
      });
    } else if (engine === 'bundler') {
      const t0 = process.hrtime.bigint();
      const entry = detectEntryFile(projectDir, spec, sourceFiles);
      if (!entry) {
        rows.push({
          project: spec.name,
          engine,
          status: 'SKIP',
          passed: 0,
          total: 0,
          ms: 0,
          first_file: '',
          error_code: 'NO_ENTRY',
          summary: 'no entry file detected',
        });
        continue;
      }
      const relEntry = path.relative(projectDir, entry);
      try {
        const res = loaded.bundle({
          entry,
          cwd: projectDir,
          treeshake: true,
          format: 'esm',
        });
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        const bundleBytes = Buffer.byteLength(res.code ?? '', 'utf8');
        rows.push({
          project: spec.name,
          engine,
          status: 'PASS',
          passed: 1,
          total: 1,
          ms,
          first_file: '',
          error_code: '',
          summary: `${bundleBytes}B (${res.liveModules}/${res.totalModules} modules)`,
        });
      } catch (err) {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        const msg = err instanceof Error ? err.message : String(err);
        rows.push({
          project: spec.name,
          engine,
          status: 'FAIL',
          passed: 0,
          total: 1,
          ms,
          first_file: relEntry,
          error_code: 'BUNDLE_ERR',
          summary: msg.slice(0, 180),
        });
      }
    } else if (engine === 'check') {
      const tsconfigPath = path.join(projectDir, spec.tsconfig);
      if (!fs.existsSync(binary)) {
        rows.push({
          project: spec.name,
          engine,
          status: 'SKIP',
          passed: 0,
          total: 1,
          ms: 0,
          first_file: spec.tsconfig,
          error_code: 'NO_BINARY',
          summary: `missing ${binary}`,
        });
        continue;
      }
      const res = await spawnAsync(binary, ['check', '--v2', '-p', tsconfigPath]);
      if (res.status === 0) {
        rows.push({
          project: spec.name,
          engine,
          status: 'PASS',
          passed: 1,
          total: 1,
          ms: res.ms,
          first_file: '',
          error_code: '',
          summary: 'ok',
        });
      } else {
        const info = extractCheckSummary(res.stderr || res.stdout);
        rows.push({
          project: spec.name,
          engine,
          status: 'FAIL',
          passed: 0,
          total: 1,
          ms: res.ms,
          first_file: spec.tsconfig,
          error_code: info.code,
          summary: info.summary || `exit=${res.status}`,
        });
      }
    } else if (engine === 'lint') {
      const tsconfigPath = path.join(projectDir, spec.tsconfig);
      if (!fs.existsSync(binary)) {
        rows.push({
          project: spec.name,
          engine,
          status: 'SKIP',
          passed: 0,
          total: 1,
          ms: 0,
          first_file: spec.tsconfig,
          error_code: 'NO_BINARY',
          summary: `missing ${binary}`,
        });
        continue;
      }
      const res = await spawnAsync(binary, ['lint', '-p', tsconfigPath]);
      if (res.status === 0) {
        rows.push({
          project: spec.name,
          engine,
          status: 'PASS',
          passed: 1,
          total: 1,
          ms: res.ms,
          first_file: '',
          error_code: '',
          summary: 'ok',
        });
      } else {
        const info = extractCheckSummary(res.stderr || res.stdout);
        rows.push({
          project: spec.name,
          engine,
          status: 'FAIL',
          passed: 0,
          total: 1,
          ms: res.ms,
          first_file: spec.tsconfig,
          error_code: info.code,
          summary: info.summary || `exit=${res.status}`,
        });
      }
    }
  }

  return rows;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/realworld-matrix.mts [project...] [options]',
        '',
        'Options:',
        `  --all                    Run all ${PROJECTS.length} pinned projects`,
        '  --projects <a,b,c>       Comma-separated project names',
        `  --engines <list>         Engines: ${ALL_ENGINES.join(',')}`,
        '  --fixtures-dir <dir>     Fixtures directory (default: $TMPDIR/pulsec-corpus-smoke-fixtures)',
        '  --binary <path>          Path to pulsec-check-c binary',
        '  --out <path>             TSV output path (default: docs.local/realworld-matrix.tsv)',
        '  --max-files <n>          Optional per-project source file cap',
        '  -h, --help               Show this help',
      ].join('\n'),
    );
    return;
  }

  const selected = selectProjects({
    all: opts.all,
    projects: opts.projects.length > 0 ? opts.projects : null,
  }) as ProjectSpec[];

  const artifactRoot = resolveArtifactRoot(localRootDir);
  const binary = opts.binary
    ? path.resolve(opts.binary)
    : path.join(artifactRoot, 'packages/check/build/pulsec-check-c');

  const neededEngines = new Set<EngineName>(opts.engines);
  const loaded = await loadEngines(artifactRoot, neededEngines);

  const allRows: MatrixRow[] = [];
  for (const spec of selected) {
    const projectDir = path.join(opts.fixturesDir, spec.name);
    if (!fs.existsSync(projectDir)) {
      for (const engine of opts.engines) {
        allRows.push({
          project: spec.name,
          engine,
          status: 'SKIP',
          passed: 0,
          total: 0,
          ms: 0,
          first_file: '',
          error_code: 'MISSING_FIXTURE',
          summary: `fixture not found at ${projectDir}`,
        });
      }
      continue;
    }
    const rows = await runProjectMatrix(spec, projectDir, opts.engines, loaded, binary, opts.maxFiles);
    for (const r of rows) {
      allRows.push(r);
      console.log(
        `[matrix] ${r.project} ${r.engine}: ${r.status} (${r.passed}/${r.total}, ${r.ms.toFixed(1)}ms)` +
          (r.status === 'PASS' ? '' : ` [${r.error_code}] ${r.summary}`),
      );
    }
  }

  const tsv = formatMatrixTsv(allRows);
  const outPath = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, tsv, 'utf8');

  const clusters = clusterFailures(allRows);
  console.log('');
  console.log(formatClusterSummary(clusters));
  console.log(`\n[matrix] Wrote ${allRows.length} rows to ${outPath}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[matrix] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
