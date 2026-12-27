import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '../dist/bin/pulsec-dts.mjs');

test('pulsec-dts CLI bundles with --tsconfig and --external and emits project with --out-dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-dts-cli-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/dep.ts'), 'export type Id = string;\n');
    fs.writeFileSync(
      path.join(tmp, 'src/index.ts'),
      'import type { Id } from "./dep";\nexport const id: Id = "a";\n',
    );
    const outFile = path.join(tmp, 'dist/index.d.ts');

    execFileSync(process.execPath, [cliPath, '--bundle', '--out', outFile, path.join(tmp, 'src/index.ts')], {
      stdio: 'pipe',
    });
    const bundled = fs.readFileSync(outFile, 'utf8');
    assert.match(bundled, /type Id = string/);
    assert.match(bundled, /export declare const id: Id/);

    const outDir = path.join(tmp, 'types');
    execFileSync(process.execPath, [cliPath, '--out-dir', outDir, '--root-dir', path.join(tmp, 'src'), path.join(tmp, 'src')], {
      stdio: 'pipe',
    });
    assert.ok(fs.existsSync(path.join(outDir, 'dep.d.ts')));
    assert.ok(fs.existsSync(path.join(outDir, 'index.d.ts')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('root pulsec-dts CLI checks case collisions before emitting declarations', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-cli-case-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const outDir = path.join(tmp, 'types');
  fs.writeFileSync(path.join(tmp, 'Foo.ts'), 'export type A = string;\n');
  fs.writeFileSync(path.join(tmp, 'foo.tsx'), 'export type B = number;\n');
  const cli = path.resolve(__dirname, '../../../dist/bin/pulsec-dts.mjs');
  const run = () => execFileSync(process.execPath, [cli, '--out-dir', outDir, tmp], { stdio: 'pipe' });
  if (fs.existsSync(path.join(tmp, 'foo.ts'))) {
    assert.throws(run, /Output path collision/);
    assert.deepEqual(fs.readdirSync(outDir), []);
  } else {
    run();
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['Foo.d.ts', 'foo.d.ts']);
  }
});

test('root pulsec-dts CLI rejects aliased output directories before writing any declarations', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-cli-alias-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, 'src');
  const out = path.join(tmp, 'types');
  for (const dir of ['a', 'b']) {
    fs.mkdirSync(path.join(src, dir), { recursive: true });
    fs.writeFileSync(path.join(src, dir, 'model.ts'), `export type Model = "${dir}";`);
  }
  fs.writeFileSync(path.join(src, '0.ts'), 'export type First = number;');
  fs.mkdirSync(path.join(out, 'a'), { recursive: true });
  fs.symlinkSync(path.join(out, 'a'), path.join(out, 'b'), 'junction');
  const cli = path.resolve(__dirname, '../../../dist/bin/pulsec-dts.mjs');
  assert.throws(() => execFileSync(process.execPath, [cli, '--out-dir', out, src], { stdio: 'pipe' }), /Output path collision/);
  assert.deepEqual(fs.readdirSync(path.join(out, 'a')), []);
  assert.equal(fs.existsSync(path.join(out, '0.d.ts')), false);
});

test('root CLI rejects hard-linked outputs before writing', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-cli-links-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'types');
  fs.mkdirSync(out);
  for (const name of ['first', 'x', 'y']) {
    fs.writeFileSync(path.join(tmp, name + '.ts'), `export type T = "${name}";`);
  }
  fs.writeFileSync(path.join(out, 'x.d.ts'), 'original');
  fs.linkSync(path.join(out, 'x.d.ts'), path.join(out, 'y.d.ts'));
  const cli = path.resolve(__dirname, '../../../dist/bin/pulsec-dts.mjs');
  assert.throws(() => execFileSync(process.execPath, [cli, '--out-dir', out, tmp], { stdio: 'pipe' }), /Output path collision/);
  assert.equal(fs.readFileSync(path.join(out, 'x.d.ts'), 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(out, 'first.d.ts')), false);
});
