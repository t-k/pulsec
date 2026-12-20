import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const binPath = fileURLToPath(new URL('../dist/bin/pulsec-bundle.mjs', import.meta.url));

test('pulsec-bundle CLI: --help/-h, unknown option exits 2, clean errors without stack trace', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bundle-cli-'));
  try {
    const entry = path.join(tmp, 'a.ts');
    const outDir = path.join(tmp, 'out');
    fs.writeFileSync(entry, 'export const answer: number = 42;\n');

    // --help and -h
    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [binPath, flag], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Usage: pulsec-bundle/);
      assert.equal(res.stderr, '');
    }

    // Unknown option -> exit 2, clean error message, no stack trace
    const bogus = spawnSync(process.execPath, [binPath, entry, '--bogus', '--outdir', outDir], { encoding: 'utf8' });
    assert.equal(bogus.status, 2);
    assert.match(bogus.stderr, /--bogus/);
    assert.doesNotMatch(bogus.stderr, /\n\s+at\s+/);

    // No entries -> exit 2, clean error message, no stack trace
    const noEntry = spawnSync(process.execPath, [binPath], { encoding: 'utf8' });
    assert.equal(noEntry.status, 2);
    assert.match(noEntry.stderr, /missing entry/i);
    assert.doesNotMatch(noEntry.stderr, /\n\s+at\s+/);

    // Missing entry file -> non-zero, clean error message without stack trace
    const missing = spawnSync(process.execPath, [binPath, path.join(tmp, 'nope.ts')], { encoding: 'utf8' });
    assert.notEqual(missing.status, 0);
    assert.ok(missing.stderr.trim().length > 0);
    assert.doesNotMatch(missing.stderr, /\n\s+at\s+/);

    // Valid bundle with --define:KEY=VALUE and --external:pkg works
    const ok = spawnSync(process.execPath, [binPath, entry, '--define:FOO=1', '--external:node:fs'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /42/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
