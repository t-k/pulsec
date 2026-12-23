import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const realTsDir = path.dirname(require.resolve('typescript/package.json'));
const realTsEntry = require.resolve('typescript');

function makeFakeTs7Project(prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ts7Dir = path.join(tmp, 'node_modules', 'typescript');
  fs.mkdirSync(path.join(ts7Dir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(ts7Dir, 'package.json'),
    JSON.stringify({ name: 'typescript', version: '7.0.2', main: 'index.js' }),
  );
  fs.writeFileSync(path.join(ts7Dir, 'index.js'), 'module.exports = { version: "7.0.2" };\n');
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
      include: ['src'],
    }),
  );
  fs.writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const value: number = 42;\n');
  return tmp;
}

test('TS 7.x installed: native compile works, fallback/doctor/check/lint give structured errors, PULSEC_TS_PATH & typescript-6 recover', () => {
  const tmp = makeFakeTs7Project('pulsec-ts7-compat-');
  try {
    const checkBin = path.join(repoRoot, 'packages/check/dist/bin/pulsec-check.mjs');
    const lintBin = path.join(repoRoot, 'packages/lint/dist/bin/pulsec-lint.mjs');
    const pulsecBin = path.join(repoRoot, 'dist/bin/pulsec.mjs');
    const compilerCjs = path.join(repoRoot, 'dist/compiler.cjs');
    const dtsCjs = path.join(repoRoot, 'dist/compiler-dts.cjs');

    // 1. Native-only compile succeeds even with TS 7.0.2 in cwd node_modules
    const nativeRes = spawnSync(
      process.execPath,
      ['-e', `const { compile } = require(${JSON.stringify(compilerCjs)}); const r = compile('export const x: number = 1;', { file: 'a.ts' }); console.log(JSON.stringify({ backend: r.backend, code: r.code }));`],
      { cwd: tmp, encoding: 'utf8' },
    );
    assert.equal(nativeRes.status, 0, nativeRes.stderr);
    const nativeOut = JSON.parse(nativeRes.stdout);
    assert.equal(nativeOut.backend, 'pulse');
    assert.ok(nativeOut.code.includes('export const x'));

    // 2. Fallback compile returns structured TYPESCRIPT_UNSUPPORTED_VERSION diagnostic
    const fallbackRes = spawnSync(
      process.execPath,
      [
        '-e',
        `const { compile } = require(${JSON.stringify(compilerCjs)}); const r = compile('export async function* g() { yield 1; }', { file: 'a.ts', target: 'es2015' }); console.log(JSON.stringify(r.diagnostics));`,
      ],
      { cwd: tmp, encoding: 'utf8' },
    );
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    const fbDiags = JSON.parse(fallbackRes.stdout);
    assert.equal(fbDiags[0]?.code, 'TYPESCRIPT_UNSUPPORTED_VERSION');
    assert.match(fbDiags[0]?.message, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/);

    // 3. emitDeclaration fallback returns structured TYPESCRIPT_UNSUPPORTED_VERSION diagnostic
    const dtsRes = spawnSync(
      process.execPath,
      [
        '-e',
        `const { emitDeclaration } = require(${JSON.stringify(dtsCjs)}); const r = emitDeclaration('export const x = (1 + 2);', { file: 'a.ts' }); console.log(JSON.stringify(r.diagnostics));`,
      ],
      { cwd: tmp, encoding: 'utf8' },
    );
    assert.equal(dtsRes.status, 0, dtsRes.stderr);
    const dtsDiags = JSON.parse(dtsRes.stdout);
    assert.equal(dtsDiags[0]?.code, 'TYPESCRIPT_UNSUPPORTED_VERSION');
    assert.match(dtsDiags[0]?.message, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/);

    // 4. pulsec doctor fails cleanly with TS 7.0.2 message
    const doctorFail = spawnSync(process.execPath, [pulsecBin, 'doctor', '--tsconfig', 'tsconfig.json'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.notEqual(doctorFail.status, 0);
    assert.match(doctorFail.stderr, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/);

    // 5. pulsec-check fails cleanly with TS 7.0.2 message (exit 2) when native check-c is disabled
    const checkFail = spawnSync(process.execPath, [checkBin, '-p', 'tsconfig.json'], {
      cwd: tmp,
      env: { ...process.env, PULSEC_CHECK_NO_NATIVE: '1' },
      encoding: 'utf8',
    });
    assert.equal(checkFail.status, 2);
    assert.match(checkFail.stderr, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/);

    // 6. pulsec-lint succeeds on TS 7.0.2 via pulsec-check-c (with --tsconfig, when built) and syntax-only mode (without --tsconfig / --syntax),
    //    and fails cleanly with TS 7.0.2 message (exit 2) when native lint-c is disabled for type-aware --tsconfig runs.
    if (fs.existsSync(path.join(repoRoot, 'packages/check/build/pulsec-check-c'))) {
      const lintNativeOk = spawnSync(process.execPath, [lintBin, '--tsconfig', 'tsconfig.json', 'src'], {
        cwd: tmp,
        encoding: 'utf8',
      });
      assert.equal(lintNativeOk.status, 0, lintNativeOk.stderr);
    }

    const lintSyntaxOk = spawnSync(process.execPath, [lintBin, '--syntax', 'src'], {
      cwd: tmp,
      env: { ...process.env, PULSEC_LINT_NO_NATIVE: '1' },
      encoding: 'utf8',
    });
    assert.equal(lintSyntaxOk.status, 0, lintSyntaxOk.stderr);

    const lintNoTsconfigFail = spawnSync(process.execPath, [lintBin, 'src'], {
      cwd: tmp,
      env: { ...process.env, PULSEC_LINT_NO_NATIVE: '1' },
      encoding: 'utf8',
    });
    assert.equal(lintNoTsconfigFail.status, 2, lintNoTsconfigFail.stderr);
    assert.match(lintNoTsconfigFail.stderr, /--syntax/);

    const lintFail = spawnSync(process.execPath, [lintBin, '--tsconfig', 'tsconfig.json', 'src'], {
      cwd: tmp,
      env: { ...process.env, PULSEC_LINT_NO_NATIVE: '1' },
      encoding: 'utf8',
    });
    assert.equal(lintFail.status, 2);
    assert.match(lintFail.stderr, /TypeScript 5\.9\.3-6\.x is required; found 7\.0\.2/);
    assert.match(lintFail.stderr, /pulsec-check-c/);

    // 7. Setting PULSEC_TS_PATH recovers pulsec-check, pulsec-lint, and pulsec doctor
    const envWithTs6 = { ...process.env, PULSEC_TS_PATH: realTsEntry };
    const checkOk = spawnSync(process.execPath, [checkBin, '-p', 'tsconfig.json'], {
      cwd: tmp,
      env: envWithTs6,
      encoding: 'utf8',
    });
    assert.equal(checkOk.status, 0, checkOk.stderr);

    const lintOk = spawnSync(process.execPath, [lintBin, '--tsconfig', 'tsconfig.json', 'src'], {
      cwd: tmp,
      env: envWithTs6,
      encoding: 'utf8',
    });
    assert.equal(lintOk.status, 0, lintOk.stderr);

    const doctorOk = spawnSync(process.execPath, [pulsecBin, 'doctor', '--tsconfig', 'tsconfig.json'], {
      cwd: tmp,
      env: envWithTs6,
      encoding: 'utf8',
    });
    assert.equal(doctorOk.status, 0, doctorOk.stderr);

    // 8. Adding node_modules/typescript-6 recovers automatically WITHOUT PULSEC_TS_PATH
    fs.symlinkSync(realTsDir, path.join(tmp, 'node_modules', 'typescript-6'), 'dir');
    const checkAlias = spawnSync(process.execPath, [checkBin, '-p', 'tsconfig.json'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(checkAlias.status, 0, checkAlias.stderr);

    const lintAlias = spawnSync(process.execPath, [lintBin, '--tsconfig', 'tsconfig.json', 'src'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(lintAlias.status, 0, lintAlias.stderr);

    const doctorAlias = spawnSync(process.execPath, [pulsecBin, 'doctor', '--tsconfig', 'tsconfig.json'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(doctorAlias.status, 0, doctorAlias.stderr);

    // 9. c-native/build.mjs reports detected TypeScript version when no lib.*.d.ts files exist
    const buildMjs = path.join(repoRoot, 'packages/check/c-native/build.mjs');
    const buildFail = spawnSync(process.execPath, [buildMjs], {
      cwd: tmp,
      env: { ...process.env, PULSEC_TS_LIB: path.join(tmp, 'node_modules', 'typescript', 'lib') },
      encoding: 'utf8',
    });
    assert.notEqual(buildFail.status, 0);
    assert.match(buildFail.stderr, /No lib\.\*\.d\.ts files found/);
    assert.match(buildFail.stderr, /7\.0\.2/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stripTypeScriptTypes ExperimentalWarning is suppressed while other warnings pass through, and details reports usage', () => {
  const compilerCjs = path.join(repoRoot, 'dist/compiler.cjs');
  const script = `
    const { compile } = require(${JSON.stringify(compilerCjs)});
    const fast = compile('export const a: number = 1;', { file: 'a.ts', details: true });
    const stripped = compile('const b: number = 2;', { file: 'b.ts', mode: 'strip', validation: 'strict', details: true });
    process.emitWarning('pulsec-other-warning-sentinel', 'ExperimentalWarning');
    console.log(JSON.stringify({ fast: fast.details, stripped: stripped.details }));
  `;
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /stripTypeScriptTypes/);
  assert.match(res.stderr, /pulsec-other-warning-sentinel/);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.fast.stripTypeScriptTypes, false);
  assert.equal(parsed.stripped.stripTypeScriptTypes, true);
});
