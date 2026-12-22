#!/usr/bin/env node
/**
 * Interleaved benchmark suite for @pulsec/css, @pulsec/wasm, @pulsec/test, and @pulsec/lsp.
 * Compares against lightningcss, esbuild, native pulsec, and `node --test` where an equivalent exists.
 * Requires `npm run build`. The WASM section is skipped when pulsec.wasm cannot be built.
 *
 * Usage:
 *   node scripts/bench-new-packages.mts --competitors-dir /tmp/comp --rounds 7 --summary "$GITHUB_STEP_SUMMARY" --json results.json
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fromRoot = (file) => pathToFileURL(path.join(root, file)).href;

function argVal(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const competitorsDir = argVal('--competitors-dir');
const rounds = Number(argVal('--rounds', '7'));
const summaryFile = argVal('--summary');
const jsonFile = argVal('--json');
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds must be a positive integer');

const compRequire = competitorsDir
  ? createRequire(path.join(path.resolve(competitorsDir), 'package.json'))
  : null;

function loadCompetitor(name) {
  if (!compRequire) return null;
  try {
    return compRequire(name);
  } catch (error) {
    console.warn(`competitor ${name} unavailable: ${error.message.split('\n')[0]}`);
    return null;
  }
}

const esbuild = loadCompetitor('esbuild');
const lightningcss = loadCompetitor('lightningcss');

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Median ms per operation. Each sample repeats `fn` so that sub-millisecond operations are measurable. */
async function runInterleaved(entries, { iterations = 1, warmup = 3 } = {}) {
  const sample = async (entry) => {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) await entry.fn();
    return (performance.now() - t0) / iterations;
  };
  for (let w = 0; w < warmup; w++) {
    for (const entry of entries) await sample(entry);
  }
  const buckets = entries.map(() => []);
  for (let r = 0; r < rounds; r++) {
    // Rotate execution order across rounds so every runner takes every position fairly.
    for (let k = 0; k < entries.length; k++) {
      const idx = (r + k) % entries.length;
      buckets[idx].push(await sample(entries[idx]));
    }
  }
  return Object.fromEntries(entries.map((entry, i) => [entry.key, median(buckets[i])]));
}

const fmt = (v) => (typeof v === 'number' ? `${v < 1 ? v.toFixed(3) : v.toFixed(2)} ms` : 'n/a');
const mbps = (bytes, ms) => (typeof ms === 'number' ? `${(bytes / 1000 / ms).toFixed(1)} MB/s` : 'n/a');
const fmtRate = (bytes, ms) => (typeof ms === 'number' ? `${fmt(ms)} (${mbps(bytes, ms)})` : 'n/a');

/** How many times faster `ours` is than the fastest of `others`. */
function speedup(ours, others) {
  const present = others.filter((v) => typeof v === 'number');
  return present.length > 0 ? `${(Math.min(...present) / ours).toFixed(2)}x` : 'n/a';
}

const md = [];
const results = { node: process.version, platform: `${process.platform}-${process.arch}`, rounds };

function table(title, header, rows) {
  md.push(`### ${title}`);
  md.push(`| ${header.join(' | ')} |`);
  md.push(`| ${header.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`);
  for (const row of rows) md.push(`| ${row.join(' | ')} |`);
  md.push('');
}

function withTempDir(prefix, run) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return Promise.resolve().then(() => run(dir)).finally(cleanup);
}

function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

// ---------------------------------------------------------------------------
// 1. @pulsec/css (5 imported stylesheets, ~25 KB)
// ---------------------------------------------------------------------------
function cssSheet(sheet) {
  let css = `:root {\n  --brand-${sheet}: #336699;\n  --gap-${sheet}: 0.50rem;\n}\n`;
  for (let i = 0; css.length < 5000; i++) {
    css +=
      `/* card ${sheet}-${i} */\n` +
      `.card-${sheet}-${i} {\n` +
      `  color: #ffffff;\n` +
      `  background: var(--brand-${sheet}) url("./img/bg-${i}.png") no-repeat;\n` +
      `  margin: 0px 0px var(--gap-${sheet}) 0px;\n` +
      `  & .title { font-weight: bold; border-color: #AABBCC; }\n` +
      `  &:hover { color: #ff0000; }\n` +
      `}\n` +
      `@media (min-width: 768px) {\n  .card-${sheet}-${i} { padding: 0.50em 1.00em; }\n}\n`;
  }
  return css;
}

async function benchCss() {
  const { minifyCss, bundleCss } = await import(fromRoot('packages/css/dist/index.mjs'));
  await withTempDir('pulsec-bench-css-', async (dir) => {
    const sheets = Array.from({ length: 5 }, (_, i) => cssSheet(i));
    const files = Object.fromEntries(sheets.map((text, i) => [`sheet${i}.css`, text]));
    files['index.css'] = sheets.map((_, i) => `@import "./sheet${i}.css";\n`).join('');
    writeFiles(dir, files);
    const entry = path.join(dir, 'index.css');
    const source = sheets.join('');
    const bytes = Buffer.byteLength(source);

    const minifiers = [{ key: 'pulsec', fn: () => minifyCss(source) }];
    const bundlers = [{ key: 'pulsec', fn: () => bundleCss({ entries: ['index.css'], cwd: dir, minify: true }).code }];
    if (lightningcss) {
      const input = Buffer.from(source);
      minifiers.push({
        key: 'lightningcss',
        fn: () => lightningcss.transform({ filename: 'all.css', code: input, minify: true }).code.toString(),
      });
      bundlers.push({
        key: 'lightningcss',
        fn: () => lightningcss.bundle({ filename: entry, minify: true }).code.toString(),
      });
    }
    if (esbuild) {
      minifiers.push({
        key: 'esbuild',
        fn: async () => (await esbuild.transform(source, { loader: 'css', minify: true })).code,
      });
      bundlers.push({
        key: 'esbuild',
        fn: async () => {
          const built = await esbuild.build({
            entryPoints: [entry],
            bundle: true,
            minify: true,
            write: false,
            external: ['*.png'],
            logLevel: 'silent',
          });
          return built.outputFiles[0].text;
        },
      });
    }

    const rows = [];
    for (const [name, key, runners] of [
      ['`minifyCss`', 'minify', minifiers],
      ['`bundleCss` (minify)', 'bundle', bundlers],
    ]) {
      const outputBytes = {};
      for (const runner of runners) {
        const code = await runner.fn();
        // A runner that drops an imported stylesheet would look fast.
        for (let i = 0; i < sheets.length; i++) assert.ok(code.includes(`.card-${i}-0`), `${runner.key} ${key}: sheet${i} missing`);
        outputBytes[runner.key] = Buffer.byteLength(code);
      }
      const r = await runInterleaved(runners, { iterations: 10 });
      results[`css.${key}`] = { inputBytes: bytes, ms: r, outputBytes };
      rows.push([
        name,
        fmtRate(bytes, r.pulsec),
        fmtRate(bytes, r.lightningcss),
        fmtRate(bytes, r.esbuild),
        `**${speedup(r.pulsec, [r.lightningcss, r.esbuild])}**`,
        ['pulsec', 'lightningcss', 'esbuild'].map((k) => outputBytes[k] ?? 'n/a').join(' / '),
      ]);
    }
    table(
      `\`@pulsec/css\` (5 imported stylesheets, ${(bytes / 1000).toFixed(1)} KB)`,
      ['Workload', '`@pulsec/css`', '`lightningcss`', '`esbuild`', 'vs fastest competitor', 'Output bytes (pulsec / lightningcss / esbuild)'],
      rows,
    );
  });
}

// ---------------------------------------------------------------------------
// 2. @pulsec/wasm
// ---------------------------------------------------------------------------
async function ensureWasm() {
  const file = path.join(root, 'packages/wasm/dist/pulsec.wasm');
  const loader = path.join(root, 'packages/wasm/dist/index.mjs');
  if (fs.existsSync(file) && fs.existsSync(loader)) return { file };
  const { hasLinker } = await import(fromRoot('packages/wasm/native/toolchain.mts'));
  if (!hasLinker) return { reason: 'wasm-ld unavailable' };
  try {
    execFileSync(process.execPath, [path.join(root, 'packages/wasm/native/build.mts')], { stdio: 'pipe' });
  } catch (error) {
    console.warn(String(error.stderr ?? error.message));
    return { reason: 'WASM build failed (see log)' };
  }
  return { file };
}

async function benchWasm() {
  const wasm = await ensureWasm();
  if (!wasm.file) {
    results.wasm = { skipped: wasm.reason };
    table('`@pulsec/wasm`', ['Workload', 'Status'], [['all', `skipped: ${wasm.reason}`]]);
    return;
  }
  const loaderUrl = fromRoot('packages/wasm/dist/index.mjs');
  const binary = fs.readFileSync(wasm.file);
  const size = {
    raw: binary.length,
    gzip: gzipSync(binary).length,
    brotli: brotliCompressSync(binary).length,
  };

  // A fresh process per sample: V8 reuses compiled modules for identical bytes within one process.
  const probe = 'const m = await import(process.argv[1]); const t = performance.now(); await m.init(); process.stdout.write(String(performance.now() - t));';
  const coldMs = () => Number(execFileSync(process.execPath, ['--input-type=module', '-e', probe, loaderUrl], { encoding: 'utf8' }));
  coldMs();
  const initMs = median(Array.from({ length: rounds }, coldMs));
  results.wasm = { size, initMs };
  const kb = (b) => `${(b / 1024).toFixed(1)} KiB (${b.toLocaleString('en-US')} B)`;
  table(
    '`@pulsec/wasm` cold start and binary size',
    ['Metric', 'Value'],
    [
      ['`init()` in a fresh process (median)', fmt(initMs)],
      ['`pulsec.wasm` raw size', kb(size.raw)],
      ['`pulsec.wasm` gzip size', kb(size.gzip)],
      ['`pulsec.wasm` brotli size', kb(size.brotli)],
    ],
  );

  const api = await (await import(loaderUrl)).init();
  const { compile, emitDeclaration } = await import(fromRoot('dist/compiler.mjs'));
  const { analyzeModuleRaw, OPT_CJS } = require(path.join(root, 'dist/analyzer.cjs'));
  const { minifyJs, FLAG } = require(path.join(root, 'dist/minifier.cjs'));

  const source = Array.from(
    { length: 200 },
    (_, i) =>
      `import { dep${i} } from "./dep${i}.js";\n` +
      `export interface Config${i} { id: number; tags: string[]; }\n` +
      `export class Service${i} {\n` +
      `  cfg: Config${i};\n` +
      `  constructor(cfg: Config${i}) { this.cfg = cfg; }\n` +
      `  compute(x: number, y: number): number { return dep${i}(x + y) * this.cfg.id; }\n` +
      `}\n`,
  ).join('');
  const js = api.strip(source).code;
  const file = 'input.ts';
  const esb = (code, options) => async () => (await esbuild.transform(code, options)).code;

  const workloads = [
    {
      name: 'strip',
      input: source,
      wasm: () => api.strip(source).code,
      native: () => compile(source, { mode: 'strip', file }).code,
      esbuild: esbuild && esb(source, { loader: 'ts' }),
    },
    {
      name: 'dts',
      input: source,
      wasm: () => api.dts(source).code,
      native: () => emitDeclaration(source, { file }).code,
    },
    {
      name: 'analyze',
      input: source,
      wasm: () => api.analyze(source).imports,
      native: () => analyzeModuleRaw(source, OPT_CJS),
    },
    {
      name: 'minify',
      input: js,
      wasm: () => api.minify(js).code,
      native: () => minifyJs(js, FLAG.WHITESPACE | FLAG.SYNTAX),
      esbuild: esbuild && esb(js, { loader: 'js', minifyWhitespace: true, minifySyntax: true }),
    },
  ];

  const rows = [];
  for (const workload of workloads) {
    const runners = [
      { key: 'wasm', fn: workload.wasm },
      { key: 'native', fn: workload.native },
    ];
    if (workload.esbuild) runners.push({ key: 'esbuild', fn: workload.esbuild });
    for (const runner of runners) {
      const out = await runner.fn();
      assert.ok(out && out.length > 0, `${workload.name}: ${runner.key} produced no output`);
    }
    const r = await runInterleaved(runners, { iterations: 5 });
    const bytes = Buffer.byteLength(workload.input);
    results.wasm[workload.name] = { inputBytes: bytes, ms: r };
    rows.push([
      `\`${workload.name}\` (${(bytes / 1000).toFixed(1)} KB)`,
      fmtRate(bytes, r.wasm),
      fmtRate(bytes, r.native),
      fmtRate(bytes, r.esbuild),
      `**${speedup(r.wasm, [r.native])}**`,
      `**${speedup(r.wasm, [r.esbuild])}**`,
    ]);
  }
  table(
    '`@pulsec/wasm` throughput',
    ['Workload', '`@pulsec/wasm`', 'native `pulsec`', '`esbuild`', 'wasm speed vs native', 'wasm speed vs esbuild'],
    rows,
  );
  md.push('`analyze` compares the WASM result (decoded name lists) with native `analyzeModuleRaw` (raw records).', '');
}

// ---------------------------------------------------------------------------
// 3. @pulsec/test (5 files, 25 tests, cold CLI)
// ---------------------------------------------------------------------------
function testFile(n, pulsec) {
  const header = pulsec
    ? `import { test, expect, vi } from '@pulsec/test';\n`
    : `import { test, mock } from 'node:test';\nimport assert from 'node:assert/strict';\n`;
  const equal = (actual, expected) => (pulsec ? `expect(${actual}).toBe(${expected});` : `assert.equal(${actual}, ${expected});`);
  const mockFn = pulsec ? 'vi.fn' : 'mock.fn';
  return (
    header +
    `interface Item { id: number; name: string }\n` +
    `const item: Item = { id: ${n}, name: 'item${n}' };\n` +
    `const add = (a: number, b: number): number => a + b;\n` +
    `test('add', () => { ${equal('add(item.id, 1)', n + 1)} });\n` +
    `test('name', () => { ${equal('item.name', `'item${n}'`)} });\n` +
    `test('length', () => { ${equal('[item].length', 1)} });\n` +
    `test('mock result', () => { const f = ${mockFn}((x: number): number => x * 2); ${equal('f(item.id)', n * 2)} });\n` +
    `test('mock calls', () => { const f = ${mockFn}((x: number): number => x); f(1); ${equal(pulsec ? 'f.mock.calls.length' : 'f.mock.callCount()', 1)} });\n`
  );
}

async function benchTest() {
  const bin = path.join(root, 'packages/test/dist/bin/pulsec-test.mjs');
  await withTempDir('pulsec-bench-test-', async (dir) => {
    const names = Array.from({ length: 5 }, (_, i) => `t${i}.test.ts`);
    for (const flavor of ['pulsec', 'node']) {
      const files = { 'package.json': JSON.stringify({ type: 'module' }) };
      names.forEach((name, i) => (files[name] = testFile(i, flavor === 'pulsec')));
      writeFiles(path.join(dir, flavor), files);
    }
    const scope = path.join(dir, 'pulsec/node_modules/@pulsec');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(path.join(root, 'packages/test'), path.join(scope, 'test'), 'junction');

    // Inherited when this script itself runs under `node --test`; children would then skip their files.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = (flavor, args) => () => {
      const out = execFileSync(process.execPath, args, { cwd: path.join(dir, flavor), env, encoding: 'utf8', stdio: 'pipe' });
      assert.match(out, /^# pass 25$/m, `${flavor}: expected 25 passing tests\n${out}`);
    };
    const r = await runInterleaved(
      [
        { key: 'pulsec', fn: run('pulsec', [bin, '--reporter', 'tap']) },
        { key: 'node', fn: run('node', ['--test', '--test-reporter=tap', ...names]) },
      ],
      { warmup: 1 },
    );
    results.test = { ms: r };
    table(
      '`@pulsec/test` cold CLI (5 `.test.ts` files, 25 tests)',
      ['Workload', '`pulsec-test`', '`node --test`', 'vs `node --test`'],
      [['cold run', fmt(r.pulsec), fmt(r.node), `**${speedup(r.pulsec, [r.node])}**`]],
    );
  });
}

// ---------------------------------------------------------------------------
// 4. @pulsec/lsp (in-process server over PassThrough streams)
// ---------------------------------------------------------------------------
function lspClient(lsp) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = lsp.startServer({ input, output });
  const messages = [];
  let wake = () => {};
  const reader = lsp.createMessageReader({
    onMessage(message) {
      messages.push(message);
      wake();
    },
    onError(reason) {
      throw new Error(reason);
    },
  });
  output.on('data', (chunk) => reader.push(chunk));

  const send = (message) => input.write(lsp.encodeMessage({ jsonrpc: '2.0', ...message }));
  const waitFor = (predicate) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`LSP timeout; received ${JSON.stringify(messages)}`)), 60_000);
      wake = () => {
        const index = messages.findIndex(predicate);
        if (index < 0) return;
        clearTimeout(timer);
        wake = () => {};
        resolve(messages.splice(index, 1)[0]);
      };
      wake();
    });
  let id = 0;
  return {
    notify: (method, params) => send({ method, params }),
    async request(method, params) {
      const requestId = ++id;
      const response = waitFor((m) => m.id === requestId && !m.method);
      send({ id: requestId, method, params });
      const message = await response;
      if (message.error) throw new Error(`${method}: ${message.error.message}`);
      return message.result;
    },
    async diagnostics(uri, version) {
      const message = await waitFor(
        (m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.version === version,
      );
      return message.params.diagnostics;
    },
    async dispose() {
      server.dispose();
      await server.closed;
      input.destroy();
      output.destroy();
    },
  };
}

async function timed(run) {
  const t0 = performance.now();
  const value = await run();
  return { ms: performance.now() - t0, value };
}

async function benchLsp() {
  const lsp = await import(fromRoot('packages/lsp/dist/index.mjs'));
  await withTempDir('pulsec-bench-lsp-', async (dir) => {
    const main =
      `import { pong } from './pong';\n` +
      `import { unused } from './util';\n` +
      `export const count: number = 'not a number';\n` +
      `export function ping(n: number): number {\n` +
      `  debugger;\n` +
      `  return n > 0 ? pong(n - 1) : 0;\n` +
      `}\n`;
    writeFiles(dir, {
      'package.json': JSON.stringify({ type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, target: 'es2022', module: 'esnext', moduleResolution: 'bundler', noEmit: true },
        include: ['*.ts'],
      }),
      'main.ts': main,
      'pong.ts': `import { ping } from './main';\nexport function pong(n: number): number { return n > 0 ? ping(n - 1) : 1; }\n`,
      'util.ts': `export const unused = 1;\nexport const used = 2;\n`,
      'consumer.ts': `import { used } from './util';\nimport { count, ping } from './main';\nexport const total: number = ping(used) + count;\n`,
      'index.ts': `export { total } from './consumer';\n`,
    });
    const uri = pathToFileURL(path.join(dir, 'main.ts')).href;
    const expected = ['TS2322', 'no-debugger', 'pulsec/no-circular-dependency', 'pulsec/no-unused-import'];
    const verify = (diagnostics) => {
      const codes = diagnostics.map((d) => d.code);
      for (const code of expected) assert.ok(codes.includes(code), `missing ${code}; got ${codes.join(', ')}`);
    };

    const session = async () => {
      const client = lspClient(lsp);
      try {
        const init = await timed(() =>
          client.request('initialize', { rootUri: pathToFileURL(dir).href, capabilities: {} }),
        );
        client.notify('initialized', {});
        const open = await timed(() => {
          const published = client.diagnostics(uri, 1);
          client.notify('textDocument/didOpen', {
            textDocument: { uri, version: 1, languageId: 'typescript', text: main },
          });
          return published;
        });
        verify(open.value);
        const changes = [];
        for (let version = 2; version <= 6; version++) {
          const change = await timed(() => {
            const published = client.diagnostics(uri, version);
            client.notify('textDocument/didChange', {
              textDocument: { uri, version },
              contentChanges: [
                {
                  range: { start: { line: 7, character: 0 }, end: { line: 7, character: version === 2 ? 0 : 100 } },
                  text: `// edit ${version}`,
                },
              ],
            });
            return published;
          });
          verify(change.value);
          changes.push(change.ms);
        }
        const action = await timed(() =>
          client.request('textDocument/codeAction', {
            textDocument: { uri },
            range: { start: { line: 0, character: 0 }, end: { line: 8, character: 0 } },
            context: { diagnostics: [] },
          }),
        );
        assert.ok(action.value.some((a) => a.kind === 'quickfix'), 'codeAction returned no quickfix');
        await client.request('shutdown', null);
        return { initialize: init.ms, didOpen: open.ms, didChange: median(changes), codeAction: action.ms };
      } finally {
        await client.dispose();
      }
    };

    // The first session also loads TypeScript into the process, so it is reported on its own.
    const first = await session();
    const samples = [];
    for (let r = 0; r < rounds; r++) samples.push(await session());
    const r = Object.fromEntries(Object.keys(first).map((key) => [key, median(samples.map((s) => s[key]))]));
    results.lsp = { firstSessionMs: first, ms: r };
    table(
      '`@pulsec/lsp` in-process latency (5-module workspace; check + lint + analyzer)',
      ['Request', 'Median (new server per round)', 'First session in process'],
      [
        ['`initialize`', fmt(r.initialize), fmt(first.initialize)],
        ['`didOpen` → `publishDiagnostics`', fmt(r.didOpen), fmt(first.didOpen)],
        ['`didChange` (incremental) → `publishDiagnostics`', fmt(r.didChange), fmt(first.didChange)],
        ['`textDocument/codeAction`', fmt(r.codeAction), fmt(first.codeAction)],
      ],
    );
  });
}

md.push(`## New Package Benchmarks (${process.platform} ${process.arch}, Node ${process.version}, median of ${rounds} rounds)`, '');
try {
  await benchCss();
  await benchWasm();
  await benchTest();
  await benchLsp();
} finally {
  await esbuild?.stop();
  // Sections that completed before a failure are still published.
  const report = `${md.join('\n')}\n`;
  process.stdout.write(report);
  if (summaryFile) fs.appendFileSync(summaryFile, report);
  if (jsonFile) fs.writeFileSync(jsonFile, `${JSON.stringify(results, null, 2)}\n`);
}
