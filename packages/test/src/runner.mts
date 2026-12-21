import { fileURLToPath } from 'node:url';
import { existsSync, globSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';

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

export async function runTests(options: import('../index.js').RunOptions = {}): Promise<number> {
  const { cwd = process.cwd(), patterns = [], filter, reporter = 'spec', concurrency, watch, bail, strip } = options;
  if (!['spec', 'tap', 'dot', 'junit'].includes(reporter)) throw Error('Invalid --reporter');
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
  const args = ['--import', register];
  if (!strip) args.push('--enable-source-maps');
  if (files.some(file => /[\[\]*?(){}]/.test(file))) {
    // The CLI expands glob patterns even after discovery.
    args.push(fileURLToPath(new URL('./run-files.mjs', import.meta.url)), JSON.stringify({ filter, watch, concurrency: concurrency ?? (bail ? 1 : undefined), bail, reporter }));
  } else {
    args.push('--test');
    if (filter !== undefined) args.push('--test-name-pattern=' + filter);
    if (watch) args.push('--watch');
    if (concurrency || bail) args.push('--test-concurrency=' + (concurrency ?? 1));
    args.push('--test-reporter=' + (bail ? new URL('./bail.mjs', import.meta.url).href : reporter));
  }
  const child = spawn(process.execPath, [...args, ...files], {
    cwd, stdio: 'inherit',
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, PULSEC_NODE_MODE: strip ? 'strip' : 'transform', PULSEC_NODE_SOURCEMAP: strip ? undefined : '1', PULSEC_TEST_REPORTER: reporter },
  });
  return new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
}
