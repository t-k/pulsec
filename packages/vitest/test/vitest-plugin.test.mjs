import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pulsecVitest from '../src/index.mjs';

test('@pulsec/vitest optimizes for Vitest Node/SSR runner with esbuild exclude and skipPlainJs: true', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-root-'));
  try {
    const plugin = pulsecVitest();
    assert.equal(plugin.name, 'pulsec:vitest');
    assert.equal(plugin.enforce, 'pre');
    const cfg = plugin.config({ root: emptyRoot });
    assert.ok(cfg && cfg.esbuild && cfg.esbuild.exclude instanceof RegExp);
    assert.equal(cfg.esbuild.exclude.test('/repo/test/a.test.ts'), true);

    // Plain JS is skipped with zero overhead.
    assert.equal(plugin.transform('export const x = 1;\n', '/repo/src/plain.js'), null);
    assert.equal(plugin.transform('export const x = 1;\n', '/repo/src/plain.mjs'), null);

    // TS/TSX is transformed with source maps enabled by default.
    const out = plugin.transform(
      'export enum Mode { Fast = 1 }\nexport const run = (m: Mode): number => m;\n',
      '/repo/test/sample.test.ts',
    );
    assert.ok(out);
    assert.match(out.code, /Mode/);
    assert.ok(out.map && out.map.version === 3);

    // Cache hit on rerun.
    const out2 = plugin.transform(
      'export enum Mode { Fast = 1 }\nexport const run = (m: Mode): number => m;\n',
      '/repo/test/sample.test.ts',
    );
    assert.equal(out2.code, out.code);
    assert.equal(plugin.__pulsecStats.hits, 1);

    // Vite 8+ / Rolldown native OXC config
    const v8Cfg = plugin.config.call({ meta: { viteVersion: '8.0.0' } }, { root: emptyRoot });
    assert.ok(v8Cfg && v8Cfg.oxc && v8Cfg.oxc.exclude instanceof RegExp);
    assert.equal('esbuild' in v8Cfg, false);
    const disV8 = pulsecVitest({ disableBuiltinTransform: true });
    assert.deepEqual(disV8.config.call({ meta: { viteVersion: '8.0.0' } }, { root: emptyRoot }), { oxc: false });
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});
