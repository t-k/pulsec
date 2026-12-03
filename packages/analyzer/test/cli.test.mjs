import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const binPath = fileURLToPath(new URL('../bin/pulsec-analyze.mjs', import.meta.url));

test('CLI: --json, --cycles, --unused, --affected', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-analyze-cli-'));
  try {
    fs.writeFileSync(path.join(tmp, 'entry.ts'), `import { used } from './a.js'; export const main = used;\n`);
    fs.writeFileSync(path.join(tmp, 'a.ts'), `import { b } from './b.js'; export const used = b; export const unused = 1;\n`);
    fs.writeFileSync(path.join(tmp, 'b.ts'), `export const b = 2;\n`);

    const entry = path.join(tmp, 'entry.ts');
    const bFile = path.join(tmp, 'b.ts');

    // --json
    const jsonRes = spawnSync(process.execPath, [binPath, '--json', entry], { encoding: 'utf8' });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(Object.keys(parsed.nodes).length, 3);

    // --cycles (none -> exit 0)
    const cycRes = spawnSync(process.execPath, [binPath, '--cycles', '--json', entry], { encoding: 'utf8' });
    assert.equal(cycRes.status, 0);
    assert.deepEqual(JSON.parse(cycRes.stdout).cycles, []);

    // --unused
    const unusedRes = spawnSync(process.execPath, [binPath, '--unused', '--json', entry], { encoding: 'utf8' });
    assert.equal(unusedRes.status, 0);
    const unused = JSON.parse(unusedRes.stdout).unused;
    assert.equal(unused.length, 1);
    assert.equal(unused[0].name, 'unused');

    // --affected
    const affRes = spawnSync(process.execPath, [binPath, '--affected', bFile, '--json', entry], { encoding: 'utf8' });
    assert.equal(affRes.status, 0);
    assert.equal(JSON.parse(affRes.stdout).affected.length, 3);

    // Introduce cycle -> exit 1
    fs.writeFileSync(path.join(tmp, 'b.ts'), `import { used } from './a.js'; export const b = used;\n`);
    const cycFail = spawnSync(process.execPath, [binPath, '--cycles', '--json', entry], { encoding: 'utf8' });
    assert.equal(cycFail.status, 1);
    assert.equal(JSON.parse(cycFail.stdout).cycles.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
