#!/usr/bin/env node
/**
 * Hybrid deterministic + local-LLM repro reducer and Claude handoff pack generator.
 *
 * Uses line-based delta-debugging (ddmin) first to strip dead code with 0 LLM calls,
 * then iteratively asks an OpenAI-compatible `llama-server` endpoint to minimize
 * the remaining code while strictly verifying every candidate against the oracle.
 *
 * Usage:
 *   node scripts/reduce-repro.mts --file path/to/repro.ts --engine compile --match "ERR_CODE" \
 *     [--model /path/to/model.gguf] [--url http://127.0.0.1:8080/v1/chat/completions] \
 *     [--max-iters 8] [--target-lines 25] [--out docs.local/repro-handoff.md]
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALL_ENGINES,
  type EngineName,
  loadTypeScript,
  resolveArtifactRoot,
  type TsSyntaxModule,
  validateJsSyntax,
} from './realworld-matrix.mts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const localRootDir = path.resolve(scriptDir, '..');

export interface OracleResult {
  matched: boolean;
  output: string;
}

export type OracleFn = (code: string) => Promise<OracleResult> | OracleResult;

export interface ReduceCliOptions {
  file: string;
  engine: EngineName | null;
  cmd: string | null;
  match: string;
  model: string | null;
  url: string;
  maxIters: number;
  targetLines: number;
  out: string | null;
  validTs: boolean | null;
  help: boolean;
}

export interface DdminReduceOptions {
  isValid?: (code: string) => boolean;
}

export interface LocalLlmReduceOptions {
  url: string;
  model?: string;
  maxIters?: number;
  targetLines?: number;
  matchPattern: string;
  initialOutput?: string;
  timeoutMs?: number;
  isValid?: (code: string) => boolean;
}

export interface ReduceResult {
  code: string;
  matchedError: string;
  iterations: number;
  accepted: number;
  rejected: number;
  initialLines: number;
  finalLines: number;
  initialBytes: number;
  finalBytes: number;
}

export interface HandoffParams {
  file: string;
  engineLabel: string;
  oracleCommand: string;
  matchPattern: string;
  code: string;
  matchedError: string;
  initialLines: number;
  finalLines: number;
  initialBytes: number;
  finalBytes: number;
  iterations: number;
  accepted: number;
  rejected: number;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

export function parseArgs(argv: string[]): ReduceCliOptions {
  const opts: ReduceCliOptions = {
    file: '',
    engine: null,
    cmd: null,
    match: '',
    model: null,
    url: process.env.LOCAL_LLM_URL ?? 'http://127.0.0.1:8080/v1/chat/completions',
    maxIters: 8,
    targetLines: 25,
    out: null,
    validTs: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' && i + 1 < argv.length) {
      opts.file = argv[++i];
    } else if (arg === '--engine' && i + 1 < argv.length) {
      const val = argv[++i];
      if (!(ALL_ENGINES as readonly string[]).includes(val)) {
        throw new Error(`Unknown engine "${val}". Valid: ${ALL_ENGINES.join(', ')}`);
      }
      opts.engine = val as EngineName;
    } else if (arg === '--cmd' && i + 1 < argv.length) {
      opts.cmd = argv[++i];
    } else if (arg === '--match' && i + 1 < argv.length) {
      opts.match = argv[++i];
    } else if (arg === '--model' && i + 1 < argv.length) {
      opts.model = argv[++i];
    } else if (arg === '--url' && i + 1 < argv.length) {
      opts.url = argv[++i];
    } else if (arg === '--max-iters' && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid --max-iters value: ${argv[i]}`);
      }
      opts.maxIters = n;
    } else if (arg === '--target-lines' && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --target-lines value: ${argv[i]}`);
      }
      opts.targetLines = n;
    } else if (arg === '--out' && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (arg === '--valid-ts') {
      opts.validTs = true;
    } else if (arg === '--no-valid-ts') {
      opts.validTs = false;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

const VALID_TS_DEFAULT_ENGINES: ReadonlySet<EngineName> = new Set([
  'compile',
  'dts',
  'bundler',
  'minifier',
]);

export function resolveValidTs(
  opts: Pick<ReduceCliOptions, 'validTs' | 'engine' | 'cmd'>,
): boolean {
  if (opts.validTs !== null) return opts.validTs;
  if (opts.cmd) return false;
  return opts.engine !== null && VALID_TS_DEFAULT_ENGINES.has(opts.engine);
}

type TsSyntaxModuleWithKinds = TsSyntaxModule & {
  ScriptKind?: {
    JS: number;
    JSX?: number;
    TS?: number;
    TSX?: number;
  };
};

export function createTsSyntaxValidator(
  fileName: string,
  tsModule: TsSyntaxModule,
): (code: string) => boolean {
  const ts = tsModule as TsSyntaxModuleWithKinds;
  const lower = fileName.toLowerCase();
  const scriptKind = lower.endsWith('.tsx')
    ? ts.ScriptKind?.TSX
    : lower.endsWith('.jsx')
      ? ts.ScriptKind?.JSX
      : /\.[cm]?js$/.test(lower)
        ? ts.ScriptKind?.JS
        : ts.ScriptKind?.TS;
  const scriptTarget = ts.ScriptTarget.Latest ?? ts.ScriptTarget.ESNext;

  return (code: string): boolean => {
    const sf = ts.createSourceFile(fileName, code, scriptTarget, false, scriptKind);
    return (sf.parseDiagnostics?.length ?? 0) === 0;
  };
}

/**
 * Deterministic line-based delta debugging (ddmin).
 * Repeatedly removes contiguous line chunks while `oracle(candidate).matched` stays true.
 */
export async function ddminReduce(
  source: string,
  oracle: OracleFn,
  options?: DdminReduceOptions,
): Promise<{
  code: string;
  matchedError: string;
  tests: number;
}> {
  const isValid = options?.isValid;
  let lines = source.split(/\r?\n/);
  let bestOutput = '';
  let tests = 0;

  const initial = await oracle(source);
  tests += 1;
  if (!initial.matched) {
    throw new Error('Initial input does not match the oracle predicate');
  }
  bestOutput = initial.output;

  if (lines.length <= 1) {
    return { code: source, matchedError: bestOutput, tests };
  }

  let n = 2;
  while (lines.length > 1) {
    const chunkSize = Math.ceil(lines.length / n);
    let reduced = false;

    for (let i = 0; i < n; i++) {
      const start = i * chunkSize;
      if (start >= lines.length) break;
      const end = Math.min(start + chunkSize, lines.length);
      const complement = [...lines.slice(0, start), ...lines.slice(end)];
      if (complement.length === 0 || complement.length === lines.length) continue;

      const candidate = complement.join('\n');
      if (isValid && !isValid(candidate)) continue;
      const res = await oracle(candidate);
      tests += 1;
      if (res.matched) {
        lines = complement;
        bestOutput = res.output;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (n >= lines.length) break;
      n = Math.min(lines.length, n * 2);
    }
  }

  return {
    code: lines.join('\n'),
    matchedError: bestOutput,
    tests,
  };
}

export function extractCodeFromLlmResponse(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:[a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/);
  if (fenced) {
    return fenced[1].replace(/\r?\n$/, '');
  }
  return trimmed;
}

export async function reduceWithLocalLlm(
  source: string,
  oracle: OracleFn,
  options: LocalLlmReduceOptions,
): Promise<ReduceResult> {
  const maxIters = options.maxIters ?? 8;
  const targetLines = options.targetLines ?? 25;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const initialLines = countLines(source);
  const initialBytes = Buffer.byteLength(source, 'utf8');

  let current = source;
  let matchedError = options.initialOutput ?? '';
  let iterations = 0;
  let accepted = 0;
  let rejected = 0;

  while (iterations < maxIters && countLines(current) > targetLines) {
    iterations += 1;
    const prompt = [
      'Minimize the following TypeScript/JavaScript reproducer as aggressively as possible while preserving the exact bug.',
      `Target error regex: ${options.matchPattern}`,
      matchedError ? `Current error output:\n${matchedError.slice(0, 600)}` : '',
      'Rules:',
      '- Return ONLY the minimized source code inside a single fenced code block.',
      '- Do not add explanations, comments, or imports that were not needed.',
      '- Keep the code strictly smaller than the input.',
      '',
      '```ts',
      current,
      '```',
    ]
      .filter(Boolean)
      .join('\n');

    let content = '';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(options.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            ...(options.model ? { model: options.model } : {}),
            temperature: 0,
            messages: [
              {
                role: 'system',
                content: 'You are a compiler bug reducer. Respond only with a fenced code block containing strictly smaller code that reproduces the exact error.',
              },
              { role: 'user', content: prompt },
            ],
          }),
        });
        if (!res.ok) {
          rejected += 1;
          continue;
        }
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        content = json.choices?.[0]?.message?.content ?? '';
      } finally {
        clearTimeout(timer);
      }
    } catch {
      rejected += 1;
      continue;
    }

    const candidate = extractCodeFromLlmResponse(content);
    if (!candidate || candidate.length >= current.length) {
      rejected += 1;
      continue;
    }

    if (options.isValid && !options.isValid(candidate)) {
      rejected += 1;
      continue;
    }

    const check = await oracle(candidate);
    if (check.matched) {
      current = candidate;
      matchedError = check.output;
      accepted += 1;
    } else {
      rejected += 1;
    }
  }

  return {
    code: current,
    matchedError,
    iterations,
    accepted,
    rejected,
    initialLines,
    finalLines: countLines(current),
    initialBytes,
    finalBytes: Buffer.byteLength(current, 'utf8'),
  };
}

export function buildHandoffMarkdown(params: HandoffParams): string {
  const escapedCode = JSON.stringify(params.code);
  const escapedMatch = JSON.stringify(params.matchPattern);
  const ext = path.extname(params.file) || '.ts';
  const lineRatio = `${params.initialLines} -> ${params.finalLines} lines`;
  const byteRatio = `${params.initialBytes} -> ${params.finalBytes} bytes`;

  return [
    `# Repro Handoff Pack: ${path.basename(params.file)}`,
    '',
    `- **Engine**: \`${params.engineLabel}\``,
    `- **Match regex**: \`${params.matchPattern}\``,
    `- **Size**: ${lineRatio} (${byteRatio})`,
    `- **LLM iterations**: ${params.iterations} (accepted: ${params.accepted}, rejected: ${params.rejected})`,
    '',
    '## Oracle Command',
    '',
    '```sh',
    params.oracleCommand,
    '```',
    '',
    '## Minimal Repro',
    '',
    '```ts',
    params.code,
    '```',
    '',
    '## Matched Error',
    '',
    '```text',
    params.matchedError.trim(),
    '```',
    '',
    '## `node --test` Regression Skeleton',
    '',
    '```ts',
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    '',
    `test('repro: ${path.basename(params.file)} (${params.engineLabel})', () => {`,
    `  const source = ${escapedCode};`,
    `  const file = ${JSON.stringify(`repro${ext}`)};`,
    `  const expected = new RegExp(${escapedMatch});`,
    '  // TODO: invoke the target engine with (source, { file }) and assert expected bug is fixed.',
    '  assert.ok(source.length > 0 && file.length > 0 && expected instanceof RegExp);',
    '});',
    '```',
    '',
  ].join('\n');
}

function getEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to obtain ephemeral port'));
        return;
      }
      const port = addr.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function deriveHealthUrl(completionsUrl: string): string {
  const parsed = new URL(completionsUrl);
  parsed.pathname = '/health';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

async function isHealthOk(healthUrl: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const LLAMA_STDERR_LIMIT_BYTES = 4096;
const SHELL_TIMEOUT_MS = 30_000;
const SHELL_MAX_OUTPUT_BYTES = 1024 * 1024;

export async function startLlamaServer(
  modelPath: string,
  options: { binary?: string; readyTimeoutMs?: number } = {},
): Promise<{
  proc: ChildProcess;
  url: string;
  healthUrl: string;
}> {
  const binary = options.binary ?? 'llama-server';
  const readyTimeoutMs = options.readyTimeoutMs ?? 90_000;
  const port = await getEphemeralPort();
  const args = [
    '-m',
    modelPath,
    '--port',
    String(port),
    '--ctx-size',
    '32768',
    '-ngl',
    '99',
    '-fa',
    'on',
    '--jinja',
  ];
  const proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const healthUrl = `http://127.0.0.1:${port}/health`;
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;

  let stderrTail = Buffer.alloc(0);
  if (proc.stderr) {
    proc.stderr.on('data', (chunk: Buffer) => {
      const merged = Buffer.concat([stderrTail, chunk]);
      stderrTail =
        merged.length > LLAMA_STDERR_LIMIT_BYTES
          ? merged.subarray(merged.length - LLAMA_STDERR_LIMIT_BYTES)
          : merged;
    });
  }

  let spawnError: Error | null = null;
  let exited = false;
  proc.once('error', (err) => {
    spawnError = err;
  });
  proc.once('exit', () => {
    exited = true;
  });

  const getStderrSummary = (): string => {
    const text = stderrTail.toString('utf8').trim();
    return text ? `\nstderr (tail):\n${text}` : '';
  };

  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      await stopLlamaServer(proc);
      throw new Error(`Failed to spawn ${binary}: ${spawnError.message}`);
    }
    if (exited) {
      throw new Error(
        `${binary} exited prematurely while loading ${modelPath}${getStderrSummary()}`,
      );
    }
    if (await isHealthOk(healthUrl)) {
      return { proc, url, healthUrl };
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  await stopLlamaServer(proc);
  throw new Error(
    `Timed out waiting for ${binary} /health on port ${port}${getStderrSummary()}`,
  );
}

export async function stopLlamaServer(
  proc: ChildProcess | null,
  options: { termTimeoutMs?: number; killTimeoutMs?: number } = {},
): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const termTimeoutMs = options.termTimeoutMs ?? 5_000;
  const killTimeoutMs = options.killTimeoutMs ?? 2_000;

  await new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let termTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };

    proc.once('exit', finish);
    proc.once('close', finish);

    termTimer = setTimeout(() => {
      if (settled) return;
      try {
        proc.kill('SIGKILL');
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(finish, killTimeoutMs);
    }, termTimeoutMs);

    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

function runShellCommand(
  cmd: string,
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<{ status: number; output: string }> {
  const timeoutMs = options.timeoutMs ?? SHELL_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? SHELL_MAX_OUTPUT_BYTES;

  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;

    const pushChunk = (c: Buffer) => {
      if (totalBytes >= maxOutputBytes) return;
      const remaining = maxOutputBytes - totalBytes;
      const slice = c.length > remaining ? c.subarray(0, remaining) : c;
      chunks.push(slice);
      totalBytes += slice.length;
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1_000).unref();
    }, timeoutMs);

    child.stdout.on('data', pushChunk);
    child.stderr.on('data', pushChunk);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: -1, output: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: timedOut ? -1 : (code ?? -1),
        output: timedOut ? `${out}\n[oracle timed out after ${timeoutMs}ms]` : out,
      });
    });
  });
}

async function createOracle(opts: ReduceCliOptions): Promise<{
  oracle: OracleFn;
  engineLabel: string;
  oracleCommand: string;
  cleanup: () => void;
}> {
  const regex = new RegExp(opts.match);
  const absFile = path.resolve(opts.file);
  const ext = path.extname(absFile) || '.ts';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-reduce-'));
  const tmpFile = path.join(tmpDir, `repro${ext}`);

  const cleanup = () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  try {
    if (opts.cmd) {
      const cmdTemplate = opts.cmd;
      return {
        engineLabel: 'custom-cmd',
        oracleCommand: cmdTemplate,
        cleanup,
        oracle: async (code: string) => {
          fs.writeFileSync(tmpFile, code, 'utf8');
          const fullCmd = cmdTemplate.replaceAll('{file}', JSON.stringify(tmpFile));
          const res = await runShellCommand(fullCmd);
          return { matched: regex.test(res.output), output: res.output };
        },
      };
    }

    if (!opts.engine) {
      throw new Error('Either --engine or --cmd is required');
    }

    const artifactRoot = resolveArtifactRoot(localRootDir);
    const engine = opts.engine;

    if (engine === 'compile') {
      const mod = (await import(pathToFileURL(path.join(artifactRoot, 'dist/compiler.mjs')).href)) as {
        compile: (s: string, o?: Record<string, unknown>) => {
          backend: string;
          code: string | null;
          diagnostics: Array<{ code?: string | number; message?: string }>;
          details?: { fallback?: boolean };
        };
      };
      return {
        engineLabel: engine,
        oracleCommand: `node scripts/reduce-repro.mts --file ${opts.file} --engine compile --match ${JSON.stringify(opts.match)}`,
        cleanup,
        oracle: (code: string) => {
          try {
            const res = mod.compile(code, { file: opts.file, details: true, fallback: 'auto' });
            const output = [
              `backend=${res.backend}`,
              `fallback=${String(res.details?.fallback ?? false)}`,
              ...(res.diagnostics ?? []).map((d) => `${d.code ?? ''}: ${d.message ?? ''}`),
            ].join('\n');
            return { matched: regex.test(output), output };
          } catch (err) {
            const output = err instanceof Error ? err.message : String(err);
            return { matched: regex.test(output), output };
          }
        },
      };
    }

    if (engine === 'dts') {
      const mod = (await import(pathToFileURL(path.join(artifactRoot, 'packages/dts/dist/index.mjs')).href)) as {
        emitDeclaration: (s: string, o?: Record<string, unknown>) => {
          backend: string;
          code: string | null;
          diagnostics: Array<{ code?: string | number; message?: string }>;
        };
      };
      return {
        engineLabel: engine,
        oracleCommand: `node scripts/reduce-repro.mts --file ${opts.file} --engine dts --match ${JSON.stringify(opts.match)}`,
        cleanup,
        oracle: (code: string) => {
          try {
            const res = mod.emitDeclaration(code, { file: opts.file });
            const output = [
              `backend=${res.backend}`,
              `fallback=${String(res.backend !== 'native')}`,
              ...(res.diagnostics ?? []).map((d) => `${d.code ?? ''}: ${d.message ?? ''}`),
            ].join('\n');
            return { matched: regex.test(output), output };
          } catch (err) {
            const output = err instanceof Error ? err.message : String(err);
            return { matched: regex.test(output), output };
          }
        },
      };
    }

    if (engine === 'analyzer') {
      const mod = (await import(
        pathToFileURL(path.join(artifactRoot, 'packages/analyzer/dist/index.mjs')).href
      )) as {
        analyzeModule: (s: string, o?: Record<string, unknown>) => unknown;
      };
      return {
        engineLabel: engine,
        oracleCommand: `node scripts/reduce-repro.mts --file ${opts.file} --engine analyzer --match ${JSON.stringify(opts.match)}`,
        cleanup,
        oracle: (code: string) => {
          try {
            const lower = opts.file.toLowerCase();
            mod.analyzeModule(code, {
              file: opts.file,
              tsx: lower.endsWith('.tsx'),
              jsx: lower.endsWith('.jsx') || lower.endsWith('.tsx'),
            });
            return { matched: false, output: 'ok' };
          } catch (err) {
            const output = err instanceof Error ? err.message : String(err);
            return { matched: regex.test(output), output };
          }
        },
      };
    }

    if (engine === 'minifier') {
      const compilerMod = (await import(pathToFileURL(path.join(artifactRoot, 'dist/compiler.mjs')).href)) as {
        compile: (s: string, o?: Record<string, unknown>) => { code: string | null };
      };
      const minMod = (await import(
        pathToFileURL(path.join(artifactRoot, 'packages/minifier/dist/index.mjs')).href
      )) as {
        minify: (s: string, o?: Record<string, unknown>) => { code: string };
      };
      const tsModule = await loadTypeScript();
      return {
        engineLabel: engine,
        oracleCommand: `node scripts/reduce-repro.mts --file ${opts.file} --engine minifier --match ${JSON.stringify(opts.match)}`,
        cleanup,
        oracle: (code: string) => {
          try {
            const compiled = compilerMod.compile(code, { file: opts.file, fallback: 'auto' });
            if (compiled.code === null) {
              const output = 'PRECOMPILE_FAIL: compile returned null';
              return { matched: regex.test(output), output };
            }
            const min = minMod.minify(compiled.code, {
              whitespace: true,
              syntax: true,
              identifiers: true,
              module: true,
            });
            const syntaxErr = validateJsSyntax(min.code, opts.file, tsModule);
            if (syntaxErr) {
              const output = `SYNTAX_ERR: ${syntaxErr}\n${min.code}`;
              return { matched: regex.test(output), output };
            }
            return { matched: regex.test(min.code), output: min.code };
          } catch (err) {
            const output = err instanceof Error ? err.message : String(err);
            return { matched: regex.test(output), output };
          }
        },
      };
    }

    if (engine === 'bundler') {
      const mod = (await import(
        pathToFileURL(path.join(artifactRoot, 'packages/bundler/dist/index.mjs')).href
      )) as {
        bundle: (o: Record<string, unknown>) => { code: string };
      };
      const origDir = path.dirname(absFile);
      return {
        engineLabel: engine,
        oracleCommand: `node scripts/reduce-repro.mts --file ${opts.file} --engine bundler --match ${JSON.stringify(opts.match)}`,
        cleanup,
        oracle: (code: string) => {
          try {
            const res = mod.bundle({
              entry: absFile,
              cwd: origDir,
              files: { [absFile]: code },
              treeshake: true,
              format: 'esm',
            });
            return { matched: regex.test(res.code), output: res.code };
          } catch (err) {
            const output = err instanceof Error ? err.message : String(err);
            return { matched: regex.test(output), output };
          }
        },
      };
    }

    // check | lint via pulsec-check-c
    const binary = path.join(artifactRoot, 'packages/check/build/pulsec-check-c');
    const subcmd = engine === 'lint' ? 'lint' : 'check';
    const tsconfigObj = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      files: [path.basename(tmpFile)],
    };
    const tsconfigJson = JSON.stringify(tsconfigObj);
    const tsconfigPath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(tsconfigPath, tsconfigJson, 'utf8');
    const flagPart = subcmd === 'check' ? 'check --v2' : 'lint';
    const selfContainedCmd = [
      'tmp=$(mktemp -d)',
      `cat <<'EOF' > "$tmp/${path.basename(tmpFile)}"`,
      '# <paste Minimal Repro code above>',
      'EOF',
      `printf '%s\\n' ${JSON.stringify(tsconfigJson)} > "$tmp/tsconfig.json"`,
      `${JSON.stringify(binary)} ${flagPart} -p "$tmp/tsconfig.json"`,
      'rm -rf "$tmp"',
    ].join('\n');
    return {
      engineLabel: engine,
      oracleCommand: selfContainedCmd,
      cleanup,
      oracle: async (code: string) => {
        fs.writeFileSync(tmpFile, code, 'utf8');
        const args = `${flagPart} -p ${JSON.stringify(tsconfigPath)}`;
        const res = await runShellCommand(`${JSON.stringify(binary)} ${args}`);
        return { matched: regex.test(res.output), output: res.output };
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/reduce-repro.mts --file <path> --match <regex> [options]',
        '',
        'Options:',
        '  --file <path>            Source file to reduce',
        `  --engine <name>          Engine: ${ALL_ENGINES.join('|')}`,
        '  --cmd "<shell cmd>"      Custom oracle command (use {file} placeholder)',
        '  --match <regex>          Regex that defines bug reproduction',
        '  --model <path.gguf>      Optional GGUF path to auto-spawn llama-server',
        '  --url <url>              OpenAI-compatible /v1/chat/completions URL',
        '  --max-iters <N>          Max local-LLM iterations (default: 8)',
        '  --target-lines <N>       Stop when <= N lines (default: 25)',
        '  --valid-ts               Require reduced candidates to parse cleanly as TS/JS (default on for compile/dts/bundler/minifier)',
        '  --no-valid-ts            Disable TypeScript syntax validity guard',
        '  --out <path>             Write markdown handoff pack',
        '  -h, --help               Show this help',
      ].join('\n'),
    );
    return;
  }

  if (!opts.file) throw new Error('--file is required');
  if (!opts.match) throw new Error('--match is required');

  const source = fs.readFileSync(path.resolve(opts.file), 'utf8');
  const initialLines = countLines(source);
  const initialBytes = Buffer.byteLength(source, 'utf8');
  const { oracle, engineLabel, oracleCommand, cleanup } = await createOracle(opts);

  let isValid: ((code: string) => boolean) | undefined;
  if (resolveValidTs(opts)) {
    const tsModule = await loadTypeScript();
    if (tsModule && typeof tsModule.createSourceFile === 'function') {
      isValid = createTsSyntaxValidator(opts.file, tsModule);
    } else {
      console.warn('[reduce] Warning: --valid-ts requested, but TypeScript could not be loaded; skipping syntax guard.');
    }
  }

  let spawnedProc: ChildProcess | null = null;
  try {
    // Stage 1: Deterministic ddmin
    const ddmin = await ddminReduce(source, oracle, { isValid });
    console.log(
      `[reduce] ddmin: ${initialLines} -> ${countLines(ddmin.code)} lines (${ddmin.tests} oracle checks)`,
    );

    // Stage 2: Local LLM (optional if already at targetLines or maxIters=0)
    let targetUrl = opts.url;
    if (countLines(ddmin.code) > opts.targetLines && opts.maxIters > 0) {
      const reachable = await isHealthOk(deriveHealthUrl(targetUrl));
      if (!reachable && opts.model) {
        console.log(`[reduce] Starting llama-server for ${opts.model}...`);
        const server = await startLlamaServer(opts.model);
        spawnedProc = server.proc;
        targetUrl = server.url;
      }
    }

    const result = await reduceWithLocalLlm(ddmin.code, oracle, {
      url: targetUrl,
      model: opts.model ?? undefined,
      maxIters: opts.maxIters,
      targetLines: opts.targetLines,
      matchPattern: opts.match,
      initialOutput: ddmin.matchedError,
      isValid,
    });

    const markdown = buildHandoffMarkdown({
      file: opts.file,
      engineLabel,
      oracleCommand,
      matchPattern: opts.match,
      code: result.code,
      matchedError: result.matchedError,
      initialLines,
      finalLines: result.finalLines,
      initialBytes,
      finalBytes: result.finalBytes,
      iterations: result.iterations,
      accepted: result.accepted,
      rejected: result.rejected,
    });

    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, markdown, 'utf8');
      console.log(`[reduce] Wrote handoff pack to ${outPath}`);
    } else {
      console.log(markdown);
    }
  } finally {
    await stopLlamaServer(spawnedProc);
    cleanup();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[reduce] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
