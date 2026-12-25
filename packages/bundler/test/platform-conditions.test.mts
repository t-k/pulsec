// The package entry that a bare specifier takes for every platform, condition and way of asking.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { bundle, createBundler } = require('../dist/index.cjs');
const CLI = fileURLToPath(new URL('../dist/bin/pulsec-bundle.mjs', import.meta.url));

const PLATFORMS = [undefined, 'node', 'browser', 'neutral'] as const;
type Kind = 'import' | 'require';

/** Each file of the package exports its own name, so the value tells which one was taken. */
function project(manifest: Record<string, unknown>, kind: Kind, names: string[]): Record<string, string> {
  return {
    'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', ...manifest }),
    ...Object.fromEntries(names.map((name) => [`node_modules/pkg/${name}.js`, `exports.taken = ${JSON.stringify(name)};\n`])),
    'use.cjs': 'exports.taken = require("pkg").taken;\n',
    'main.mjs': kind === 'import' ? 'import p from "pkg";\nexport const taken = p.taken;\n' : 'import p from "./use.cjs";\nexport const taken = p.taken;\n',
  };
}

function taken(files: Record<string, string>, options: Record<string, unknown>): string {
  const { code } = bundle({ entry: 'main.mjs', files, format: 'cjs', ...options });
  const module = { exports: {} as { taken?: string } };
  vm.runInNewContext(code, { module, exports: module.exports, require: () => assert.fail(`external in:\n${code}`) });
  return module.exports.taken!;
}

/** The main field that the documentation promises. */
function expectedField(fields: string[], platform: string | undefined, kind: Kind): string {
  const order = [...(platform === 'browser' ? ['browser'] : []), ...(kind === 'import' ? ['module', 'main'] : ['main', 'module'])];
  return order.find((name) => fields.includes(name)) ?? 'index';
}

test('main fields: every platform, set of fields and kind of request', () => {
  const all = ['browser', 'module', 'main'];
  for (let mask = 0; mask < 8; mask++) {
    const fields = all.filter((_, i) => mask & (1 << i));
    const manifest = Object.fromEntries(fields.map((name) => [name, `./${name}.js`]));
    for (const platform of PLATFORMS) {
      for (const kind of ['import', 'require'] as const) {
        for (const format of ['cjs', 'iife'] as const) {
          const files = project(manifest, kind, [...all, 'index']);
          if (format === 'iife') files['main.mjs'] += 'module.exports.taken = taken;\n';
          assert.equal(taken(files, { platform, format }), expectedField(fields, platform, kind), `${fields} ${platform} ${kind} ${format}`);
        }
      }
    }
  }
});

test('exports conditions: every platform, order and kind of request', () => {
  const names = ['browser', 'node', 'module', 'import', 'require', 'custom', 'default'];
  const active = (platform: string | undefined, kind: Kind, conditions: string[]) => new Set([
    'default', kind, ...conditions,
    ...(platform === 'browser' ? ['browser'] : platform === 'neutral' ? [] : ['node']),
    ...(platform !== 'neutral' && kind === 'import' ? ['module'] : []),
  ]);
  for (let turn = 0; turn < names.length; turn++) {
    // `default` ends the search, so it stays last. The first key that is active decides.
    const keys = [...names.slice(0, -1).slice(turn), ...names.slice(0, -1).slice(0, turn), 'default'];
    for (const shape of ['root', 'subpath', 'nested'] as const) {
      const targets = Object.fromEntries(keys.map((key) => [key, `./${key}.js`]));
      const exports = shape === 'root' ? targets : { '.': shape === 'nested' ? { types: './none.d.ts', default: targets } : targets };
      for (const platform of PLATFORMS) {
        for (const kind of ['import', 'require'] as const) {
          for (const conditions of [undefined, [], ['custom'], ['unknown', 'custom']]) {
            const on = active(platform, kind, conditions ?? []);
            const label = `${keys} ${shape} ${platform} ${kind} ${conditions}`;
            assert.equal(taken(project({ exports, browser: './browser.js' }, kind, names), { platform, conditions }), keys.find((key) => on.has(key)), label);
          }
        }
      }
    }
  }
});

test('imports of a package follow the same conditions', () => {
  const files = {
    'package.json': JSON.stringify({ name: 'app', imports: { '#env': { browser: './b.mjs', custom: './c.mjs', default: './d.mjs' } } }),
    'main.mjs': 'export { taken } from "#env";\n',
    ...Object.fromEntries(['b', 'c', 'd'].map((n) => [`${n}.mjs`, `export const taken = "${n}";\n`])),
  };
  assert.equal(taken(files, {}), 'd');
  assert.equal(taken(files, { platform: 'browser' }), 'b');
  assert.equal(taken(files, { platform: 'neutral', conditions: ['custom'] }), 'c');
});

test('conditions do not become externals, and externals keep working beside them', () => {
  const files = { 'main.mjs': 'import ext from "ext";\nimport { taken } from "pkg";\nexport { ext, taken };\n',
    'node_modules/pkg/package.json': '{"name":"pkg","exports":{"custom":"./c.mjs","default":"./d.mjs"}}',
    'node_modules/pkg/c.mjs': 'export const taken = "c";\n', 'node_modules/pkg/d.mjs': 'export const taken = "d";\n' };
  const external = ['ext'];
  const { code } = bundle({ entry: 'main.mjs', files, format: 'esm', external, conditions: ['custom'] });
  assert.match(code, /from ['"]ext['"]/);
  assert.match(code, /"c"/);
  assert.deepEqual(external, ['ext']);
});

test('unknown platforms and malformed conditions are errors', () => {
  const files = { 'main.mjs': 'export {};\n' };
  for (const platform of ['deno', '', 'toString', 1]) {
    assert.throws(() => bundle({ entry: 'main.mjs', files, platform }), /Unsupported platform/, String(platform));
  }
  for (const conditions of ['worker', [''], [1], ['a b'], ['a\0b']]) {
    assert.throws(() => bundle({ entry: 'main.mjs', files, conditions }), /`conditions` must be/, JSON.stringify(conditions));
  }
});

test('the options hold for multiple entries, splitting and style sheets', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-platform-'));
  try {
    const files: Record<string, string> = {
      'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', main: './node.js', browser: './web.js' }),
      'node_modules/pkg/node.js': 'exports.taken = "taken-node";\n',
      'node_modules/pkg/web.js': 'exports.taken = "taken-web";\n',
      'a.mjs': 'import "./a.css";\nimport p from "pkg";\nconsole.log(p.taken);\n',
      'b.mjs': 'import p from "pkg";\nconsole.log(p.taken, 2);\n',
      'a.css': 'a { color: red }\n',
    };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true });
      fs.writeFileSync(path.join(tmp, name), text);
    }
    for (const splitting of [false, true]) {
      for (const [platform, own, other] of [['node', 'taken-node', 'taken-web'], ['browser', 'taken-web', 'taken-node']]) {
        const res = bundle({ entries: ['a.mjs', 'b.mjs'].map((f) => path.join(tmp, f)), cwd: tmp, splitting, platform });
        const code = res.chunks.map((c: { code: string }) => c.code).join('\n');
        assert.ok(code.includes(own) && !code.includes(other), `${platform} splitting=${splitting}`);
        assert.equal(res.cssAssets.length, 1);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the module graph of a dev build picks the entry that the bundle holds', () => {
  const names = ['browser', 'module', 'main', 'custom', 'require'];
  for (const kind of ['import', 'require'] as const) {
    for (const platform of PLATFORMS) {
      const manifests = [{ browser: './browser.js', module: './module.js', main: './main.js' }, { exports: { custom: './custom.js', browser: './browser.js', require: './require.js', default: './main.js' } }];
      for (const manifest of manifests) {
        for (const conditions of [undefined, ['custom']]) {
          const files = project(manifest, kind, names);
          const context = createBundler({ entry: 'main.mjs', files, platform, conditions, format: 'cjs' });
          const inGraph = [...context.graph.nodes.keys()].filter((file) => /node_modules\/pkg\/\w+\.js$/.test(file)).map((file) => path.basename(file, '.js'));
          assert.deepEqual(inGraph, [taken(files, { platform, conditions })], `${kind} ${platform} ${conditions} ${JSON.stringify(manifest)}`);
          context.dispose();
        }
      }
    }
  }
});

test('pulsec-bundle --platform and --conditions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-platform-cli-'));
  try {
    const files = project({ exports: { c1: './c1.js', c2: './c2.js', browser: './browser.js', default: './main.js' } }, 'import', ['c1', 'c2', 'browser', 'main']);
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true });
      fs.writeFileSync(path.join(tmp, name), text);
    }
    const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, 'main.mjs', ...args], { cwd: tmp, encoding: 'utf8' });
    const cases: Array<[string[], string]> = [
      [[], 'main'], [['--platform', 'node'], 'main'], [['--platform', 'browser'], 'browser'], [['--platform=neutral'], 'main'],
      [['--conditions', 'c2'], 'c2'], [['--conditions', 'c2,c1'], 'c1'], [['--conditions', 'x', '--conditions', ' c2 , '], 'c2'],
      [['--platform', 'browser', '--conditions=c2'], 'c2'],
    ];
    for (const [args, name] of cases) {
      const res = cli(...args);
      assert.equal(res.status, 0, `${args}: ${res.stderr}`);
      assert.ok(res.stdout.includes(`exports.taken = "${name}"`), `${args}: ${name}\n${res.stdout}`);
    }
    const bad = cli('--platform', 'deno');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^Unsupported platform: deno/);
    assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /--platform <name>[\s\S]*--conditions <c1,c2>/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
