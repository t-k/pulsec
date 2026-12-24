import { fileURLToPath } from 'node:url';
import { existsSync, globSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { RunOptions } from '../index.js';
import { createStopper, graceMs, onTermination } from './stop.mjs';

const excluded = new Set(['node_modules', 'dist', '.git', '.worktree']);
const defaultGlob = '**/*.{test,spec}.{ts,tsx,mts,cts,js,mjs,cjs}';

function discover(cwd: string, patterns: string[]): string[] {
  const files = new Set<string>();
  for (let pattern of patterns.length ? patterns : [defaultGlob]) {
    let root = cwd;
    const path = resolve(cwd, pattern);
    if (existsSync(path)) {
      if (statSync(path).isFile()) {
        files.add(path);
        continue;
      }
      root = path;
      pattern = defaultGlob;
    }
    for (const file of globSync(pattern, { cwd: root, exclude: p => excluded.has(p.split(/[\\/]/).pop() ?? '') })) {
      const absolute = resolve(root, file);
      if (relative(root, absolute).split(/[\\/]/).some(part => excluded.has(part))) continue;
      if (statSync(absolute).isFile()) files.add(absolute);
    }
  }
  return [...files].sort();
}

const reporterNames = ['spec', 'tap', 'dot', 'junit'];

interface Plan extends RunOptions {
  cwd: string;
  reporter: NonNullable<RunOptions['reporter']>;
  files: string[];
  /** Node options that every test file needs. */
  execArgv: string[];
  env: NodeJS.ProcessEnv;
}

function createPlan(options: RunOptions): Plan {
  const { cwd = process.cwd(), patterns = [], reporter = 'spec', concurrency, watch, bail, strip } = options;
  if (!reporterNames.includes(reporter)) throw Error('Invalid --reporter');
  if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw Error('--concurrency requires a positive integer');
  }
  if (watch && bail) throw Error('--bail cannot be combined with --watch');
  const files = discover(cwd, patterns);
  if (!files.length) throw Error('No test files found');
  const local = new URL('../../node/dist/register.mjs', import.meta.url);
  let register: string;
  try {
    register = import.meta.resolve('@pulsec/node/register');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND' || !existsSync(local)) throw error;
    register = local.href;
  }
  const execArgv = ['--import', register];
  if (!strip) execArgv.push('--enable-source-maps');
  return {
    ...options, cwd, reporter, files, execArgv,
    env: { NODE_TEST_CONTEXT: undefined, PULSEC_NODE_MODE: strip ? 'strip' : 'transform', PULSEC_NODE_SOURCEMAP: strip ? undefined : '1', PULSEC_TEST_REPORTER: reporter },
  };
}

const testOptions = /--(experimental-)?test/;

async function runInChild({ cwd, files, filter, reporter, concurrency, watch, bail, execArgv, env }: Plan): Promise<number> {
  const args = [...execArgv];
  // The CLI expands glob patterns even after discovery, and it cannot be aborted at the first failure.
  // It alone honors options such as --test-shard and --test-only from the environment, though.
  if (files.some(file => /[\[\]*?(){}]/.test(file)) || (bail && !testOptions.test(process.env.NODE_OPTIONS ?? ''))) {
    args.push(fileURLToPath(new URL('./run-files.mjs', import.meta.url)), JSON.stringify({ filter, watch, concurrency: concurrency ?? (bail ? 1 : undefined), bail, reporter }));
  } else {
    args.push('--test');
    if (filter !== undefined) args.push('--test-name-pattern=' + filter);
    if (watch) args.push('--watch');
    if (concurrency || bail) args.push('--test-concurrency=' + (concurrency ?? 1));
    args.push('--test-reporter=' + (bail ? new URL('./bail.mjs', import.meta.url).href : reporter));
  }
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [...args, ...files], { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
  const release = onTermination(signal => {
    child.kill(signal);
    // The child gives its test files the same grace first.
    setTimeout(() => child.kill('SIGKILL'), 2 * graceMs).unref();
  });
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
  } finally {
    release();
  }
}

export async function runTests(options: RunOptions = {}): Promise<number> {
  return runInChild(createPlan(options));
}

/** Node options of this process that `node --test` would interpret, or that must not reach the test files. */
const hasRunnerOptions = (): boolean =>
  process.execArgv.length > 0 || testOptions.test(process.env.NODE_OPTIONS ?? '') || /--inspect/.test(process.env.NODE_OPTIONS ?? '');

/**
 * `runTests` for a process that does nothing else: it changes the environment and sets the exit code.
 * The test runner works in this process, which saves the start of another one.
 */
export async function runCli(options: RunOptions): Promise<void> {
  const plan = createPlan(options);
  if (plan.watch || plan.bail || hasRunnerOptions()) {
    process.exitCode = await runInChild(plan);
    return;
  }
  for (const [name, value] of Object.entries(plan.env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const { run } = await import('node:test');
  const reporters = await import('node:test/reporters');
  const { files, execArgv, filter, reporter } = plan;
  const { signal } = createStopper();
  // Like `node --test`, run as many files at once as there are processors.
  const stream = run({ files, execArgv, testNamePatterns: filter, concurrency: plan.concurrency ?? true, signal });
  stream.on('test:summary', ({ success }) => {
    if (!success) process.exitCode = 1;
  });
  stream.compose(reporter === 'spec' ? new reporters.spec() : reporters[reporter]).pipe(process.stdout);
}
