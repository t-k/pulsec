import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { minify, minifyCode } = require('../dist/index.cjs');

const tsvPath = new URL('../../../verification/pict/minifier-class-escape.tsv', import.meta.url);

function parseTsv(url) {
  const lines = fs.readFileSync(url, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map((l) => Object.fromEntries(l.split('\t').map((c, i) => [headers[i], c])));
}

async function evalModuleSource(code, dir, extraFiles = {}) {
  for (const [rel, body] of Object.entries(extraFiles)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const entry = path.join(dir, `mod-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(entry, code);
  return import(pathToFileURL(entry).href);
}

test('Track A-1: operator-spelled class field names preserve newline across identifiers:false and identifiers:true', () => {
  const keywords = [
    'in', 'instanceof', 'typeof', 'void', 'delete', 'new',
    'do', 'case', 'else', 'export', 'default', 'extends', 'class',
  ];
  for (const kw of keywords) {
    for (const identifiers of [false, true]) {
      for (const syntax of [false, true]) {
        const src = `class C { ${kw}\n g() { return 42; } }\nreturn [new C().g(), "${kw}" in new C()];`;
        const out = minify(src, { whitespace: true, syntax, identifiers });
        const actual = new Function(out.code)();
        assert.deepEqual(actual, [42, true], `kw=${kw} identifiers=${identifiers} syntax=${syntax}: ${out.code}`);
      }
    }
  }
});

test('Track A-1: in/instanceof field after an uninitialized class field or accessor modifier preserves newline', () => {
  for (const identifiers of [false, true]) {
    const src1 = `class C { a\n in\n g() { return 7; } }\nreturn [new C().g(), "a" in new C(), "in" in new C()];`;
    const out1 = minify(src1, { whitespace: true, syntax: true, identifiers });
    assert.deepEqual(new Function(out1.code)(), [7, true, true], out1.code);

    const src2 = `class C { "a"\n instanceof\n #p() { return 9; }\n call() { return this.#p(); } }\nreturn [new C().call(), "instanceof" in new C()];`;
    const out2 = minify(src2, { whitespace: true, syntax: true, identifiers });
    assert.deepEqual(new Function(out2.code)(), [9, true], out2.code);
  }
});

test('Finding #6: single-parameter arrow functions with Unicode-escaped parameter names bind references consistently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-min-esc-'));
  try {
    // Sync single-arg arrow with escaped parameter
    const out1 = minifyCode('export const run = () => (longV\\u0061lue => longValue)(5);', { module: true });
    const mod1 = await evalModuleSource(out1, dir);
    assert.equal(mod1.run(), 5, out1);

    // Async single-arg arrow with escaped parameter
    const out2 = minifyCode('export const run = () => (async longV\\u0061lue => longValue)(9);', { module: true });
    const mod2 = await evalModuleSource(out2, dir);
    assert.equal(await mod2.run(), 9, out2);

    // Escaped reference to unescaped single-arg arrow parameter
    const out3 = minifyCode('export const run = () => (longValue => longV\\u0061lue + 1)(6);', { module: true });
    const mod3 = await evalModuleSource(out3, dir);
    assert.equal(mod3.run(), 7, out3);

    // Define shadowing with escaped single-arg arrow parameter
    const out4 = minify('const f = FL\\u0041G => FLAG; return f(3);', {
      define: { FLAG: '99' },
    });
    assert.equal(new Function(out4.code)(), 3, out4.code);

    // Escaped export and escaped import alias do not break or collide with mangled bindings
    const out5 = minifyCode('const longValue = 11; export { longV\\u0061lue };', { module: true });
    const mod5 = await evalModuleSource(out5, dir);
    assert.equal(mod5.longValue, 11, out5);

    const out6 = minifyCode(
      'import { a as \\u0065 } from "./dep.mjs"; const longVar = 20; export const run = () => e + longVar;',
      { module: true }
    );
    const mod6 = await evalModuleSource(out6, dir, { 'dep.mjs': 'export const a = 22;\n' });
    assert.equal(mod6.run(), 42, out6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PICT matrix: minifier class elements and escaped identifiers (all 37 rows)', async () => {
  const rows = parseTsv(tsvPath);
  assert.ok(rows.length >= 30);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-min-pict-'));
  try {
    for (const [idx, row] of rows.entries()) {
      const opts = {
        whitespace: true,
        identifiers: row.identifiers === 'true',
        syntax: row.syntax === 'true',
        module: row.module === 'true',
      };
      const nextElemCode = {
        method: 'g() { return 10; }',
        computed_method: '["g"]() { return 10; }',
        private_method: '#p() { return 10; }\n g() { return this.#p(); }',
        static_field: 'static s = 10;\n g() { return C.s; }',
      }[row.nextElem];

      if (row.construct === 'kw_field_in') {
        const body = `class C { in\n ${nextElemCode} }`;
        const src = opts.module
          ? `${body}\nexport const run = () => [new C().g(), "in" in new C()];`
          : `function run() { ${body}\nreturn [new C().g(), "in" in new C()]; } return run();`;
        const out = minify(src, opts);
        if (opts.module) {
          const m = await evalModuleSource(out.code, dir);
          assert.deepEqual(m.run(), [10, true], `row ${idx}: ${out.code}`);
        } else {
          assert.deepEqual(new Function(out.code)(), [10, true], `row ${idx}: ${out.code}`);
        }
      } else if (row.construct === 'kw_field_after_field') {
        const body = `class C { first\n in\n ${nextElemCode} }`;
        const src = opts.module
          ? `${body}\nexport const run = () => [new C().g(), "first" in new C(), "in" in new C()];`
          : `function run() { ${body}\nreturn [new C().g(), "first" in new C(), "in" in new C()]; } return run();`;
        const out = minify(src, opts);
        if (opts.module) {
          const m = await evalModuleSource(out.code, dir);
          assert.deepEqual(m.run(), [10, true, true], `row ${idx}: ${out.code}`);
        } else {
          assert.deepEqual(new Function(out.code)(), [10, true, true], `row ${idx}: ${out.code}`);
        }
      } else if (row.construct === 'accessor_kw_field' || row.construct === 'accessor_ident_field') {
        // Syntactic newline / property name preservation check for stage-3 `accessor` modifier
        const fieldDecl = row.construct === 'accessor_kw_field' ? 'accessor in' : 'const longField = 5; class C { accessor longField = longField;';
        const src = row.construct === 'accessor_kw_field'
          ? `class C { accessor in\n ${nextElemCode} }`
          : `${fieldDecl}\n ${nextElemCode} }`;
        const out = minify(src, opts);
        if (row.construct === 'accessor_kw_field') {
          assert.match(out.code, /accessor in\n/, `row ${idx}: ${out.code}`);
        } else {
          assert.match(out.code, /accessor longField=/, `row ${idx}: ${out.code}`);
        }
      } else if (row.construct === 'field_then_decorator') {
        const src = `class C { x = 1\n @dec ${nextElemCode} }`;
        const out = minify(src, opts);
        assert.match(out.code, /\n@dec\b/, `row ${idx}: ${out.code}`);
      } else if (row.construct === 'single_arrow_escaped') {
        const src = opts.module
          ? 'export const run = () => (longV\\u0061lue => longValue + 1)(41);'
          : 'function run() { return (longV\\u0061lue => longValue + 1)(41); } return run();';
        const out = minify(src, opts);
        if (opts.module) {
          const m = await evalModuleSource(out.code, dir);
          assert.equal(m.run(), 42, `row ${idx}: ${out.code}`);
        } else {
          assert.equal(new Function(out.code)(), 42, `row ${idx}: ${out.code}`);
        }
      } else if (row.construct === 'async_arrow_escaped') {
        const src = opts.module
          ? 'export const run = () => (async longV\\u0061lue => longValue + 2)(40);'
          : 'function run() { return (async longV\\u0061lue => longValue + 2)(40); } return run();';
        const out = minify(src, opts);
        if (opts.module) {
          const m = await evalModuleSource(out.code, dir);
          assert.equal(await m.run(), 42, `row ${idx}: ${out.code}`);
        } else {
          assert.equal(await new Function(out.code)(), 42, `row ${idx}: ${out.code}`);
        }
      } else if (row.construct === 'export_escaped') {
        const out = minify('const longValue = 77; export { longV\\u0061lue };', opts);
        const m = await evalModuleSource(out.code, dir);
        assert.equal(m.longValue, 77, `row ${idx}: ${out.code}`);
      } else if (row.construct === 'import_escaped') {
        const out = minify('import { v as \\u0065 } from "./d.mjs"; const longLocal = 12; export const run = () => e + longLocal;', opts);
        const m = await evalModuleSource(out.code, dir, { 'd.mjs': 'export const v = 30;\n' });
        assert.equal(m.run(), 42, `row ${idx}: ${out.code}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Class field ASI before operator-spelled field vs multiline binary in/instanceof continuation with regex', () => {
  for (const identifiers of [false, true]) {
    const src = `
      class Box {
        init = 1
        typeof
        g() { return 7; }
        hasSlash = "/"
          in { "/": true } && /\\//.test("/")
        isRe = (/x/)
          instanceof RegExp && /x/.test("x")
      }
      return (() => { const b = new Box(); return [b.init, "typeof" in b, b.g(), b.hasSlash, b.isRe]; })();
    `;
    const out = minify(src, { whitespace: true, identifiers, syntax: true, module: false });
    assert.deepEqual(new Function(out.code)(), [1, true, 7, true, true], out.code);
  }
});

test('Round 1 review fixes: class field ASI resets before string-named and number-named fields preceding operator-spelled fields', () => {
  for (const identifiers of [false, true]) {
    const src = `
      class C {
        x = 1
        "a"
        in
        g() { return 42; }
        static y = 2
        2
        instanceof
        h() { return 99; }
      }
      return (() => {
        const c = new C();
        return [c.x, "a" in c, "in" in c, c.g(), C.y, 2 in c, "instanceof" in c, c.h()];
      })();
    `;
    const out = minify(src, { whitespace: true, identifiers, syntax: true, module: false });
    assert.deepEqual(new Function(out.code)(), [1, true, true, 42, 2, true, true, 99], out.code);
  }
});

test('Round 2 review fixes: class field postfix ++/-- ASI before computed-name field and operator-spelled field', () => {
  for (const identifiers of [false, true]) {
    const src = `
      let v = 0;
      class C {
        p = v++
        [1]
        in
        g() { return 42; }
        q = v--
        [2]
        instanceof
        h() { return 7; }
      }
      return (() => {
        const c = new C();
        return [c.p, v, 1 in c, "in" in c, c.g(), c.q, 2 in c, "instanceof" in c, c.h()];
      })();
    `;
    const out = minify(src, { whitespace: true, identifiers, syntax: true, module: false });
    assert.deepEqual(new Function(out.code)(), [0, 0, true, true, 42, 1, true, true, 7], out.code);
  }
});


