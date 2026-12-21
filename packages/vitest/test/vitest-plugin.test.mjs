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

test('@pulsec/vitest Solid mode configures browser resolve.conditions, resolve.dedupe, configEnvironment, and defaults target to esnext', () => {
  const SOLID_DEDUPE = ['solid-js', 'solid-js/web', 'solid-js/store', 'solid-js/html', 'solid-js/h'];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-solid-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', jsx: 'preserve', jsxImportSource: 'solid-js' },
    }));

    // Non-solid modes have NO configEnvironment hook and must not touch resolve.conditions / resolve.dedupe.
    for (const opts of [undefined, {}, { jsx: 'react-jsx' }]) {
      const nonSolid = pulsecVitest(opts);
      assert.equal(nonSolid.configEnvironment, undefined);
      const nonSolidCfg = nonSolid.config({ root: tmp }, { command: 'serve', mode: 'test' });
      assert.equal(nonSolidCfg && nonSolidCfg.resolve, undefined);
    }

    // Omitted resolve.conditions: preserve Vite's default client conditions with Solid's conditions first.
    const solidPlugin = pulsecVitest({ jsx: 'solid' });
    assert.equal(typeof solidPlugin.configEnvironment, 'function');

    const defaultCfg = solidPlugin.config({ root: tmp });
    assert.deepEqual(defaultCfg.resolve, {
      dedupe: SOLID_DEDUPE,
      conditions: ['solid', 'development', 'browser', 'module'],
    });

    const serveCfg = solidPlugin.config({ root: tmp }, { command: 'serve', mode: 'test' });
    assert.deepEqual(serveCfg.resolve, {
      dedupe: SOLID_DEDUPE,
      conditions: ['solid', 'development', 'browser', 'module'],
    });

    // Serve with mode: 'production' and client build get ['solid', 'browser', 'module', 'production'].
    const serveProdCfg = solidPlugin.config({ root: tmp }, { command: 'serve', mode: 'production' });
    assert.deepEqual(serveProdCfg.resolve, {
      dedupe: SOLID_DEDUPE,
      conditions: ['solid', 'browser', 'module', 'production'],
    });

    const buildCfg = solidPlugin.config({ root: tmp }, { command: 'build', mode: 'production', isSsrBuild: false });
    assert.deepEqual(buildCfg.resolve, {
      dedupe: SOLID_DEDUPE,
      conditions: ['solid', 'browser', 'module', 'production'],
    });

    // SSR build does not add resolve.conditions override (still provides resolve.dedupe).
    const ssrCfg = solidPlugin.config({ root: tmp }, { command: 'build', isSsrBuild: true });
    assert.equal(ssrCfg.resolve.conditions, undefined);
    assert.deepEqual(ssrCfg.resolve.dedupe, SOLID_DEDUPE);

    // Existing resolve.conditions array: places 'solid' and 'browser' BEFORE 'node' without duplicates.
    const nodeFirstCfg = solidPlugin.config(
      { root: tmp, resolve: { conditions: ['node', 'import'] } },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(nodeFirstCfg.resolve.conditions, ['solid', 'development', 'browser', 'node', 'import']);
    assert.ok(nodeFirstCfg.resolve.conditions.indexOf('browser') < nodeFirstCfg.resolve.conditions.indexOf('node'));

    const dedupInput = { root: tmp, resolve: { conditions: ['browser'], dedupe: ['solid-js'] } };
    const dedupCfg = solidPlugin.config(
      dedupInput,
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(dedupCfg.resolve, {
      dedupe: ['solid-js/web', 'solid-js/store', 'solid-js/html', 'solid-js/h'],
      conditions: ['solid', 'development'],
    });
    assert.deepEqual(dedupInput.resolve.conditions, ['browser']);

    const fullDupCfg = solidPlugin.config(
      { root: tmp, resolve: { conditions: ['solid', 'development', 'browser'], dedupe: [...SOLID_DEDUPE] } },
      { command: 'serve', mode: 'test' },
    );
    assert.equal(fullDupCfg.resolve, undefined);

    const prodExistingInput = { root: tmp, resolve: { conditions: ['custom'], dedupe: [...SOLID_DEDUPE] } };
    const prodExistingCfg = solidPlugin.config(
      prodExistingInput,
      { command: 'build', mode: 'production', isSsrBuild: false },
    );
    assert.deepEqual(prodExistingCfg.resolve, { conditions: ['solid', 'browser'] });
    assert.deepEqual(prodExistingInput.resolve.conditions, ['custom']);

    // Vitest 4+ configEnvironment('ssr', ...) ALWAYS places 'solid' and 'browser' BEFORE 'node'.
    const vitestEnvPlugin = pulsecVitest({ jsx: 'solid' });
    const ssrEnvInput = { resolve: { conditions: ['node', 'import'] } };
    const ssrEnvRes = vitestEnvPlugin.configEnvironment('ssr', ssrEnvInput);
    assert.deepEqual(ssrEnvRes, {
      resolve: { conditions: ['solid', 'development', 'browser', 'node', 'import'] },
    });
    assert.ok(ssrEnvRes.resolve.conditions.indexOf('solid') < ssrEnvRes.resolve.conditions.indexOf('node'));
    assert.ok(ssrEnvRes.resolve.conditions.indexOf('browser') < ssrEnvRes.resolve.conditions.indexOf('node'));
    // Original input conditions array cleared so Vite mergeConfig keeps front-priority order without duplicates.
    assert.deepEqual(ssrEnvInput.resolve.conditions, []);

    // Omitted conditions in configEnvironment initializes with trailing client defaults.
    assert.deepEqual(
      vitestEnvPlugin.configEnvironment('ssr', {}),
      { resolve: { conditions: ['solid', 'development', 'browser', 'module'] } },
    );
    assert.deepEqual(
      vitestEnvPlugin.configEnvironment('client', { mode: 'production' }),
      { resolve: { conditions: ['solid', 'browser', 'module', 'production'] } },
    );

    // Explicit SSR build flags still opt out.
    assert.equal(vitestEnvPlugin.configEnvironment('ssr', {}, { isSsrBuild: true }), undefined);
    assert.equal(vitestEnvPlugin.configEnvironment('ssr', { build: { ssr: true } }), undefined);

    // `build --mode development`: config() and configEnvironment('client', ...) agree on 'development'
    // and never emit both 'development' and 'production'.
    const buildDevPlugin = pulsecVitest({ jsx: 'solid' });
    const buildDevCfg = buildDevPlugin.config({ root: tmp }, { command: 'build', mode: 'development', isSsrBuild: false });
    const buildDevEnv = buildDevPlugin.configEnvironment('client', {});
    assert.deepEqual(buildDevCfg.resolve.conditions, ['solid', 'development', 'browser', 'module']);
    assert.deepEqual(buildDevEnv, { resolve: { conditions: ['solid', 'development', 'browser', 'module'] } });
    assert.equal(buildDevCfg.resolve.conditions.includes('production'), false);
    assert.equal(buildDevEnv.resolve.conditions.includes('production'), false);

    // Already-ordered conditions in configEnvironment return undefined without mutating config.resolve.conditions.
    const orderedEnvInput = { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } };
    assert.equal(vitestEnvPlugin.configEnvironment('ssr', orderedEnvInput), undefined);
    assert.deepEqual(orderedEnvInput.resolve.conditions, ['solid', 'development', 'browser', 'node']);

    // Frozen resolve object and getter-only conditions must NOT throw TypeError.
    const frozenResolve = Object.freeze({ conditions: ['node'] });
    const frozenCfg = vitestEnvPlugin.config({ root: tmp, resolve: frozenResolve }, { command: 'serve', mode: 'test' });
    assert.deepEqual(frozenCfg.resolve.conditions, ['solid', 'development', 'browser', 'node']);
    assert.deepEqual(frozenResolve.conditions, ['node']);
    const frozenEnvRes = vitestEnvPlugin.configEnvironment('ssr', { resolve: frozenResolve });
    assert.deepEqual(frozenEnvRes, { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } });
    assert.deepEqual(frozenResolve.conditions, ['node']);

    const getterResolve = {};
    Object.defineProperty(getterResolve, 'conditions', {
      get() { return ['node']; },
      enumerable: true,
    });
    const getterCfg = vitestEnvPlugin.config({ root: tmp, resolve: getterResolve }, { command: 'serve', mode: 'test' });
    assert.deepEqual(getterCfg.resolve.conditions, ['solid', 'development', 'browser', 'node']);
    const getterEnvRes = vitestEnvPlugin.configEnvironment('ssr', { resolve: getterResolve });
    assert.deepEqual(getterEnvRes, { resolve: { conditions: ['solid', 'development', 'browser', 'node'] } });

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

test('@pulsec/vitest Solid mode inlines Solid JSX node_modules packages, excludes from oxc/esbuild, configures optimizeDeps, and transforms pnpm .jsx files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-vitest-solid-nm-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'vitest-solid-app',
      dependencies: {
        '@solidjs/router': '1.0.0',
        'solid-js': '1.9.0',
        'some-react-pkg': '1.0.0',
      },
    }));

    // pnpm layout for @solidjs/router
    const pnpmRouterDir = path.join(tmp, 'node_modules', '.pnpm', '@solidjs+router@1.0.0', 'node_modules', '@solidjs', 'router');
    const pnpmRouterSub = path.join(pnpmRouterDir, 'dist', 'routers');
    fs.mkdirSync(pnpmRouterSub, { recursive: true });
    fs.writeFileSync(path.join(pnpmRouterDir, 'package.json'), JSON.stringify({
      name: '@solidjs/router',
      exports: { '.': { solid: './dist/index.jsx', default: './dist/index.js' } },
    }));
    // Symlink standard node_modules/@solidjs/router -> pnpm store path
    fs.mkdirSync(path.join(tmp, 'node_modules', '@solidjs'), { recursive: true });
    fs.symlinkSync(pnpmRouterDir, path.join(tmp, 'node_modules', '@solidjs', 'router'), 'dir');

    const pnpmRouterFile = path.join(pnpmRouterSub, 'components.jsx');
    const stdRouterFile = path.join(tmp, 'node_modules', '@solidjs', 'router', 'dist', 'routers', 'components.jsx');
    const routerCode = 'export const RouteView = (props) => <main>{props.children}</main>;\n';
    fs.writeFileSync(pnpmRouterFile, routerCode);

    // solid-js uses .js under "solid" condition -> must stay external/deduped, NOT inlined
    const solidJsDir = path.join(tmp, 'node_modules', 'solid-js');
    fs.mkdirSync(solidJsDir, { recursive: true });
    fs.writeFileSync(path.join(solidJsDir, 'package.json'), JSON.stringify({
      name: 'solid-js',
      exports: { '.': { solid: './dist/solid.js' } },
    }));

    // React package in node_modules -> skipped
    const reactPkgDir = path.join(tmp, 'node_modules', 'some-react-pkg');
    fs.mkdirSync(reactPkgDir, { recursive: true });
    fs.writeFileSync(path.join(reactPkgDir, 'package.json'), JSON.stringify({
      name: 'some-react-pkg',
      main: './index.jsx',
    }));
    const reactPkgFile = path.join(reactPkgDir, 'index.jsx');
    fs.writeFileSync(reactPkgFile, 'export const ReactComp = () => <div/>;\n');

    const plugin = pulsecVitest({ jsx: 'solid' });
    const cfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'serve', mode: 'test' },
    );

    assert.deepEqual(cfg.ssr, { noExternal: ['@solidjs/router'] });
    assert.deepEqual(cfg.test, { server: { deps: { inline: ['@solidjs/router'] } } });
    assert.deepEqual(cfg.optimizeDeps, { exclude: ['@solidjs/router'] });
    assert.ok(cfg.oxc && cfg.oxc.exclude instanceof RegExp);
    assert.equal(cfg.oxc.exclude.test(stdRouterFile), true);
    assert.equal(cfg.oxc.exclude.test(pnpmRouterFile), true);
    assert.equal(cfg.oxc.exclude.test(reactPkgFile), false);

    // Nested node_modules inside Solid package must NOT be excluded from oxc or transformed
    const nestedReactDir = path.join(pnpmRouterDir, 'node_modules', 'react-widget');
    fs.mkdirSync(nestedReactDir, { recursive: true });
    fs.writeFileSync(path.join(nestedReactDir, 'package.json'), JSON.stringify({
      name: 'react-widget',
      main: './index.jsx',
    }));
    const nestedReactFile = path.join(nestedReactDir, 'index.jsx');
    fs.writeFileSync(nestedReactFile, 'export const Widget = () => <div/>;\n');
    assert.equal(cfg.oxc.exclude.test(nestedReactFile), false);
    assert.equal(plugin.transform('export const Widget = () => <div/>;\n', nestedReactFile), null);

    // disableBuiltinTransform: false must NOT inject optimizeDeps
    const keepBuiltinCfg = pulsecVitest({ jsx: 'solid', disableBuiltinTransform: false }).config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp },
      { command: 'serve', mode: 'test' },
    );
    assert.equal(keepBuiltinCfg.optimizeDeps, undefined);

    // options.include / options.exclude skip optimizeDeps, ssr.noExternal, and test.server.deps.inline consistently
    for (const filterOpt of [{ include: /src/ }, { exclude: /vendor/ }]) {
      const filteredCfg = pulsecVitest({ jsx: 'solid', ...filterOpt }).config.call(
        { meta: { viteVersion: '8.3.5' } },
        { root: tmp },
        { command: 'serve', mode: 'test' },
      );
      assert.equal(filteredCfg.oxc, undefined);
      assert.equal(filteredCfg.optimizeDeps, undefined);
      assert.equal(filteredCfg.ssr, undefined);
      assert.equal(filteredCfg.test, undefined);
    }

    // Preserves existing ssr.noExternal (string/RegExp/array) and test.server.deps.inline without duplicating
    const mergedCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      {
        root: tmp,
        ssr: { noExternal: ['my-ssr-pkg'] },
        test: { server: { deps: { inline: ['my-inline-pkg'] } } },
        optimizeDeps: { exclude: ['my-opt-pkg'] },
      },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(mergedCfg.ssr, { noExternal: ['@solidjs/router'] });
    assert.deepEqual(mergedCfg.test, { server: { deps: { inline: ['@solidjs/router'] } } });
    assert.deepEqual(mergedCfg.optimizeDeps, { exclude: ['@solidjs/router'] });

    const strSsrCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp, ssr: { noExternal: 'my-ssr-pkg' } },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(strSsrCfg.ssr, { noExternal: ['@solidjs/router'] });

    const reSsrCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      { root: tmp, ssr: { noExternal: /^other-/ } },
      { command: 'serve', mode: 'test' },
    );
    assert.deepEqual(reSsrCfg.ssr, { noExternal: ['@solidjs/router'] });

    // Does NOT override ssr.noExternal: true or test.server.deps.inline: true
    const keepTrueCfg = plugin.config.call(
      { meta: { viteVersion: '8.3.5' } },
      {
        root: tmp,
        ssr: { noExternal: true },
        test: { server: { deps: { inline: true } } },
      },
      { command: 'serve', mode: 'test' },
    );
    assert.equal(keepTrueCfg.ssr, undefined);
    assert.equal(keepTrueCfg.test, undefined);

    // Actual transform() produces Solid DOM output (not react/jsx-runtime) for both pnpm and symlinked paths
    const outPnpm = plugin.transform(routerCode, pnpmRouterFile);
    assert.ok(outPnpm);
    assert.match(outPnpm.code, /solid-js\/web/);
    assert.doesNotMatch(outPnpm.code, /react\/jsx-runtime/);

    const outStd = plugin.transform(routerCode, stdRouterFile);
    assert.ok(outStd);
    assert.match(outStd.code, /solid-js\/web/);
    assert.doesNotMatch(outStd.code, /react\/jsx-runtime/);

    // React package stays skipped
    assert.equal(plugin.transform('export const ReactComp = () => <div/>;\n', reactPkgFile), null);

    // Non-solid mode does not touch ssr.noExternal, test.server.deps.inline, or optimizeDeps
    const plain = pulsecVitest();
    const plainCfg = plain.config.call({ meta: { viteVersion: '8.3.5' } }, { root: tmp }, { command: 'serve', mode: 'test' });
    assert.equal(plainCfg.ssr, undefined);
    assert.equal(plainCfg.test, undefined);
    assert.equal(plainCfg.optimizeDeps, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
