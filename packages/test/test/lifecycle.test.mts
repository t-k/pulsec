import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const dist = join(import.meta.dirname, '../dist');
const cli = join(dist, 'bin/pulsec-test.mjs');
const shard = { NODE_OPTIONS: '--test-shard=1/1' };

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** `node --test` signals its test files, but exits without waiting for them. */
async function assertEnded(pid: number, byNode: boolean): Promise<void> {
  for (let i = 0; byNode && i < 100 && alive(pid); i++) await sleep(20);
  assert.equal(alive(pid), false);
}

/** Starts the runner next to a test file that never ends, and returns once that file runs. */
async function start(t: TestContext, args: string[], { env = {}, name = 'hang.test.mjs', setup = '', files = {} }: {
  env?: NodeJS.ProcessEnv; name?: string; setup?: string; files?: Record<string, string>;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-life-'));
  const pidFile = join(cwd, 'pid');
  writeFileSync(join(cwd, name), `import { test } from 'node:test'; import { renameSync, writeFileSync } from 'node:fs';
    ${setup}
    test('hangs', async () => {
      setInterval(() => {}, 1000);
      writeFileSync('pid.tmp', String(process.pid)); renameSync('pid.tmp', 'pid');
      await new Promise(() => {});
    });`);
  for (const [file, code] of Object.entries(files)) writeFileSync(join(cwd, file), code);
  const parent = spawn(process.execPath, args, { cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  parent.stdout.on('data', chunk => { output += chunk; });
  parent.stderr.on('data', chunk => { output += chunk; });
  // Not 'close': a process left behind would keep the pipes open.
  const exited = new Promise<[number | null, NodeJS.Signals | null]>(resolve => parent.once('exit', (code, signal) => resolve([code, signal])));
  let pid = 0;
  t.after(async () => {
    parent.kill('SIGKILL');
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await exited;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  while (!existsSync(pidFile)) {
    assert.equal(parent.exitCode, null, output);
    await sleep(20);
  }
  pid = Number(readFileSync(pidFile, 'utf8'));
  return { parent, pid, exited, output: () => output };
}

const options = { timeout: 60_000 };

// Windows ends a process without telling it about the signal.
describe('a signal to the runner ends the test files first', { ...options, concurrency: 3, skip: process.platform === 'win32' }, () => {
  const api = `const { runTests } = await import(${JSON.stringify(pathToFileURL(join(dist, 'index.mjs')).href)});`;
  const flags = ['--input-type=module', '-e'];
  for (const [title, args, extra] of [
    ['default', [cli], {}],
    ['--watch', [cli, '--watch'], {}],
    ['--bail', [cli, '--bail'], {}],
    ['--bail with test options', [cli, '--bail'], { env: shard }],
    ['glob characters', [cli, '--bail'], { name: '[id].test.mjs' }],
    ['glob characters and --watch', [cli, '--watch'], { name: '[id].test.mjs' }],
    ['runTests', [...flags, `${api} await runTests();`], {}],
  ] as [string, string[], Parameters<typeof start>[2]][]) {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      test(`${title}: ${signal}`, options, async t => {
        const { parent, pid, exited, output } = await start(t, args, extra);
        parent.kill(signal);
        assert.deepEqual(await exited, [null, signal], output());
        await assertEnded(pid, title === '--watch' || title === 'runTests' || extra?.env === shard);
      });
    }
  }

  test('a test file that ignores the signal is killed', options, async t => {
    const { parent, pid, exited } = await start(t, [cli], { setup: "process.on('SIGTERM', () => {});" });
    parent.kill('SIGTERM');
    assert.deepEqual(await exited, [null, 'SIGTERM']);
    assert.equal(alive(pid), false);
  });

  test('runTests leaves the process to its own signal listeners', options, async t => {
    const { parent, pid, exited, output } = await start(t, [...flags, `${api}
      process.on('SIGTERM', () => {});
      const code = await runTests();
      console.log('code ' + code, process.listenerCount('SIGTERM'), process.listenerCount('SIGINT'));`]);
    parent.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.match(output(), /code 1 1 0/);
    await assertEnded(pid, true);
  });
});

describe('--bail ends the other test files at the first failure', { ...options, concurrency: true }, () => {
  for (const [title, env] of [['default', {}], ['with test options', shard]] as const) {
    test(title, options, async t => {
      const { pid, exited, output } = await start(t, [cli, '--bail', '--concurrency', '2', '--reporter', 'tap'], {
        env,
        files: {
          'fails.test.mjs': `import { test } from 'node:test'; import { existsSync } from 'node:fs';
            test('fails', async () => {
              while (!existsSync('pid')) await new Promise(resolve => setTimeout(resolve, 20));
              throw Error('first failure');
            });`,
          'z.test.mjs': "import { test } from 'node:test'; import { writeFileSync } from 'node:fs'; test('late', () => writeFileSync('late', ''));",
        },
      });
      assert.deepEqual(await exited, [1, null], output());
      await assertEnded(pid, env === shard);
      assert.match(output(), /first failure/);
      assert.doesNotMatch(output(), /late/);
    });
  }
});
