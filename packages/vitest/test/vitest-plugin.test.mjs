import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pulsecVitest from '../dist/index.mjs';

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

test('@pulsec/vitest Solid mode configures browser resolve.conditions and defaults target to esnext', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-solid-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', jsx: 'preserve', jsxImportSource: 'solid-js' },
    }));

    // Non-solid mode must not touch resolve.conditions.
    const nonSolidCfg = pulsecVitest().config({ root: tmp }, { command: 'serve', mode: 'test' });
    assert.equal(nonSolidCfg && nonSolidCfg.resolve, undefined);

    // Omitted resolve.conditions: preserve Vite's default client conditions alongside Solid's browser condition.
    const solidPlugin = pulsecVitest({ jsx: 'solid' });
    const defaultCfg = solidPlugin.config({ root: tmp });
    assert.deepEqual(defaultCfg.resolve, { conditions: ['module', 'browser', 'development'] });

    const serveCfg = solidPlugin.config({ root: tmp }, { command: 'serve', mode: 'test' });
    assert.deepEqual(serveCfg.resolve, { conditions: ['module', 'browser', 'development'] });

    // Serve with mode: 'production' and client build get ['module', 'browser', 'production'].
    const serveProdCfg = solidPlugin.config({ root: tmp }, { command: 'serve', mode: 'production' });
    assert.deepEqual(serveProdCfg.resolve, { conditions: ['module', 'browser', 'production'] });

    const buildCfg = solidPlugin.config({ root: tmp }, { command: 'build', mode: 'production', isSsrBuild: false });
    assert.deepEqual(buildCfg.resolve, { conditions: ['module', 'browser', 'production'] });

    // SSR build does not add resolve.conditions override.
    const ssrCfg = solidPlugin.config({ root: tmp }, { command: 'build', isSsrBuild: true });
    assert.equal(ssrCfg.resolve, undefined);

    // Existing resolve.conditions array: appends only missing Solid conditions without duplicates.
    const dedupCfg = solidPlugin.config(
      { root: tmp, resolve: { conditions: ['browser'] } },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(dedupCfg.resolve, { conditions: ['development'] });

    const fullDupCfg = solidPlugin.config(
      { root: tmp, resolve: { conditions: ['browser', 'development'] } },
      { command: 'serve', mode: 'test' },
    );
    assert.equal(fullDupCfg.resolve, undefined);

    const prodExistingCfg = solidPlugin.config(
      { root: tmp, resolve: { conditions: ['custom'] } },
      { command: 'build', mode: 'production', isSsrBuild: false },
    );
    assert.deepEqual(prodExistingCfg.resolve, { conditions: ['browser'] });

    // Succeeds against tsconfig target: "ES2022" without needing explicit target: "esnext".
    const out = solidPlugin.transform('export const App = () => <section>Ok</section>;\n', path.join(tmp, 'App.tsx'));
    assert.ok(out);
    assert.match(out.code, /solid-js\/web/);

    // Explicit target: 'es2022' is respected and fails with actionable target message.
    const badTarget = pulsecVitest({ jsx: 'solid', target: 'es2022' });
    badTarget.config({ root: tmp }, { command: 'serve', mode: 'test' });
    assert.throws(
      () => badTarget.transform('export const App = () => <section>Ok</section>;\n', path.join(tmp, 'App.tsx')),
      /SOLID_JSX_UNSUPPORTED.*target: "esnext"/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
