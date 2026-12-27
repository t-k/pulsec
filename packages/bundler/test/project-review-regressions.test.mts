import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');
const { createDevServer } = require('../dist/hmr.cjs');

async function evalEsm(code) {
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function evalCjs(code) {
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', code)(mod.exports, require, mod);
  return mod.exports;
}

test('bundler M1: multi-declarator, arrow params, hoisted fn/var, for-let, and >128 nested scopes shadow imports safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-m1-'));
  try {
    fs.writeFileSync(path.join(tmp, 'dep.mjs'), 'export const x = 10, helper = "imported";\n');
    const deepOpen = '{ '.repeat(135);
    const deepClose = ' }'.repeat(135);
    fs.writeFileSync(path.join(tmp, 'entry.mjs'), `
      import { x, helper } from './dep.mjs';
      function f1() { let a = 1, x = 2; return a + x; }
      const f2 = (x) => { x = 5; return x; };
      function f3() { const r = helper(); function helper() { return 'local'; } return r; }
      function f4() { const before = typeof x; var x = 3; return [before, x]; }
      function f5() { let sum = 0; for (let i = 0, x = 1; i < 3; i++) { sum += x; } return [sum, x]; }
      function f6() { let res = 0; ${deepOpen} let x = 99; res = x; ${deepClose} return [res, x]; }
      export const out = [f1(), x, f2(0), f3(), helper, f4(), f5(), f6()];
    `);
    for (const minify of [false, true]) {
      const b = bundle({ entry: path.join(tmp, 'entry.mjs'), format: 'esm', minify });
      const mod = await evalEsm(b.code);
      assert.deepEqual(mod.out, [3, 10, 5, 'local', 'imported', ['undefined', 3], [3, 10], [99, 10]], `minify=${minify}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundler M2/M3/M4/M5/S1: CJS destructuring key, ASI no-semi, CJS require JSON/ESM, exports/imports patterns, and direct eval', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-m25-'));
  try {
    // M2
    fs.writeFileSync(path.join(tmp, 'c.cjs'), 'exports.x = 1;\n');
    fs.writeFileSync(path.join(tmp, 'm2.mjs'), `
      import { x } from './c.cjs';
      const { x: y } = { x: 7 };
      export const out = [x, y];
    `);
    const b2 = bundle({ entry: path.join(tmp, 'm2.mjs'), format: 'esm' });
    assert.deepEqual((await evalEsm(b2.code)).out, [1, 7]);

    // M3
    fs.writeFileSync(path.join(tmp, 'a3.mjs'), 'export const f = 1\n');
    fs.writeFileSync(path.join(tmp, 'b3.mjs'), '(function(){ globalThis.__pulsec_asi_m3 = "iife" })()\n');
    fs.writeFileSync(path.join(tmp, 'm3.mjs'), 'import { f } from "./a3.mjs";\nimport "./b3.mjs";\nexport const out = [globalThis.__pulsec_asi_m3, f];\n');
    const b3 = bundle({ entry: path.join(tmp, 'm3.mjs'), format: 'esm' });
    assert.deepEqual((await evalEsm(b3.code)).out, ['iife', 1]);

    // M4
    fs.writeFileSync(path.join(tmp, 'd.json'), '{"v":42}\n');
    fs.writeFileSync(path.join(tmp, 'e.mjs'), 'export const k = 99;\n');
    fs.writeFileSync(path.join(tmp, 'c4.cjs'), 'const d = require("./d.json"); const e = require("./e.mjs"); module.exports = { v: d.v, k: e.k };\n');
    fs.writeFileSync(path.join(tmp, 'm4.mjs'), 'import c from "./c4.cjs"; export const out = [c.v, c.k];\n');
    assert.deepEqual((await evalEsm(bundle({ entry: path.join(tmp, 'm4.mjs'), format: 'esm' }).code)).out, [42, 99]);
    assert.deepEqual(evalCjs(bundle({ entry: path.join(tmp, 'm4.mjs'), format: 'cjs' }).code).out, [42, 99]);

    // M5
    fs.mkdirSync(path.join(tmp, 'node_modules/pat-pkg/dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules/pat-pkg/package.json'), JSON.stringify({
      name: 'pat-pkg',
      exports: { './*': './dist/*.mjs' },
    }));
    fs.writeFileSync(path.join(tmp, 'node_modules/pat-pkg/dist/foo.mjs'), 'export const pat = 77;\n');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'app',
      imports: { '#int': './internal.mjs', '#sub/*': './sub/*.mjs' },
    }));
    fs.writeFileSync(path.join(tmp, 'internal.mjs'), 'export const iv = 11;\n');
    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'sub/bar.mjs'), 'export const sv = 22;\n');
    fs.writeFileSync(path.join(tmp, 'm5.mjs'), 'import { pat } from "pat-pkg/foo"; import { iv } from "#int"; import { sv } from "#sub/bar"; export const out = [pat, iv, sv];\n');
    assert.deepEqual((await evalEsm(bundle({ entry: path.join(tmp, 'm5.mjs'), format: 'esm' }).code)).out, [77, 11, 22]);

    // S1
    fs.writeFileSync(path.join(tmp, 'ev1.mjs'), 'export const secret = 1;\n');
    fs.writeFileSync(path.join(tmp, 'ev2.mjs'), 'import { secret as s } from "./ev1.mjs"; const secret = 2; export const out = [s, eval("secret")];\n');
    assert.deepEqual((await evalEsm(bundle({ entry: path.join(tmp, 'ev2.mjs'), format: 'esm' }).code)).out, [1, 2]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HMR devServer validates Host header against DNS rebinding', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-hmr-host-'));
  const entry = path.join(tmp, 'index.js');
  fs.writeFileSync(entry, 'export const ok = 1;\n');
  const dev = createDevServer({ entry, host: '127.0.0.1', port: 0, allowedHosts: ['dev.internal'] }, bundle);
  const { port } = await dev.listen();
  try {
    const reqWithHost = (hostHeader) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/bundle.js', headers: { Host: hostHeader } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await reqWithHost(`127.0.0.1:${port}`), 200);
    assert.equal(await reqWithHost(`localhost:${port}`), 200);
    assert.equal(await reqWithHost(`dev.internal:${port}`), 200);
    assert.equal(await reqWithHost('evil.example:1234'), 403);
  } finally {
    await dev.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unused patterns still evaluate keys, defaults, getters and iterators', async () => {
  for (const treeshake of [true, false]) {
    const run = source => evalEsm(bundle({ entry: 'main.js', files: { 'main.js': source }, treeshake }).code);
    const mod = await run(`
      export let n = 0;
      const { [++n]: unused } = {};
      const { a = ++n } = {};
      const { b } = { get b() { ++n; } };
      const [c] = { [Symbol.iterator]() { ++n; return [1].values(); } };
    `);
    assert.equal(mod.n, 4);
    await assert.rejects(run('const {} = null;'), TypeError);
    await assert.rejects(run('const [] = {};'), TypeError);
  }
});

test('a destructuring default cannot prove the namespace receiver is unused', async () => {
  for (const binding of [
    '{ f = () => 0 } = { f: function () { return this !== undefined; } }',
    '[f = () => 0] = [function () { return this !== undefined; }]',
  ]) {
    const files = {
      'main.js': 'import * as ns from "./dep.js"; export default ns.f();',
      'dep.js': `export const ${binding};`,
    };
    assert.equal((await evalEsm(bundle({ entry: 'main.js', files }).code)).default, true);
  }
});
