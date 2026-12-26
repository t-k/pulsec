import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pulsec = require(rootDir);
const minifier = require(path.join(rootDir, 'packages/minifier/dist/index.cjs'));
const analyzer = require(path.join(rootDir, 'packages/analyzer/dist/index.cjs'));
const dts = require(path.join(rootDir, 'packages/dts/dist/index.cjs'));
const bundler = require(path.join(rootDir, 'packages/bundler/dist/index.cjs'));
const checkBin = path.join(rootDir, 'packages/check/build/pulsec-check-c');

test('native compile, minifier, analyzer, dts, and bundler handle embedded NUL bytes without truncation or crashes', (t) => {
  const validWithNul = 'import { a } from "./x";\nconst s = "he\0llo"; // c\0mt\nexport const n: number = 1;\nexport const r: RegExp = /[\0]/;\n';

  const compiled = pulsec.compile(validWithNul, { filename: 'nul.ts' });
  assert.equal(typeof compiled.code, 'string');
  assert.ok(compiled.code.includes('\0'), 'compile must preserve NUL inside literals');
  assert.ok(compiled.code.includes('export const r ='), 'compile must not truncate at NUL');

  const minified = minifier.minify(compiled.code, { filename: 'nul.js' });
  assert.equal(typeof minified.code, 'string');
  assert.ok(minified.code.includes('\0'), 'minifier must preserve NUL inside literals');

  const analyzed = analyzer.analyzeModule(validWithNul, 'nul.ts');
  assert.equal(analyzed.imports.length, 1);
  assert.equal(analyzed.exports.length, 2);

  const emitted = dts.emitDeclaration(validWithNul, { filename: 'nul.ts' });
  assert.equal(typeof emitted.code, 'string');
  assert.equal(emitted.diagnostics.length, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-nul-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(entry, 'export const s: string = "he\0llo";\nexport const tail = 42;\n');
  const bundled = bundler.bundle({ entry });
  assert.equal(typeof bundled.code, 'string');
  assert.ok(bundled.code.includes('\0'), 'bundler must preserve NUL inside string literals');
  assert.ok(bundled.code.includes('42'), 'bundler must not truncate at NUL');

  // Malformed input with leading/trailing NULs must never crash native code
  const broken = '\0\0\0export const x = 1;\0';
  const brokenCompiled = pulsec.compile(broken, { filename: 'broken.ts' });
  assert.ok(Array.isArray(brokenCompiled.diagnostics) && brokenCompiled.diagnostics.length > 0);
  const brokenDts = dts.emitDeclaration(broken, { filename: 'broken.ts' });
  assert.ok(Array.isArray(brokenDts.diagnostics) && brokenDts.diagnostics.length > 0);
});

const skipCheckBin = !fs.existsSync(checkBin) && !(process.env.CI && process.platform !== 'win32') ? 'pulsec-check-c binary not built' : false;
test('pulsec-check-c declines raw NUL bytes in source files and tsconfig cleanly with exit 2', { skip: skipCheckBin }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-nul-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, 'tsconfig.json');
  fs.writeFileSync(cfg, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] }));
  fs.writeFileSync(path.join(dir, 'a.ts'), Buffer.from('export const a = "\x00";\n'));

  const chk = spawnSync(checkBin, ['check', '-p', cfg], { encoding: 'utf8' });
  assert.equal(chk.status, 2);
  assert.match(chk.stderr, /a\.ts: raw NUL byte at offset 18/);

  const lnt = spawnSync(checkBin, ['lint', '-p', cfg], { encoding: 'utf8' });
  assert.equal(lnt.status, 2);
  assert.match(lnt.stderr, /a\.ts: raw NUL byte at offset 18/);

  fs.writeFileSync(cfg, Buffer.from('{"compilerOptions":{"strict":true},\x00"include":["*.ts"]}'));
  const chkCfg = spawnSync(checkBin, ['check', '-p', cfg], { encoding: 'utf8' });
  assert.equal(chkCfg.status, 2);
});
