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
async function compareWithEsm(tmp, name, body, { minifies = [false, true] } = {}) {
  const failures = [];
  for (const [tag, clause] of IMPORT_VARIANTS) {
    const file = path.join(tmp, `${name}-${tag}.mjs`);
    fs.writeFileSync(file, `${clause}\n${body}\n`);
    delete globalThis.__followup;
    await import(file);
    const expected = await globalThis.__followup;
    delete globalThis.__followup;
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
