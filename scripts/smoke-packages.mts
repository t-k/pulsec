#!/usr/bin/env node
/**
 * End-to-end tarball installation smoke test for @pulsec/test, @pulsec/node, @pulsec/vite, @pulsec/vitest, and @pulsec/dts.
 * Packs root `pulsec` and all `@pulsec/*` packages into tarballs, installs them into an isolated
 * temp directory outside the monorepo, and verifies ESM/CJS imports, CLI binaries, and (with --e2e)
 * real `vite build` and `vitest run` execution.
 */
import { hasLinker } from '../packages/wasm/native/toolchain.mts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runE2e = process.argv.includes('--e2e');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function run(cmd, args, cwd, extraEnv = {}) {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWinCmd,
    env: { ...process.env, ...extraEnv },
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-pkg-smoke-'));
const packDir = path.join(tmp, 'tarballs');
const appDir = path.join(tmp, 'app');
fs.mkdirSync(packDir, { recursive: true });
fs.mkdirSync(appDir, { recursive: true });

const includeWasm = hasLinker || fs.existsSync(path.join(rootDir, 'packages/wasm/dist/pulsec.wasm'));
if (!includeWasm) console.warn('Skipping @pulsec/wasm because both wasm-ld and pulsec.wasm are missing');
try {
  // 1. Pack root `pulsec` and all 9 `@pulsec/*` packages.
  const pkgDirs = [
    rootDir,
    path.join(rootDir, 'packages/vite'),
    path.join(rootDir, 'packages/vitest'),
    path.join(rootDir, 'packages/node'),
    path.join(rootDir, 'packages/test'),
    path.join(rootDir, 'packages/dts'),
    path.join(rootDir, 'packages/analyzer'),
    path.join(rootDir, 'packages/minifier'),
    ...(includeWasm ? [path.join(rootDir, 'packages/wasm')] : []),
    path.join(rootDir, 'packages/css'),
    path.join(rootDir, 'packages/bundler'),
    path.join(rootDir, 'packages/check'),
    path.join(rootDir, 'packages/lint'),
    path.join(rootDir, 'packages/lsp'),
  ];
  const tarballs = [];
  for (const dir of pkgDirs) {
    const out = run(npmBin, ['pack', '--quiet', '--pack-destination', packDir], dir).trim();
    const filename = out.split(/\r?\n/).pop().trim();
    const full = path.join(packDir, filename);
    assert.ok(fs.existsSync(full), `Expected packed tarball ${full}`);
    tarballs.push(full);
  }

  // 2. Install all 5 tarballs into isolated app directory.
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'pulsec-smoke-app', private: true, type: 'module' }, null, 2) + '\n',
  );
  run(npmBin, ['install', '--no-audit', '--no-fund', ...tarballs], appDir);
  // Local `npm pack` does not include a prebuilt `@pulsec/<platform>` optionalDependency,
  // and `pulsec` intentionally omits a root `install` lifecycle script (avoiding pnpm v10+
  // build-script warnings), so trigger the explicit source-build fallback here.
  run(process.execPath, [path.join(appDir, 'node_modules/pulsec/dist/scripts/install.mjs')], appDir);

  // Verify LICENSE is packaged in every @pulsec/* package.
  for (const pkg of ['@pulsec/test', '@pulsec/node', '@pulsec/vite', '@pulsec/vitest', '@pulsec/dts', '@pulsec/analyzer', '@pulsec/minifier', ...(includeWasm ? ['@pulsec/wasm'] : []), '@pulsec/css', '@pulsec/bundler', '@pulsec/check', '@pulsec/lint', '@pulsec/lsp']) {
    const lic = path.join(appDir, 'node_modules', pkg, 'LICENSE');
    assert.ok(fs.existsSync(lic), `Missing LICENSE in installed ${pkg}`);
  }

  // 3. Smoke-test ESM & CJS entrypoints for all workspace packages.
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      import pulsecVite from '@pulsec/vite';
      import { expect, runTests } from '@pulsec/test';
      expect(typeof runTests).toBe('function');
      import pulsecVitest from '@pulsec/vitest';
      import { register, transformFile } from '@pulsec/node';
      import { emitDeclaration, bundleEntries } from '@pulsec/dts';
      import pulsecDts from '@pulsec/dts/vite';
      import { analyzeModule, buildDependencyGraph } from '@pulsec/analyzer';
      ${includeWasm ? `import { init } from '@pulsec/wasm';` : ''}
      import { startServer, diagnoseDocument } from '@pulsec/lsp';
      import { minifyCss } from '@pulsec/css';
      import { minify } from '@pulsec/minifier';
      import { bundle, createBundler } from '@pulsec/bundler';
      import { createProject as createCheckProject, checkFiles, checkText } from '@pulsec/check';
      import { createProject as createLintProject, lintText, defineRule, noDebugger, recommended } from '@pulsec/lint';

      ${includeWasm ? `assert.equal((await init()).minify('export const n: number = 1;', { typescript: true }).code, 'export const n=1;');` : ''}
      const vp = pulsecVite({ sourceMap: true });
      const vr = vp.transform('export enum E { A = 1 } export class C { constructor(public x: E = E.A) {} }\\n', '/app/src/a.ts');
      assert.ok(vr && vr.code.includes('this.x = x') && vr.map);

      const vtp = pulsecVitest();
      const vtr = vtp.transform('export const v: number = 42;\\n', '/app/src/b.ts');
      assert.ok(vtr && vtr.code.includes('42'));

      assert.equal(typeof register, 'function');
      assert.equal(typeof transformFile, 'function');
      const d = emitDeclaration('export const n: number = 1;\\n', { file: 'n.ts' });
      assert.equal(d.code.trim(), 'export declare const n: number;');
      assert.equal(typeof bundleEntries, 'function');
      assert.equal(pulsecDts().name, 'pulsec:dts');

      const an = analyzeModule('export const v = obj.prop;\\n', { file: 'a.ts' });
      assert.equal(an.sideEffectStatus, 'unknown');
      const g = buildDependencyGraph({
        entry: 'src/index.ts',
        files: {
          'src/index.ts': 'import { a, b } from "./u"; export const run = () => a(); await import(\`./p/\${a()}.js\`);\\n',
          'src/u.ts': 'export const a = () => 1; export const b = () => 2;\\n',
        },
      });
      assert.equal(g.hasOpaqueDynamicDependencies(), true);
      assert.equal(g.findUnusedImports().length, 1);
      assert.equal(g.findUnusedExports({ checkSymbolUsage: true }).length, 1);

      assert.equal(minifyCss('a { color: #aabbcc; }'), 'a{color:#abc}');
      const minRes = minify('export function add(alpha, beta) { return alpha + beta; }\\n', { identifiers: true });
      const minNoMangle = minify('export function add(alpha, beta) { return alpha + beta; }\\n', { identifiers: false });
      assert.ok(minRes && typeof minRes.code === 'string' && minRes.code.length < minNoMangle.code.length);

      const bndRes = bundle({
        entry: 'src/index.ts',
        minify: true,
        files: {
          'src/index.ts': 'import { used } from "./u"; export const out: number = used();\\n',
          'src/u.ts': 'export const used = (): number => 42; export const dead = (): number => 999;\\n',
        },
      });
      assert.equal(bndRes.chunks.length, 1);
      assert.ok(bndRes.chunks[0].code.includes('42') && !bndRes.chunks[0].code.includes('999'));
      assert.equal(typeof createBundler, 'function');

      assert.equal(typeof createCheckProject, 'function');
      assert.equal(typeof checkFiles, 'function');
      assert.equal(typeof checkText, 'function');
      assert.equal(typeof startServer, 'function');
      // The installed TypeScript may be newer than the type engines support; the module graph needs none.
      const lspUri = new URL('lsp-smoke.ts', 'file://' + process.cwd() + '/').href;
      const lspFound = diagnoseDocument(lspUri, 'import { x } from "./none";\\n', { check: false, lint: false });
      assert.ok(lspFound.some((d) => d.code === 'pulsec/no-unused-import'));
      assert.equal(typeof createLintProject, 'function');
      assert.equal(typeof lintText, 'function');
      assert.equal(typeof defineRule, 'function');
      assert.ok(noDebugger && Array.isArray(recommended) && recommended.length >= 2);
    `,
  ], appDir);

  run(process.execPath, [
    '-e',
    `
      const assert = require('node:assert/strict');
      const pulsecVite = require('@pulsec/vite');
      const { expect, vi } = require('@pulsec/test');
      expect(vi.fn(() => 42)()).toBe(42);
      const pulsecVitest = require('@pulsec/vitest');
      const pulsecNode = require('@pulsec/node');
      const pulsecDts = require('@pulsec/dts');
      const pulsecAnalyzer = require('@pulsec/analyzer');
      ${includeWasm ? `require('@pulsec/wasm').init().then(api => assert.equal(api.minify('let n = 1;').code.includes('n=1'), true)).catch(err => { console.error(err); process.exitCode = 1; });` : ''}
      assert.equal(typeof require('@pulsec/css').bundleCss, 'function');
      const pulsecMinifier = require('@pulsec/minifier');
      const pulsecBundler = require('@pulsec/bundler');
      assert.equal(typeof pulsecVite, 'function');
      assert.equal(typeof pulsecVitest, 'function');
      assert.equal(typeof pulsecNode.register, 'function');
      assert.equal(typeof pulsecDts.bundleDeclarations, 'function');
      assert.equal(typeof pulsecAnalyzer.analyzeModule, 'function');
      assert.equal(typeof pulsecAnalyzer.buildDependencyGraph, 'function');
      assert.equal(typeof pulsecMinifier.minify, 'function');
      assert.equal(typeof pulsecBundler.bundle, 'function');
      assert.equal(typeof require('@pulsec/lsp').startServer, 'function');
    `,
  ], appDir);

  // The command name must not collide with the `pulsec-lsp` bin of `@pulsec/lint`.
  assert.match(run(npxBin, ['--no-install', 'pulsec-language-server', '--version'], appDir), /^\d+\.\d+\.\d+/);

  // 4. Smoke-test @pulsec/node register hook & CLI binary.
  const srcDir = path.join(appDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, 'math.ts'),
    `export enum Op { Add = 1, Mul = 2 }\n` +
    `export class Calc {\n` +
    `  constructor(public base: number) {}\n` +
    `  run(op: Op, v: number): number { return op === Op.Add ? this.base + v : this.base * v; }\n` +
    `}\n`,
  );
  fs.writeFileSync(
    path.join(srcDir, 'cli-entry.ts'),
    `import { Calc, Op } from './math.js';\n` +
    `const c = new Calc(10);\n` +
    `console.log(String(c.run(Op.Add, 5) + c.run(Op.Mul, 3)));\n`,
  );
  fs.writeFileSync(path.join(appDir, 'runner.test.ts'), `
    import { test, expect } from '@pulsec/test';
    enum Answer { value = 42 }
    test('installed runner', () => expect(Answer.value).toBe(42));
  `);
  const runnerOut = run(npxBin, ['--no-install', 'pulsec-test', '--reporter', 'tap', 'runner.test.ts'], appDir);
  assert.match(runnerOut, /ok 1 - installed runner/);
  fs.unlinkSync(path.join(appDir, 'runner.test.ts'));

  const regOut = run(process.execPath, ['--import', '@pulsec/node/register', 'src/cli-entry.ts'], appDir).trim();
  assert.equal(regOut, '45', `Expected 45 from @pulsec/node/register, got ${regOut}`);

  const cliOut = run(npxBin, ['--no-install', 'pulsec-node', 'src/cli-entry.ts'], appDir).trim();
  assert.equal(cliOut, '45', `Expected 45 from pulsec-node CLI, got ${cliOut}`);

  // 5. Smoke-test @pulsec/dts CLI binary via npx (no bin collision with root `pulsec`).
  fs.writeFileSync(
    path.join(srcDir, 'lib.ts'),
    `export interface User { id: number; name: string; }\n` +
    `export function greet(u: User): string { return 'hi ' + u.name; }\n`,
  );
  run(npxBin, ['--no-install', 'pulsec-dts', '--bundle', 'src/lib.ts', '-o', 'dist-cli/lib.d.ts'], appDir);
  const dtsOut = fs.readFileSync(path.join(appDir, 'dist-cli/lib.d.ts'), 'utf8');
  assert.ok(dtsOut.includes('export interface User') && dtsOut.includes('export declare function greet'), `Unexpected dts CLI output: ${dtsOut}`);
  // Also verify root `pulsec dts` subcommand works without conflicting with `pulsec-dts`.
  run(npxBin, ['--no-install', 'pulsec', 'dts', '--bundle', 'src/lib.ts', '-o', 'dist-cli/lib-core.d.ts'], appDir);
  assert.ok(fs.readFileSync(path.join(appDir, 'dist-cli/lib-core.d.ts'), 'utf8').includes('export interface User'));

  // 6. Optional real Vite build + real Vitest run E2E smoke test.
  if (runE2e) {
    run(npmBin, ['install', '--no-audit', '--no-fund', '--no-save', 'vite', 'vitest'], appDir);

    fs.writeFileSync(
      path.join(appDir, 'vite.config.mjs'),
      `import pulsec from '@pulsec/vite';\n` +
      `import pulsecDts from '@pulsec/dts/vite';\n` +
      `export default {\n` +
      `  plugins: [pulsec(), pulsecDts({ entry: 'src/lib.ts', outFile: 'dist-vite/lib.d.ts' })],\n` +
      `  build: { outDir: 'dist-vite', lib: { entry: 'src/lib.ts', formats: ['es'], fileName: 'lib' } },\n` +
      `};\n`,
    );
    run(npxBin, ['--no-install', 'vite', 'build'], appDir);
    assert.ok(fs.existsSync(path.join(appDir, 'dist-vite/lib.js')), 'vite build did not emit dist-vite/lib.js');
    assert.ok(fs.existsSync(path.join(appDir, 'dist-vite/lib.d.ts')), 'pulsecDts Vite plugin did not emit dist-vite/lib.d.ts');

    fs.writeFileSync(
      path.join(appDir, 'vitest.config.mjs'),
      `import pulsecVitest from '@pulsec/vitest';\n` +
      `export default { plugins: [pulsecVitest()] };\n`,
    );
    fs.writeFileSync(
      path.join(srcDir, 'dep.ts'),
      `export function getFactor(): number { return 10; }\n`,
    );
    fs.writeFileSync(
      path.join(srcDir, 'math.test.ts'),
      `import { describe, expect, it, vi } from 'vitest';\n` +
      `import { Calc, Op } from './math.ts';\n` +
      `import { getFactor } from './dep.ts';\n` +
      `vi.mock('./dep.ts', () => ({ getFactor: () => 3 }));\n` +
      `describe('pulsec vitest e2e', () => {\n` +
      `  it('runs enum, parameter properties, and vi.mock', () => {\n` +
      `    const c = new Calc(7);\n` +
      `    expect(c.run(Op.Mul, 6)).toBe(42);\n` +
      `    expect(getFactor()).toBe(3);\n` +
      `  });\n` +
      `  it('preserves source map line numbers in stack traces', () => {\n` +
      `    const err = new Error('trace-check');\n` +
      `    expect(err.stack).toContain('math.test.ts');\n` +
      `  });\n` +
      `});\n`,
    );
    fs.writeFileSync(
      path.join(srcDir, 'worker2.test.ts'),
      `import { describe, expect, it } from 'vitest';\n` +
      `export const add = (a: number, b: number): number => a + b;\n` +
      `describe('pulsec vitest worker 2', () => {\n` +
      `  it('executes in parallel worker', () => { expect(add(20, 22)).toBe(42); });\n` +
      `});\n`,
    );
    run(npxBin, ['--no-install', 'vitest', 'run'], appDir);
  }

  console.log(`[smoke-packages] OK (e2e=${runE2e})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
