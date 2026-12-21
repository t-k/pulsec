import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import {
  buildHandoffMarkdown,
  countLines,
  createTsSyntaxValidator,
  ddminReduce,
  extractCodeFromLlmResponse,
  parseArgs,
  reduceWithLocalLlm,
  resolveValidTs,
  startLlamaServer,
  stopLlamaServer,
} from '../scripts/reduce-repro.mts';
import { loadTypeScript } from '../scripts/realworld-matrix.mts';

test('ddminReduce shrinks a 40-line file down to <= 5 lines deterministically', async () => {
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) {
    if (i === 17) {
      lines.push('export const BUG_TRIGGER: number = badValue;');
    } else if (i === 28) {
      lines.push('export const NEED_ME = BUG_TRIGGER;');
    } else {
      lines.push(`const deadVar${i} = ${i};`);
    }
  }
  const source = lines.join('\n');
  assert.equal(countLines(source), 40);

  const result = await ddminReduce(source, (code) => {
    const matched = code.includes('BUG_TRIGGER') && code.includes('NEED_ME');
    return { matched, output: matched ? 'ERR_BUG: triggered' : 'ok' };
  });

  assert.ok(
    countLines(result.code) <= 5,
    `Expected <= 5 lines, got ${countLines(result.code)}:\n${result.code}`,
  );
  assert.ok(result.code.includes('BUG_TRIGGER'));
  assert.ok(result.code.includes('NEED_ME'));
  assert.equal(result.matchedError, 'ERR_BUG: triggered');
});

test('ddminReduce throws if initial input does not match oracle', async () => {
  await assert.rejects(
    () => ddminReduce('const a = 1;\n', () => ({ matched: false, output: 'ok' })),
    /does not match/,
  );
});

test('extractCodeFromLlmResponse unwraps fenced markdown blocks', () => {
  assert.equal(
    extractCodeFromLlmResponse('```ts\nconst x = 1;\n```'),
    'const x = 1;',
  );
  assert.equal(extractCodeFromLlmResponse('const y = 2;'), 'const y = 2;');
  assert.equal(extractCodeFromLlmResponse('   '), null);
});

test('reduceWithLocalLlm accepts valid smaller candidates and rejects broken or larger ones', async () => {
  const initial = [
    'const pad1 = 1;',
    'const pad2 = 2;',
    'const pad3 = 3;',
    'const pad4 = 4;',
    'export const trigger = BOOM;',
  ].join('\n');

  const replies = [
    // 1. Breaks reproduction (missing BOOM) -> must reject
    '```ts\nconst a = 1;\n```',
    // 2. Grows the file -> must reject
    '```ts\n' + initial + '\nconst extra = 999;\nconst extra2 = 1000;\n```',
    // 3. Strictly smaller AND preserves BOOM -> must accept
    '```ts\nexport const trigger = BOOM;\n```',
  ];
  let callIndex = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      req.resume();
      req.on('end', () => {
        const content = replies[callIndex++] ?? '```ts\nexport const trigger = BOOM;\n```';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content } }],
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const url = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

    const result = await reduceWithLocalLlm(
      initial,
      (code) => ({
        matched: code.includes('BOOM'),
        output: code.includes('BOOM') ? 'ERR_BOOM: failed' : 'ok',
      }),
      {
        url,
        maxIters: 5,
        targetLines: 1,
        matchPattern: 'ERR_BOOM',
        initialOutput: 'ERR_BOOM: failed',
      },
    );

    assert.equal(result.code, 'export const trigger = BOOM;');
    assert.equal(result.iterations, 3);
    assert.equal(result.accepted, 1);
    assert.equal(result.rejected, 2);
    assert.equal(result.initialLines, 5);
    assert.equal(result.finalLines, 1);
    assert.ok(result.finalBytes < result.initialBytes);

    const md = buildHandoffMarkdown({
      file: 'src/bad.ts',
      engineLabel: 'compile',
      oracleCommand: 'node scripts/reduce-repro.mts --file src/bad.ts --engine compile --match ERR_BOOM',
      matchPattern: 'ERR_BOOM',
      code: result.code,
      matchedError: result.matchedError,
      initialLines: result.initialLines,
      finalLines: result.finalLines,
      initialBytes: result.initialBytes,
      finalBytes: result.finalBytes,
      iterations: result.iterations,
      accepted: result.accepted,
      rejected: result.rejected,
    });

    assert.match(md, /# Repro Handoff Pack: bad\.ts/);
    assert.match(md, /export const trigger = BOOM;/);
    assert.match(md, /ERR_BOOM: failed/);
    assert.match(md, /node --test/);
    assert.match(md, /5 -> 1 lines/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test('startLlamaServer rejects cleanly on nonexistent binary (ENOENT)', async () => {
  await assert.rejects(
    () =>
      startLlamaServer('/nonexistent/model.gguf', {
        binary: 'definitely-nonexistent-llama-server-bin-xyz',
        readyTimeoutMs: 5_000,
      }),
    /Failed to spawn/,
  );
});

test('stopLlamaServer escalates to SIGKILL and waits for actual exit when child ignores SIGTERM', async () => {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.once('error', reject);
  });

  await stopLlamaServer(child, { termTimeoutMs: 100, killTimeoutMs: 2_000 });
  assert.ok(
    child.exitCode !== null || child.signalCode === 'SIGKILL',
    `Expected child to have exited via SIGKILL, got exitCode=${child.exitCode} signalCode=${child.signalCode}`,
  );
});

test('resolveValidTs defaults on for compile/dts/bundler/minifier and off for cmd', () => {
  for (const engine of ['compile', 'dts', 'bundler', 'minifier'] as const) {
    const opts = parseArgs(['--file', 'a.ts', '--engine', engine, '--match', 'fallback=true']);
    assert.equal(resolveValidTs(opts), true, `expected validTs=true for ${engine}`);
    const disabled = parseArgs([
      '--file',
      'a.ts',
      '--engine',
      engine,
      '--match',
      'fallback=true',
      '--no-valid-ts',
    ]);
    assert.equal(resolveValidTs(disabled), false, `expected --no-valid-ts to disable for ${engine}`);
  }

  const cmdDefault = parseArgs(['--file', 'a.ts', '--cmd', 'echo ok', '--match', 'ok']);
  assert.equal(resolveValidTs(cmdDefault), false);

  const cmdEnabled = parseArgs(['--file', 'a.ts', '--cmd', 'echo ok', '--match', 'ok', '--valid-ts']);
  assert.equal(resolveValidTs(cmdEnabled), true);
});

test('ddminReduce with validTs guard rejects broken syntax "}" and preserves valid minimal TS', async () => {
  const tsModule = await loadTypeScript();
  assert.ok(tsModule, 'typescript package must be available for validTs test');
  const isValid = createTsSyntaxValidator('repro.ts', tsModule);

  assert.equal(isValid('}'), false);
  assert.equal(isValid("import { type Foo } from './x.js';"), true);

  const source = [
    "import { type Foo } from './x.js';",
    'const dead1 = 1;',
    'const dead2 = 2;',
    'export function wrapper(v: Foo) {',
    '  return v;',
    '}',
  ].join('\n');

  const oracleCalls: string[] = [];
  // Raw oracle matches either the stray "}" (simulating a TS fallback on syntax error)
  // or the actual valid inline-type import trigger.
  const result = await ddminReduce(
    source,
    (code) => {
      oracleCalls.push(code);
      const matched = code.includes('type Foo') || code.trim() === '}';
      return { matched, output: matched ? 'backend=typescript\nfallback=true' : 'backend=native\nfallback=false' };
    },
    { isValid },
  );

  assert.equal(result.code, "import { type Foo } from './x.js';");
  assert.equal(isValid(result.code), true);
  assert.ok(
    oracleCalls.every((c) => isValid(c)),
    'oracle must not be called with invalid TS syntax when isValid guard is active',
  );
});

test('reduceWithLocalLlm with validTs guard rejects broken syntax "}" and accepts valid minimal TS', async () => {
  const tsModule = await loadTypeScript();
  assert.ok(tsModule, 'typescript package must be available for validTs test');
  const isValid = createTsSyntaxValidator('repro.ts', tsModule);

  const initial = [
    "import { type Foo } from './x.js';",
    'const pad1 = 1;',
    'const pad2 = 2;',
    'export const value: Foo | null = null;',
  ].join('\n');

  const replies = [
    // Broken syntax fragment that raw oracle would mistakenly match
    '```ts\n}\n```',
    // Valid minimal TS
    "```ts\nimport { type Foo } from './x.js';\n```",
  ];
  let callIndex = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      req.resume();
      req.on('end', () => {
        const content = replies[callIndex++] ?? "```ts\nimport { type Foo } from './x.js';\n```";
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const url = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

    const oracleCalls: string[] = [];
    const result = await reduceWithLocalLlm(
      initial,
      (code) => {
        oracleCalls.push(code);
        const matched = code.includes('type Foo') || code.trim() === '}';
        return { matched, output: matched ? 'backend=typescript\nfallback=true' : 'ok' };
      },
      {
        url,
        maxIters: 3,
        targetLines: 1,
        matchPattern: 'fallback=true',
        initialOutput: 'backend=typescript\nfallback=true',
        isValid,
      },
    );

    assert.equal(result.code, "import { type Foo } from './x.js';");
    assert.equal(result.accepted, 1);
    assert.equal(result.rejected, 1);
    assert.ok(oracleCalls.every((c) => isValid(c)));
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
