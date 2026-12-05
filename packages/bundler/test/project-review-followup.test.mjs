import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../src/index.cjs');

const tsvPath = new URL('../../../verification/pict/bundler-binding-followup.tsv', import.meta.url);
const seedPath = new URL('../../../verification/pict/bundler-binding-followup.seed.tsv', import.meta.url);

function parseTsv(url) {
  const lines = fs.readFileSync(url, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map((l) => Object.fromEntries(l.split('\t').map((c, i) => [headers[i], c])));
}

// Every binder shadows (or deliberately does not shadow) the import named `x`, whose value is 1.
const BINDERS = {
  none: { body: 'function h() { return x; }\nglobalThis.__followup = [h(), x];', expected: [1, 1] },
  arrow_param_default: { body: 'const mk = (x, y = x) => x + y;\nglobalThis.__followup = [mk(2), x];', expected: [4, 1] },
  arrow_param_default_write: {
    body: 'const mk = (x, y = x) => { x += y; return x; };\nglobalThis.__followup = [mk(2), x];',
    expected: [4, 1],
  },
  // Module code is strict: a function declared in a block is scoped to that block.
  block_function: {
    body: 'function h() { { function x() { return 7; } } return typeof x; }\nglobalThis.__followup = [h(), x];',
    expected: ['number', 1],
  },
  block_function_if: {
    body: 'function h(c) { if (c) { function x() { return 7; } return x(); } return x; }\nglobalThis.__followup = [h(1), h(0), x];',
    expected: [7, 1, 1],
  },
};

const IMPORTS = {
  esm_named: { file: 'dep.mjs', source: 'export const x = 1;\n', clause: 'import { x } from "./dep.mjs";' },
  cjs_named: { file: 'dep.cjs', source: 'exports.x = 1;\n', clause: 'import { x } from "./dep.cjs";' },
  esm_default: { file: 'dep.mjs', source: 'export default 1;\n', clause: 'import x from "./dep.mjs";' },
};

async function runBundle(code, format, dir) {
  delete globalThis.__followup;
  if (format === 'esm') {
    const file = path.join(dir, `out-${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(file, code);
    await import(file);
  } else {
    new Function('require', 'module', 'exports', code)(require, { exports: {} }, {});
  }
  const result = globalThis.__followup;
  delete globalThis.__followup;
  return result;
}

test('PICT seed rows are all present in bundler-binding-followup.tsv', () => {
  const rowKeys = new Set(parseTsv(tsvPath).map((r) => JSON.stringify(r)));
  for (const s of parseTsv(seedPath)) {
    assert.ok(rowKeys.has(JSON.stringify(s)), `Missing seed row: ${JSON.stringify(s)}`);
  }
});

test('inner bindings that share an import name resolve like unbundled ESM (PICT matrix)', async () => {
  const rows = parseTsv(tsvPath);
  assert.ok(rows.length >= 15);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-followup-'));
  try {
    for (const row of rows) {
      const binder = BINDERS[row.binder];
      const imp = IMPORTS[row.importKind];
      assert.ok(binder && imp, JSON.stringify(row));
      const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
      fs.writeFileSync(path.join(dir, imp.file), imp.source);
      fs.writeFileSync(path.join(dir, 'entry.mjs'), `${imp.clause}\n${binder.body}\n`);
      const out = bundle({
        entry: path.join(dir, 'entry.mjs'),
        format: row.format,
        minify: row.minify === 'true',
        treeshake: row.treeshake === 'true',
      });
      const got = await runBundle(out.code, row.format, dir);
      assert.deepEqual(got, binder.expected, `${JSON.stringify(row)}\n${out.code}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('arrow parameter scope covers nested functions in defaults and ignores commas inside template substitutions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-followup-arrow-'));
  try {
    fs.writeFileSync(path.join(tmp, 'dep.mjs'), 'export const x = 1;\n');
    const cases = {
      // A property named like an import inside `${a, b}` is not a parameter: `a = PI` still reads the import.
      'tmpl.mjs': ['import { x as PI } from "./dep.mjs";\nconst mk = (a = PI, b = `${0, Math.PI}`) => [a, typeof b];\nglobalThis.__followup = mk();', [1, 'string']],
      'nested-fn.mjs': ['import { x } from "./dep.mjs";\nconst mk = (x, g = function (y = x) { return y; }) => g();\nglobalThis.__followup = [mk(2), x];', [2, 1]],
      'nested-method.mjs': ['import { x } from "./dep.mjs";\nconst mk = (x, g = { f(y = x) { return y; } }) => g.f();\nglobalThis.__followup = [mk(2), x];', [2, 1]],
      'nested-arrow.mjs': ['import { x } from "./dep.mjs";\nconst mk = (x, g = (y = x) => y) => g();\nglobalThis.__followup = [mk(2), x];', [2, 1]],
      'curried.mjs': ['import { x } from "./dep.mjs";\nconst add = (x) => (y) => x + y;\nconst after = x;\nglobalThis.__followup = [add(2)(3), after, x];', [5, 1, 1]],
      'block-body.mjs': ['import { x } from "./dep.mjs";\nconst mk = (x, y = x) => { var z = x + y; { let x = 9; z += x; } return z; };\nglobalThis.__followup = [mk(2), x];', [13, 1]],
      'default-reads-import.mjs': ['import { x } from "./dep.mjs";\nconst mk = (a, b = x) => a + b;\nglobalThis.__followup = [mk(2), x];', [3, 1]],
    };
    for (const [file, [source, expected]] of Object.entries(cases)) {
      fs.writeFileSync(path.join(tmp, file), source + '\n');
      for (const format of ['esm', 'cjs']) {
        for (const minify of [false, true]) {
          const out = bundle({ entry: path.join(tmp, file), format, minify });
          assert.deepEqual(await runBundle(out.code, format, tmp), expected, `${file} ${format} minify=${minify}\n${out.code}`);
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cjs and iife builds are not rejected for code that only looks like top-level await', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-followup-nontla-'));
  try {
    fs.writeFileSync(path.join(tmp, 'arr.mjs'), 'const f = async () => [1, await Promise.resolve(2)];\nglobalThis.__followup = typeof f;\n');
    fs.writeFileSync(path.join(tmp, 'method.mjs'), 'const m = { await() { return 1; } };\nglobalThis.__followup = m.await();\n');
    fs.writeFileSync(path.join(tmp, 'class-key.mjs'), 'export class X { [await Promise.resolve(1)]() {} }\n');
    for (const format of ['cjs', 'iife']) {
      for (const [file, expected] of [['arr.mjs', 'function'], ['method.mjs', 1]]) {
        const out = bundle({ entry: path.join(tmp, file), format });
        delete globalThis.__followup;
        new Function('require', 'module', 'exports', out.code)(require, { exports: {} }, {});
        assert.equal(globalThis.__followup, expected, `${file} ${format}\n${out.code}`);
        delete globalThis.__followup;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('top-level await and import.meta are rejected for cjs and iife output instead of emitting invalid code', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-bnd-followup-fmt-'));
  try {
    fs.writeFileSync(path.join(tmp, 'dep.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmp, 'tla.mjs'), 'import { x } from "./dep.mjs";\nglobalThis.__followup = await Promise.resolve(x);\n');
    fs.writeFileSync(path.join(tmp, 'meta.mjs'), 'import { x } from "./dep.mjs";\nglobalThis.__followup = [typeof import.meta.url, x];\n');
    // A dependency (not only the entry) must be checked as well.
    fs.writeFileSync(path.join(tmp, 'via-dep.mjs'), 'import "./tla.mjs";\n');
    // `await` inside an async function and a property named `meta` are fine.
    fs.writeFileSync(path.join(tmp, 'ok.mjs'),
      'import { x } from "./dep.mjs";\nconst o = { import: { meta: 2 } };\nasync function f() { return await x; }\nglobalThis.__followup = [o.import.meta, typeof f, x];\n');
    for (const format of ['cjs', 'iife']) {
      assert.throws(() => bundle({ entry: path.join(tmp, 'tla.mjs'), format }), new RegExp(`Top-level await.*tla\\.mjs.*'${format}'`), format);
      assert.throws(() => bundle({ entry: path.join(tmp, 'via-dep.mjs'), format }), /Top-level await.*tla\.mjs/, format);
      assert.throws(() => bundle({ entry: path.join(tmp, 'meta.mjs'), format }), new RegExp(`import\\.meta.*meta\\.mjs.*'${format}'`), format);
      const ok = bundle({ entry: path.join(tmp, 'ok.mjs'), format });
      delete globalThis.__followup;
      new Function('require', 'module', 'exports', ok.code)(require, { exports: {} }, {});
      assert.deepEqual(globalThis.__followup, [2, 'function', 1], ok.code);
      delete globalThis.__followup;
    }
    // A module that is only loaded through `import()` runs in an async wrapper, so its top-level await is fine.
    fs.writeFileSync(path.join(tmp, 'lazy-entry.mjs'), 'globalThis.__followup = import("./tla-lazy.mjs").then((m) => m.v);\n');
    fs.writeFileSync(path.join(tmp, 'tla-lazy.mjs'), 'export const v = await Promise.resolve(9);\n');
    for (const format of ['cjs', 'iife']) {
      const lazy = bundle({ entry: path.join(tmp, 'lazy-entry.mjs'), format });
      delete globalThis.__followup;
      new Function('require', 'module', 'exports', lazy.code)(require, { exports: {} }, {});
      assert.equal(await globalThis.__followup, 9, lazy.code);
      delete globalThis.__followup;
    }
    // ESM output keeps supporting both.
    assert.match(bundle({ entry: path.join(tmp, 'tla.mjs'), format: 'esm' }).code, /await Promise\.resolve/);
    assert.match(bundle({ entry: path.join(tmp, 'meta.mjs'), format: 'esm' }).code, /import\.meta\.url/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
