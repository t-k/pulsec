import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pulsecVitest from '../dist/index.mjs';

test('@pulsec/vitest resolves the project from test.root, then root, then the working directory', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-roots-')));
  const cwd = process.cwd();
  try {
    // A project whose tsconfig keeps the built-in transform on, next to two that do not.
    for (const [name, define] of [['legacy', false], ['modern', true]]) {
      fs.mkdirSync(path.join(tmp, name));
      fs.writeFileSync(path.join(tmp, name, 'tsconfig.json'), JSON.stringify({ compilerOptions: { useDefineForClassFields: define } }));
    }
    const legacy = path.join(tmp, 'legacy');
    const modern = path.join(tmp, 'modern');
    const keepsBuiltin = config => pulsecVitest().config(config) === undefined;
    assert.equal(keepsBuiltin({ root: modern, test: { root: legacy } }), true);
    assert.equal(keepsBuiltin({ root: legacy, test: { root: modern } }), false);
    assert.equal(keepsBuiltin({ root: legacy }), true);
    process.chdir(legacy);
    assert.equal(keepsBuiltin({}), true);
    assert.equal(keepsBuiltin(undefined), true);
    assert.equal(keepsBuiltin({ test: { root: '../modern' } }), false);

    // An explicit tsconfig path is relative to the same root.
    const plugin = pulsecVitest({ tsconfig: 'tsconfig.json' });
    plugin.config({ root: modern, test: { root: legacy } });
    plugin.configResolved({ root: modern, test: { root: legacy } });
    assert.equal(plugin.config({ root: modern, test: { root: legacy } }), undefined);
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
