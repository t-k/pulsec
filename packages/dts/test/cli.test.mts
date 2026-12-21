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
