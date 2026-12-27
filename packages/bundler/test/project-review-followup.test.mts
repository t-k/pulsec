import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const importFile = (p) => import(pathToFileURL(p).href);
import { createRequire, SourceMap } from 'node:module';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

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
    await importFile(file);
  } else if (format === 'iife') {
    // An IIFE is a script: run it at a script's top level, not inside a function that has `arguments`.
    vm.runInThisContext(code);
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

// ---- Review 2 of the follow-up: arrow frames, destructuring defaults, format check ----

// Runs `body` unbundled (as the ES module it is) and bundled in every format, and compares the
// value each run leaves in `globalThis.__followup`. `dep.mjs` exports `x` and `v`, both 1; every
// case is run with `import { x }`, with the alias `import { v as x }` and with a CommonJS dependency
// (whose import is rewritten to a property access), so a reference that the bundler fails to rewrite,
// or rewrites although it is a local binding, cannot be hidden by a hoisted declaration of the same name.
const IMPORT_VARIANTS = [
  ['plain', 'import { x } from "./dep.mjs";'],
  ['alias', 'import { v as x } from "./dep.mjs";'],
  ['cjsdep', 'import { x } from "./dep.cjs";'],
];
async function compareWithEsm(tmp, name, body, { minifies = [false, true], variants = IMPORT_VARIANTS, skipInvalid = false } = {}) {
  const failures = [];
  for (const [tag, clause] of variants) {
    const file = path.join(tmp, `${name}-${tag}.mjs`);
    fs.writeFileSync(file, `${clause}\n${body}\n`);
    delete globalThis.__followup;
    try {
      await importFile(file);
    } catch (err) {
      // `skipInvalid`: a generated variant that is no valid module (or throws on its own) proves nothing.
      if (skipInvalid) return null;
      throw err;
    }
    const expected = await globalThis.__followup;
    delete globalThis.__followup;
    if (skipInvalid && expected === undefined) return null; // e.g. the line break made a bare `return`
    assert.notEqual(expected, undefined, `${name}: the unbundled module must set a value`);
    for (const format of ['esm', 'cjs', 'iife']) {
      for (const minify of minifies) {
        const label = `${name} ${tag} ${format} minify=${minify}`;
        let code = '';
        try {
          code = bundle({ entry: file, format, minify }).code;
          assert.deepEqual(await runBundle(code, format, tmp), expected);
        } catch (err) {
          failures.push(`${label}: ${String(err.message ?? err).split('\n')[0]}\n  source: ${body}\n  bundle: ${code}`);
        }
      }
    }
  }
  return failures;
}

async function assertAllSameAsEsm(tmp, cases, options) {
  const failures = [];
  for (const [name, body] of Object.entries(cases)) failures.push(...await compareWithEsm(tmp, name, body, options));
  assert.equal(failures.length, 0, `\n${failures.join('\n')}`);
}

function withTmp(prefix, fn) {
  return async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
      fs.writeFileSync(path.join(tmp, 'dep.mjs'), 'export const x = 1;\nexport const v = 1;\n');
      fs.writeFileSync(path.join(tmp, 'dep.cjs'), 'exports.x = 1;\n');
      await fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

const CALL_FNS = '.map((e) => typeof e === "function" ? e(10) : e)';

test('an arrow parameter is out of scope once the arrow ends, however its defaults nest arrows', withTmp('pulsec-bnd-followup-leak-', async (tmp) => {
  const cases = {
    'review-nested-concise': 'globalThis.__followup = [(x,g=(a)=>(b)=>b)=>x,x][1];',
    'nested-concise-3': `globalThis.__followup = [(x, g = (a) => (b) => (c) => a + b + c + x) => g(1)(2)(3), x]${CALL_FNS};`,
    'nested-block-in-default': `globalThis.__followup = [(x, g = (a) => { return (b) => { return b + x; }; }) => g(1)(2), x]${CALL_FNS};`,
    'block-in-concise-in-default': `globalThis.__followup = [(x, g = (a) => (b) => { return a + b + x; }) => g(1)(2), x]${CALL_FNS};`,
    'concise-in-block-in-default': `globalThis.__followup = [(x, g = (a) => { const h = (b) => a + b + x; return h; }) => g(1)(2), x]${CALL_FNS};`,
    'two-defaults': `globalThis.__followup = [(x, g = (a) => (b) => b, h = (x) => (y) => x + y) => h(x)(g(0)(5)), x]${CALL_FNS};`,
    'block-body-outer': `globalThis.__followup = [(x, g = (a) => (b) => b + x) => { return g(1)(2); }, x]${CALL_FNS};`,
    'async-arrows': 'const r = [async (x, g = async (a) => (b) => b + x) => (await g(1))(2), x];\nglobalThis.__followup = r[0](10).then((n) => [n, r[1]]);',
    'async-single-param': 'const r = [async x => await (async (y, z = x) => y + z)(1), x];\nglobalThis.__followup = r[0](10).then((n) => [n, r[1]]);',
    'same-statement-read-after': 'globalThis.__followup = [((x, y = x) => y)(5), x, ((x) => x)(6), x];',
    'curried-then-read': 'globalThis.__followup = [((x) => (y) => (z) => x + y + z)(1)(2)(3), x];',
    'array-body': 'const r = [(x) => [{ a: 1 }, x], x];\nglobalThis.__followup = [r[0](5)[1], r[1]];',
    'object-in-array-body': 'const r = [(x) => [{ a: x }, { b: x }], x];\nglobalThis.__followup = [r[0](5)[1].b, r[1]];',
    'call-args': `const id = (...a) => a;\nglobalThis.__followup = id((x) => x, x, (x, y = x) => y, x)${CALL_FNS};`,
    'ternary-arms': 'const f = true ? (x) => x : x;\nconst g = false ? (x) => x : x;\nglobalThis.__followup = [f(3), g];',
    'ternary-inside-body': 'const r = [(x) => x ? x : 0, x, true ? (x) => x ? 1 : 2 : x];\nglobalThis.__followup = [r[0](5), r[1], r[2](0)];',
    'template-substitution': 'const tag = (s, f, w) => [f(7), w];\nglobalThis.__followup = tag`${(x) => x}${x}`;',
    'object-property-values': 'const o = { f: (x) => x, g: x, h: (x, y = (z) => z + x) => y(1), i: x };\nglobalThis.__followup = [o.f(4), o.g, o.h(4), o.i];',
    'block-arrow-then-asi': 'function h() {\n  const f = (x) => (y) => { return x + y; }\n  return x + f(1)(1);\n}\nglobalThis.__followup = h();',
    'concise-arrow-then-asi': 'function h() {\n  const f = (x) => x + 1\n  return x + f(1);\n}\nglobalThis.__followup = h();',
    'fn-expr-body-then-asi': 'function h() {\n  const f = (x) => function () { return x; }\n  return x + f(5)();\n}\nglobalThis.__followup = h();',
  };
  await assertAllSameAsEsm(tmp, cases);
  // The bundler resolves these as well, but the standalone minifier (outside this fix) breaks them, so
  // they run unminified.
  await assertAllSameAsEsm(tmp, {
    'block-arrow-then-paren-line': 'let n = 0;\nfunction h() {\n  const f = (x) => () => { n += x; }\n  (n += x);\n  return [typeof f, n];\n}\nglobalThis.__followup = h();',
  }, { minifies: [false] });
}));

test('destructuring patterns never bind names from default initializers or property accesses', withTmp('pulsec-bnd-followup-pat-', async (tmp) => {
  const cases = {
    'review-object-template': 'globalThis.__followup = ((a=x,{b=`${0, Math.x}`}={})=>a)();',
    'review-array-template': 'globalThis.__followup = ((a=x,[b=`${0, Math.x}`]=[])=>a)();',
    'template-bare-name': 'globalThis.__followup = ((a = x, { b = `${0, x}` } = {}) => [a, b])();',
    'nested-template': 'globalThis.__followup = ((a = x, { b = `${`${0, x}`, x}` } = {}) => [a, b])();',
    'object-default': 'globalThis.__followup = ((a = x, { b = { x: 2, y: x }.y, c = [x, 2][0] } = {}) => [a, b, c])();',
    'call-default': 'globalThis.__followup = ((a = x, { b = Math.max(0, x), c = ((p, q) => p + q)(x, x) } = {}, [d = Math.min(x, 5)] = []) => [a, b, c, d])();',
    'nested-pattern': 'globalThis.__followup = ((a = x, { b: { c = `${1, x}`, d = x } = {}, e: [f = x] = [] } = {}) => [a, c, d, f])();',
    'param-shadows': 'globalThis.__followup = [((x, { b = `${0, x}`, c = x } = {}) => [b, c])(4), x];',
    'pattern-binds-name': 'globalThis.__followup = [(({ x = 3, y = `${0, x}` } = {}) => [x, y])(), x];',
    'rest': 'globalThis.__followup = ((a = x, { b = `${0, x}`, ...r } = { q: x }, ...[c = x]) => [a, b, r.q, c])();',
    'function-param-pattern': 'function h(a = x, { b = `${0, x}` } = {}) { return [a, b, x]; }\nglobalThis.__followup = h();',
  };
  await assertAllSameAsEsm(tmp, cases);
  // The bundler resolves these as well, but the standalone minifier (outside this fix) breaks them, so
  // they run unminified.
  await assertAllSameAsEsm(tmp, {
    'single-pattern-param': 'globalThis.__followup = [(({ b = `${0, x}` }) => b)({}), (([b = `${0, x}`]) => b)([])];',
    'let-template': 'function h() {\n  const a = `${0, x}`, b = 2;\n  return [a, b, x];\n}\nglobalThis.__followup = h();',
    'let-pattern-template': 'function h() {\n  const { a = `${0, x}` } = {}, [b = `${0, x}`] = [];\n  return [a, b, x];\n}\nglobalThis.__followup = h();',
  }, { minifies: [false] });
}));

test('parameters of functions nested in a parameter default are bindings, not references', withTmp('pulsec-bnd-followup-nested-', async (tmp) => {
  const cases = {
    'function-default-arrow': 'function h(g = (x) => x + 1) { return g(5); }\nglobalThis.__followup = [h(), x];',
    'function-default-arrow-default': 'function h(g = (x = 2, y = x) => x + y) { return g(); }\nglobalThis.__followup = [h(), x];',
    'function-default-function': 'function h(g = function (x = 4) { return x; }, y = x) { return [g(), y]; }\nglobalThis.__followup = [h(), x];',
    'function-default-named-function': 'function h(g = function x(n) { return n ? x(n - 1) + 1 : 0; }, y = x) { return [g(3), y]; }\nglobalThis.__followup = [h(), x];',
    'function-default-method': 'function h(o = { m(x = 6) { return x; }, x }) { return [o.m(), o.x]; }\nglobalThis.__followup = [h(), x];',
    'function-default-class': 'function h(C = class { m(x = 7) { return x; } static s = x; }) { return [new C().m(), C.s]; }\nglobalThis.__followup = [h(), x];',
    'function-default-block-arrow': 'function h(g = (x) => { let y = x; { let x = 9; y += x; } return y; }, y = x) { return [g(1), y]; }\nglobalThis.__followup = [h(), x];',
    'method-default-arrow': 'const o = { m(g = (x = 2) => x + 1, y = x) { return [g(), y]; } };\nglobalThis.__followup = [o.m(), x];',
    'method-default-function': 'const o = { m(g = function (x) { return x; }) { return g(5) + x; }, x };\nglobalThis.__followup = [o.m(), o.x, x];',
    'class-method-default-arrow': 'class C { m(g = (x) => x * 2, y = x) { return [g(5), y]; } static s(g = (x = 3) => x) { return g(); } }\nglobalThis.__followup = [new C().m(), C.s(), x];',
    'accessor-and-generator': 'const o = { set v(x) { this.w = x; }, *g(x = 2, y = (x) => x) { yield y(x); }, async a(f = (x) => x) { return f(8); } };\no.v = 5;\nglobalThis.__followup = o.a().then((n) => [o.w, [...o.g()][0], n, x]);',
    'mixed-params': 'function h(a = x, g = (x, y = x) => y, { b = (x) => x } = {}, [c = function (x) { return x; }] = []) { return [a, g(7), b(8), c(9), x]; }\nglobalThis.__followup = h();',
    'template-with-nested-method': 'function h(b = `${0, ({ m(x = 3) { return x + 1; } }).m()}`) { return [b, x]; }\nglobalThis.__followup = h();',
    'param-shadows-in-default': 'function h(x, g = () => x, { y = x } = {}) { return [x, g(), y]; }\nglobalThis.__followup = [h(5), x];',
    'function-expression-params': 'const h = function (x = 2, g = (y = x) => y) { return g(); };\nconst k = async function* (x) { yield x; };\nglobalThis.__followup = [h(), typeof k, x];',
    'default-reads-later-param': 'function h(a = () => b, b = x) { return a(); }\nglobalThis.__followup = [h(), x];',
    'computed-key-in-pattern': 'const key = "k";\nfunction h({ [key + x]: a = x } = { k1: 4 }, { [((x) => x)("q")]: b } = { q: 5 }) { return [a, b]; }\nglobalThis.__followup = [h(), x];',
  };
  await assertAllSameAsEsm(tmp, cases);
}));

test('arrow parameter scopes stay exact at any nesting depth of parameter defaults', withTmp('pulsec-bnd-followup-depth-', async (tmp) => {
  for (const depth of [1, 2, 30, 31, 32, 33, 34, 40, 70]) {
    // (z1 = (z2 = ... (zN = (x, y = x) => y) => zN ...) => z2) => z1
    let fn = '(x, y = x) => y';
    for (let i = depth; i >= 1; i--) fn = `(z${i} = ${fn}) => z${i}`;
    const body = `let f = ${fn};\nfor (let i = 0; i < ${depth}; i++) f = f();\nglobalThis.__followup = [f(2), x];`;
    await assertAllSameAsEsm(tmp, { [`depth-${depth}`]: body }, { minifies: [false] });
  }
  // The same depths through concise bodies instead of defaults.
  for (const depth of [31, 32, 33, 40]) {
    let fn = '(x, y = x) => y';
    for (let i = depth; i >= 1; i--) fn = `(z${i}) => ${fn}`;
    const body = `let f = ${fn};\nfor (let i = 0; i < ${depth}; i++) f = f();\nglobalThis.__followup = [f(2), x];`;
    await assertAllSameAsEsm(tmp, { [`body-depth-${depth}`]: body }, { minifies: [false] });
  }
}));

function writeFiles(tmp, files) {
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), source);
}

function runScriptBundle(code) {
  delete globalThis.__followup;
  new Function('require', 'module', 'exports', code)(require, { exports: {} }, {});
  const result = globalThis.__followup;
  delete globalThis.__followup;
  return result;
}

test('every form of top-level await in a statically reachable ES module fails a cjs or iife build', withTmp('pulsec-bnd-followup-tla-', async (tmp) => {
  const tla = {
    'call-form': 'globalThis.v=await(1)\n',
    'unary-form': 'await +1;\n',
    'plain': 'globalThis.v = await 1;\n',
    'for-await': 'for await (const a of []) {}\n',
    'export-const': 'export const a = await 1;\n',
    'export-default': 'export default await 1;\n',
    'object-value': 'export const o = { a: await 1, await: 2 };\n',
    'template': 'export const s = `${await 1}`;\n',
    'after-arrow-in-array': 'export const r = [(q) => q, await 1];\n',
    'after-arrow-in-ternary': 'export const r = true ? (q) => q : await 1;\n',
    'second-declarator': 'const f = async () => 1, g = await f();\nglobalThis.v = g;\n',
    'in-block': 'if (true) { globalThis.v = await 1; }\n',
    'paren': '(await 1);\n',
    'class-heritage': 'export class A extends (await null) {}\n',
    'class-computed-key': 'export class X { [await Promise.resolve("k")]() {} }\n',
    'class-computed-key-in-block': 'if (true) { class X { static a = 1; static [await Promise.resolve("k")] = 2; } globalThis.v = X; }\n',
  };
  for (const [name, source] of Object.entries(tla)) {
    writeFiles(tmp, { [`tla-${name}.mjs`]: source, [`via-${name}.mjs`]: `import "./tla-${name}.mjs";\nglobalThis.__followup = 1;\n` });
    // The input really is valid module code, and ESM output keeps supporting it, also in a dependency.
    assert.match(bundle({ entry: path.join(tmp, `tla-${name}.mjs`), format: 'esm' }).code, /await/, name);
    assert.equal(await runBundle(bundle({ entry: path.join(tmp, `via-${name}.mjs`), format: 'esm' }).code, 'esm', tmp), 1, name);
    for (const format of ['cjs', 'iife']) {
      for (const entry of [`tla-${name}.mjs`, `via-${name}.mjs`]) {
        assert.throws(
          () => bundle({ entry: path.join(tmp, entry), format }),
          new RegExp(`^Error: Top-level await in '[^']*tla-${name}\\.mjs' is not supported with output format '${format}'$`),
          `${entry} ${format}`,
        );
      }
    }
  }
}));

test('code that only looks like top-level await builds and runs in cjs and iife', withTmp('pulsec-bnd-followup-looks-', async (tmp) => {
  const p = 'const p = Promise.resolve(2);\n';
  const ok = {
    'array-in-async-arrow': [`${p}const f = async () => [1, await p];\nglobalThis.__followup = f();`, [1, 2]],
    'object-in-async-arrow': [`${p}const f = async (a) => ({ b: await a, c: [await p, { d: await p }] });\nglobalThis.__followup = f(1).then((o) => [o.b, o.c[0], o.c[1].d]);`, [1, 2, 2]],
    'sequence-in-async-arrow': [`${p}const f = async () => (1, await p);\nglobalThis.__followup = f();`, 2],
    'ternary-in-async-arrow': [`${p}const f = async (c) => c ? await p : await 3;\nglobalThis.__followup = Promise.all([f(1), f(0)]);`, [2, 3]],
    'template-in-async-arrow': [`${p}const f = async () => \`\${await p}\${[await p, 1]}\`;\nglobalThis.__followup = f();`, '22,1'],
    'single-param-async-arrow': ['const f = async q => [q, await q];\nglobalThis.__followup = f(4);', [4, 4]],
    'nested-async-arrows': [`${p}const f = async () => [async () => [await p, 3], await p];\nglobalThis.__followup = f().then(async (r) => [await r[0](), r[1]]);`, [[2, 3], 2]],
    'async-arrow-in-call': [`${p}const r = [1].map(async (e) => [e, await p]);\nglobalThis.__followup = r[0];`, [1, 2]],
    'method-name': ['const m = { await() { return 1; }, async *gen() {}, get g() { return 2; } };\nglobalThis.__followup = [m.await(), m.g];', [1, 2]],
    'method-modifiers': ['const m = { async await() { return 1; }, a: 0 };\nconst n = { get await() { return 2; } };\nconst o = { *await() { yield 3; } };\nglobalThis.__followup = m.await().then((v) => [v, n.await, [...o.await()][0]]);', [1, 2, 3]],
    'property-key': ['const m = { await: 1, b: { await: 2 } };\nglobalThis.__followup = [m.await, m.b.await, m?.await];', [1, 2, 1]],
    'class-member': ['class A { await() { return 1; } static await = 2; }\nglobalThis.__followup = [new A().await(), A.await];', [1, 2]],
    'async-function': [`${p}async function f() { for await (const a of [p]) return [a, await p]; }\nglobalThis.__followup = f();`, [2, 2]],
    'async-method': [`${p}const o = { async m() { return [await p]; } };\nclass C { async m() { return await p; } static async s() { return await p; } }\nglobalThis.__followup = Promise.all([o.m(), new C().m(), C.s()]);`, [[2], 2, 2]],
    'export-name': ['const a = 1;\nexport { a as await };\nglobalThis.__followup = a;', 1],
    'string-and-comment': ['// await 1\nconst s = "await 1"; /* import.meta */ const t = `await 1 import.meta`;\nglobalThis.__followup = [s, t, /await import.meta/.source];', ['await 1', 'await 1 import.meta', 'await import.meta']],
    'meta-property-name': ['const o = { import: { meta: 2 } };\nglobalThis.__followup = o.import.meta;', 2],
  };
  for (const [name, [source, expected]] of Object.entries(ok)) {
    writeFiles(tmp, { [`ok-${name}.mjs`]: source + '\n' });
    for (const format of ['cjs', 'iife']) {
      for (const minify of [false, true]) {
        const out = bundle({ entry: path.join(tmp, `ok-${name}.mjs`), format, minify });
        assert.deepEqual(await runScriptBundle(out.code), expected, `${name} ${format} minify=${minify}\n${out.code}`);
      }
    }
  }
  // A statement that tree shaking drops does not reach the output, so it cannot fail the build.
  writeFiles(tmp, {
    'shaken-dep.mjs': 'export function u() { return import.meta.url; }\nexport const k = 5;\n',
    'shaken.mjs': 'import { k } from "./shaken-dep.mjs";\nglobalThis.__followup = k;\n',
  });
  for (const format of ['cjs', 'iife']) {
    const out = bundle({ entry: path.join(tmp, 'shaken.mjs'), format, treeshake: true });
    assert.doesNotMatch(out.code, /import\.meta/, format);
    assert.equal(runScriptBundle(out.code), 5, format);
    assert.throws(() => bundle({ entry: path.join(tmp, 'shaken.mjs'), format, treeshake: false }), /^Error: import\.meta in '[^']*shaken-dep\.mjs'/, format);
  }
}));

test('a file that is not known to be an ES module may use `await` as an identifier', withTmp('pulsec-bnd-followup-script-', async (tmp) => {
  writeFiles(tmp, {
    // No import, export or import.meta and a plain `.js` name: Node would run this as a script.
    'ident.js': 'globalThis.await = (n) => n + 1;\nglobalThis.__followup = await(1);\n',
    'real.js': 'globalThis.__followup = await Promise.resolve(1);\n',
  });
  for (const format of ['cjs', 'iife']) {
    try {
      assert.equal(runScriptBundle(bundle({ entry: path.join(tmp, 'ident.js'), format }).code), 2, format);
    } finally {
      delete globalThis.await;
    }
    assert.throws(() => bundle({ entry: path.join(tmp, 'real.js'), format }), /Top-level await in '[^']*real\.js'/, format);
  }
}));

test('the format error names the module that really uses the unsupported syntax', withTmp('pulsec-bnd-followup-blame-', async (tmp) => {
  writeFiles(tmp, {
    // The review's input: an `await` method in the entry, `import.meta` in a dependency.
    'entry.mjs': 'export const o={await(){}};import \'./bad.mjs\';\n',
    'bad.mjs': 'globalThis.x=import.meta.url;\n',
    'entry2.mjs': 'const p = Promise.resolve(1);\nexport const f = async () => [1, await p];\nimport "./clean.mjs";\nimport "./bad-tla.mjs";\n',
    'clean.mjs': 'export const m = { await: 1 };\nglobalThis.y = m.await;\n',
    'bad-tla.mjs': 'globalThis.z = await 1;\n',
    'meta-default.mjs': 'export function f(u = import.meta.url) { return u; }\nglobalThis.w = f();\n',
    'meta-nested.mjs': 'import "./meta-default.mjs";\nexport const g = () => 1;\n',
    'meta-lazy-entry.mjs': 'globalThis.__followup = import("./bad.mjs");\n',
  });
  for (const format of ['cjs', 'iife']) {
    const err = (entry) => {
      try { bundle({ entry: path.join(tmp, entry), format }); } catch (e) { return e.message; }
      return 'no error';
    };
    assert.match(err('entry.mjs'), new RegExp(`^import\\.meta in '[^']*[\\\\/]bad\\.mjs' is not supported with output format '${format}'$`));
    assert.match(err('entry2.mjs'), new RegExp(`^Top-level await in '[^']*[\\\\/]bad-tla\\.mjs' is not supported with output format '${format}'$`));
    assert.match(err('meta-default.mjs'), /^import\.meta in '[^']*[\\/]meta-default\.mjs'/);
    assert.match(err('meta-nested.mjs'), /^import\.meta in '[^']*[\\/]meta-default\.mjs'/);
    // `import.meta` is no valid script syntax in any wrapper, so a lazily loaded module fails as well.
    assert.match(err('meta-lazy-entry.mjs'), /^import\.meta in '[^']*[\\/]bad\.mjs'/);
  }
}));

// Every boundary between two tokens of `source` (split at single spaces) replaced by a line break, one at
// a time. Variants that are no valid module are skipped by `compareWithEsm(..., { skipInvalid: true })`.
async function assertSameAsEsmWithLineBreakAnywhere(tmp, sources, minCompared, minifies) {
  const failures = [];
  let compared = 0;
  for (const [name, source] of Object.entries(sources)) {
    const tokens = source.split(' ');
    for (let i = 1; i < tokens.length; i++) {
      const body = `${tokens.slice(0, i).join(' ')}\n${tokens.slice(i).join(' ')}`;
      const result = await compareWithEsm(tmp, `${name}-nl${i}`, body, { variants: [IMPORT_VARIANTS[1]], skipInvalid: true, minifies });
      if (result === null) continue;
      compared++;
      failures.push(...result);
    }
  }
  assert.ok(compared >= minCompared, `only ${compared} line break variants were valid modules`);
  assert.equal(failures.length, 0, `\n${failures.join('\n')}`);
}

test('a line break inside a function, method or class header does not end the enclosing arrow body', withTmp('pulsec-bnd-followup-header-', async (tmp) => {
  await assertAllSameAsEsm(tmp, {
    'review-function-body': 'const f=(x)=>function g()\n{ return x; };\nglobalThis.__followup = [f(8)(), x];',
    'anonymous-function-body': 'const f=(x)=>function ()\n{ return x; };\nglobalThis.__followup = [f(8)(), x];',
    'async-generator-body': 'const f=(x)=>async function*g()\n{ yield x; };\nglobalThis.__followup = f(8)().next().then((r) => [r.value, x]);',
    'name-then-parameters': 'const f=(x)=>function g\n(y)\n{ return x + y; };\nglobalThis.__followup = [f(8)(1), x];',
    'object-method-body': 'const f=(x)=>({ m()\n{ return x; }, get g()\n{ return x; }, async *a()\n{ yield x; }, ["k"]()\n{ return x; } });\nglobalThis.__followup = [f(8).m(), f(8).g, f(8).k(), x];',
    'class-member-body': 'const f=(x)=>class { m()\n{ return x; } static s()\n{ return x; } static\n{ this.q = x; } };\nglobalThis.__followup = [new (f(8))().m(), f(8).s(), f(8).q, x];',
    'block-arrow-body': 'const f=(x)=>(y)=>\n{ return x + y; };\nglobalThis.__followup = [f(8)(1), x];',
    'control-heads-in-nested-function': 'const f=(x)=>function () { if (x)\n{ return x; } for (;;)\n{ break; } while (x)\n{ return 0; } return -1; };\nglobalThis.__followup = [f(8)(), f(0)(), x];',
    'in-block': 'function o() {\n  const f = (x) => function g()\n  { return x; }\n  return [f(8)(), x];\n}\nglobalThis.__followup = o();',
    // A line break that really ends the body: the block after it is a statement of its own.
    'call-then-block-statement': 'function o() {\n  let r = 0;\n  const f = (x) => g()\n  { r = x; }\n  return [f(8), r];\n}\nfunction g() { return 5; }\nglobalThis.__followup = o();',
    'postfix-then-declaration': 'function o() {\n  let c = 0;\n  const f = (x) => c++\n  function g() { return x; }\n  return [f(8), g(), c];\n}\nglobalThis.__followup = o();',
    // The body of a function, arrow or class inside a class heritage is not the class body.
    'heritage-function-body': 'const f = (x) => class extends (function(){ return Object; })() { m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
    'heritage-arrow-body': 'const f = (x) => class extends (() => { return Object; })() { m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
    'heritage-class': 'function o(){ const f = (x) => class extends class { b(){ return x; } } { m(){ return x + this.b(); } }; return [new (f(8))().m(), x]; }\nglobalThis.__followup = o();',
    'heritage-async-method': 'const p = Promise.resolve(3);\nclass X extends (function(){ return Object; })() { async m(q){ return await q; } }\nglobalThis.__followup = new X().m(p).then((n) => [n, x]);',
    'class-field-bodies': 'class K {\n f = (x) => x\n g = x\n static s = (x) => function ()\n { return x; }\n m() { return x; }\n}\nconst k = new K();\nglobalThis.__followup = [k.f(5), k.g, k.m(), K.s(7)(), x];',
    'else-after-concise': 'function o(c){ let f; if (c) f = (x) => x\n else f = (y) => x + y\n return [f(5), x]; }\nglobalThis.__followup = [o(1), o(0)];',
    'continuation-lines': 'function o(){ const id = (v) => v; const f = (x) => x\n + x\n * x\n , g = (x) => id\n (x)\n [0]\n , h = (x) => "a"\n in x\n return [f(3), g([4]), h({ a: 1 }), x]; }\nglobalThis.__followup = o();',
    'class-key-is-no-keyword': 'const f = (x) => ({ class: x, function: x }.class)\nconst g = { class: 2 }\nglobalThis.__followup = [f(8), g.class, x];',
  });
  // The bundler resolves a line break before a class body as well, but the standalone minifier (outside
  // this fix) ends the arrow there, so these run unminified.
  await assertAllSameAsEsm(tmp, {
    'named-class-body': 'const f=(x)=>class K\n{ m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
    'anonymous-class-body': 'const f=(x)=>class\n{ m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
    'class-heritage-body': 'const f=(x)=>class extends Object\n{ m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
    'class-heritage-call-body': 'const base = () => Object;\nconst f=(x)=>class extends base()\n{ m(){ return x; } };\nglobalThis.__followup = [new (f(8))().m(), x];',
  }, { minifies: [false] });
  await assertSameAsEsmWithLineBreakAnywhere(tmp, {
    'fn': 'const f = ( x ) => function g ( y ) { return x + y ; } ; globalThis.__followup = [ f ( 8 ) ( 1 ) , x ] ;',
    'async-gen': 'const f = ( x ) => async function * g ( ) { yield x ; } ; globalThis.__followup = f ( 8 ) ( ) . next ( ) . then ( ( r ) => [ r . value , x ] ) ;',
  }, 60, [false, true]);
  await assertSameAsEsmWithLineBreakAnywhere(tmp, {
    'class': 'const f = ( x ) => class K extends Object { m ( ) { return x ; } static s ( y = x ) { return y ; } static { this . q = x ; } } ; globalThis.__followup = [ new ( f ( 8 ) ) ( ) . m ( ) , f ( 8 ) . s ( ) , f ( 8 ) . q , x ] ;',
    'in-block': 'function o ( ) { const f = ( x ) => function g ( ) { return x ; } ; const h = ( x ) => class { m ( ) { return x ; } } ; return [ f ( 8 ) ( ) , new ( h ( 8 ) ) ( ) . m ( ) , x ] ; } globalThis.__followup = o ( ) ;',
  }, 80, [false]);
  await assertSameAsEsmWithLineBreakAnywhere(tmp, {
    'object': 'const f = ( x ) => ( { m ( y ) { return x + y ; } , get g ( ) { return x ; } , async * a ( ) { yield x ; } , [ "k" ] ( ) { return x ; } } ) ; globalThis.__followup = [ f ( 8 ) . m ( 1 ) , f ( 8 ) . g , f ( 8 ) . k ( ) , x ] ;',
    'block-arrow': 'const f = ( x ) => ( y ) => { return x + y ; } ; globalThis.__followup = [ f ( 8 ) ( 1 ) , x ] ;',
    'control': 'const f = ( x ) => function ( ) { if ( x ) { return x ; } for ( ; x ; ) { return 0 ; } while ( x ) { return 0 ; } return - 1 ; } ; globalThis.__followup = [ f ( 8 ) ( ) , f ( 0 ) ( ) , x ] ;',
    'default-fn': 'function h ( a = 0 === function x ( ) { } , b = x ) { return [ a , b ] ; } globalThis.__followup = h ( ) ;',
  }, 120, [false, true]);
}));

test('the name of a function or class expression is bound inside that expression only', withTmp('pulsec-bnd-followup-exprname-', async (tmp) => {
  const cases = {
    'review-function-in-default': 'function h(a=null === function x(){}, b=x){return b}\nglobalThis.__followup = h();',
    'class-in-default': 'function h(a=null === class x {}, b=x){return b}\nglobalThis.__followup = h();',
    'arrow-default': 'const h=(a=1 + function x(){ return 2; }(), b=x)=>[a,b];\nglobalThis.__followup = h();',
    'method-default': 'const o = { m(a = 0 < function x(){}, b = x) { return b; } };\nglobalThis.__followup = o.m();',
    'self-name-top-level': 'const f = function x(n){ return n ? typeof x : 0; };\nglobalThis.__followup = [f(1), x];',
    'self-name-in-block': 'function o(){ const f = 0 || function x(n){ return n ? typeof x : 0; }; return [f(1), x]; }\nglobalThis.__followup = o();',
    'self-name-in-default': 'function h(g = 0 || function x(n){ return n ? typeof x : 0; }, y = x){ return [g(1), y]; }\nglobalThis.__followup = h();',
    'class-self-name-top-level': 'const K = class x { static m(){ return typeof x; } };\nglobalThis.__followup = [K.m(), x];',
    'class-self-name-in-block': 'function o(){ const K = null ?? class x { static m(){ return typeof x; } }; return [K.m(), x]; }\nglobalThis.__followup = o();',
    'heritage': 'function o(){ class Q extends function x(){ this.v = typeof x; } {} return [new Q().v, x]; }\nglobalThis.__followup = o();',
    'concise-body': 'const f = (a) => a === function x(){} ? 0 : x;\nglobalThis.__followup = [f(1), x];',
    'template': 'function o(){ return [`${function x(){ return 2; }()}`, x]; }\nglobalThis.__followup = o();',
    // Declarations do bind in their scope: at a statement start, also after automatic semicolon insertion.
    'declaration-after-asi': 'function o(){ const a = 1\nfunction x(){ return 5; }\nreturn [a, x()]; }\nglobalThis.__followup = [o(), x];',
    'declaration-after-block': 'function o(){ if (x) {} function x(){ return 5; } return x(); }\nglobalThis.__followup = [o(), x];',
    'class-declaration-after-asi': 'function o(){ const a = 1\nclass x { static m(){ return 5; } }\nreturn [a, x.m()]; }\nglobalThis.__followup = [o(), x];',
    // Expression statements and returns inside a block: the pre-scan of the block must not hoist them.
    'iife-forms': 'let r = [];\n!function x(){ r.push(typeof x); }();\nvoid function x(){ r.push(typeof x); }();\n(function x(){ r.push(typeof x); })();\nglobalThis.__followup = [r, x];',
    'assigned-on-next-line': 'function o(){ let f; f =\n function x(){ return typeof x; }\n return [f(), x]; }\nglobalThis.__followup = o();',
    'assigned-async': 'function o(){ let f; f = async function x(){ return typeof x; }\n return f().then((t) => [t, x]); }\nglobalThis.__followup = o();',
    'assigned-class': 'function o(){ let f; f = class x { static m(){ return typeof x; } }\n return [f.m(), x]; }\nglobalThis.__followup = o();',
    'returned': 'function o(){ if (!x) return class x {}\n if (!x) return function x(){}\n return [typeof x, x]; }\nglobalThis.__followup = o();',
    'conditional-arms': 'function o(){ let a; a = x ? 0 : function x(){}; a = !x ? class x {} : a; a = [x ? { k: 1 } : function x(){}, x ? 1 : class x {}][1]; return [a, x]; }\nglobalThis.__followup = o();',
    'argument-and-spread': 'function o(){ const id = (v) => v; id(function x(){}); id(class x {}); const a = [...function* x(){ yield typeof x; }()]; return [a, typeof x, x]; }\nglobalThis.__followup = o();',
    'heritage-with-parameters': 'function o(){ const K = class x extends (function(a = 1){ return Object; })() { static m(){ return typeof x; } }; return [K.m(), x]; }\nconst T = class x extends ((a) => Object)(1) { static m(){ return typeof x; } };\nglobalThis.__followup = [o(), T.m(), x];',
    'heritage-sees-name': 'function o(){ let late; const K = class x extends ((f) => { late = f; return Object; })(() => typeof x) {}; return [late(), x]; }\nglobalThis.__followup = o();',
    'declaration-after-label-like-conditional': 'function o(n){ const a = n ? 1 : 2\n function x(){ return 5; }\n return [a, x()]; }\nglobalThis.__followup = [o(1), x];',
    'declaration-in-case': 'function o(n){ switch (n) { case 1: function x(){ return 5; } return x(); } return 0; }\nglobalThis.__followup = [o(1), x];',
  };
  const BINARY = ['===', '!==', '==', '!=', '<', '>', '<=', '>=', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '+', '-', '&&', '||', '??', ',', 'instanceof'];
  const UNARY = ['typeof', 'void', 'delete', '!', '~', '-', '+', 'new'];
  BINARY.forEach((op, i) => {
    cases[`binary-${i}-default`] = `function h(a = (0 ${op} function x(){}), b = x){ return b; }\nfunction k(a = (0 ${op} class x {}), b = x){ return b; }\nglobalThis.__followup = [h(), k()];`;
    cases[`binary-${i}-block`] = `function o(){ const a = (0 ${op} function x(){}); const b = [(0 ${op} class x {})]; return x; }\nglobalThis.__followup = o();`;
  });
  UNARY.forEach((op, i) => {
    cases[`unary-${i}-default`] = `function h(a = ${op} function x(){}, b = x){ return b; }\nfunction k(a = ${op} class x {}, b = x){ return b; }\nglobalThis.__followup = [h(), k()];`;
    cases[`unary-${i}-block`] = `function o(){ const a = ${op} function x(){}; const b = [${op} class x {}]; return x; }\nglobalThis.__followup = o();`;
  });
  await assertAllSameAsEsm(tmp, cases);
}));

test('binding patterns and brackets resolve the same at any nesting depth', withTmp('pulsec-bnd-followup-patdepth-', async (tmp) => {
  const nest = (open, close, n, inner) => open.repeat(n) + inner + close.repeat(n);
  const other = 'import { v as other } from "./dep.mjs";\n';
  for (const depth of [1, 31, 32, 33, 34, 40, 70, 300]) {
    const arr = (inner) => nest('[', ']', depth, inner);
    const obj = (inner) => nest('{a:', '}', depth, inner);
    await assertAllSameAsEsm(tmp, {
      [`review-function-array-${depth}`]: `${other}function f(${arr('x')}){return [x,other]}\nglobalThis.__followup = f(${arr('8')});`,
      [`function-object-${depth}`]: `${other}function f(${obj('x')}){return [x,other]}\nglobalThis.__followup = f(${obj('8')});`,
      [`arrow-array-${depth}`]: `${other}const f = (${arr('x')}, y = x) => [x, y, other];\nglobalThis.__followup = f(${arr('8')});`,
      [`method-object-default-${depth}`]: `${other}const o = { m(${obj('x = other')} = ${obj('8')}) { return [x, other]; } };\nglobalThis.__followup = o.m();`,
      [`const-array-${depth}`]: `${other}function f(p){ const ${arr('x')} = p; return [x, other]; }\nglobalThis.__followup = f(${arr('8')});`,
      [`let-object-${depth}`]: `${other}function f(p){ let ${obj('x')} = p, q = x; return [x, q, other]; }\nglobalThis.__followup = f(${obj('8')});`,
      [`object-literal-${depth}`]: `${other}function f(x){ const o = ${obj('x')}; return [JSON.stringify(o).length, x, other]; }\nglobalThis.__followup = f(8);`,
      [`array-literal-${depth}`]: `${other}function f(x){ const o = ${arr('x')}; return [JSON.stringify(o).length, x, other]; }\nglobalThis.__followup = f(8);`,
      [`blocks-${depth}`]: `${other}function f(){ ${nest('{ ', ' }', depth, 'let x = 8; return [x, other];')} }\nglobalThis.__followup = [f(), x];`,
      [`for-let-${depth}`]: `function f(){ let s = 0; ${nest('for (let x = 5; x < 6; x++) { ', ' }', depth, 's += x;')} return s; }\nglobalThis.__followup = [f(), x];`,
      [`parens-${depth}`]: `function f(x){ return ${nest('(', ')', depth, '(y) => x + y')}; }\nglobalThis.__followup = [f(8)(1), x];`,
    }, { minifies: [false], variants: [IMPORT_VARIANTS[1]] });
  }
}));

test('a nested class computed key that awaits is top-level await, a nested async function is not', withTmp('pulsec-bnd-followup-nestedkey-', async (tmp) => {
  const tla = {
    'review-nested-key': 'export class C { [class D { [await(1)]() {} }]() {} }\n',
    'nested-key-3': 'export class C { [class D { [class E { static [await 1] = 1; }]() {} }]() {} }\n',
    'key-call-form': 'export class X { [await("k")]() {} }\n',
    'key-after-method': 'export class X { m() { return 1; } static async n(p) { return await p; } [await("k")]() {} }\n',
    'key-in-heritage-class': 'export class X extends (class Y { [await("k")]() {} }) {}\n',
    'key-in-class-expression': 'export const X = class Y { [await("k")]() {} };\n',
    'operator-form-with-arguments': 'export const r = [await 1, () => arguments];\n',
  };
  for (const [name, source] of Object.entries(tla)) {
    writeFiles(tmp, { [`tla-${name}.mjs`]: source });
    assert.match(bundle({ entry: path.join(tmp, `tla-${name}.mjs`), format: 'esm' }).code, /await/, name);
    for (const format of ['cjs', 'iife']) {
      assert.throws(
        () => bundle({ entry: path.join(tmp, `tla-${name}.mjs`), format }),
        new RegExp(`^Error: Top-level await in '[^']*tla-${name}\\.mjs' is not supported with output format '${format}'$`),
        `${name} ${format}`,
      );
    }
  }
  const p = 'const p = Promise.resolve(2);\n';
  const ok = {
    'async-method-in-nested-class': [`${p}class C { [class D { static async m(q) { return await q; } }.m.name]() { return 1; } }\nglobalThis.__followup = new C().m();`, 1],
    'async-arrow-in-key': [`${p}class C { [(async () => await p, "k")]() { return 1; } }\nglobalThis.__followup = new C().k();`, 1],
    'async-method-with-key': [`${p}class C { static async ["k"](q) { return await q; } }\nglobalThis.__followup = C.k(p);`, 2],
    'await-named-members': ['class C { [class D { await() {} static await = "k"; }.await]() { return 1; } }\nglobalThis.__followup = new C().k();', 1],
  };
  for (const [name, [source, expected]] of Object.entries(ok)) {
    writeFiles(tmp, { [`ok-${name}.mjs`]: source + '\n' });
    for (const format of ['cjs', 'iife']) {
      const out = bundle({ entry: path.join(tmp, `ok-${name}.mjs`), format });
      assert.deepEqual(await runScriptBundle(out.code), expected, `${name} ${format}\n${out.code}`);
    }
  }
}));

test('syntax that a class static block rejects for other reasons than `await` does not fail a cjs or iife build', withTmp('pulsec-bnd-followup-probe-', async (tmp) => {
  // `'await' in { await() {} ... }` makes the scanner suspect top-level await (it reads the `{` after `in`
  // as a block), so each of these reaches the confirmation step.
  const members = {
    'review-arguments-arrow': 'unused: () => arguments',
    'arguments-nested-arrows': 'unused: () => () => [arguments.length, (a = arguments) => a]',
    'arguments-function': 'unused: function () { return arguments; }',
    'new-target': 'unused() { return new.target; }',
    'super-property': 'unused() { return super.toString; }',
    'generator': '*unused() { yield 1; }',
    'label': 'unused: () => { l: for (;;) break l; }',
    'for-await': 'unused: async () => { for await (const q of []) ; }',
    'static-block': 'unused: class { static { this.a = 1; } }',
    'this': 'unused: () => this',
  };
  for (const [name, member] of Object.entries(members)) {
    const forms = {
      const: `export const present='await' in {await(){}, ${member}};\nglobalThis.__followup = present;\n`,
      expression: `globalThis.__followup = 'await' in {await(){}, ${member}};\n`,
      default: `export default 'await' in {await(){}, ${member}};\nglobalThis.__followup = true;\n`,
    };
    for (const [form, source] of Object.entries(forms)) {
      writeFiles(tmp, { [`ok-${name}-${form}.mjs`]: source });
      for (const format of ['cjs', 'iife']) {
        for (const minify of [false, true]) {
          const out = bundle({ entry: path.join(tmp, `ok-${name}-${form}.mjs`), format, minify });
          assert.equal(runScriptBundle(out.code), true, `${name} ${form} ${format} minify=${minify}\n${out.code}`);
        }
      }
    }
  }
}));

async function compareCjsWithNode(tmp, cases, formats) {
  const failures = [];
  for (const [name, source] of Object.entries(cases)) {
    const file = path.join(tmp, `${name}.cjs`);
    fs.writeFileSync(file, `${source}\n`);
    delete globalThis.__followup;
    require(file);
    const expected = await globalThis.__followup;
    delete globalThis.__followup;
    assert.notEqual(expected, undefined, `${name}: the unbundled module must set a value`);
    const out = path.join(tmp, 'out');
    fs.mkdirSync(out, { recursive: true });
    for (const format of formats) {
      for (const minify of [false, true]) {
        let code = '';
        try {
          code = bundle({ entry: file, format, minify }).code;
          // Run away from the sources, so that a specifier left unbundled cannot resolve by accident.
          assert.deepEqual(await runBundle(code, format, out), expected);
        } catch (err) {
          failures.push(`${name} ${format} minify=${minify}: ${String(err.message ?? err).split('\n')[0]}\n  source: ${source}\n  bundle: ${code}`);
        }
      }
    }
  }
  assert.equal(failures.length, 0, `\n${failures.join('\n')}`);
}

test('a block-level function of sloppy CommonJS code is visible in its whole function', withTmp('pulsec-bnd-followup-sloppy-', async (tmp) => {
  // Never called, so the result does not depend on the output being sloppy as well.
  await compareCjsWithNode(tmp, {
    'review-local-require': "module.exports=7;function unused(){if(true){function require(){}}return require('./absent.cjs')}\nglobalThis.__followup = module.exports;",
    'local-require-after-use': "module.exports=7;function unused(){const r = require('./absent.cjs'); { { function require(){} } } return r}\nglobalThis.__followup = module.exports;",
    'local-require-in-arrow': "module.exports=7;const unused=()=>{try{function require(){}}catch(e){}return require('./absent.cjs')};\nglobalThis.__followup = module.exports;",
    'local-require-in-method': "module.exports={ unused(){ for(;;){ function require(){} break } return require('./absent.cjs') } };\nglobalThis.__followup = typeof module.exports.unused;",
  }, ['esm', 'cjs', 'iife']);
  await compareCjsWithNode(tmp, {
    'local-require-called': "function f(){ { function require(){ return { x: 9 }; } } return require('./absent.cjs').x; }\nmodule.exports = globalThis.__followup = f();",
    // A strict file scopes the function to its block: the call outside is the real `require`.
    'strict-file': "'use strict';\nfunction f(){ { function require(){ return { x: 9 }; } } return require('./dep.cjs').x; }\nmodule.exports = globalThis.__followup = f();",
    'strict-file-double-quote': "\"use strict\"\nfunction f(){ { function require(){ return { x: 9 }; } } return require('./dep.cjs').x; }\nmodule.exports = globalThis.__followup = f();",
    'not-a-directive': "'use strict'.length;\nfunction f(){ { function require(){ return { x: 9 }; } } return require('./absent.cjs').x; }\nmodule.exports = globalThis.__followup = f();",
  }, ['cjs', 'iife']);
}));

test('a dependency found in a parameter default is bundled the same as one found in a body', withTmp('pulsec-bnd-followup-defaultdep-', async (tmp) => {
  await compareCjsWithNode(tmp, {
    'review-import-in-default': "function f(x=import('./dep.mjs')){return x}\nmodule.exports = globalThis.__followup = f().then((n) => n.x);",
    'import-in-body': "function f(){return import('./dep.mjs')}\nmodule.exports = globalThis.__followup = f().then((n) => n.x);",
    'import-in-arrow-default': "const f=(x=import('./dep.mjs'))=>x;\nmodule.exports = globalThis.__followup = f().then((n) => n.x);",
    'import-in-method-default': "const o={f(x=import('./dep.mjs')){return x}};\nmodule.exports = globalThis.__followup = o.f().then((n) => n.x);",
    'import-and-require': "const o={f(x=import('./dep.mjs'), y=require('./dep.cjs')){return x.then((n) => n.x + y.x)}};\nmodule.exports = globalThis.__followup = o.f();",
    'require-in-default': "function f(x=require('./dep.cjs')){return x}\nmodule.exports = globalThis.__followup = f().x;",
    'require-in-arrow-default': "const f=(x=require('./dep.cjs'))=>x;\nmodule.exports = globalThis.__followup = f().x;",
  }, ['esm', 'cjs', 'iife']);
  writeFiles(tmp, {
    'esm-default.mjs': "function f(p=import('./dep.mjs')){return p}\nconst g=(p=import('./dep.mjs'))=>p;\nconst o={m(p=import('./dep.mjs')){return p}};\nglobalThis.__followup = Promise.all([f(), g(), o.m()]).then((a) => a.map((n) => n.x));\n",
  });
  const out = path.join(tmp, 'out');
  for (const format of ['esm', 'cjs', 'iife']) {
    const code = bundle({ entry: path.join(tmp, 'esm-default.mjs'), format }).code;
    assert.deepEqual(await runBundle(code, format, out), [1, 1, 1], `${format}\n${code}`);
  }
  // With code splitting the specifier becomes the chunk's file name, in a CommonJS module as well.
  for (const name of ['review-import-in-default', 'import-in-body']) {
    const res = bundle({ entry: path.join(tmp, `${name}.cjs`), format: 'esm', splitting: true });
    const splitOut = path.join(tmp, `split-${name}`);
    fs.mkdirSync(splitOut);
    fs.writeFileSync(path.join(splitOut, 'package.json'), '{"type":"module"}');
    for (const ch of res.chunks) fs.writeFileSync(path.join(splitOut, ch.fileName), ch.code);
    assert.ok(res.chunks.length > 1, name);
    assert.ok(res.chunks.every((ch) => !ch.code.includes('./dep.mjs')), name);
    delete globalThis.__followup;
    await importFile(path.join(splitOut, res.chunks[0].fileName));
    assert.equal(await globalThis.__followup, 1, name);
    delete globalThis.__followup;
  }
}));

test('top-level await is confirmed whatever else the statement holds', withTmp('pulsec-bnd-followup-tla-mixed-', async (tmp) => {
  // `arguments` is a free identifier at the top level of a module, but a SyntaxError inside a class, where
  // the identifier form of `await` gets confirmed. It must not veto a real `await`.
  const others = {
    'typeof-arguments': ['typeof arguments', 'undefined'],
    'arguments-in-arrow': ['typeof (() => arguments)', 'function'],
    'arguments-in-nested-arrows': ['typeof (() => (a = arguments) => [a, arguments.length])', 'function'],
    'arguments-in-function': ['(function () { return arguments.length; })(1, 2)', 2],
    'arguments-in-template': ['`${typeof arguments}`', 'undefined'],
    'arguments-property': ['({ arguments: 3 }).arguments', 3],
    'arguments-string': ['"arguments"', 'arguments'],
  };
  const awaits = { 'call': 'await(1)', 'unary': 'await +1', 'index': 'await [1][0]', 'plain': 'await 1' };
  for (const [otherName, [other, otherValue]] of Object.entries(others)) {
    for (const [awaitName, awaited] of Object.entries(awaits)) {
      const forms = {
        const: `export const arr=[${awaited}, ${other}];\nglobalThis.__followup = arr;\n`,
        'const-reversed': `export const arr=[${other}, ${awaited}].reverse();\nglobalThis.__followup = arr;\n`,
        expression: `globalThis.__followup = [${awaited}, ${other}];\n`,
        default: `export default [${awaited}, ${other}];\nglobalThis.__followup = [1, ${other}];\n`,
      };
      for (const [form, source] of Object.entries(forms)) {
        const name = `mixed-${otherName}-${awaitName}-${form}.mjs`;
        writeFiles(tmp, { [name]: source });
        const label = `${name}: ${source}`;
        assert.deepEqual(await runBundle(bundle({ entry: path.join(tmp, name), format: 'esm' }).code, 'esm', tmp), [1, otherValue], label);
        for (const format of ['cjs', 'iife']) {
          for (const minify of [false, true]) {
            assert.throws(
              () => bundle({ entry: path.join(tmp, name), format, minify }),
              new RegExp(`^Error: Top-level await in '[^']*${name.replaceAll('.', '\\.')}' is not supported with output format '${format}'$`),
              `${format} minify=${minify} ${label}`,
            );
          }
        }
      }
    }
  }
}));

function assertBuildFails(tmp, entry, pattern, label) {
  for (const format of ['esm', 'cjs', 'iife']) {
    for (const treeshake of [true, false]) {
      assert.throws(() => bundle({ entry: path.join(tmp, entry), format, treeshake }), pattern, `${label ?? entry} ${format} treeshake=${treeshake}`);
    }
  }
}

test('importing a name that an ES module does not export fails the build', withTmp('pulsec-bnd-followup-missing-', async (tmp) => {
  writeFiles(tmp, {
    'a.mjs': 'export const a = 1;\n',
    'has-default.mjs': 'export default 5;\nexport const named = 6;\n',
    'barrel.mjs': 'export * from "./a.mjs";\nexport * from "./has-default.mjs";\n',
    'cycle-a.mjs': 'export * from "./cycle-b.mjs";\nexport const ca = 1;\n',
    'cycle-b.mjs': 'export * from "./cycle-a.mjs";\nexport const cb = 2;\n',
    'mid.mjs': 'export { nope } from "./a.mjs";\nexport const mid = 1;\n',
  });
  const missing = {
    'named.mjs': ['import { nope } from "./a.mjs";\nglobalThis.__followup = nope;\n', 'nope', 'a.mjs'],
    'alias.mjs': ['import { nope as x } from "./a.mjs";\nglobalThis.__followup = x;\n', 'nope', 'a.mjs'],
    'unused.mjs': ['import { nope } from "./a.mjs";\nglobalThis.__followup = 1;\n', 'nope', 'a.mjs'],
    'beside-valid.mjs': ['import { a, nope } from "./a.mjs";\nglobalThis.__followup = a;\n', 'nope', 'a.mjs'],
    'reexport.mjs': ['export { nope } from "./a.mjs";\nglobalThis.__followup = 1;\n', 'nope', 'a.mjs'],
    'reexport-alias.mjs': ['export { nope as y } from "./a.mjs";\nglobalThis.__followup = 1;\n', 'nope', 'a.mjs'],
    'export-imported.mjs': ['import { nope } from "./a.mjs";\nexport { nope };\nglobalThis.__followup = 1;\n', 'nope', 'a.mjs'],
    'default.mjs': ['import d from "./a.mjs";\nglobalThis.__followup = d;\n', 'default', 'a.mjs'],
    'default-beside-named.mjs': ['import d, { a } from "./a.mjs";\nglobalThis.__followup = a;\n', 'default', 'a.mjs'],
    'default-reexport.mjs': ['export { default } from "./a.mjs";\nglobalThis.__followup = 1;\n', 'default', 'a.mjs'],
    'through-star.mjs': ['import { nope } from "./barrel.mjs";\nglobalThis.__followup = nope;\n', 'nope', 'barrel.mjs'],
    // `export *` never forwards `default`.
    'default-through-star.mjs': ['import d from "./barrel.mjs";\nglobalThis.__followup = d;\n', 'default', 'barrel.mjs'],
    'through-star-cycle.mjs': ['import { nope } from "./cycle-a.mjs";\nglobalThis.__followup = nope;\n', 'nope', 'cycle-a.mjs'],
    'in-dependency.mjs': ['import { mid } from "./mid.mjs";\nglobalThis.__followup = mid;\n', 'nope', 'a.mjs', 'mid.mjs'],
    'ts-value-use.ts': ['import { nope } from "./a.mjs";\n(globalThis as any).__followup = nope;\n', 'nope', 'a.mjs'],
  };
  for (const [entry, [source, name, target, importer = entry]] of Object.entries(missing)) {
    writeFiles(tmp, { [entry]: source });
    if (entry.endsWith('.mjs')) {
      // Node refuses to link the module for the same reason.
      await assert.rejects(importFile(path.join(tmp, entry)), /does not provide an export named/, entry);
    }
    const esc = (s) => s.replaceAll('.', '\\.');
    assertBuildFails(tmp, entry, new RegExp(`^Error: '[^']*${esc(target)}' does not provide an export named '${name}' \\(imported by '[^']*${esc(importer)}'\\)$`));
  }
}));

test('names that may exist at run time, or that are types, do not fail the build', withTmp('pulsec-bnd-followup-present-', async (tmp) => {
  writeFiles(tmp, {
    'a.mjs': 'export const a = 1;\n',
    'a.cjs': 'exports.a = 1;\n',
    'cjs-barrel.mjs': 'export * from "./a.cjs";\nexport const s = 2;\n',
    'ext-barrel.mjs': 'export * from "node:path";\nexport const s = 2;\n',
    'ext-named.mjs': 'export { sep, sep as default } from "node:path";\n',
    'cycle-a.mjs': 'import { cb } from "./cycle-b.mjs";\nexport * from "./cycle-b.mjs";\nexport const ca = 1;\nexport const viaB = () => cb;\n',
    'cycle-b.mjs': 'import { ca } from "./cycle-a.mjs";\nexport * from "./cycle-a.mjs";\nexport const cb = 2;\nexport const viaA = () => ca;\n',
    'types.ts': [
      'export interface T { a: number }',
      'export type U = string;',
      'export enum E { A = 4 }',
      'export namespace N { export const n = 5; }',
      'export abstract class K { static k = 6; }',
      'export declare const ambient: number;',
      'export const v: number = 1;',
      'export default interface D { d: number }',
      '',
    ].join('\n'),
    'type-list.ts': 'interface L { l: number }\ntype M = number;\nconst w = 7;\nexport { L, M, w };\nexport type { L as L2 };\n',
  });
  const present = {
    'ok.mjs': ['import { a } from "./a.mjs";\nglobalThis.__followup = a;\n', 1],
    'namespace.mjs': ['import * as ns from "./a.mjs";\nglobalThis.__followup = [String(ns.nope), ns.a];\n', ['undefined', 1]],
    'namespace-reexport.mjs': ['export * as ns from "./a.mjs";\nimport * as self from "./namespace-reexport.mjs";\nglobalThis.__followup = [String(self.ns.nope), self.ns.a];\n', ['undefined', 1]],
    'dynamic.mjs': ['globalThis.__followup = import("./a.mjs").then((ns) => [String(ns.nope), ns.a]);\n', ['undefined', 1]],
    'cjs-target.mjs': ['import { nope, a } from "./a.cjs";\nglobalThis.__followup = [String(nope), a];\n', ['undefined', 1]],
    'cjs-default.mjs': ['import d from "./a.cjs";\nglobalThis.__followup = d.a;\n', 1],
    'star-from-cjs.mjs': ['import { a, s } from "./cjs-barrel.mjs";\nglobalThis.__followup = [a, s];\n', [1, 2]],
    'star-from-external.mjs': ['import { sep, s } from "./ext-barrel.mjs";\nglobalThis.__followup = [typeof sep, s];\n', ['string', 2], ['esm', 'cjs']],
    'named-from-external.mjs': ['import d, { sep } from "./ext-named.mjs";\nglobalThis.__followup = [typeof sep, d === sep];\n', ['string', true], ['esm', 'cjs']],
    'star-cycle.mjs': ['import { ca, cb, viaA, viaB } from "./cycle-a.mjs";\nglobalThis.__followup = [ca, cb, viaA(), viaB()];\n', [1, 2, 1, 2]],
    'ts-types.ts': [
      'import { T, U, E, N, K, v, ambient } from "./types.ts";\nimport D from "./types.ts";\nconst o: T & D = { a: v, d: 2 };\nconst u: U = "u";\nlet am: typeof ambient;\n(globalThis as any).__followup = [o.a, o.d, u, E.A, N.n, K.k, typeof am];\n',
      [1, 2, 'u', 4, 5, 6, 'undefined'],
    ],
    'ts-type-keyword.ts': ['import { type T, v } from "./types.ts";\nimport type { U } from "./types.ts";\nconst o: T = { a: v };\nconst u: U = "u";\n(globalThis as any).__followup = [o.a, u];\n', [1, 'u']],
    'ts-type-reexport.ts': ['export { T, U, v } from "./types.ts";\nexport type { T as T2 } from "./types.ts";\n(globalThis as any).__followup = 1;\n', 1],
    'ts-export-imported-type.ts': ['import { T, v } from "./types.ts";\nexport { T, v };\n(globalThis as any).__followup = v;\n', 1],
    'ts-type-list.ts': ['import { L, M, w } from "./type-list.ts";\nconst o: L = { l: w };\nconst m: M = 1;\n(globalThis as any).__followup = [o.l, m];\n', [7, 1]],
  };
  // An iife bundle has no way to load an external module, so those cases run as esm and cjs only.
  for (const [entry, [source, expected, formats = ['esm', 'cjs', 'iife']]] of Object.entries(present)) {
    writeFiles(tmp, { [entry]: source });
    for (const format of formats) {
      for (const treeshake of [true, false]) {
        const label = `${entry} ${format} treeshake=${treeshake}`;
        let code = '';
        try {
          code = bundle({ entry: path.join(tmp, entry), format, treeshake }).code;
          assert.deepEqual(await runBundle(code, format, tmp), expected);
        } catch (err) {
          assert.fail(`${label}: ${err.message}\n${code}`);
        }
      }
    }
  }
}));

// Loads `entry` in every way it can be consumed and applies `drive` to each resulting namespace object.
async function driveEveryOutput(tmp, entry, drive, { formats = ['esm', 'cjs', 'iife'], minifies = [false, true] } = {}) {
  const results = [];
  let serial = 0;
  for (const format of formats) {
    for (const minify of minifies) {
      const code = bundle({ entry: path.join(tmp, entry), format, minify, globalName: 'Lib' }).code;
      let ns;
      if (format === 'esm') {
        const file = path.join(tmp, `drive-${entry}-${serial++}.mjs`);
        fs.writeFileSync(file, code);
        ns = await importFile(file);
      } else if (format === 'cjs') {
        const mod = { exports: {} };
        new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
        ns = mod.exports;
      } else {
        ns = new Function(`${code}\n;return Lib;`)();
      }
      results.push([`${entry} ${format} minify=${minify}`, await drive(ns), code]);
    }
  }
  return results;
}

test('the exports object of an iife or cjs bundle follows later assignments like an ES module namespace', withTmp('pulsec-bnd-followup-live-', async (tmp) => {
  const counter = [
    'export let count = 0;',
    'export function inc() { count++; return count; }',
    'export var total = 1;',
    'export function setTotal(n) { total = n; }',
    'export function first() { return "first"; }',
    'export function swapFirst() { first = () => "second"; }',
    'export class Kind { static label = "old"; }',
    'export function swapKind() { Kind = class { static label = "new"; }; }',
    'export default function main() { return "main"; }',
    'export function swapMain() { main = () => "replaced"; }',
    'let hidden = "h0";',
    'export { hidden as shown };',
    'export function setHidden(v) { hidden = v; }',
    'export const fixed = 5;',
    'export let later;',
    'export function init() { later = "set"; }',
    '',
  ].join('\n');
  writeFiles(tmp, {
    'counter.mjs': counter,
    'reexport.mjs': 'export { count, inc, shown, setHidden, default } from "./counter.mjs";\nexport * from "./counter.mjs";\n',
    'star.mjs': 'export * from "./counter.mjs";\nexport * as inner from "./counter.mjs";\n',
  });
  const drive = (ns) => {
    const before = [ns.count, ns.total, ns.first(), ns.Kind.label, ns.default(), ns.shown, ns.fixed, String(ns.later)];
    ns.inc(); ns.inc(); ns.setTotal(7); ns.swapFirst(); ns.swapKind(); ns.swapMain(); ns.setHidden('h1'); ns.init();
    return [before, [ns.count, ns.total, ns.first(), ns.Kind.label, ns.default(), ns.shown, ns.fixed, ns.later], Object.keys(ns).sort()];
  };
  const cases = {
    'counter.mjs': drive,
    'reexport.mjs': drive,
    'star.mjs': (ns) => {
      const before = [ns.count, ns.inner.count, ns.shown];
      ns.inc(); ns.inner.inc(); ns.setHidden('h1');
      return [before, [ns.count, ns.inner.count, ns.shown, ns.inner.shown], Object.keys(ns).sort()];
    },
  };
  for (const [entry, driver] of Object.entries(cases)) {
    const results = await driveEveryOutput(tmp, entry, driver);
    // The ESM bundle is a real module: its namespace is the reference. `counter.mjs` itself was never imported.
    const expected = results[0][1];
    if (entry !== 'star.mjs') {
      assert.deepEqual(expected.slice(0, 2), [
        [0, 1, 'first', 'old', 'main', 'h0', 5, 'undefined'],
        [2, 7, 'second', 'new', 'replaced', 'h1', 5, 'set'],
      ]);
    } else {
      assert.deepEqual(expected.slice(0, 2), [[0, 0, 'h0'], [2, 2, 'h1', 'h1']]);
    }
    for (const [label, got, code] of results) assert.deepEqual(got, expected, `${label}\n${code}`);
  }
}));

test('exports named `__proto__` or by a string are own properties of the exports object of every format', withTmp('pulsec-bnd-followup-names-', async (tmp) => {
  writeFiles(tmp, {
    'names.mjs': 'let p = "p0";\nconst d = "dash";\nexport { p as __proto__, d as "a-b", d as "\\u00e9t\\u00e9" };\nexport function setP(v) { p = v; }\n',
  });
  const results = await driveEveryOutput(tmp, 'names.mjs', (ns) => {
    const before = [Object.getOwnPropertyDescriptor(ns, '__proto__') !== undefined, ns['a-b'], ns['été']];
    ns.setP('p1');
    return [before, Object.getOwnPropertyDescriptor(ns, '__proto__')?.get?.() ?? ns.__proto__, Object.keys(ns).sort()];
  });
  assert.deepEqual(results[0][1], [[true, 'dash', 'dash'], 'p1', ['__proto__', 'a-b', 'setP', 'été']]);
  for (const [label, got, code] of results) assert.deepEqual(got, results[0][1], `${label}\n${code}`);
}));

test('ES module code in an iife or cjs bundle is strict and has no `this`, CommonJS code keeps its own', withTmp('pulsec-bnd-followup-this-', async (tmp) => {
  const esmProbe = '[this === undefined, (function () { return this; })() === undefined, (() => this)() === undefined, (function () { try { undeclared_followup = 1; delete globalThis.undeclared_followup; return "sloppy"; } catch { return "strict"; } })()]';
  const cjsProbe = '[this === module.exports, (function () { return this === globalThis; })(), (function () { try { undeclared_followup = 1; delete globalThis.undeclared_followup; return "sloppy"; } catch (e) { return "strict"; } })(), typeof arguments.callee, (function () { with ({ w: 1 }) return w; })()]';
  const strictOk = [true, true, true, 'strict'];
  const sloppyOk = [true, true, 'sloppy', 'function', 1];
  writeFiles(tmp, {
    'review.mjs': 'export const test=[this,(function(){return this})()];\nglobalThis.__followup = test.map((e) => e === undefined);\n',
    'esm.mjs': `export const probe = ${esmProbe};\nglobalThis.__followup = probe;\n`,
    'sloppy.cjs': `module.exports = ${cjsProbe};\n`,
    'esm-dep.mjs': `export const dep = ${esmProbe};\n`,
    'lazy.mjs': `export const lazy = ${esmProbe};\n`,
    'mixed.mjs': `import sloppy from "./sloppy.cjs";\nimport { dep } from "./esm-dep.mjs";\nexport const probe = ${esmProbe};\nglobalThis.__followup = [sloppy, dep, probe];\n`,
    'require-first.mjs': `import { dep } from "./esm-dep.mjs";\nimport sloppy from "./sloppy.cjs";\nglobalThis.__followup = [sloppy, dep, ${esmProbe}];\n`,
    'dynamic.mjs': `import sloppy from "./sloppy.cjs";\nglobalThis.__followup = import("./lazy.mjs").then((ns) => [sloppy, ns.lazy, ${esmProbe}]);\n`,
    'lazy-cjs.mjs': `globalThis.__followup = import("./sloppy.cjs").then((ns) => [ns.default, ${esmProbe}, ${esmProbe}]);\n`,
    'cjs-entry.cjs': `const own = ${cjsProbe};\nconst { dep } = require("./esm-dep.mjs");\nglobalThis.__followup = [own, dep, dep];\nmodule.exports = own;\n`,
    'class-and-fn.mjs': 'class A { static s = this === A; m() { return this; } }\nfunction f() { return this; }\nconst o = { f, g() { return this === o; } };\nexport const r = [A.s, new A().m() instanceof A, f() === undefined, o.f() === o, o.g(), f.call(5)];\nglobalThis.__followup = r;\n',
  });
  const expected = {
    'review.mjs': [true, true],
    'esm.mjs': strictOk,
    'mixed.mjs': [sloppyOk, strictOk, strictOk],
    'require-first.mjs': [sloppyOk, strictOk, strictOk],
    'dynamic.mjs': [sloppyOk, strictOk, strictOk],
    'lazy-cjs.mjs': [sloppyOk, strictOk, strictOk],
    'cjs-entry.cjs': [sloppyOk, strictOk, strictOk],
    'class-and-fn.mjs': [true, true, true, true, true, 5],
  };
  for (const [entry, want] of Object.entries(expected)) {
    for (const format of ['cjs', 'iife']) {
      for (const globalName of [undefined, 'Lib']) {
        for (const minify of [false, true]) {
          const label = `${entry} ${format} globalName=${globalName} minify=${minify}`;
          let code = '';
          try {
            code = bundle({ entry: path.join(tmp, entry), format, minify, globalName }).code;
            delete globalThis.undeclared_followup;
            assert.deepEqual(await runBundle(code, format, tmp), want);
          } catch (err) {
            assert.fail(`${label}: ${err.message}\n${code}`);
          } finally {
            delete globalThis.undeclared_followup;
          }
        }
      }
    }
  }
  // The exports of an ES module entry still reach the global of an iife bundle.
  const lib = new Function(`${bundle({ entry: path.join(tmp, 'esm.mjs'), format: 'iife', globalName: 'Lib' }).code}\n;return Lib;`)();
  assert.deepEqual(lib.probe, strictOk);
  delete globalThis.__followup;
  const cjsLib = new Function(`${bundle({ entry: path.join(tmp, 'sloppy.cjs'), format: 'iife', globalName: 'Lib' }).code}\n;return Lib;`)();
  assert.deepEqual(cjsLib, sloppyOk);
  delete globalThis.undeclared_followup;
}));

test('a file that is not known to be an ES module stays sloppy in a cjs or iife bundle', withTmp('pulsec-bnd-followup-plain-', async (tmp) => {
  writeFiles(tmp, {
    'plain.js': 'var o = { w: 1 };\nwith (o) { globalThis.__followup = [w, (function () { try { undeclared_plain = 1; delete globalThis.undeclared_plain; return "sloppy"; } catch (e) { return "strict"; } })()]; }\n',
  });
  for (const format of ['cjs', 'iife']) {
    for (const minify of [false, true]) {
      const code = bundle({ entry: path.join(tmp, 'plain.js'), format, minify }).code;
      assert.deepEqual(await runBundle(code, format, tmp), [1, 'sloppy'], `${format} minify=${minify}\n${code}`);
    }
  }
}));

test('a read inside nested template substitutions is no write, real writes beside them still are', withTmp('pulsec-bnd-followup-tmpl-write-', async (tmp) => {
  // A read is rewritten without the write trap the bundler puts on assignments to imports.
  const reads = {
    'param-default-2': 'globalThis.__followup = ((a = x, { b = `${`${0, x}`, x}` } = {}) => [a, b])();',
    'param-default-3': 'globalThis.__followup = ((a = x, { b = `${`${`${0, x}`, x}`, x}` } = {}) => [a, b])();',
    'param-default-array-2': 'globalThis.__followup = ((a = x, [b = `${`${[0, x]}`}`] = []) => [a, b])();',
    'param-default-object-3': 'globalThis.__followup = ((a = x, { b = `${`${`${({ k: [x] }).k}`}`}` } = {}) => [a, b])();',
    'destructuring-default-2': 'const { b = `${`${0, x}`, x}` } = {}, [c = `${`${[x, 0]}`}`] = [];\nglobalThis.__followup = [b, c];',
    'destructuring-default-3': 'let [{ b = `${`${`${{ x }.x}`}`}` }] = [{}];\nglobalThis.__followup = b;',
    'declarator-1': 'const a = `${0, x}`, b = 2;\nglobalThis.__followup = [a, b];',
    'declarator-2': 'const a = `${`${0, x}`, x}`, b = 2;\nglobalThis.__followup = [a, b];',
    'export-declarator-2': 'export const a = `${`${0, x}`}`, b = `${{ x }.x}`;\nglobalThis.__followup = [a, b];',
    'shorthand-in-substitution': 'const o = `${{ x }.x}${`${{ x, y: [x] }.y}`}`;\nglobalThis.__followup = o;',
    'object-member-in-default': 'const { b = { x }.x } = {}, [c = [x][0]] = [], { d = { k: [x] }.k } = {};\nglobalThis.__followup = [b, c, d];',
    'declarator-3': 'var a = `${`${`${0, [x][0]}`}`}`, b = { x }.x;\nglobalThis.__followup = [a, b];',
    'concise-arrow-2': 'const f = () => `${`${0, x}`, x}`;\nglobalThis.__followup = f();',
    'concise-arrow-3': 'const f = (y) => `${`${`${y, x}`, [x]}`}`;\nglobalThis.__followup = f(0);',
    'tagged-and-call': 'const t = (s, ...v) => v.join("|");\nglobalThis.__followup = [t`${`${0, x}`}${x}`, String(`${`${(x)}`}`)];',
    'in-function': 'function h(a = `${`${0, x}`}`) { const { b = `${`${`${0, x}`}`}` } = {}; return [a, b]; }\nglobalThis.__followup = h();',
  };
  for (const [name, body] of Object.entries(reads)) {
    for (const [tag, clause] of IMPORT_VARIANTS) {
      const file = path.join(tmp, `read-${name}-${tag}.mjs`);
      fs.writeFileSync(file, `${clause}\n${body}\n`);
      for (const format of ['esm', 'cjs', 'iife']) {
        const code = bundle({ entry: file, format }).code;
        assert.doesNotMatch(code, /__esmW/, `${name} ${tag} ${format}\n${code}`);
      }
    }
  }
  await assertAllSameAsEsm(tmp, reads);
  // A name after a `,` inside a substitution is not another declarator.
  const exported = path.join(tmp, 'read-export-declarator-2-plain.mjs');
  for (const format of ['esm', 'cjs']) {
    const code = bundle({ entry: exported, format }).code;
    let ns;
    if (format === 'esm') {
      fs.writeFileSync(path.join(tmp, 'exported-out.mjs'), code);
      ns = await importFile(path.join(tmp, 'exported-out.mjs'));
    } else {
      const mod = { exports: {} };
      new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
      ns = mod.exports;
    }
    assert.deepEqual(Object.keys(ns).sort(), ['a', 'b'], `${format}\n${code}`);
  }
  // Each write throws a TypeError in an ES module, also when nested templates sit beside it.
  const tryWrite = (stmt) => `(() => { try { ${stmt}; return "wrote"; } catch (e) { return e.constructor.name; } })()`;
  const writes = {
    'assign': `globalThis.__followup = [${tryWrite('x = `${`${0, x}`}`')}, \`\${\`\${0, x}\`}\`];`,
    'postfix': `globalThis.__followup = [${tryWrite('x++, `${`${`${0, x}`}`}`')}, \`\${\`\${0, x}\`}\`];`,
    'prefix': `globalThis.__followup = [${tryWrite('`${`${0, x}`}`, --x')}];`,
    'compound': `globalThis.__followup = [${tryWrite('x += `${`${0, x}`}`')}];`,
    'array-pattern': `globalThis.__followup = [${tryWrite('[x] = [`${`${0, x}`}`]')}];`,
    'computed-key-before-target': `globalThis.__followup = [${tryWrite('({ [`${`${0, "k"}`}`]: x } = { k: 1 })')}];`,
    'object-pattern': `globalThis.__followup = [${tryWrite('({ x } = { x: `${`${0, x}`}` })')}];`,
    'object-pattern-renamed': `globalThis.__followup = [${tryWrite('({ a: x, b = `${`${`${0, x}`}`}` } = { a: 2 })')}];`,
    'nested-pattern': `globalThis.__followup = [${tryWrite('[{ k: [x] }, b = `${`${0, x}`}`] = [{ k: [3] }]')}];`,
    'for-of': `globalThis.__followup = [${tryWrite('for (x of [`${`${0, x}`}`]);')}];`,
  };
  for (const [name, body] of Object.entries(writes)) {
    const file = path.join(tmp, `write-${name}-plain.mjs`);
    fs.writeFileSync(file, `${IMPORT_VARIANTS[0][1]}\n${body}\n`);
    for (const format of ['esm', 'cjs', 'iife']) {
      const code = bundle({ entry: file, format }).code;
      assert.match(code, /__esmW/, `${name} ${format}\n${code}`);
    }
  }
  await assertAllSameAsEsm(tmp, writes, { variants: [IMPORT_VARIANTS[0], IMPORT_VARIANTS[1]] });
}));

test('a destructuring write to a namespace import property throws whatever literals sit beside it', withTmp('pulsec-bnd-followup-ns-write-', async (tmp) => {
  writeFiles(tmp, { 'live.mjs': 'export let a = 1;\nexport function f() { return this; }\n' });
  const writes = {
    'string-default': '[ns.a, b = ")"] = [5]',
    'template-default': '[ns.a, b = `)`] = [5]',
    'substitution-default': '[ns.a, b = `${`${0}`})`] = [5]',
    'regex-default': '[ns.a, b = /[)]/] = [5]',
    'comment': '[ns.a /* ) */] = [5]',
    'object-string-default': '({ k: ns.a, s = ";" } = { k: 5 })',
    'object-template-default': '({ k: ns.a, s = `}=${0}` } = { k: 5 })',
    'nested': '[{ k: [ns.a] }, b = "]"] = [{ k: [5] }]',
    'for-of': 'for ([ns.a, b = ")"] of [[5]]);',
    'in-substitution': 'b = `${[ns.a, s = ")"] = [5]}`',
  };
  const reads = {
    'substitution-text': 'b = `${ns.a}] = ${1}`',
    'array-then-member': 'b = [ns.a, ")"][0]',
    'object-then-member': 'b = ({ k: ns.a, s: "}" }).k',
  };
  const cases = { ...writes, ...reads };
  for (const [name, stmt] of Object.entries(cases)) {
    const file = path.join(tmp, `${name}.mjs`);
    fs.writeFileSync(file, `import * as ns from "./live.mjs";\nlet r, b, s;\ntry { ${stmt}; r = "wrote"; } catch (e) { r = e.constructor.name; }\nglobalThis.__followup = [r, ns.a, typeof b];\n`);
    delete globalThis.__followup;
    await importFile(file);
    const expected = globalThis.__followup;
    assert.equal(expected[0], name in writes ? 'TypeError' : 'wrote', name);
    for (const format of ['esm', 'cjs', 'iife']) {
      for (const minify of [false, true]) {
        const code = bundle({ entry: file, format, minify }).code;
        assert.deepEqual(await runBundle(code, format, tmp), expected, `${name} ${format} minify=${minify}\n${code}`);
      }
    }
  }
}));

test('a namespace call keeps its receiver when the function reads `this` after a template or a regex', withTmp('pulsec-bnd-followup-ns-this-', async (tmp) => {
  const deps = {
    'nested-template': 'export function f() { return `${`}`}` + (this === undefined); }',
    'nested-template-3': 'export function f() { return `${`${`}{`}`}` + (this === undefined); }',
    'regex-backtick': 'export function f() { const r = /`/; return r.source + (this === undefined); }',
    'regex-class': 'export function f() { return /[`"}]/.source + (this === undefined); }',
    'regex-after-return': 'export function f() { if (!this) return /`/; return "x" + (this === undefined); }',
    'const-function': 'export const f = function () { return `${`}`}` + (this === undefined); };',
    'template-in-params': 'export function f(a = `${`}`}`) { return a + (this === undefined); }',
    'division': 'export function f() { const n = 4 / 2 / 1; return n + String(this === undefined); }',
    'no-this': 'export function f() { return `${`}`}` + /`/.source; }',
  };
  for (const [name, source] of Object.entries(deps)) writeFiles(tmp, { [`dep-${name}.mjs`]: `${source}\n` });
  await assertAllSameAsEsm(tmp, Object.fromEntries(Object.keys(deps).map((n) => [n, `import * as ns from "./dep-${n}.mjs";\nglobalThis.__followup = [ns.f(), (0, ns.f)()];`])), { variants: [['ns', '']] });
}));

test('an uninitialized `let` after a nested template in a top-level-await module is undefined, not the TDZ marker', withTmp('pulsec-bnd-followup-tla-let-', async (tmp) => {
  const deps = {
    'paren-in-nested': 'await 0;\nexport let y = `${`(`}`, z;\nexport function setZ() { z = 9; }\n',
    'bracket-in-nested': 'await 0;\nexport let y = `${`[{`}`, z;\nexport function setZ() { z = 9; }\n',
    'close-in-nested': 'await 0;\nexport let y = `${`}`}`, z;\nexport function setZ() { z = 9; }\n',
    'regex-then-template': 'await 0;\nexport let y = /`/.source, z;\nexport function setZ() { z = 9; }\n',
    'pattern-after-template': 'await 0;\nexport let y = `${`(`}`, { z } = { z: undefined };\nexport function setZ() { z = 9; }\n',
  };
  for (const [name, source] of Object.entries(deps)) {
    writeFiles(tmp, { [`dep-${name}.mjs`]: source, [`entry-${name}.mjs`]: `export { y, z, setZ } from "./dep-${name}.mjs";\n` });
    const native = await importFile(path.join(tmp, `entry-${name}.mjs`));
    const want = [native.y, native.z];
    const code = bundle({ entry: path.join(tmp, `entry-${name}.mjs`), format: 'esm' }).code;
    fs.writeFileSync(path.join(tmp, `out-${name}.mjs`), code);
    const ns = await importFile(path.join(tmp, `out-${name}.mjs`));
    assert.deepEqual([ns.y, ns.z], want, `${name}\n${code}`);
    ns.setZ();
    assert.equal(ns.z, 9, name);
  }
}));

test('top-level `arguments` of a lazily loaded module stays unbound beside templates that look like a method', withTmp('pulsec-bnd-followup-lazy-args-', async (tmp) => {
  const bodies = {
    'call-with-nested-template': 'arguments(`${`){`}`)',
    'call-with-template-text': 'arguments(`){`)',
    'call-with-string': 'arguments(") {")',
    'typeof': 'r = typeof arguments',
  };
  for (const [name, stmt] of Object.entries(bodies)) {
    writeFiles(tmp, {
      [`lazy-${name}.mjs`]: `let r;\ntry { ${stmt}; } catch (e) { r = e.constructor.name; }\nexport { r };\n`,
      [`entry-${name}.mjs`]: `globalThis.__followup = import("./lazy-${name}.mjs").then((ns) => ns.r);\n`,
    });
  }
  await assertAllSameAsEsm(tmp, Object.fromEntries(Object.keys(bodies).map((n) => [n, `globalThis.__followup = import("./lazy-${n}.mjs").then((ns) => ns.r);`])), { variants: [['lazy', '']] });
}));

test('a statement does not end inside a template substitution that starts a line with a keyword or a block', withTmp('pulsec-bnd-followup-stmt-tmpl-', async (tmp) => {
  const cases = {
    'function-iife': 'const s = `a${\n  function () { return x; }()\n}b`;\nglobalThis.__followup = s;',
    'class-expression': 'const s = `${\nclass { static n = x }.n\n}`;\nglobalThis.__followup = s;',
    'nested': 'const s = `${`${\nfunction () { return x; }()\n}`\n}`;\nglobalThis.__followup = s;',
    'block-then-newline': 'const s = `${(() => { return x; })()\n}${\nfunction () { return 2; }.call()\n}`;\nglobalThis.__followup = s;',
    'let-and-if': 'let s = `${\n  x ? 1 : 2\n}`\nif (s) s += `${\nfunction () { return 3; }()\n}`\nglobalThis.__followup = s;',
    'var-after': 'const s = `${\nnew class { v = x }().v\n}`\nvar t = 1\nglobalThis.__followup = [s, t];',
  };
  await assertAllSameAsEsm(tmp, cases);
}));

// ---- Review 4 of the follow-up: link check, statement bounds, strict wrapper scope, import(), `this` ----

// Runs `entry` unbundled in Node (an ES module through `import`, CommonJS through `require`) and bundled in
// every format, and compares what each run leaves in `globalThis.__followup`, awaited.
async function assertEntrySameAsNode(tmp, entry, { formats = ['esm', 'cjs', 'iife'], minifies = [false, true], label = entry } = {}) {
  delete globalThis.__followup;
  if (entry.endsWith('.cjs')) require(path.join(tmp, entry));
  else await importFile(path.join(tmp, entry));
  const expected = await globalThis.__followup;
  delete globalThis.__followup;
  assert.notEqual(expected, undefined, `${label}: the unbundled module must set a value`);
  const out = path.join(tmp, 'out');
  fs.mkdirSync(out, { recursive: true });
  const failures = [];
  for (const format of formats) {
    for (const minify of minifies) {
      let code = '';
      try {
        code = bundle({ entry: path.join(tmp, entry), format, minify, globalName: format === 'iife' ? 'Lib' : undefined }).code;
        assert.deepEqual(await runBundle(code, format, out), expected);
      } catch (err) {
        failures.push(`${label} ${format} minify=${minify}: ${String(err.message ?? err).split('\n')[0]}\n  bundle: ${code}`);
      }
    }
  }
  assert.equal(failures.length, 0, `\n${failures.join('\n')}`);
}

test('an export bound at any destructuring depth links, a name that no pattern binds still fails', withTmp('pulsec-bnd-followup-deep-export-', async (tmp) => {
  const shapes = {
    array: (d, inner) => `${'['.repeat(d)}${inner}${']'.repeat(d)}`,
    object: (d, inner) => `${'{ a: '.repeat(d)}${inner}${' }'.repeat(d)}`,
    mixed: (d, inner) => `${'[{ a: '.repeat(d)}${inner}${' }]'.repeat(d)}`,
  };
  for (const [shape, wrap] of Object.entries(shapes)) {
    for (const depth of [31, 32, 33, 64, 500]) {
      const name = `${shape}-${depth}`;
      writeFiles(tmp, {
        [`dep-${name}.mjs`]: `export const ${wrap(depth, 'x')} = ${wrap(depth, '8')};\nexport let ${wrap(depth, 'w = 3')} = ${wrap(depth, 'undefined')};\n`,
        [`used-${name}.mjs`]: `import { x, w } from "./dep-${name}.mjs";\nglobalThis.__followup = [42, x, w];\n`,
        [`unused-${name}.mjs`]: `import { x } from "./dep-${name}.mjs";\nglobalThis.__followup = 42;\n`,
        [`missing-${name}.mjs`]: `import { y } from "./dep-${name}.mjs";\nglobalThis.__followup = [y];\n`,
      });
      await assertEntrySameAsNode(tmp, `used-${name}.mjs`, { minifies: [false] });
      await assertEntrySameAsNode(tmp, `unused-${name}.mjs`, { minifies: [false] });
      assertBuildFails(tmp, `missing-${name}.mjs`, /does not provide an export named 'y'/);
    }
  }
}));

test('top-level await in the body of a braceless `if`, `else`, loop or label fails a cjs or iife build', withTmp('pulsec-bnd-followup-tla-body-', async (tmp) => {
  const tla = {
    'review-else': 'export {}; if(false) 0; else globalThis.v=await(1);\n',
    'else-unary': 'if (false) 0; else await +1;\n',
    'else-if': 'if (false) 0; else if (true) globalThis.v = await(1); else 0;\n',
    'else-on-new-line': 'if (false) 0\nelse globalThis.v = await(1)\n',
    'if-braceless': 'if (true) globalThis.v = await(1);\n',
    'if-braceless-then-else': 'if (true) globalThis.v = await(1); else 0;\n',
    'nested-if': 'if (true) if (false) 0; else globalThis.v = await(1);\n',
    'do-while': 'do globalThis.v = await(1); while (false);\n',
    'do-while-condition': 'do 0; while (await(0));\n',
    'for-braceless': 'for (let i = 0; i < 1; i++) globalThis.v = await(i);\n',
    'while-braceless': 'while (!globalThis.v) globalThis.v = await(1);\n',
    'label': 'lbl: globalThis.v = await(1);\n',
    'label-loop': 'lbl: for (;;) { globalThis.v = await(1); break lbl; }\n',
    'try-finally': 'try { 0; } finally { globalThis.v = await(1); }\n',
    'try-catch-finally': 'try { 0; } catch { 0; } finally { globalThis.v = await(1); }\n',
    'else-block': 'if (false) { 0; } else { globalThis.v = await(1); }\n',
    'else-after-block': 'if (false) { 0; }\nelse globalThis.v = await(1);\n',
  };
  for (const [name, source] of Object.entries(tla)) {
    writeFiles(tmp, { [`tla-${name}.mjs`]: source, [`via-${name}.mjs`]: `import "./tla-${name}.mjs";\nglobalThis.__followup = 1;\n` });
    assert.equal(await runBundle(bundle({ entry: path.join(tmp, `via-${name}.mjs`), format: 'esm' }).code, 'esm', tmp), 1, name);
    for (const format of ['cjs', 'iife']) {
      for (const entry of [`tla-${name}.mjs`, `via-${name}.mjs`]) {
        for (const minify of [false, true]) {
          assert.throws(
            () => bundle({ entry: path.join(tmp, entry), format, minify }),
            new RegExp(`^Error: Top-level await in '[^']*tla-${name}\\.mjs' is not supported with output format '${format}'$`),
            `${entry} ${format} minify=${minify}`,
          );
        }
      }
    }
  }
  // The same statements without `await` keep working in every format.
  await assertAllSameAsEsm(tmp, {
    'braceless-else': 'let r = [];\nif (false) r.push(0); else r.push(x);\nif (x) r.push(1); else if (r) r.push(2); else r.push(3);\nglobalThis.__followup = r;',
    'braceless-loops': 'let r = [];\nlet i = 0;\ndo r.push(i++); while (i < x + 1)\nfor (const k of [x]) r.push(k);\nlbl: for (;;) { r.push(x); break lbl; }\nwhile (i < 3) i++;\nglobalThis.__followup = [r, i];',
    'else-on-new-line': 'let r = 0\nif (!x) r = 1\nelse r = 2\nconst after = r + x\nglobalThis.__followup = after;',
    'nested-braceless': 'let r = 0;\nif (x) if (!x) r = 1; else r = 2; else r = 3;\nglobalThis.__followup = r;',
  });
}));

test('`arguments` beside a private name or property of the same spelling does not hide top-level await', withTmp('pulsec-bnd-followup-tla-private-', async (tmp) => {
  const tla = {
    'review': 'export const z=[await(1), class { #arguments; #argumentz; }];\n',
    'private-method': 'export const z=[class { #arguments() { return 1; } static f(o) { return o.#arguments(); } }, await(1), typeof arguments];\n',
    'key-and-member': 'export const z=[{ arguments: 1, argumentz: 2 }.arguments, globalThis.arguments, await(1), typeof arguments];\n',
    'candidate-taken': 'const $00000000 = 1;\nexport const z=[$00000000, await(1), typeof arguments];\n',
  };
  for (const [name, source] of Object.entries(tla)) {
    writeFiles(tmp, { [`tla-${name}.mjs`]: source, [`via-${name}.mjs`]: `import "./tla-${name}.mjs";\nglobalThis.__followup = 1;\n` });
    await importFile(path.join(tmp, `tla-${name}.mjs`));
    assert.equal(await runBundle(bundle({ entry: path.join(tmp, `via-${name}.mjs`), format: 'esm' }).code, 'esm', tmp), 1, name);
    for (const format of ['cjs', 'iife']) {
      assert.throws(
        () => bundle({ entry: path.join(tmp, `via-${name}.mjs`), format }),
        new RegExp(`^Error: Top-level await in '[^']*tla-${name}\\.mjs' is not supported with output format '${format}'$`),
        `${name} ${format}`,
      );
    }
  }
}));

test('a lazily loaded ES module reads the bindings of eagerly run ES modules beside CommonJS code', withTmp('pulsec-bnd-followup-lazy-eager-', async (tmp) => {
  writeFiles(tmp, {
    's.cjs': 'exports.s = 1;\n',
    'd.mjs': 'export const v = 5;\nexport function f() { return v + 1; }\nexport class K { static k = 7; }\n',
    'l.mjs': 'import { v, f, K } from "./d.mjs";\nexport const lv = [v, f(), K.k];\n',
    'l-ns.mjs': 'import * as d from "./d.mjs";\nexport const lv = [d.v, d.f(), Object.keys(d)];\n',
    'l-nested.mjs': 'export const lv = import("./l.mjs").then((m) => m.lv);\n',
    'review.mjs': 'import "./s.cjs";\nimport { v } from "./d.mjs";\nglobalThis.__followup = import("./l.mjs").then((m) => [v, m.lv]);\n',
    'review-ns.mjs': 'import "./s.cjs";\nimport * as d from "./d.mjs";\nglobalThis.__followup = import("./l-ns.mjs").then((m) => [d.v, m.lv]);\n',
    'nested.mjs': 'import "./s.cjs";\nimport { v } from "./d.mjs";\nglobalThis.__followup = import("./l-nested.mjs").then(async (m) => [v, await m.lv]);\n',
    'static-and-lazy.mjs': 'import "./s.cjs";\nimport { lv } from "./l.mjs";\nglobalThis.__followup = import("./l.mjs").then((m) => [lv, m.lv === lv]);\n',
    'cjs-requires-esm.mjs': 'import "./req.cjs";\nimport { v } from "./d.mjs";\nglobalThis.__followup = import("./l.mjs").then((m) => [v, m.lv, globalThis.__req]);\n',
    'req.cjs': 'globalThis.__req = require("./d.mjs").v;\n',
  });
  for (const entry of ['review.mjs', 'review-ns.mjs', 'nested.mjs', 'static-and-lazy.mjs', 'cjs-requires-esm.mjs']) {
    await assertEntrySameAsNode(tmp, entry);
  }
  delete globalThis.__req;
}));

test('`import()` in CommonJS or ES module code reaches its target, whatever the code calls `Promise`', withTmp('pulsec-bnd-followup-dyn-', async (tmp) => {
  writeFiles(tmp, {
    'dep.mjs': 'export const v = 5;\n',
    'lazy.mjs': 'export const w = 6;\n',
    'review.cjs': 'const d = require("./dep.mjs");\nglobalThis.__followup = import("./dep.mjs").then((m) => [m.v, d.v]);\n',
    'review-promise.cjs': 'const Promise = 42;\nglobalThis.__followup = import("./dep.mjs").then((m) => [m.v, Promise]);\n',
    'lazy-only.cjs': 'globalThis.__followup = import("./lazy.mjs").then((m) => m.w);\n',
    'nested-promise.cjs': 'function load() { const Promise = 1, Object = 2, Symbol = 3; return [import("./lazy.mjs"), Promise, Object, Symbol]; }\nconst [p, ...rest] = load();\nglobalThis.__followup = p.then((m) => [m.w, rest]);\n',
    'esm-nested-promise.mjs': 'function load() { const Promise = 1; return [import("./lazy.mjs"), Promise]; }\nconst [p, q] = load();\nglobalThis.__followup = p.then((m) => [m.w, q]);\n',
    'esm-top-promise.mjs': 'const Promise = 7;\nglobalThis.__followup = import("./lazy.mjs").then((m) => [m.w, Promise]);\n',
    'esm-with-cjs.mjs': 'import "./side.cjs";\nimport { v } from "./dep.mjs";\nglobalThis.__followup = globalThis.__side.then((m) => [m.v, v]);\n',
    'side.cjs': 'globalThis.__side = import("./dep.mjs");\n',
  });
  for (const entry of ['review.cjs', 'review-promise.cjs', 'lazy-only.cjs', 'nested-promise.cjs', 'esm-nested-promise.mjs', 'esm-top-promise.mjs', 'esm-with-cjs.mjs']) {
    await assertEntrySameAsNode(tmp, entry);
  }
  delete globalThis.__side;
}));

// Runs a cjs or iife bundle in a fresh context that has no globals of the host, like a browser script would.
function runInEmptyContext(code, format = 'cjs') {
  const ctx = vm.createContext({});
  const mod = { exports: {} };
  if (format === 'iife') vm.runInContext(code, ctx); // a script, as a browser runs it
  else vm.runInContext(`(function (module, exports) {\n${code}\n})`, ctx)(mod, mod.exports);
  // A plain copy: arrays of the other context fail a strict deep comparison by prototype alone.
  return Promise.resolve(ctx.__followup).then((v) => JSON.parse(JSON.stringify(v)));
}

test('ES module code has no `arguments` at its top level in any format, CommonJS code keeps its own', withTmp('pulsec-bnd-followup-args-', async (tmp) => {
  const esmProbe = '[typeof arguments, (() => typeof arguments)(), (function () { return typeof arguments; })(), `${typeof arguments}`, (() => { try { return arguments.length; } catch (e) { return e.constructor.name; } })()]';
  const esmWant = ['undefined', 'undefined', 'object', 'undefined', 'ReferenceError'];
  writeFiles(tmp, {
    'review.mjs': 'export const seen = typeof arguments;\nglobalThis.__followup = seen;\n',
    'esm.mjs': `export const probe = ${esmProbe};\nglobalThis.__followup = probe;\n`,
    'dep.mjs': `export const probe = ${esmProbe};\n`,
    // Only its kind: Node's wrapper passes five arguments, the bundle's CommonJS wrapper two (known).
    'sloppy.cjs': 'module.exports = [typeof arguments, typeof arguments.length];\n',
    'lazy.mjs': `export const probe = ${esmProbe};\n`,
    'mixed.mjs': `import sloppy from "./sloppy.cjs";\nimport { probe as dep } from "./dep.mjs";\nglobalThis.__followup = import("./lazy.mjs").then((m) => [sloppy, dep, m.probe, ${esmProbe}]);\n`,
  });
  const expected = {
    'review.mjs': 'undefined',
    'esm.mjs': esmWant,
    'mixed.mjs': [['object', 'number'], esmWant, esmWant, esmWant],
  };
  for (const [entry, want] of Object.entries(expected)) {
    for (const format of ['cjs', 'iife']) {
      for (const minify of [false, true]) {
        const code = bundle({ entry: path.join(tmp, entry), format, minify, globalName: format === 'iife' ? 'Lib' : undefined }).code;
        assert.deepEqual(await runInEmptyContext(code, format), want, `${entry} ${format} minify=${minify}\n${code}`);
      }
    }
    await assertEntrySameAsNode(tmp, entry);
  }
}));

test('a function declared in a `case` after a conditional, or after `async` and a line break, is a local', withTmp('pulsec-bnd-followup-case-', async (tmp) => {
  await assertAllSameAsEsm(tmp, {
    'review-case': 'function f() { switch (1) { case false ? 0 : 1: function x() { return 7; } return x(); } }\nglobalThis.__followup = [f(), x];',
    'case-nested-conditional': 'function f() { switch (2) { case true ? (false ? 0 : 2) : 1: function x() { return 7; } return x(); } }\nglobalThis.__followup = [f(), x];',
    'case-two-conditionals': 'function f() { switch (3) { case 0 ? 1 : 2: case 1 ? 3 : 4: function x() { return 7; } return x(); } }\nglobalThis.__followup = [f(), x];',
    'case-object-value': 'function f() { switch (1) { case { a: 0 ? 2 : 1 }.a: function x() { return 7; } return x(); } }\nglobalThis.__followup = [f(), x];',
    'conditional-arm-function': 'function f(c) { return c ? function x() { return 7; } : x; }\nglobalThis.__followup = [f(true)(), f(false)];',
    'review-async': 'function f(async) { let q; q = async\nfunction x() { return 7; } return x(); }\nglobalThis.__followup = [f(), x];',
    'async-block': 'function f() { let async = 1, q; { q = async\nfunction x() { return 7; } return x() + q; } }\nglobalThis.__followup = [f(), x];',
    'async-function-expression': 'const g = async function x() { return 7; };\nglobalThis.__followup = g().then((n) => [n, x]);',
  });
}));

test('a namespace call keeps its receiver when a `/` follows `++`/`--` or Unicode whitespace stands before `this`', withTmp('pulsec-bnd-followup-ns-this2-', async (tmp) => {
  writeFiles(tmp, {
    'm.mjs': [
      'export const v = 3;',
      'export function f() { let n = 12; return n++ / this.v / 2; }',
      'export function g() { return 0+ this.v; }',
      'export function h() { let n = 6; return n-- /this.v; }',
      'export function k() { return　this.v; }',
      'export function p() { return [this].length +﻿this.v; }',
      'export function q() { let n = 1; return n++ / 2; }',
      '',
    ].join('\n'),
  });
  await assertAllSameAsEsm(tmp, {
    'calls': 'import * as ns from "./m.mjs";\nconst t = (fn) => { try { return fn(); } catch (e) { return e.constructor.name; } };\nglobalThis.__followup = [t(() => ns.f()), t(() => ns.g()), t(() => ns.h()), t(() => ns.k()), t(() => ns.p()), t(() => ns.q())];',
  }, { variants: [['ns', '']] });
}));

test('lines after a multi-line `import()` keep their place in the source map', withTmp('pulsec-bnd-followup-sm-dyn-', async (tmp) => {
  writeFiles(tmp, {
    'dep.mjs': 'export const v = 5;\n',
    'review.cjs': 'const p=import(\n "./dep.mjs"\n);\nmodule.exports=p;\n',
    'esm.mjs': 'const p = import(\n  "./dep.mjs"\n).then((m) => m.v);\nglobalThis.marker = p;\n',
    'collision.mjs': 'function load(__import_m1) { return import(\n "./dep.mjs"\n); }\nglobalThis.marker = [typeof arguments, load(0)];\n',
    'crlf.cjs': 'const p = import(\r\n  "./dep.mjs"\r\n);\r\nmodule.exports = p;\r\n',
    'two.mjs': 'const a = import(\n"./dep.mjs"\n), b = import(\n\n"./dep.mjs"\n);\nglobalThis.marker = [a, b];\n',
  });
  const cases = [['review.cjs', 'module.exports=p', 3], ['esm.mjs', 'globalThis.marker', 3], ['crlf.cjs', 'module.exports = p', 3], ['two.mjs', 'globalThis.marker', 6], ['collision.mjs', 'globalThis.marker', 3]];
  for (const [entry, needle, line] of cases) {
    for (const format of ['esm', 'cjs', 'iife']) {
      const r = bundle({ entry: path.join(tmp, entry), format, sourcemap: true });
      const code = r.chunks[0].code;
      const sm = new SourceMap(JSON.parse(r.chunks[0].map));
      const idx = code.indexOf(needle);
      assert.ok(idx >= 0, `${entry} ${format}: ${needle} not found\n${code}`);
      const before = code.slice(0, idx);
      const genLine = before.split(/\r\n|\r|\n/).length - 1;
      const genCol = idx - Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) - 1;
      const e = sm.findEntry(genLine, genCol);
      assert.equal(e.originalLine, line, `${entry} ${format}: ${JSON.stringify(e)}\n${code}`);
      assert.ok(String(e.originalSource).endsWith(entry), `${entry} ${format}: ${e.originalSource}`);
    }
  }
}));

test('round 5: ESM arguments references follow Node in fresh CJS and IIFE contexts', withTmp('pulsec-args-', async (tmp) => {
  const cases = {
    private: 'export class C{#arguments=7;read(){return this.#arguments}}globalThis.__followup=new C().read()',
    field: 'export class C{arguments=17}globalThis.__followup=new C().arguments',
    method: 'export {};globalThis.__followup=({f(a=arguments[1]){return a}}).f(undefined,8)',
    computed: 'export {};globalThis.__followup=(new class { ["f"](a=()=>arguments[1]){return a()} }).f(undefined,9)',
    ternary: 'export {};globalThis.__followup=true?typeof arguments:"unused"',
    global: 'export {};globalThis.arguments=42;globalThis.__followup=arguments',
    shorthand: 'export {};globalThis.arguments=7;globalThis.__followup=[({arguments}).arguments,(()=>arguments)()]',
    escaped: String.raw`export {};globalThis.__followup=typeof arg\u0075ments`,
    label: 'export {};arguments: for (;;) {break arguments}globalThis.__followup=3',
    caseKey: 'export {};globalThis.arguments=5;switch(5){case false?0:arguments:globalThis.__followup=5}',
    reserved: 'export {};globalThis.__followup=({for(a=arguments[1]){return a}}).for(undefined,3)',
    lookup: 'export {};const read=()=>({arguments});globalThis.arguments=1;const a=read();globalThis.arguments=8;globalThis.__followup=[a.arguments,read().arguments]',
    scope: 'export {};globalThis.__followup=[this===undefined, (function(){return this})()===undefined, typeof (arguments), (()=>{try{return typeof arguments.length}catch(e){return e.name}})()]',
  };
  const failures = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'arguments');
  try {
    for (const [name, source] of Object.entries(cases)) {
      delete globalThis.arguments;
      const file = path.join(tmp, name + '.mjs');
      fs.writeFileSync(file, source);
      await importFile(file);
      const expected = globalThis.__followup;
      if (name === 'global') assert.equal(expected, globalThis.arguments);
      for (const format of ['cjs', 'iife']) {
        try {
          const { code } = bundle({ entry: file, format });
          assert.deepEqual(await runInEmptyContext(code, format), expected);
          if (format === 'iife') {
            const ctx = vm.createContext({});
            vm.runInContext(code, ctx);
            assert.deepEqual(JSON.parse(JSON.stringify(ctx.__followup)), expected);
          } else {
            delete globalThis.arguments;
            delete globalThis.__followup;
            const out = path.join(tmp, name + '.cjs');
            fs.writeFileSync(out, code);
            require(out);
            assert.deepEqual(globalThis.__followup, expected);
          }
        } catch (err) {
          failures.push([name, format, err.message]);
        }
      }
    }
  } finally {
    delete globalThis.__followup;
    delete globalThis.arguments;
    if (original) Object.defineProperty(globalThis, 'arguments', original);
  }
  assert.deepEqual(failures, []);
}));

test('round 5: generated module helpers do not capture user bindings', withTmp('pulsec-helper-names-', async (tmp) => {
  writeFiles(tmp, {
    'dep.mjs': 'export const v=5',
    'entry.mjs': 'function load(__import_m1){return import("./dep.mjs")}globalThis.__followup=load(42).then(m=>m.v)',
    'eval.mjs': 'const __import_m1=42;globalThis.__followup=import("./dep.mjs").then(m=>[m.v,__import_m1,eval("__import_m1")])',
    'arrow.mjs': 'globalThis.__followup=((__import_m1,__import_m2)=>import("./dep.mjs"))(1,2).then(m=>[m.v,typeof __load_m1])',
    'load-name.mjs': 'globalThis.__followup=import("./dep.mjs").then(m=>[m.v,typeof __load_m1])',
    'binding.cjs': 'const __import_m1=42;globalThis.__followup=import("./dep.mjs").then(m=>[m.v,__import_m1])',
    'entry.cjs': 'function load(__get_ns_m1){return require("./dep.mjs").v}globalThis.__followup=load(42)',
  });
  for (const file of ['entry.mjs', 'arrow.mjs', 'load-name.mjs', 'entry.cjs', 'binding.cjs', 'eval.mjs']) {
    await assertEntrySameAsNode(tmp, file, { formats: ['cjs', 'iife'] });
  }
}));

// SourceTextModule requires a Node flag. Use the same realm setup for the original
// module, the standalone script, and the bundle inside a CommonJS function.
async function runAfterScript(setup, code, format) {
  const ctx = vm.createContext({});
  vm.runInContext(setup, ctx);
  try {
    if (format === 'esm') {
      const mod = new vm.SourceTextModule(code, { context: ctx });
      await mod.link(() => {});
      await mod.evaluate();
    } else if (format === 'iife') {
      vm.runInContext(code, ctx);
    } else {
      const mod = { exports: {} };
      vm.runInContext(`(function(module,exports){\n${code}\n})`, ctx)(mod, mod.exports);
    }
    return { value: ctx.result, reads: ctx.reads };
  } catch (err) {
    return { error: [err.name, err.message], reads: ctx.reads };
  }
}

async function compareAfterScript(tmp, setup, expr) {
  const source = `export {}; globalThis.result = ${expr};`;
  const entry = path.join(tmp, 'entry.mjs');
  fs.writeFileSync(entry, source);
  const oracle = `const vm=require("node:vm"); (${runAfterScript})(...JSON.parse(require("node:fs").readFileSync(0,"utf8"))).then(v=>process.stdout.write(JSON.stringify(v)));`;
  const expected = JSON.parse(execFileSync(process.execPath, ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', '-e', oracle], {
    input: JSON.stringify([setup, source, 'esm']), encoding: 'utf8',
  }));
  for (const format of ['iife', 'cjs']) {
    const { code } = bundle({ entry, format });
    const actual = await runAfterScript(setup, code, format);
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, `${format} ${expr}\n${code}`);
  }
}

test('typeof an unbound arguments does not read global ReferenceError', withTmp('pulsec-args-error-', async tmp => {
  await compareAfterScript(tmp, 'Object.defineProperty(globalThis,"ReferenceError",{get(){throw new Error("getter")}})', 'typeof arguments');
}));

test('free arguments reads use the global lexical binding in script and CommonJS hosts', withTmp('pulsec-args-lexical-', async tmp => {
  const setups = [
    'let arguments = 17; globalThis.arguments = 42',
    'let arguments = 17; globalThis.arguments = "property"',
    'Object.defineProperty(globalThis,"ReferenceError",{get(){throw new Error("getter")}})',
    'globalThis.reads = 0; Object.defineProperty(globalThis,"arguments",{get(){globalThis.reads++; throw new Error("read")}})',
    'globalThis.reads = 0; Object.defineProperty(globalThis,"arguments",{get(){return ++globalThis.reads}})',
    '',
  ];
  for (const setup of setups) {
    for (const expr of ['arguments', 'typeof /* operand */ (\n(arguments))']) {
      await compareAfterScript(tmp, setup, expr);
    }
  }
}));

test('standalone IIFE reads global lexical arguments with VM string compilation disabled', withTmp('pulsec-args-static-', async tmp => {
  const entry = path.join(tmp, 'entry.mjs');
  fs.writeFileSync(entry, 'export {}; globalThis.result = [typeof arguments, arguments, this];');
  const ctx = vm.createContext({}, { codeGeneration: { strings: false } });
  vm.runInContext('let arguments=17; globalThis.arguments=42;', ctx);
  vm.runInContext(bundle({ entry, format: 'iife' }).code, ctx);
  assert.deepEqual(Array.from(ctx.result), ['number', 17, undefined]);
}));

test('iife output reads a free `arguments` without string compilation (CSP without unsafe-eval)', withTmp('pulsec-bnd-followup-csp-', async (tmp) => {
  writeFiles(tmp, { 'csp.mjs': 'export {};\nglobalThis.__followup = [typeof arguments, (() => { try { return arguments; } catch (e) { return e.name; } })()];\n' });
  for (const minify of [false, true]) {
    const { code } = bundle({ entry: path.join(tmp, 'csp.mjs'), format: 'iife', minify });
    assert.doesNotMatch(code, /\beval\b|\bFunction\s*\(/, code);
    const ctx = vm.createContext({}, { codeGeneration: { strings: false } });
    vm.runInContext(code, ctx);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.__followup)), ['undefined', 'ReferenceError']);
    const lexical = vm.createContext({}, { codeGeneration: { strings: false } });
    vm.runInContext('let arguments = 17;', lexical);
    vm.runInContext(code, lexical);
    assert.deepEqual(JSON.parse(JSON.stringify(lexical.__followup)), ['number', 17]);
  }
}));

test('value namespace retries retain dependencies on disk and in virtual files', withTmp('pulsec-bnd-namespace-', async (tmp) => {
  const files = {
    'main.ts': 'import { A } from "./a"; globalThis.result = A.value;',
    'a.ts': 'import { B } from "./b"; export namespace A { export const value = B.value + 1; } export default interface D { d: number }',
    'b.ts': 'import { base } from "./base"; export namespace B { export const value = base + 1; } export default interface D { d: number }',
    'base.ts': 'export const base = 40;',
  };
  writeFiles(tmp, files);
  for (const options of [{ cwd: tmp }, { files: { ...files, 'a.ts': Buffer.from(files['a.ts']) } }]) {
    const { code } = bundle({ ...options, entry: 'main.ts', format: 'iife' });
    assert.equal(vm.runInNewContext(code + '\n;globalThis.result'), 42);
  }
}));

test('namespace fallback respects the JSX runtime from tsconfig', () => {
  const { code } = bundle({
    entry: 'main.ts',
    files: {
      'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"custom"}}',
      'item.tsx': 'export const item = <div />;',
      'main.ts': 'import { item } from "./item"; export namespace View { export const element = item; } export default interface D { d: number }',
    },
    external: ['custom/jsx-runtime'],
  });
  assert.match(code, /custom\/jsx-runtime/);
  assert.doesNotMatch(code, /react\/jsx-runtime/);
});

test('a large TSX value namespace falls back to the compiler', () => {
  const files = { 'main.tsx': 'export namespace N { export const x = 42; } globalThis.result = N.x;'.padEnd(1048577) };
  const { code } = bundle({ entry: 'main.tsx', files, format: 'iife' });
  const context = {};
  vm.runInNewContext(code, context);
  assert.equal(context.result, 42);
});

test('compiler fallback handles uppercase TypeScript extensions', () => {
  for (const entry of ['x.TS', 'x.MTS', 'x.CTS', 'x.TSX']) {
    const files = { [entry]: 'export namespace N { export const x = 42; } globalThis.result = N.x; export default interface D { d: number }' };
    const { code } = bundle({ entry, files, format: 'iife' });
    const context = {};
    vm.runInNewContext(code, context);
    assert.equal(context.result, 42, entry);
  }
});

test('compiler fallback handles more than 64 distinct TypeScript modules', () => {
  const files = { 'main.js': '' };
  for (let i = 0; i < 65; i++) {
    files['main.js'] += `import "./m${i}.ts";\n`;
    files[`m${i}.ts`] = 'export namespace N { export const x = 1; } globalThis.total += N.x; export default interface D { d: number }';
  }
  const { code } = bundle({ entry: 'main.js', files, format: 'iife' });
  const context = { total: 0 };
  vm.runInNewContext(code, context);
  assert.equal(context.total, 65);
});
