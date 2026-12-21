// Errors that `main` (d0340c5) already had, listed as B1-B10 in the review of 2026-12-06.
// The oracle is the unbundled ES module or CommonJS module run by Node: values, exceptions and exports.
// cjs and iife output also runs in an empty `vm` context; iife output always runs as a script.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const importFile = (p) => import(pathToFileURL(p).href);
import vm from 'node:vm';
import { createRequire, SourceMap } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle } = require('../dist/index.cjs');

function withTmp(prefix, fn) {
  return async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
      await fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function writeFiles(tmp, files) {
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), source);
}

// A value or the constructor name of what was thrown, as JSON (functions by kind only).
async function settle(run) {
  try {
    const v = await run();
    return { value: JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'function' ? 'function' : x === undefined ? '<undefined>' : x)) ?? 'null') };
  } catch (err) {
    return { throws: err?.constructor?.name ?? String(err) };
  }
}

let serial = 0;
async function runOutput(code, format, mode, dir) {
  if (mode === 'empty') {
    const ctx = vm.createContext({});
    if (format === 'iife') vm.runInContext(code, ctx);
    else {
      const mod = { exports: {} };
      vm.runInContext(`(function (module, exports) {\n${code}\n})`, ctx)(mod, mod.exports);
    }
    return await ctx.__r;
  }
  delete globalThis.__r;
  try {
    if (format === 'esm') {
      const file = path.join(dir, `out-${serial++}.mjs`);
      fs.writeFileSync(file, code);
      await importFile(file);
    } else if (format === 'iife') {
      vm.runInThisContext(code);
    } else {
      const mod = { exports: {} };
      new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
    }
    return await globalThis.__r;
  } finally {
    delete globalThis.__r;
  }
}

// The entry sets `globalThis.__r` (maybe to a promise). Returns one line per output that differs.
async function diffsFromNode(tmp, entry, { formats = ['esm', 'cjs', 'iife'], modes = ['host', 'empty'], bundleOptions = {} } = {}) {
  delete globalThis.__r;
  const expected = await settle(async () => {
    if (entry.endsWith('.cjs')) require(path.join(tmp, entry));
    else await importFile(path.join(tmp, entry));
    return globalThis.__r;
  });
  delete globalThis.__r;
  assert.ok(!('value' in expected) || expected.value !== null, `${entry}: the unbundled module must set a value`);
  const out = path.join(tmp, 'out');
  fs.mkdirSync(out, { recursive: true });
  const failures = [];
  for (const format of formats) {
    for (const minify of [false, true]) {
      let code = '';
      try {
        code = bundle({ entry: path.join(tmp, entry), format, minify, ...bundleOptions }).code;
      } catch (err) {
        failures.push(`${entry} ${format} minify=${minify}: build failed: ${err.message}`);
        continue;
      }
      for (const mode of format === 'esm' ? ['host'] : modes) {
        const got = await settle(() => runOutput(code, format, mode, out));
        if (JSON.stringify(got) !== JSON.stringify(expected)) {
          failures.push(`${entry} ${format} minify=${minify} ${mode}: ${JSON.stringify(got)} != ${JSON.stringify(expected)}\n${code}`);
        }
      }
    }
  }
  return failures;
}

async function assertSameAsNode(tmp, entries, options) {
  const failures = [];
  for (const entry of [].concat(entries)) failures.push(...await diffsFromNode(tmp, entry, options));
  assert.equal(failures.length, 0, `${failures.length} outputs differ:\n${failures.join('\n')}`);
}

test('B1: a user binding named like a generated helper does not hide the helper', withTmp('pulsec-pre-b1-', async (tmp) => {
  const files = {
    'dep.mjs': 'export const v = 5;\n',
    'dep.cjs': 'exports.v = 6;\n',
    // A CommonJS module that `import()` loads lazily while an eager module requires it.
    'lazy.cjs': 'exports.v = 7;\n',
  };
  const entries = [];
  const add = (name, source) => { files[name] = source; entries.push(name); };
  for (const id of [0, 1, 2, 3]) {
    for (const prefix of ['__require_m', '__get_ns_m', '__lazy_ns_m', '__ns_ext_m', '__cjs_m']) {
      const name = `${prefix}${id}`;
      add(`req-param-${name}.cjs`, `function f(${name}) { return [require("./dep.cjs").v, require("./dep.mjs").v, ${name}]; }\nglobalThis.__r = f(1);\n`);
      add(`req-local-${name}.cjs`, `function f() { const ${name} = 2; return [require("./dep.cjs").v, require("./dep.mjs").v, ${name}]; }\nglobalThis.__r = f();\n`);
      add(`req-top-${name}.cjs`, `var ${name} = 3;\nglobalThis.__r = [require("./dep.cjs").v, require("./dep.mjs").v, ${name}];\n`);
      add(`imp-param-${name}.mjs`, `import * as ns from "./dep.mjs";\nimport * as cns from "./dep.cjs";\nimport { v as cv } from "./dep.cjs";\nfunction f(${name}) { return [ns.v, cns.v, cv, ${name}]; }\nglobalThis.__r = f(1);\n`);
      add(`imp-top-${name}.mjs`, `import * as ns from "./dep.mjs";\nimport * as cns from "./dep.cjs";\nconst ${name} = 3;\nglobalThis.__r = [ns.v, cns.v, ${name}];\n`);
      add(`lazy-${name}.mjs`, `import "./dep.cjs";\nfunction f(${name}) { return import("./lazy.cjs").then((m) => [m.v, m.default.v, ${name}]); }\nglobalThis.__r = f(1);\n`);
      add(`lazy-esm-${name}.mjs`, `import { v } from "./dep.mjs";\nfunction f(${name}) { return import("./dep.mjs").then((m) => [m.v, v, ${name}]); }\nglobalThis.__r = f(1);\n`);
    }
    for (const ii of [0, 1, 2]) {
      const name = `__ns_m${id}_${ii}`;
      add(`ns-param-${name}.mjs`, `import * as ns from "./dep.mjs";\nimport * as cns from "./dep.cjs";\nfunction f(${name}) { return [ns.v, cns.v, ${name}]; }\nglobalThis.__r = f(1);\n`);
      add(`ns-top-${name}.mjs`, `import * as cns from "./dep.cjs";\nimport * as ns from "./dep.mjs";\nconst ${name} = 3;\nglobalThis.__r = [ns.v, cns.v, ${name}];\n`);
    }
  }
  writeFiles(tmp, files);
  await assertSameAsNode(tmp, entries);
}));

test('B1: with code splitting, chunks agree on the helper names they export and import', withTmp('pulsec-pre-b1-split-', async (tmp) => {
  const failures = [];
  for (const id of [0, 1, 2, 3, 4]) {
    for (const prefix of ['__require_m', '__get_ns_m', '__lazy_ns_m', '__ns_ext_m']) {
      const name = `${prefix}${id}`;
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      writeFiles(dir, {
        'dep.cjs': 'exports.v = 6;\n',
        'dep.mjs': 'export const v = 5;\n',
        'a.cjs': `function f(${name}) { return [require("./dep.cjs").v, require("./dep.mjs").v, ${name}]; }\nglobalThis.__r = f(1);\n`,
        'b.mjs': `import * as ns from "./dep.mjs";\nimport c from "./dep.cjs";\nconst ${name} = 2;\nglobalThis.__r = [ns.v, c.v, ${name}, await import("./a.cjs").then(() => globalThis.__r)];\n`,
      });
      delete globalThis.__r;
      await importFile(path.join(dir, 'b.mjs'));
      const expected = JSON.stringify(await globalThis.__r);
      for (const minify of [false, true]) {
        const res = bundle({ entries: [path.join(dir, 'b.mjs'), path.join(dir, 'a.cjs')], format: 'esm', splitting: true, minify });
        const out = path.join(dir, `out-${minify}`);
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
        for (const ch of res.chunks) fs.writeFileSync(path.join(out, ch.fileName), ch.code);
        delete globalThis.__r;
        const got = JSON.stringify((await settle(async () => { await importFile(path.join(out, res.chunks[0].fileName)); return globalThis.__r; })));
        if (got !== JSON.stringify({ value: JSON.parse(expected) })) failures.push(`${name} minify=${minify}: ${got} != ${expected}\n${res.chunks.map((c) => `// ${c.fileName}\n${c.code}`).join('\n')}`);
      }
    }
  }
  delete globalThis.__r;
  assert.equal(failures.length, 0, failures.join('\n'));
}));

test('B2: a `{` after an operator or an expression keyword opens an object, whose keys are not import names', withTmp('pulsec-pre-b2-', async (tmp) => {
  // `y` is renamed in the bundle: an ES module import (`x as y`) or a CommonJS import snapshot.
  const imports = {
    esm: 'import { x as y } from "./dep.mjs";',
    cjs: 'import { x as y } from "./dep.cjs";',
  };
  const exprs = [
    '0 || {y}', '1 && {y}', '0||{y: 2}', '1&&{y(){ return 3; }}.y()', 'null ?? {y}', '"y" in {y}', '"y"in{y:1}',
    '[typeof {y}, typeof{y}.y]', 'void {y}', 'delete {y}.y', '({y}) instanceof Object && {y} instanceof Object',
    '1 | {y}.y', '1 & {y}.y', '1 ^ {y}.y', '2 * {y}.y', '2 / {y}.y', '2 % {y}.y', '2 ** {y}.y', '1 < {y}.y', '1 > {y}.y',
    '1 << {y}.y', '1 >> {y}.y', '1 >>> {y}.y', '1 <= {y}.y', '1 >= {y}.y', '1 == {y}.y', '1 != {y}.y', '~{y}.y', '-{y}.y',
    '[...{y: [1]}.y]', '({...{y}})', '`${{y}.y}`', '`a${0}b${{y}.y}`', 'new {y: class { z = 4; }}.y().z',
    '1 ? {y} : {y: 9}', '(() => {y})()', '[0, {y}]', '0 || \n{y}', '1 &&\n{y}',
  ];
  const files = { 'dep.mjs': 'export const x = 1;\n', 'dep.cjs': 'exports.x = 1;\n' };
  const entries = [];
  exprs.forEach((expr, i) => {
    for (const [kind, clause] of Object.entries(imports)) {
      const name = `e${i}-${kind}.mjs`;
      files[name] = `${clause}\nconst a = ${expr};\nfunction f() { return ${expr}; }\nglobalThis.__r = [a, f(), y];\n`;
      entries.push(name);
    }
  });
  // Still blocks: after a postfix update and a line break, after `return`, `yield` or a name and a line break.
  for (const [kind, clause] of Object.entries(imports)) {
    const blocks = {
      update: 'let n = 0, out = [];\nn++\n{ out.push(y) }\nglobalThis.__r = [n, out];\n',
      'return-nl': 'function f() {\n  return\n  { y }\n}\nglobalThis.__r = [f(), y];\n',
      'yield-nl': 'function* g() {\n  yield\n  { y }\n}\nglobalThis.__r = [[...g()], y];\n',
      label: 'const out = [];\nif (y) { y: out.push(y) }\n{ y: { out.push(y) } }\nglobalThis.__r = out;\n',
      'case-block': 'const out = [];\nswitch (1) { case 1: { out.push(y) } }\nglobalThis.__r = out;\n',
    };
    for (const [b, body] of Object.entries(blocks)) {
      const name = `block-${b}-${kind}.mjs`;
      files[name] = `${clause}\n${body}`;
      entries.push(name);
    }
  }
  // CommonJS code with a `{` after `||`: its own names stay as written.
  files['own.cjs'] = 'const { x: y } = require("./dep.mjs");\nconst a = 0 || {y}, b = "y" in {y};\nglobalThis.__r = [a, b, y];\n';
  entries.push('own.cjs');
  writeFiles(tmp, files);
  await assertSameAsNode(tmp, entries);
}));

test('B3: a direct eval reads the import bindings and top-level names of its module, or the build fails', withTmp('pulsec-pre-b3-', async (tmp) => {
  writeFiles(tmp, {
    'dep.mjs': 'export let x = 1;\nexport const y = 2;\nexport default 7;\nexport function inc() { x++; }\n',
    'dep.cjs': 'exports.c = 3;\nexports.d = 4;\n',
    // (Only imported `const`s, namespaces and CommonJS imports: other imports fail the build, see M4.)
    'named.mjs': 'import { y } from "./dep.mjs";\nglobalThis.__r = eval("y");\n',
    'alias-fn.mjs': 'import { y as yy } from "./dep.mjs";\nfunction f() { return eval("yy + 1"); }\nglobalThis.__r = f();\n',
    'ns.mjs': 'import * as ns from "./dep.mjs";\nglobalThis.__r = eval("[ns.x, ns.y, ns.default, Object.keys(ns)]");\n',
    'cjs.mjs': 'import { c } from "./dep.cjs";\nimport cd from "./dep.cjs";\nimport * as cn from "./dep.cjs";\nglobalThis.__r = eval("[c, cd.d, cn.c, cn.default.d]");\n',
    'own.mjs': 'const a = 5;\nlet b = 6;\nfunction g() { return 8; }\nclass K { static k = 9; }\nglobalThis.__r = eval("[a, b, g(), K.k]");\n',
    // Node runs `dep.mjs` once per process, after `live.mjs` changed `x`: read a fresh copy.
    'dep2.mjs': 'export let x = 1;\nexport const y = 2;\nexport default 7;\n',
    'mixed.mjs': 'import { y as yy } from "./dep2.mjs";\nimport * as ns from "./dep2.mjs";\nimport { c } from "./dep.cjs";\nconst own = 1;\nglobalThis.__r = eval("[yy, ns.x, ns.default, ns.y, c, own]");\n',
    // Lazily loaded: the module's own names are read inside its loader.
    'lazy-own.mjs': 'const a = 5;\nexport const r = eval("a");\n',
    'lazy.mjs': 'globalThis.__r = import("./lazy-own.mjs").then((m) => m.r);\n',
    // Not a direct eval: the module may be renamed freely.
    'indirect.mjs': 'import "./clash.mjs";\nconst x = 2;\nconst o = { eval(s) { return s; } };\nclass C { eval() { return 1; } }\nglobalThis.__r = [x, (0, eval)("typeof x"), o.eval("x"), new C().eval()];\n',
    'clash.mjs': 'export function f(x) { return x; }\nglobalThis.q = f(1);\n',
  });
  await assertSameAsNode(tmp, ['named.mjs', 'alias-fn.mjs', 'ns.mjs', 'cjs.mjs', 'own.mjs', 'mixed.mjs', 'lazy.mjs', 'indirect.mjs']);
  delete globalThis.q;
}));

test('B3: a direct eval whose names the bundle cannot keep fails the build with the name', withTmp('pulsec-pre-b3-fail-', async (tmp) => {
  writeFiles(tmp, {
    // Another module binds `x` inside a function: the top-level `x` of the eval module would be renamed.
    'clash.mjs': 'export function f(x) { return x; }\nglobalThis.q = f(1);\n',
    'own.mjs': 'import "./clash.mjs";\nconst x = 2;\nglobalThis.__r = eval("x");\n',
    // Two modules with direct eval and the same top-level name share one scope in the bundle.
    'other-eval.mjs': 'const x = 3;\nexport const f = () => eval("x");\n',
    'two.mjs': 'import { f } from "./other-eval.mjs";\nconst x = 2;\nglobalThis.__r = [eval("x"), f()];\n',
    // An unbound global `x` read by another module.
    'global-read.mjs': 'export function g() { return typeof x; }\n',
    'global.mjs': 'import { g } from "./global-read.mjs";\nconst x = 2;\nglobalThis.__r = [eval("x"), g()];\n',
    // Two eval modules import one binding under different names.
    'dep.mjs': 'export const v = 5;\n',
    'alias-a.mjs': 'import { v as a } from "./dep.mjs";\nexport const ra = eval("a");\n',
    'aliases.mjs': 'import { ra } from "./alias-a.mjs";\nimport { v as b } from "./dep.mjs";\nglobalThis.__r = [ra, eval("b")];\n',
  });
  for (const [entry, name] of [['own.mjs', 'x'], ['two.mjs', 'x'], ['global.mjs', 'x'], ['aliases.mjs', '[ab]']]) {
    for (const format of ['esm', 'cjs', 'iife']) {
      for (const minify of [false, true]) {
        assert.throws(() => bundle({ entry: path.join(tmp, entry), format, minify }),
          new RegExp(`calls eval\\(\\) directly, which may read '${name}' by name`), `${entry} ${format} minify=${minify}`);
      }
    }
  }
  delete globalThis.q;
}));

test('B9: with code splitting, lines after a multi-line `import()` of a CommonJS-backed barrel keep their place', withTmp('pulsec-pre-b9-', async (tmp) => {
  writeFiles(tmp, {
    // `export *` of CommonJS: the call becomes `import('./chunk').then((__m) => __m.default)`.
    'barrel.mjs': 'export * from "./c.cjs";\nexport const w = 1;\n',
    'c.cjs': 'exports.v = 5;\n',
    'plain.mjs': 'export const v = 6;\n',
    'lf.cjs': 'const p = import(\n  "./barrel.mjs"\n).then((m) =>\n  m.v);\nmodule.exports = p;\nglobalThis.__r = p;\n',
    'crlf.cjs': 'const p = import(\r\n  "./barrel.mjs"\r\n).then((m) =>\r\n  m.v);\r\nmodule.exports = p;\r\nglobalThis.__r = p;\r\n',
    'spec.cjs': 'const p = import(\n  "./plain.mjs"\n).then((m) =>\n  m.v);\nmodule.exports = p;\nglobalThis.__r = p;\n',
  });
  for (const entry of ['lf.cjs', 'crlf.cjs', 'spec.cjs']) {
    const res = bundle({ entry: path.join(tmp, entry), format: 'esm', splitting: true, sourcemap: true });
    const chunk = res.chunks[0];
    const sm = new SourceMap(JSON.parse(chunk.map));
    for (const [needle, line] of [['module.exports = p', 4], ['globalThis.__r = p', 5]]) {
      const idx = chunk.code.indexOf(needle);
      assert.ok(idx >= 0, `${entry}: ${needle}\n${chunk.code}`);
      const before = chunk.code.slice(0, idx);
      const genLine = before.split(/\r\n|\r|\n/).length - 1;
      const genCol = idx - Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) - 1;
      const e = sm.findEntry(genLine, genCol);
      assert.equal(e.originalLine, line, `${entry} ${needle}: ${JSON.stringify(e)}\n${chunk.code}`);
      assert.ok(String(e.originalSource).endsWith(entry), `${entry}: ${e.originalSource}`);
    }
    const out = path.join(tmp, `out-${entry}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const ch of res.chunks) fs.writeFileSync(path.join(out, ch.fileName), ch.code);
    delete globalThis.__r;
    await importFile(path.join(out, chunk.fileName));
    assert.equal(await globalThis.__r, entry === 'spec.cjs' ? 6 : 5, entry);
    delete globalThis.__r;
  }
}));

test('B4, B5, B8 (already fixed): import() in a CommonJS default, the blamed module, escaped `arguments` beside await', withTmp('pulsec-pre-b458-', async (tmp) => {
  writeFiles(tmp, {
    'dep.mjs': 'export const v = 5;\n',
    // B4
    'default.cjs': 'function f(x = import("./dep.mjs")) { return x; }\nglobalThis.__r = f().then((m) => m.v);\n',
    // B5
    'entry.mjs': "export const o = { await() {} };\nimport './bad.mjs';\n",
    'bad.mjs': 'globalThis.x = import.meta.url;\n',
    // B8: `\u0061rguments` is `arguments`, an error in the class contexts that confirm top-level await.
    'tla-esc.mjs': 'export const z = [await (1), () => \\u0061rguments];\nglobalThis.__r = 1;\n',
    'tla-esc2.mjs': 'export const z = [await 1, () => argument\\u0073];\nglobalThis.__r = 1;\n',
    'looks-esc.mjs': "export const present = 'await' in { await() {}, unused: () => \\u0061rguments };\nglobalThis.__r = present;\n",
  });
  await assertSameAsNode(tmp, ['default.cjs', 'looks-esc.mjs']);
  for (const format of ['cjs', 'iife']) {
    assert.throws(() => bundle({ entry: path.join(tmp, 'entry.mjs'), format }), /^Error: import\.meta in '[^']*[\\/]bad\.mjs'/);
    for (const entry of ['tla-esc.mjs', 'tla-esc2.mjs']) {
      assert.throws(() => bundle({ entry: path.join(tmp, entry), format }), new RegExp(`^Error: Top-level await in '[^']*[\\\\/]${entry.replace('.', '\\.')}'`), `${entry} ${format}`);
    }
  }
}));

test('B6: a plain script beside ES module code stays sloppy in cjs and iife output, as Node runs it', withTmp('pulsec-pre-b6-', async (tmp) => {
  // Neither module syntax nor CommonJS names: Node runs such a `.js` file as CommonJS.
  const probe = (tag) => `globalThis.__s${tag} = [(function () { return this === undefined ? "strict" : "sloppy"; })(), (function (a) { arguments[0] = 2; return a; })(1), (function () { try { undeclared_b6 = 1; delete globalThis.undeclared_b6; return "sloppy"; } catch (e) { return "strict"; } })(), typeof this, (function () { var o = { w: 1 }; with (o) return w; })()];\nvar shared = "${tag}";\n`;
  writeFiles(tmp, {
    'p1.js': probe(1),
    'p2.js': probe(2),
    'dep.mjs': 'export const v = 5;\nexport const strict = (function () { return this === undefined; })();\n',
    'side.mjs': 'import "./p1.js";\nimport "./p2.js";\nexport const k = 1;\nconst shared = "esm";\nglobalThis.__r = [globalThis.__s1, globalThis.__s2, shared, (function () { return this === undefined; })()];\n',
    'lazy.mjs': 'import { v } from "./dep.mjs";\nglobalThis.__r = import("./p1.js").then(() => [globalThis.__s1, v]);\n',
    'plain-entry.js': `const d = require("./dep.mjs");\n${probe(3)}globalThis.__r = [globalThis.__s3, d.v, d.strict];\n`,
  });
  await assertSameAsNode(tmp, ['side.mjs', 'lazy.mjs', 'plain-entry.js'], { formats: ['cjs', 'iife'] });
  for (const k of ['__s1', '__s2', '__s3']) delete globalThis[k];
}));

test('B10: a CommonJS module that an ES module imports runs at its place among the imported modules', withTmp('pulsec-pre-b10-order-', async (tmp) => {
  const log = (n) => `(globalThis.__log ??= []).push(${JSON.stringify(n)});\n`;
  const done = 'const __l = globalThis.__log; delete globalThis.__log; globalThis.__r = __l;\n';
  const files = {
    'a.mjs': log('a'),
    'b.mjs': log('b'),
    'c.cjs': `${log('c')}exports.v = 1;\n`,
    'j.cjs': `${log('j1')}require("./k.cjs");\n${log('j2')}`,
    'k.cjs': log('k'),
    'n1.cjs': `${log('n1')}require("./n2.cjs");\n`,
    'n2.cjs': log('n2'),
    'na.mjs': `import "./n1.cjs";\n${log('na')}`,
    'between.mjs': `import "./a.mjs";\nimport "./c.cjs";\nimport "./b.mjs";\n${log('e')}${done}`,
    'first.mjs': `import "./c.cjs";\nimport "./a.mjs";\n${log('e')}${done}`,
    'named.mjs': `import "./a.mjs";\nimport { v } from "./c.cjs";\nimport "./b.mjs";\n${log('e')}${done}globalThis.__r.push(v);\n`,
    'required-first.mjs': `import "./j.cjs";\nimport "./k.cjs";\n${log('e')}${done}`,
    'imported-first.mjs': `import "./k.cjs";\nimport "./j.cjs";\n${log('e')}${done}`,
    'nested.mjs': `import "./b.mjs";\nimport "./na.mjs";\n${log('e')}${done}`,
    'lazy.mjs': `${log('e')}globalThis.__r = import("./between.mjs").then(() => globalThis.__r);\n`,
  };
  // Node runs a module once per process: each entry gets its own copy of the modules.
  const entries = ['between.mjs', 'first.mjs', 'named.mjs', 'required-first.mjs', 'imported-first.mjs', 'nested.mjs', 'lazy.mjs'];
  for (const e of entries) fs.mkdirSync(path.join(tmp, e.slice(0, -4)));
  for (const e of entries) writeFiles(tmp, Object.fromEntries(Object.entries(files).map(([n, c]) => [`${e.slice(0, -4)}/${n}`, c])));
  await assertSameAsNode(tmp, entries.map((e) => `${e.slice(0, -4)}/${e}`));
  delete globalThis.__log;
}));

// The exports of the bundle: names (sorted) and values. iife output is read from the global `Lib`.
async function exportsOfOutput(code, format, mode, dir) {
  const shape = (o) => JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(o).filter((k) => k !== 'module.exports').sort().map((k) => [k, o[k] === undefined ? '<undefined>' : o[k]]))));
  if (format === 'esm') {
    const file = path.join(dir, `exp-${serial++}.mjs`);
    fs.writeFileSync(file, code);
    return shape(await importFile(file));
  }
  if (mode === 'empty') {
    const ctx = vm.createContext({});
    if (format === 'iife') { vm.runInContext(code, ctx); return shape(vm.runInContext('Lib', ctx)); }
    const mod = { exports: {} };
    vm.runInContext(`(function (module, exports) {\n${code}\n})`, ctx)(mod, mod.exports);
    return shape(mod.exports);
  }
  if (format === 'iife') {
    // `var Lib` makes a global that cannot be deleted: clear it instead.
    try {
      vm.runInThisContext(code);
      return shape(globalThis.Lib);
    } finally {
      globalThis.Lib = undefined;
    }
  }
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
  return shape(mod.exports);
}

// Each entry runs in its own directory (Node runs a module once per process). `expect` overrides Node's names
// (cjs and iife copy the names of a CommonJS module whose names are not static at run time).
async function exportDiffs(tmp, files, entry, { formats = ['esm', 'cjs', 'iife'], expect } = {}) {
  const dir = path.join(tmp, entry.replace(/\W/g, '_'));
  fs.mkdirSync(dir);
  writeFiles(dir, files);
  const want = expect ?? JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(await importFile(path.join(dir, entry)))
    .filter(([k]) => k !== 'module.exports').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, v === undefined ? '<undefined>' : v]))));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const failures = [];
  for (const format of formats) {
    for (const minify of [false, true]) {
      let code;
      try {
        code = bundle({ entry: path.join(dir, entry), format, minify, globalName: format === 'iife' ? 'Lib' : undefined }).code;
      } catch (err) {
        failures.push(`${entry} ${format} minify=${minify}: build failed: ${err.message}`);
        continue;
      }
      for (const mode of format === 'esm' ? ['host'] : ['host', 'empty']) {
        const got = await settle(() => exportsOfOutput(code, format, mode, out));
        if (JSON.stringify(got) !== JSON.stringify({ value: want })) failures.push(`${entry} ${format} minify=${minify} ${mode}: ${JSON.stringify(got)} != ${JSON.stringify(want)}\n${code}`);
      }
    }
  }
  return failures;
}

test('the entry exports the names of a CommonJS module it re-exports with `export *`, as Node does', withTmp('pulsec-pre-cjs-star-', async (tmp) => {
  const cjs = {
    'c1.cjs': 'exports.v = 5;\nexports["s-t"] = 6;\nmodule.exports.w = 7;\nmodule.exports[\'q\'] = 8;\nexports.default = 9;\nexports.v2 = exports.v3 = 10;\nexports.v == 1;\n',
    'c2.cjs': 'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = 1;\nexports.m = 2;\n',
    'c3.cjs': 'const a = 1, b = 2;\nmodule.exports = { a, b: b, "c d": a, };\n',
    'c4.cjs': 'module.exports = require("./c1.cjs");\n',
    'c5.cjs': 'var x = { y: 3 };\nObject.defineProperty(exports, "g", { enumerable: true, get: function () { return x.y; } });\nObject.defineProperty(exports, "g2", { get() { return x.y; } });\n',
    'c6.cjs': 'exports.v = 60;\nexports.only6 = 61;\n',
    'c7.cjs': 'if (false) exports.h = 1;\nfunction f() { exports.i = 2; }\nf();\nexports.j = typeof exports;\n',
    'c8.cjs': 'const r = require("./c1.cjs");\nmodule.exports = { ...require("./c6.cjs"), r };\n',
    'c9.cjs': 'module.exports = ((o) => o)({ p: 1 });\n',
    'c11.cjs': 'const p = 1;\nmodule.exports = { p, q: 1, r: p };\n',
    'c10.cjs': 'exports = module.exports = function () {};\nexports.fv = 1;\nmodule.exports.fw = 2;\n',
    'd.mjs': 'export const v = 50;\nexport const dk = 51;\n',
    'mid.mjs': 'export * from "./c1.cjs";\nexport const k = 1;\n',
    'mid2.mjs': 'export { v } from "./c1.cjs";\n',
    'mid3.mjs': 'import { v as vv } from "./c1.cjs";\nexport { vv as v };\n',
  };
  const entries = {
    'basic.mjs': 'export * from "./c1.cjs";\nexport const z = 1;\n',
    'esmodule.mjs': 'export * from "./c2.cjs";\n',
    'literal.mjs': 'export * from "./c3.cjs";\n',
    'reexport.mjs': 'export * from "./c4.cjs";\n',
    'getter.mjs': 'export * from "./c5.cjs";\n',
    // A value other than an object literal: no names but `default`, as in Node.
    'value.mjs': 'export * from "./c9.cjs";\nexport * from "./c10.cjs";\nexport const z = 1;\n',
    // An object literal is read up to the first member whose value is not a name, as in Node.
    'literal-part.mjs': 'export * from "./c11.cjs";\n',
    'unset.mjs': 'export * from "./c7.cjs";\n',
    'spread.mjs': 'export * from "./c8.cjs";\n',
    // An own export hides the name; an ES module and another CommonJS module with the name make it ambiguous.
    'own.mjs': 'export * from "./c1.cjs";\nexport const v = 0;\nexport default 3;\n',
    'esm-clash.mjs': 'export * from "./c1.cjs";\nexport * from "./d.mjs";\n',
    'cjs-clash.mjs': 'export * from "./c1.cjs";\nexport * from "./c6.cjs";\n',
    'nested.mjs': 'export * from "./mid.mjs";\nexport const e = 2;\n',
    // One binding reached on two paths is not ambiguous.
    'same.mjs': 'export * from "./c1.cjs";\nexport * from "./mid.mjs";\n',
    'same-named.mjs': 'export * from "./c1.cjs";\nexport * from "./mid2.mjs";\n',
    'same-import.mjs': 'export * from "./c1.cjs";\nexport * from "./mid3.mjs";\n',
    'imports-too.mjs': 'import { v } from "./c1.cjs";\nexport * from "./c1.cjs";\nexport const z = v;\n',
  };
  const failures = [];
  for (const [entry, source] of Object.entries(entries)) failures.push(...await exportDiffs(tmp, { ...cjs, [entry]: source }, entry));
  assert.equal(failures.length, 0, `${failures.length} outputs differ:\n${failures.join('\n')}`);
}));

test('`export *` of a CommonJS module whose names are not static: esm lists the names Node detects, cjs and iife copy them', withTmp('pulsec-pre-cjs-star-dyn-', async (tmp) => {
  const dyn = {
    'loop.cjs': 'for (const k of ["p", "q"]) exports[k] = 1;\n',
    'assign.cjs': 'Object.assign(exports, { p: 1, q: 1 });\n',
    'umd.cjs': '(function (f) { f(exports); })(function (e) { e.p = 1; e.q = 1; });\n',
    'define.cjs': 'Object.defineProperty(exports, "p", { enumerable: true, value: 1 });\nObject.defineProperty(exports, "q", { enumerable: true, get: () => 1 });\n',
    // Common shapes with some names Node detects and others it does not.
    'fn-param.cjs': 'function f(exports) { exports.q = 1; }\nf(exports);\nexports.p = 1;\n',
    'factory.cjs': '(function (root, factory) { factory(exports); })(this, function (exports) { exports.q = 1; });\nexports.p = 1;\n',
  };
  const failures = [];
  for (const name of Object.keys(dyn)) {
    const files = { [name]: dyn[name], 'entry.mjs': `export * from "./${name}";\nexport const z = 2;\n` };
    const dir = path.join(tmp, name.replace(/\W/g, '_'));
    fs.mkdirSync(dir);
    writeFiles(dir, files);
    failures.push(...await exportDiffs(dir, files, 'entry.mjs', { formats: ['esm'] }).then((f) => f.map((x) => `${name}: ${x}`)));
    fs.rmSync(path.join(dir, 'entry_mjs'), { recursive: true });
    failures.push(...await exportDiffs(dir, files, 'entry.mjs', { formats: ['cjs', 'iife'], expect: { p: 1, q: 1, z: 2 } }).then((f) => f.map((x) => `${name}: ${x}`)));
  }
  assert.equal(failures.length, 0, `${failures.length} outputs differ:\n${failures.join('\n')}`);
  // A re-export of a module outside the bundle: Node reads its names when it runs, so esm output cannot list them.
  writeFiles(tmp, { 'ext.cjs': 'module.exports = require("ext");\n', 'ext-entry.mjs': 'export * from "./ext.cjs";\n' });
  for (const minify of [false, true]) {
    assert.throws(() => bundle({ entry: path.join(tmp, 'ext-entry.mjs'), format: 'esm', minify, external: ['ext'] }),
      /'[^']*[\\/]ext-entry\.mjs' re-exports .*'[^']*[\\/]ext\.cjs'.*cannot be determined .*\(it re-exports a module that is not a bundled CommonJS module/, `minify=${minify}`);
  }
}));

test('`export *` of CommonJS: user names like the generated ones, and a user `Object`, do not change the exports', withTmp('pulsec-pre-cjs-star-names-', async (tmp) => {
  const shared = {
    'c.cjs': 'exports.a = 1;\nexports.b = 2;\n',
    'dyn.cjs': 'function f(e) { e.d = 4; }\nf(exports);\nexports.s = 3;\n',
    'm.mjs': 'export const mv = 5;\n',
  };
  const failures = [];
  for (const id of [0, 1, 2, 3, 4]) {
    const names = [`__cstar_m${id}_0`, `__cstar_m${id}_1`, `__reexp_ns_m${id}_0`, `__reexp_lazy_m${id}_0`, `__reexp_ns_${id}`];
    // As top-level bindings of the entry, and as globals read by another module.
    const top = names.map((n, i) => `export const ${n} = "user${i}";\n`).join('');
    const reader = `export const seen = [${names.map((n) => `typeof ${n}`).join(', ')}];\n`;
    for (const [entry, source] of [
      [`top-${id}.mjs`, `export * from "./c.cjs";\nexport * as ns from "./m.mjs";\n${top}`],
      [`global-${id}.mjs`, `export * from "./c.cjs";\nexport * as ns from "./m.mjs";\nexport * from "./reader.mjs";\n`],
    ]) {
      failures.push(...await exportDiffs(tmp, { ...shared, 'reader.mjs': reader, [entry]: source }, entry));
    }
  }
  // A user `Object` beside the run-time copy of CommonJS names and of an external module's names.
  for (const decl of ['const Object = { keys: () => ["x"] };', 'function Object() {}', 'class Object {}', 'var Object = 1;']) {
    const entry = `object-${failures.length}-${decl.split(' ')[0]}.mjs`;
    const files = { ...shared, 'other.mjs': `${decl}\nexport const ot = typeof Object;\n`, [entry]: `export * from "./dyn.cjs";\nexport * from "./other.mjs";\n${decl}\nexport const t = typeof Object;\n` };
    failures.push(...await exportDiffs(tmp, files, entry, { formats: ['cjs', 'iife'], expect: { d: 4, ot: decl.startsWith('var') ? 'number' : decl.startsWith('const') ? 'object' : 'function', s: 3, t: decl.startsWith('var') ? 'number' : decl.startsWith('const') ? 'object' : 'function' } }));
  }
  assert.equal(failures.length, 0, `${failures.length} outputs differ:\n${failures.join('\n')}`);
}));

test('iife globalName with dots assigns a property path; a name that is not one fails the build', withTmp('pulsec-pre-global-name-', async (tmp) => {
  writeFiles(tmp, { 'entry.mjs': 'export const v = 1;\nexport default 2;\n' });
  const entry = path.join(tmp, 'entry.mjs');
  for (const minify of [false, true]) {
    for (const [globalName, read] of [['a.b.Lib', 'a.b.Lib'], ['Lib', 'Lib'], ['$x._y.default', '$x._y.default'], ['ns.class', 'ns.class']]) {
      const code = bundle({ entry, format: 'iife', globalName, minify }).code;
      const ctx = vm.createContext({});
      vm.runInContext(code, ctx);
      assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext(read, ctx))), { default: 2, v: 1 }, `${globalName} minify=${minify}\n${code}`);
      // An object that already sits on the path is kept.
      const ctx2 = vm.createContext({});
      vm.runInContext('var a = { keep: 1, b: { keep: 2 } }; var $x = { keep: 3 }; var ns = { keep: 4 };', ctx2);
      vm.runInContext(code, ctx2);
      assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext(read, ctx2))), { default: 2, v: 1 }, `${globalName} minify=${minify}`);
      assert.equal(vm.runInContext('JSON.stringify([a.keep, a.b.keep, $x.keep, ns.keep])', ctx2), '[1,2,3,4]');
    }
    for (const globalName of ['a..b', '.a', 'a.', 'a-b', 'a b', '1a', 'a.1b', 'class', 'let.x', 'a;b', 'a.b-c', 'a b', 'a=1', 'a(b)']) {
      assert.throws(() => bundle({ entry, format: 'iife', globalName, minify }), /globalName '.*' is not a valid name/, `${JSON.stringify(globalName)} minify=${minify}`);
    }
  }
}));

// Declarations the bundle renames because another module uses the same name. `out` lists `.name` values.
const KEEP_NAMES_FILES = {
  'a.mjs': [
    'export function helper() {}',
    'export async function* agen() {}',
    'export class Box {}',
    'export class Sub extends (0, Box) { static seen = this.name; }',
    'export class Stat { static name = "custom"; }',
    'export class StatM { static name() { return "m"; } }',
    'export const arrow = () => 1;',
    'export const asyncArrow = async (x) => x;',
    'export let fnExpr = function () {};',
    'export var gen = function* () {};',
    'export const anonCls = class { static seen = this.name; };',
    'export const Named = class Inner {};',
    'export const notFn = (() => () => 1)();',
    'const early = local.name;',
    'function local() {}',
    'export const localNames = [early, local.name];',
    '',
  ].join('\n'),
  'b.mjs': 'export default function () {}\n',
  'c.mjs': 'export default class { static seen = this.name; }\n',
  'd.mjs': 'export default () => 1;\n',
  'f.mjs': 'export default function local() {}\n',
  'entry.mjs': [
    'import * as a from "./a.mjs";',
    'import b from "./b.mjs";',
    'import c from "./c.mjs";',
    'import d from "./d.mjs";',
    'import f from "./f.mjs";',
    'const early = [helper.name, agen.name];',
    'function helper() {}',
    'async function* agen() {}',
    'class Box { static seen = this.name; }',
    'class Sub {}',
    'class Stat {}',
    'class StatM {}',
    'const arrow = () => 2, asyncArrow = 3, fnExpr = function () {}, gen = 4;',
    'let anonCls = class {}, Named = 5, notFn = 6, local = () => 7;',
    'function __default() {}',
    'globalThis.__r = [',
    '  [a.helper, a.agen, a.Box, a.Sub, a.Stat, a.arrow, a.asyncArrow, a.fnExpr, a.gen, a.anonCls, a.Named, a.notFn].map((x) => x.name),',
    '  a.StatM.name(), a.Sub.seen, a.anonCls.seen, a.localNames,',
    '  [b.name, c.name, c.seen, d.name, f.name],',
    '  early, [helper.name, agen.name, Box.name, Box.seen, Sub.name, Stat.name, StatM.name, arrow.name, fnExpr.name, anonCls.name, local.name, __default.name],',
    '];',
    '',
  ].join('\n'),
};

test('keepNames keeps the `.name` of a declaration that the bundle renames', withTmp('pulsec-pre-keep-names-', async (tmp) => {
  writeFiles(tmp, KEEP_NAMES_FILES);
  // A copy shows that the unbundled program runs (Node runs each module once).
  fs.mkdirSync(path.join(tmp, 'check'));
  writeFiles(path.join(tmp, 'check'), KEEP_NAMES_FILES);
  delete globalThis.__r;
  await importFile(path.join(tmp, 'check', 'entry.mjs'));
  assert.ok(Array.isArray(globalThis.__r), 'the unbundled program runs');
  await assertSameAsNode(tmp, 'entry.mjs', { bundleOptions: { keepNames: true } });
}));

test('keepNames keeps the `.name` of renamed declarations with code splitting', withTmp('pulsec-pre-keep-names-split-', async (tmp) => {
  writeFiles(tmp, { ...KEEP_NAMES_FILES, 'package.json': '{"type":"module"}', 'other.mjs': 'import { helper, Box } from "./a.mjs";\nfunction Box2() {}\nexport const o = [helper.name, Box.name, Box2.name];\n' });
  delete globalThis.__r;
  await importFile(path.join(tmp, 'entry.mjs'));
  const expected = JSON.stringify(globalThis.__r);
  const failures = [];
  for (const minify of [false, true]) {
    const res = bundle({ entries: [path.join(tmp, 'entry.mjs'), path.join(tmp, 'other.mjs')], format: 'esm', splitting: true, minify, keepNames: true });
    const out = path.join(tmp, `out-${minify}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const ch of res.chunks) fs.writeFileSync(path.join(out, ch.fileName), ch.code);
    delete globalThis.__r;
    await importFile(path.join(out, res.chunks[0].fileName));
    const got = JSON.stringify(globalThis.__r);
    if (got !== expected) failures.push(`minify=${minify}: ${got} != ${expected}\n${res.chunks.map((c) => `// ${c.fileName}\n${c.code}`).join('\n')}`);
  }
  delete globalThis.__r;
  assert.equal(failures.length, 0, failures.join('\n'));
}));

test('without keepNames the output does not change', withTmp('pulsec-pre-keep-names-off-', async (tmp) => {
  writeFiles(tmp, KEEP_NAMES_FILES);
  for (const format of ['esm', 'cjs', 'iife']) {
    for (const minify of [false, true]) {
      const code = bundle({ entry: path.join(tmp, 'entry.mjs'), format, minify }).code;
      assert.ok(!code.includes('"name"'), `${format} minify=${minify}`);
    }
  }
}));

test('M1: an unused named import of a CommonJS module does not list its keys (no `ownKeys` call)', withTmp('pulsec-pre-m1-', async (tmp) => {
  writeFiles(tmp, {
    'd.cjs': 'exports.x = 1;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });\n',
    'unused.mjs': 'import { x } from "./d.cjs";\nglobalThis.__r = 42;\n',
    'dead.mjs': 'import { x } from "./d.cjs";\nfunction unused() { return x; }\nglobalThis.__r = 43;\n',
    'default.mjs': 'import d from "./d.cjs";\nglobalThis.__r = 44;\n',
    'bare.mjs': 'import "./d.cjs";\nglobalThis.__r = 45;\n',
    'mid.mjs': 'import { x } from "./d.cjs";\nexport const k = 1;\n',
    'via.mjs': 'import { k } from "./mid.mjs";\nglobalThis.__r = k;\n',
  });
  await assertSameAsNode(tmp, ['unused.mjs', 'dead.mjs', 'default.mjs', 'bare.mjs', 'via.mjs']);
}));

test('M2: in iife output a direct eval in ES module code sees no `arguments`, and top-level `this` stays undefined', withTmp('pulsec-pre-m2-', async (tmp) => {
  writeFiles(tmp, {
    'c.cjs': 'module.exports = 1;\n',
    'plain.mjs': 'export {};\nglobalThis.__r = eval("typeof arguments");\n',
    'mixed.mjs': 'import x from "./c.cjs";\nglobalThis.__r = [x, eval("typeof arguments")];\n',
    'nested.mjs': 'export {};\nfunction f() { return eval("typeof arguments"); }\nglobalThis.__r = [f(), (() => eval("typeof arguments"))()];\n',
    // `this` only inside functions, methods and classes: still an arrow.
    // (`this` in a class field or a static block counts as top-level: the detection over-reports there.)
    'inner-this.mjs': 'export {};\nconst o = { m() { return this === o; } };\nclass K { m() { return this; } }\nfunction g() { return this; }\nglobalThis.__r = [o.m(), new K().m() instanceof K, g(), eval("typeof arguments")];\n',
    // Top-level `this` without eval (the fix of the previous review): undefined, also with CommonJS beside it.
    'top-this.mjs': 'export {};\nconst a = () => this;\nglobalThis.__r = [typeof this, typeof a(), typeof (() => { return this; })()];\n',
    'top-this-cjs.mjs': 'import x from "./c.cjs";\nglobalThis.__r = [x, typeof this];\n',
    // A direct eval inside a function reads that function's `arguments`: it may share the bundle with top-level `this`.
    'fn-eval-this.mjs': 'export {};\nfunction f() { return eval("arguments.length"); }\nglobalThis.__r = [typeof this, f(1, 2)];\n',
  });
  await assertSameAsNode(tmp, ['plain.mjs', 'mixed.mjs', 'nested.mjs', 'inner-this.mjs', 'top-this.mjs', 'top-this-cjs.mjs', 'fn-eval-this.mjs'], { formats: ['iife'] });
  // Both in one bundle: the eval would see the function's `arguments`, so the build fails.
  writeFiles(tmp, {
    'both.mjs': 'export {};\nglobalThis.t = typeof this;\nglobalThis.__r = eval("typeof arguments");\n',
    'split-this.mjs': 'export const t = typeof this;\n',
    'split.mjs': 'import { t } from "./split-this.mjs";\nglobalThis.__r = [t, eval("typeof arguments")];\n',
  });
  for (const entry of ['both.mjs', 'split.mjs']) {
    for (const minify of [false, true]) {
      assert.throws(() => bundle({ entry: path.join(tmp, entry), format: 'iife', minify }),
        /calls eval\(\) directly, and module '[^']*' may read `this` at its top level/, `${entry} minify=${minify}`);
    }
    // (cjs output runs inside the CommonJS wrapper of the host, which has `arguments`: a known limit.)
    await assertSameAsNode(tmp, entry, { formats: ['esm'] });
  }
  delete globalThis.t;
}));

test('M4: a parenthesized direct eval reads the import by name, and a direct eval cannot write an import', withTmp('pulsec-pre-m4-', async (tmp) => {
  writeFiles(tmp, {
    'd.mjs': 'export const x = 42;\nexport let l = 1;\nexport default 7;\nexport function fn() { return 1; }\nexport class K {}\n',
    'c.cjs': 'exports.c = 3;\n',
    'paren.mjs': 'import { x as y } from "./d.mjs";\nglobalThis.__r = [(eval)("y"), ((eval))("y + 1"), (() => (eval)("y"))()];\n',
    // `(0, eval)` and `eval?.()` stay indirect: they read the global scope.
    'indirect.mjs': 'import "./clash.mjs";\nconst x = 2;\nglobalThis.__r = [x, (0, eval)("typeof x"), eval?.("typeof x")];\n',
    'clash.mjs': 'export function f(x) { return x; }\nglobalThis.q = f(1);\n',
    // Writes to read-only imports throw in the bundle too.
    'write-ro.mjs': 'import { x } from "./d.mjs";\nimport * as ns from "./d.mjs";\nimport { c } from "./c.cjs";\nconst t = (s) => { try { eval(s); return "ok"; } catch (e) { return e.name; } };\nglobalThis.__r = [t("x = 7"), t("ns = 7"), t("c = 7"), (eval)("x"), x, c];\n',
  });
  await assertSameAsNode(tmp, ['paren.mjs', 'indirect.mjs', 'write-ro.mjs']);
  delete globalThis.q;
  // A writable binding behind the import (`let`, function, class, default expression): the build fails, also for reads.
  writeFiles(tmp, {
    'let.mjs': 'import { l } from "./d.mjs";\nlet err; try { eval("l = 7"); } catch (e) { err = e.name; }\nglobalThis.__r = [l, err];\n',
    'let-paren.mjs': 'import { l } from "./d.mjs";\nglobalThis.__r = (eval)("l");\n',
    'fn.mjs': 'import { fn } from "./d.mjs";\nglobalThis.__r = eval("fn()");\n',
    'cls.mjs': 'import { K } from "./d.mjs";\nglobalThis.__r = eval("typeof K");\n',
    'def.mjs': 'import d from "./d.mjs";\nglobalThis.__r = eval("d");\n',
  });
  for (const [entry, name] of [['let.mjs', 'l'], ['let-paren.mjs', 'l'], ['fn.mjs', 'fn'], ['cls.mjs', 'K'], ['def.mjs', 'd']]) {
    for (const format of ['esm', 'cjs', 'iife']) {
      for (const minify of [false, true]) {
        assert.throws(() => bundle({ entry: path.join(tmp, entry), format, minify }),
          new RegExp(`calls eval\\(\\) directly, which may assign the import '${name}'`), `${entry} ${format} minify=${minify}`);
      }
    }
  }
}));

test('M5: a CommonJS module reached first through an uncalled require() runs at the place of a later static import', withTmp('pulsec-pre-m5-', async (tmp) => {
  const log = '(globalThis.__log ||= []).push';
  const done = 'globalThis.__r = [globalThis.__log, typeof v === "undefined" ? null : v]; delete globalThis.__log;\n';
  const common = {
    'a.cjs': `${log}("a"); exports.load = () => require("./c.cjs");\n`,
    'c.cjs': `${log}("c"); exports.v = 5;\n`,
    'b.mjs': `${log}("b"); export {};\n`,
    'd.cjs': `${log}("d");\n`,
    'f.mjs': `${log}("f");\n`,
    'x.mjs': `${log}("x");\n`,
  };
  // Each case in its own directory: Node runs every module once per process.
  const cases = {
    main: { 'e.mjs': `import "./a.cjs"; import "./c.cjs"; import "./b.mjs";\n${done}` },
    // The static import of c sits in a dependency: c runs before that dependency's next import.
    w1: { 'dd.mjs': `import "./c.cjs"; import "./f.mjs"; ${log}("d");\n`, 'e.mjs': `import "./a.cjs"; import "./dd.mjs";\n${done}` },
    // The next module placed is another CommonJS module: c runs before it.
    w2: { 'e.mjs': `import "./x.mjs"; import "./a.cjs"; import "./c.cjs"; import "./d.cjs";\n${done}` },
    // Names read from c, and a re-export of it.
    named: { 'e.mjs': `import "./a.cjs"; import { v } from "./c.cjs"; import "./b.mjs";\n${done}` },
    reexp: { 'm.mjs': `export { v } from "./c.cjs"; ${log}("m");\n`, 'e.mjs': `import "./a.cjs"; import { v } from "./m.mjs"; import "./b.mjs";\n${done}` },
    // A require() that runs at once keeps c inside its requirer.
    eager: { 'a.cjs': `${log}("a"); require("./c.cjs");\n`, 'e.mjs': `import "./a.cjs"; import "./b.mjs"; import "./c.cjs";\n${done}` },
  };
  const files = {};
  for (const [dir, own] of Object.entries(cases)) {
    for (const [name, src] of Object.entries({ ...common, ...own })) files[`${dir}/${name}`] = src;
  }
  for (const dir of Object.keys(cases)) fs.mkdirSync(path.join(tmp, dir));
  writeFiles(tmp, files);
  await assertSameAsNode(tmp, Object.keys(cases).map((dir) => `${dir}/e.mjs`));
}));

test('esm output: an external import whose local is named like a global that generated code reads is renamed', withTmp('pulsec-pre-ext-builtin-', async (tmp) => {
  const ext = { external: ['node:path'] };
  writeFiles(tmp, {
    'c.cjs': 'exports.v = 5;\n',
    'dep.mjs': 'export const d = 6;\n',
    // Each import form, with names the helpers (`__toESM`, `__esmNS`, ...) read from the global scope.
    'forms.mjs': 'import Object from "node:path";\nimport * as Symbol from "node:path";\nimport { sep as Reflect, join as Promise } from "node:path";\nimport Proxy, { basename as TypeError } from "node:path";\nimport * as globalThis from "node:path";\nimport { v } from "./c.cjs";\nimport * as cns from "./c.cjs";\nimport * as dns from "./dep.mjs";\nexport { Object as O };\nexport * from "./c.cjs";\nglobalThis.join;\nconst g = Function("return this")();\ng.__r = [typeof Object.join, typeof Symbol.sep, Reflect, Promise("a", "b"), typeof Proxy, TypeError("/x/y"), typeof globalThis.join, v, cns.v, dns.d, Object.keys(dns), typeof g.Object.create];\n',
    'syntax.mjs': 'import { sep as SyntaxError } from "node:path";\nimport * as ns from "./c.cjs";\nconst g = Function("return this")();\ng.__r = [SyntaxError, ns.v, typeof Object.create];\n',
  });
  await assertSameAsNode(tmp, ['forms.mjs', 'syntax.mjs'], { formats: ['esm', 'cjs'], modes: ['host'], bundleOptions: ext });
  const code = bundle({ entry: path.join(tmp, 'forms.mjs'), format: 'esm', ...ext }).code;
  assert.match(code, /import \{ "default" as Object\$1 \} from "node:path"/);
}));

test('B14: user bindings named like any generated name the bundle would use do not change the result', withTmp('pulsec-pre-b14-', async (tmp) => {
  const gen = /__(?:cjs_m|ns_exp_m|cjs_exp_m|ext_chk_[me]|ext_star_m|ext_nsx_m|fin_ns_m|reexp_ns_m|reexp_lazy_m|cstar_m|require_m|get_ns_m|lazy_ns_m|ns_ext_m|import_m|load_m|args_m)\d+(?:_\d+)?\b/g;
  const harvest = (res) => [...new Set((res.chunks ?? [res]).flatMap((c) => [...c.code.matchAll(gen)].map((m) => m[0])))].sort();
  const base = {
    'c.cjs': 'exports.a = 1;\nexports.b = 2;\n',
    'lazy.mjs': 'await 0;\nexport * from "./c.cjs";\nexport * as ns from "./star.mjs";\nexport const t = 1;\n',
    'star.mjs': 'export * from "./c.cjs";\nexport const s = 3;\n',
  };
  const entry = (names) => `import { a } from "./c.cjs";\nimport d from "./c.cjs";\nimport { u } from "./user.mjs";\nimport { seen } from "./reader.mjs";\n${names.map((n, i) => `const ${n} = "e${i}";\n`).join('')}` +
    `export * from "./star.mjs";\nexport const r = [a, d.b];\nglobalThis.__r = import("./lazy.mjs").then((m) => [m.a, m.t, m.ns.s, m.ns.a, r, u, seen, [${names.join(', ')}]]);\n`;
  const user = (names) => `${names.map((n, i) => `const ${n} = "u${i}";\n`).join('')}export const u = [${names.map((n) => `${n}, ((${n}) => ${n})(7), (() => { const ${n} = 8; return ${n}; })()`).join(', ')}];\n`;
  const reader = (names) => `export const seen = [${names.map((n) => `typeof ${n}`).join(', ')}];\n`;
  const plain = (dir) => writeFiles(dir, { ...base, 'e.mjs': entry([]), 'user.mjs': user([]), 'reader.mjs': reader([]) });
  plain(tmp);
  const names = new Set();
  for (const format of ['esm', 'cjs', 'iife']) for (const minify of [false]) names.add(harvest(bundle({ entry: path.join(tmp, 'e.mjs'), format, minify })));
  const all = [...new Set([...names].flat())];
  // Names of other modules' ids too: the ids move once these names are taken.
  for (const n of [...all]) for (let k = 0; k < 6; k++) all.push(n.replace(/\d+(?=(_\d+)?$)/, String(k)));
  const used = [...new Set(all)].sort();
  assert.ok(used.some((n) => n.startsWith('__cjs_m')) && used.some((n) => n.startsWith('__fin_ns_m')) && used.some((n) => n.startsWith('__cstar_m')), used.join(' '));
  const dir = path.join(tmp, 'named');
  fs.mkdirSync(dir);
  writeFiles(dir, { ...base, 'e.mjs': entry(used), 'user.mjs': user(used), 'reader.mjs': reader(used) });
  await assertSameAsNode(dir, 'e.mjs');
}));

test('`export *` of a CommonJS module that re-exports a bundled ES module: esm lists the names Node detects', withTmp('pulsec-pre-cjs-star-esm-', async (tmp) => {
  const esm = { 'esm.mjs': 'export const x = 1;\nexport default 2;\n' };
  const cases = {
    // require() of an ES module returns its namespace: Node detects no names.
    only: { 'c.cjs': 'module.exports = require("./esm.mjs");\n' },
    beside: { 'c.cjs': 'exports.y = 3;\nmodule.exports = require("./esm.mjs");\n' },
    // Also through another CommonJS module.
    via: { 'c.cjs': 'module.exports = require("./d.cjs");\n', 'd.cjs': 'exports.v = 6;\nmodule.exports = require("./esm.mjs");\n' },
  };
  // (`y` is a name Node detects: it reads undefined from the namespace, in every format.)
  const expectCopied = { only: { x: 1, z: 5 }, beside: { x: 1, y: '<undefined>', z: 5 } };
  const failures = [];
  for (const [name, own] of Object.entries(cases)) {
    const files = { ...esm, ...own, 'entry.mjs': 'export * from "./c.cjs";\nexport const z = 5;\n' };
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, files);
    failures.push(...await exportDiffs(dir, files, 'entry.mjs', { formats: ['esm'] }).then((f) => f.map((x) => `${name}: ${x}`)));
    fs.rmSync(path.join(dir, 'entry_mjs'), { recursive: true });
    // cjs and iife copy the names at run time. (Not `via`: there the ES module runs after the CommonJS module that
    // requires it, the evaluation time of a required ES module that B13 leaves to the evaluation plan.)
    if (name === 'via') continue;
    failures.push(...await exportDiffs(dir, files, 'entry.mjs', { formats: ['cjs', 'iife'], expect: expectCopied[name] }).then((f) => f.map((x) => `${name}: ${x}`)));
  }
  assert.equal(failures.length, 0, `${failures.length} outputs differ:\n${failures.join('\n')}`);
}));

test('B11: a TypeScript file without import or export is bundled as a script, as Node runs it', withTmp('pulsec-pre-b11-', async (tmp) => {
  // Non-strict code tells a script from a module: `this` of a plain call is the global object there.
  const mode = 'function mode(): string { return (function (this: unknown) { return typeof this; })(); }\n';
  writeFiles(tmp, {
    'plain.ts': 'globalThis.__r = (function () { return typeof this; })();\n',
    'typed.ts': `const x: number = 1;\nfunction f(a: string): string { return a + x; }\n${mode}globalThis.__r = [f("v"), mode()];\n`,
    'erased.ts': `interface I { a: number }\ntype T = string;\nconst o: I = { a: 2 };\nconst t: T = "t";\n${mode}globalThis.__r = [o.a, t, mode()];\n`,
    'erased2.ts': `interface I { a: number }\nconst o: I = { a: 3 };\n${mode}globalThis.__s = [o.a, mode()];\n`,
    'from-esm.mjs': 'import "./erased2.ts";\nglobalThis.__r = [globalThis.__s, "esm"];\n',
    // With an export it is a module: strict.
    'module.ts': `export const a: number = 1;\n${mode}globalThis.__r = [a, mode()];\n`,
  });
  // (esm output runs a script beside ES module code in strict mode, the limit B6 leaves: only cjs and iife keep it
  // non-strict. esm output is checked without the mode below.)
  await assertSameAsNode(tmp, ['plain.ts', 'typed.ts', 'erased.ts', 'from-esm.mjs', 'module.ts'], { formats: ['cjs', 'iife'] });
  delete globalThis.__s;
  writeFiles(tmp, {
    'esm-typed.ts': 'const x: number = 1;\ninterface I { a: number }\nconst o: I = { a: 2 };\nfunction f(a: string): string { return a + x; }\nglobalThis.__r = [f("v"), o.a];\n',
  });
  await assertSameAsNode(tmp, ['esm-typed.ts'], { formats: ['esm'] });
}));

test('a CommonJS module required only inside a function and imported before an ES module runs at its import', withTmp('pulsec-pre-lazyreq-order-', async (tmp) => {
  // Node runs r, c, x: the static import of c.cjs runs it before x.mjs, whatever the uncalled require() in r.cjs.
  writeFiles(tmp, {
    'r.cjs': '(globalThis.__r ||= []).push("r");\nexports.load = () => require("./c.cjs");\n',
    'c.cjs': '(globalThis.__r ||= []).push("c");\nexports.cx = 5;\n',
    'x.mjs': '(globalThis.__r ||= []).push("x");\nexport {};\n',
    'e.mjs': 'import r from "./r.cjs";\nimport { cx } from "./c.cjs";\nimport "./x.mjs";\nglobalThis.__r.push(cx, typeof r.load);\n',
    // The same with the require() called later (own modules: Node caches them across entries).
    'r2.cjs': '(globalThis.__r ||= []).push("r");\nexports.load = () => require("./c2.cjs");\n',
    'c2.cjs': '(globalThis.__r ||= []).push("c");\nexports.cx = 5;\n',
    'x2.mjs': '(globalThis.__r ||= []).push("x");\nexport {};\n',
    'e2.mjs': 'import r from "./r2.cjs";\nimport { cx } from "./c2.cjs";\nimport "./x2.mjs";\nglobalThis.__r.push(cx, r.load().cx);\n',
  });
  await assertSameAsNode(tmp, ['e.mjs', 'e2.mjs']);
}));

test('an unread namespace import of a CommonJS module does not list its keys', withTmp('pulsec-pre-ns-unread-', async (tmp) => {
  // Node lists the names of CommonJS from the source, never through ownKeys; an unread `import * as` needs no names.
  // Each entry has its own modules, since Node caches a module across the entries of one test.
  const proxy = (tag) => `(globalThis.__r ||= []).push("eval:${tag}");\nexports.pa = 1;\nconst T = (t) => globalThis.__r.push(t + ":${tag}");\n` +
    'module.exports = new Proxy({ pa: 1, pb: 2 }, {\n  ownKeys(t) { T("ownKeys"); return Reflect.ownKeys(t); },\n  getPrototypeOf(t) { T("getPrototypeOf"); return Reflect.getPrototypeOf(t); },\n});\n';
  writeFiles(tmp, {
    'px.cjs': proxy('px'),
    'pxu.mjs': 'import * as pxn from "./px.cjs";\n(globalThis.__r ||= []).push("eval:pxu");\nexport const pxv = [];\n',
    'e.mjs': 'import { pxv } from "./pxu.mjs";\nglobalThis.__r.push(pxv.length);\n',
    // Two unread namespace imports beside a used one.
    'qa.cjs': proxy('qa'),
    'qb.cjs': proxy('qb'),
    // (A used named import may list the keys once, the esbuild convention; this one is a plain object.)
    'qc.cjs': 'exports.pa = 1;\n',
    'e3.mjs': 'import * as a from "./qa.cjs";\nimport * as b from "./qb.cjs";\nimport { pa } from "./qc.cjs";\nglobalThis.__r.push(pa);\n',
    // Read only in a function that never runs: still read, so the names may be listed, but at most once.
    'py.cjs': proxy('py'),
    'pxf.mjs': 'import * as pyn from "./py.cjs";\nexport function f() { return pyn.pa; }\n(globalThis.__r ||= []).push("eval:pxf");\n',
    'e2.mjs': 'import { f } from "./pxf.mjs";\nglobalThis.__r.push(typeof f);\n',
  });
  await assertSameAsNode(tmp, ['e.mjs', 'e3.mjs']);
  const out = path.join(tmp, 'out');
  fs.mkdirSync(out, { recursive: true });
  for (const format of ['esm', 'cjs', 'iife']) {
    const code = bundle({ entry: path.join(tmp, 'e2.mjs'), format }).code;
    const r = await runOutput(code, format, 'host', out);
    assert.deepEqual(r.filter((x) => !/^(ownKeys|getPrototypeOf):/.test(x)), ['eval:py', 'eval:pxf', 'function'], format);
    assert.ok(r.filter((x) => x === 'ownKeys:py').length <= 1, `${format}: ${JSON.stringify(r)}`);
  }
}));

test('a free read of a global named like a fixed helper reads the global, not the helper', withTmp('pulsec-pre-fixed-helpers-', async (tmp) => {
  const names = ['__esmR', '__esmNS', '__commonJS', '__toESM'];
  writeFiles(tmp, {
    'set.mjs': `${names.map((n, i) => `globalThis.${n} = "g${i}";`).join(' ')}\nexport {};\n`,
    'dep.cjs': 'exports.v = 1;\n',
    // A lazily loaded module (the evaluator `__esmR`) with a hoisted function, a namespace (`__esmNS`) and CommonJS.
    'lz.mjs': 'export let w = 2;\nexport function hf() { return w; }\n',
    'e.mjs': `import "./set.mjs";\nimport * as ns from "./dep.cjs";\nimport { v } from "./dep.cjs";\nglobalThis.__r = import("./lz.mjs").then((m) => [v, ns.v, m.w, m.hf(), ${names.join(', ')}, ${names.map((n) => `typeof ${n}`).join(', ')}]);\n`,
    // The names with the suffix the helpers would take next, read as well.
    'set2.mjs': `${names.map((n, i) => `globalThis.${n} = "h${i}"; globalThis.${n}_1 = "s${i}";`).join(' ')}\nexport {};\n`,
    'dep2.cjs': 'exports.v = 3;\n',
    'lz2.mjs': 'export let w = 4;\n',
    'e2.mjs': `import "./set2.mjs";\nimport * as ns from "./dep2.cjs";\nglobalThis.__r = import("./lz2.mjs").then((m) => [ns.v, m.w, ${names.join(', ')}, ${names.map((n) => `${n}_1`).join(', ')}]);\n`,
    // Read only by a CommonJS module.
    'set3.cjs': `${names.map((n, i) => `globalThis.${n} = "c${i}";`).join(' ')}\n`,
    'r3.cjs': `require("./set3.cjs");\nmodule.exports = [${names.map((n) => `typeof ${n} === "string" ? ${n} : typeof ${n}`).join(', ')}];\n`,
    'e3.mjs': 'import r from "./r3.cjs";\nimport * as ns from "./dep.cjs";\nglobalThis.__r = [r, ns.v];\n',
  });
  try {
    // Only the host: the empty context has no globals set by an earlier entry, and each entry sets its own.
    await assertSameAsNode(tmp, ['e.mjs', 'e2.mjs', 'e3.mjs'], { modes: ['host'] });
  } finally {
    for (const n of names) { delete globalThis[n]; delete globalThis[`${n}_1`]; }
  }
}));

test('a hoisted function of a module with top-level await keeps apart from a name it imports', withTmp('pulsec-pre-hfn-', async (tmp) => {
  writeFiles(tmp, {
    'other.mjs': 'function __hfn_0() { return 7; }\nfunction __hfn_1() { return 8; }\nexport { __hfn_0 as g, __hfn_1 as g1 };\n',
    'th.mjs': 'import { g as k, g1 as k1 } from "./other.mjs";\nawait 0;\nexport function f() { return k() + k1(); }\nexport function f2() { return 1; }\n',
    'e.mjs': 'import { f, f2 } from "./th.mjs";\nglobalThis.__r = [f(), f2()];\n',
  });
  await assertSameAsNode(tmp, ['e.mjs'], { formats: ['esm'] });
}));

// ---- Sol review 2 (2026-12-06) ----

test('keepNames: the name of a renamed function is set where the function is created', withTmp('pulsec-sol2-kn-', async (tmp) => {
  const entry = (rest) => `import { f as g } from "./d.mjs";\nexport const f = 2;\n${rest}\n`;
  const cases = {
    // A later initializer of the same statement assigns the binding, freezes the function or reads the name.
    assign: ['globalThis.__r = [g];', 'export let f = () => 0, dummy = (f = 1);'],
    freeze: ['globalThis.__r = [typeof g, g.name];', 'export let f = () => 0, dummy = Object.freeze(f);'],
    read: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n, g()];', 'export let f = () => 7, n = f.name;'],
    fnExpr: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n, g(1, 2)];', 'export const f = function (a, b) { return [a, b].length; }, n = f.name;'],
    asyncBody: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n, typeof g()];', 'export var f = async (a, b) => { return [a, b]; }, n = f.name;'],
    three: ['import { h, n } from "./d.mjs";\nexport const h2 = 1;\nglobalThis.__r = [g.name, h.name, n];', 'export let f = x => x, h = () => f, n = [f.name, h.name].join();'],
    callArgs: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n, g()];', 'const k = (a, b) => a + b;\nexport let f = () => k(1, 2), n = f.name;'],
    stringComma: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n, g()];', 'export let f = () => ",)", n = f.name;'],
    // The next declarator is a pattern, or follows a comment.
    arrayPattern: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n];', 'export let f = () => 0, [n] = [f.name];'],
    objectPattern: ['import { n } from "./d.mjs";\nglobalThis.__r = [g, n];', 'export let f = () => 0, { n } = { n: (f = 1) };'],
    elision: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n];', 'export let f = () => 0, [, n] = [0, f.name];'],
    comment: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n];', 'export let f = () => 0, /* c */ n = f.name;'],
    // The last declarator of a statement keeps its name too.
    last: ['import { n } from "./d.mjs";\nglobalThis.__r = [g.name, n];', 'export let n = 1, f = () => 0;'],
  };
  for (const [name, [rest, dep]] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': entry(rest), 'd.mjs': `${dep}\n` });
    await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  }
  // The end of the initializer cannot be placed (a comma inside a regular expression): the name is set after the
  // statement, and only if the binding still holds a function. Nothing throws.
  const dir = path.join(tmp, 'regex');
  fs.mkdirSync(dir);
  writeFiles(dir, { 'e.mjs': entry('import { n } from "./d.mjs";\nglobalThis.__r = [g.name, g(), typeof n];'), 'd.mjs': 'export let f = () => /,/.test(","), n = f.name;\n' });
  await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  const dir2 = path.join(tmp, 'regex-assign');
  fs.mkdirSync(dir2);
  writeFiles(dir2, { 'e.mjs': entry('globalThis.__r = [g];'), 'd.mjs': 'export let f = () => /,/.test(","), dummy = (f = 1);\n' });
  await assertSameAsNode(dir2, 'e.mjs', { bundleOptions: { keepNames: true } });
}));

test('export * of a CommonJS module reads no keys when its names are hidden or unused', withTmp('pulsec-sol2-star-', async (tmp) => {
  const trap = 'exports.x = 2;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });\n';
  const cases = {
    hidden: { 'e.mjs': 'export const x = 3;\nexport * from "./d.cjs";\nglobalThis.__r = [x];\n', 'd.cjs': trap },
    barrel: { 'e.mjs': 'import { x } from "./b.mjs";\nglobalThis.__r = [x];\n', 'b.mjs': 'export const x = 3;\nexport * from "./d.cjs";\n', 'd.cjs': trap },
    // The CommonJS module still runs, in its place.
    order: { 'e.mjs': 'import "./a.mjs";\nexport const x = 3;\nexport * from "./d.cjs";\nglobalThis.__r = globalThis.__log;\ndelete globalThis.__log;\n',
      'a.mjs': '(globalThis.__log ||= []).push("a");\n', 'd.cjs': '(globalThis.__log ||= []).push("d");\nexports.x = 2;\n' },
    // A name that comes through the star is still read, also through a namespace.
    partial: { 'e.mjs': 'import { x, y } from "./b.mjs";\nglobalThis.__r = [x, y];\n', 'b.mjs': 'export const x = 3;\nexport * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
    namespace: { 'e.mjs': 'import * as ns from "./b.mjs";\nglobalThis.__r = [ns.x, ns.y];\n', 'b.mjs': 'export const x = 3;\nexport * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
    twoLevels: { 'e.mjs': 'import { x, y } from "./c.mjs";\nglobalThis.__r = [x, y];\n', 'c.mjs': 'export * from "./b.mjs";\n', 'b.mjs': 'export const x = 3;\nexport * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
  };
  for (const [name, files] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, files);
    await assertSameAsNode(dir, 'e.mjs');
  }
}));

test('a CommonJS name written with an escape is no static export name', withTmp('pulsec-sol2-esc-', async (tmp) => {
  const exportsOf = async (dir, format) => {
    const file = path.join(dir, `out-${format}.${format === 'esm' ? 'mjs' : 'cjs'}`);
    fs.writeFileSync(file, bundle({ entry: path.join(dir, 'e.mjs'), format }).code);
    const ns = format === 'esm' ? await importFile(file) : require(file);
    return ns.a;
  };
  const cases = {
    member: 'exports.\\u0061 = 1;\n',
    braced: 'exports.\\u{61} = 1;\n',
    moduleExports: 'module.exports.\\u0061 = 1;\n',
    literalKey: 'module.exports = { \\u0061: 1 };\n',
    escapedExports: '\\u0065xports.a = 1;\n',
  };
  for (const [name, cjs] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': 'export * from "./a.mjs";\nexport * from "./d.cjs";\n', 'a.mjs': 'export const a = 42;\n', 'd.cjs': cjs });
    // Node does not read the escaped name, so the `a` of a.mjs is the only one and is exported.
    assert.equal((await importFile(path.join(dir, 'e.mjs'))).a, 42, `${name}: node`);
    assert.equal(await exportsOf(dir, 'esm'), 42, `${name}: esm`);
    assert.equal(await exportsOf(dir, 'cjs'), 42, `${name}: cjs`);
  }
  // Written without an escape, both modules export `a`: the name is ambiguous and is left out, as in Node.
  const dir = path.join(tmp, 'plain');
  fs.mkdirSync(dir);
  writeFiles(dir, { 'e.mjs': 'export * from "./a.mjs";\nexport * from "./d.cjs";\n', 'a.mjs': 'export const a = 42;\n', 'd.cjs': 'exports.a = 1;\n' });
  assert.equal((await importFile(path.join(dir, 'e.mjs'))).a, undefined, 'plain: node');
  assert.equal(await exportsOf(dir, 'esm'), undefined, 'plain: esm');
}));

test('an eval written with an escape is a direct eval', withTmp('pulsec-sol2-eval-', async (tmp) => {
  writeFiles(tmp, {
    'd.mjs': 'export const y = 42;\nexport let l = 1;\n',
    'read.mjs': 'import { y as zz } from "./d.mjs";\nglobalThis.__r = [\\u0065val("zz"), \\u{65}val("zz + 1"), ev\\u0061l("typeof zz"), (\\u0065val)("zz")];\n',
    'local.mjs': 'const longLocal = 5;\nglobalThis.__r = [\\u0065val("longLocal + 1")];\n',
    // A property or a method named eval is no eval.
    'member.mjs': 'import { y as zz } from "./d.mjs";\nconst o = { \\u0065val: (s) => s + zz };\nglobalThis.__r = [o.\\u0065val("a")];\n',
  });
  await assertSameAsNode(tmp, ['read.mjs', 'local.mjs', 'member.mjs']);
  writeFiles(tmp, { 'write.mjs': 'import { l } from "./d.mjs";\nlet err; try { (\\u0065val)("l = 2"); } catch (e) { err = e.name; }\nglobalThis.__r = [l, err];\n' });
  for (const format of ['esm', 'cjs', 'iife']) {
    assert.throws(() => bundle({ entry: path.join(tmp, 'write.mjs'), format }), /calls eval\(\) directly, which may assign the import 'l'/, format);
  }
}));

test('a direct eval outside the functions of an ES module does not read the wrapper of the bundle', withTmp('pulsec-sol2-top-', async (tmp) => {
  writeFiles(tmp, {
    'this.mjs': 'export {};\nglobalThis.__r = [eval("this") === undefined];\n',
    'this-arrow.mjs': 'export {};\nconst f = () => eval("this") === undefined;\nglobalThis.__r = [f()];\n',
    'this-template.mjs': 'export {};\nglobalThis.__r = [eval(`this`) === undefined];\n',
    'args.mjs': 'export {};\nglobalThis.__r = [eval("typeof arguments")];\n',
    // Inside a function the eval reads the function's own `this` and `arguments`.
    'fn.mjs': 'export {};\nfunction f() { return [eval("this") === undefined, eval("typeof arguments")]; }\nglobalThis.__r = f();\n',
    // Code that names neither word, and code built at run time, is let through.
    'plain.mjs': 'export {};\nconst v = 41;\nconst t = (s) => eval(s);\nglobalThis.__r = [eval("v + 1"), t("v + 2")];\n',
    // The code itself reads `this`: the iife uses a function, where a `this` in the eval is right too.
    'src-this.mjs': 'export {};\nglobalThis.__r = [this === undefined, eval("this") === undefined, eval("1 + 1")];\n',
    'lazy.mjs': 'globalThis.__r = import("./lazy-dep.mjs").then((m) => [m.t]);\n',
    'lazy-dep.mjs': 'export const t = eval("typeof arguments");\n',
  });
  // iife: an arrow function has no `arguments`, but its `this` is the global object.
  await assertSameAsNode(tmp, ['this.mjs', 'this-arrow.mjs', 'this-template.mjs'], { formats: ['esm', 'cjs'], modes: ['empty'] });
  for (const entry of ['this.mjs', 'this-arrow.mjs', 'this-template.mjs']) {
    for (const minify of [false, true]) {
      assert.throws(() => bundle({ entry: path.join(tmp, entry), format: 'iife', minify }), /calls eval\(\) directly outside its functions, and the code reads `this`/, entry);
    }
  }
  // cjs, and a module that is evaluated lazily: a function has `arguments`.
  await assertSameAsNode(tmp, 'args.mjs', { formats: ['esm', 'iife'], modes: ['empty'] });
  for (const minify of [false, true]) {
    assert.throws(() => bundle({ entry: path.join(tmp, 'args.mjs'), format: 'cjs', minify }), /calls eval\(\) directly outside its functions, and the code reads `arguments`/);
    for (const format of ['esm', 'cjs', 'iife']) {
      assert.throws(() => bundle({ entry: path.join(tmp, 'lazy.mjs'), format, minify }), /lazy-dep\.mjs' calls eval\(\) directly outside its functions, and the code reads `arguments`/, format);
    }
  }
  await assertSameAsNode(tmp, ['fn.mjs', 'plain.mjs']);
  await assertSameAsNode(tmp, 'src-this.mjs', { formats: ['esm', 'cjs', 'iife'], modes: ['empty'] });
}));

// ---- Sol review 3 (2026-12-06) ----

test('keepNames: only an initializer that is exactly an anonymous function takes the name', withTmp('pulsec-sol3-kn-', async (tmp) => {
  const entry = (rest) => `import { f as g, n } from "./d.mjs";\nexport const f = 2;\n${rest}\n`;
  const cases = {
    // A regular expression next to a division, a comma inside one, a template with `}` and `,`.
    regexDivision: ['globalThis.__r = [Number.isNaN(g()), n];', 'export let f = () => /,//2, n = 1;'],
    regexComma: ['globalThis.__r = [g.name, n, g()];', 'export let f = () => /,/.test(","), n = f.name;'],
    template: ['globalThis.__r = [g.name, n, g()];', 'export const f = () => `${[1, 2].join(",")},}`, n = f.name;'],
    // The value of a call, a bound function and a member are no function definitions.
    iife: ['globalThis.__r = [g, n];', 'export const f = function () { return 42; }(), n = f;'],
    iifeLast: ['globalThis.__r = [g, n];', 'export const n = 1, f = function () { return 42; }();'],
    bound: ['globalThis.__r = [g.name, n];', 'export const f = function () {}.bind(null), n = 1;'],
    classMember: ['globalThis.__r = [typeof g, n];', 'export const f = class { static x = 1; }.x, n = 1;'],
    // A later initializer replaces the function with one that refuses a new name.
    replaced: ['globalThis.__r = [g === n];', 'export let f = () => /,/, n = (f = new Proxy(() => 0, { defineProperty() { throw new Error("name trap"); } }));'],
    // Classes, generators and async functions.
    classExpr: ['globalThis.__r = [g.name, n];', 'export const f = class {}, n = f.name;'],
    generator: ['globalThis.__r = [g.name, n];', 'export const f = async function* () {}, n = f.name;'],
    // Without semicolons.
    noSemicolon: ['globalThis.__r = [g.name, n, g()];', 'export var f = async () => {}\n, n = f.name\nglobalThis.zz = 1'],
    nextStatement: ['globalThis.__r = [g.name, n, g()];', 'export const n = 1, f = () => 7\nglobalThis.zz = 1'],
  };
  for (const [name, [rest, dep]] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': entry(rest), 'd.mjs': `${dep}\n` });
    await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  }
  // Where the end of the function is not certain the name is left alone: the value and the run stay right.
  const loose = {
    increment: 'let y = 1\nexport const n = 1, f = () => 7\n++y',
    called: 'export const n = 1, f = function () { return () => 7 }\n(1)',
  };
  for (const [name, dep] of Object.entries(loose)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': entry('globalThis.__r = [typeof g, typeof g(), n];'), 'd.mjs': `${dep}\n` });
    await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  }
}));

test('an unused export * above a CommonJS module reads no keys through two levels', withTmp('pulsec-sol3-star-', async (tmp) => {
  const trap = 'globalThis.__ran = (globalThis.__ran || 0) + 1;\nexports.x = 2;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });\n';
  const cases = {
    unused: { 'e.mjs': 'import { x } from "./a.mjs";\nglobalThis.__r = [x, globalThis.__ran];\ndelete globalThis.__ran;\n', 'a.mjs': 'export const x = 3;\nexport * from "./b.mjs";\n', 'b.mjs': 'export * from "./d.cjs";\n', 'd.cjs': trap },
    used: { 'e.mjs': 'import { x, y } from "./a.mjs";\nglobalThis.__r = [x, y];\n', 'a.mjs': 'export const x = 3;\nexport * from "./b.mjs";\n', 'b.mjs': 'export * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
    namespace: { 'e.mjs': 'import * as n from "./a.mjs";\nglobalThis.__r = [n.x, n.y];\n', 'a.mjs': 'export const x = 3;\nexport * from "./b.mjs";\n', 'b.mjs': 'export * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
    middleUsed: { 'e.mjs': 'import { x } from "./a.mjs";\nimport { y } from "./b.mjs";\nglobalThis.__r = [x, y];\n', 'a.mjs': 'export const x = 3;\nexport * from "./b.mjs";\n', 'b.mjs': 'export * from "./d.cjs";\n', 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' },
  };
  for (const [name, files] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, files);
    await assertSameAsNode(dir, 'e.mjs');
  }
}));

test('CommonJS syntax written with an escape is read as Node reads it', withTmp('pulsec-sol3-esc-', async (tmp) => {
  const cases = {
    moduleExportsEscaped: ['module.\\u0065xports.a = 1;\n', 42],
    moduleEscaped: ['m\\u006fdule.exports.a = 1;\n', 42],
    // Node stops at the escaped key or value and keeps the names before it.
    keyBefore: ['const k = 1;\nmodule.exports = { \\u0062: k, a: k };\n', 42],
    valueEscaped: ['const k = 1;\nmodule.exports = { a: \\u006b };\n', 42],
    keyAfter: ['const k = 1;\nmodule.exports = { a: k, \\u0062: k };\n', undefined],
    definePropertyEscaped: ['Object.d\\u0065fineProperty(exports, "a", { enumerable: true, value: 1 });\n', 42],
    plain: ['exports.a = 1;\n', undefined],
  };
  for (const [name, [cjs, expected]] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': 'export * from "./a.mjs";\nexport * from "./d.cjs";\n', 'a.mjs': 'export const a = 42;\n', 'd.cjs': cjs });
    assert.equal((await importFile(path.join(dir, 'e.mjs'))).a, expected, `${name}: node`);
    const file = path.join(dir, 'out.mjs');
    fs.writeFileSync(file, bundle({ entry: path.join(dir, 'e.mjs'), format: 'esm' }).code);
    assert.equal((await importFile(file)).a, expected, `${name}: esm`);
  }
}));

test('the code of a direct eval is read through parentheses, a trailing comma and escapes', withTmp('pulsec-sol3-eval-', async (tmp) => {
  const reads = (source, format) => {
    writeFiles(tmp, { 'e.mjs': `export {};\n${source}\n` });
    try { bundle({ entry: path.join(tmp, 'e.mjs'), format }); return null; } catch (err) { return String(err.message); }
  };
  for (const source of ['globalThis.__r = eval(("this"));', 'globalThis.__r = eval("this",);', 'globalThis.__r = eval("\\x74his");',
    'globalThis.__r = eval("th\\u0069s");', 'globalThis.__r = eval("this", 1);', 'globalThis.__r = eval("eval(\'this\')");']) {
    assert.match(reads(source, 'iife') ?? '', /the code reads `this`/, source);
    assert.equal(reads(source, 'cjs'), null, source);
    assert.equal(reads(source, 'esm'), null, source);
  }
  for (const source of ['globalThis.__r = eval("typeof arg\\u0075ments");', 'globalThis.__r = eval((`typeof arguments`));']) {
    assert.match(reads(source, 'cjs') ?? '', /the code reads `arguments`/, source);
    assert.equal(reads(source, 'iife'), null, source);
  }
  // A word inside a string of the code, or as a property name, is no read.
  writeFiles(tmp, {
    'string.mjs': 'export {};\nglobalThis.__r = [eval("\'this\'"), eval("\'arguments\'.length"), eval("({ a: 1 }).a")];\n',
    'member.mjs': 'export {};\nconst o = { this: 1, arguments: 2 };\nglobalThis.__r = [eval("o.this + o.arguments")];\n',
  });
  await assertSameAsNode(tmp, ['string.mjs', 'member.mjs']);
  // A module loaded with import() runs in a function unless the bundle is split: the message says so.
  writeFiles(tmp, { 'lazy.mjs': 'globalThis.__r = import("./lazy-dep.mjs").then((m) => [m.t]);\n', 'lazy-dep.mjs': 'export const t = eval("typeof arguments");\n' });
  assert.throws(() => bundle({ entry: path.join(tmp, 'lazy.mjs'), format: 'esm' }), /loaded with import\(\) runs in a function unless the bundle is split.*esm format with splitting/);
}));

test('a line break after a function body does not end a statement that goes on', withTmp('pulsec-rw-stmt-', async (tmp) => {
  // Found by bundling Effect: `cond ? (f) => { ... } <newline> : other` was cut after the `}`.
  writeFiles(tmp, {
    'ternary.mjs': 'const c = typeof globalThis.nope === "function"\n  ? (f) => {\n    return 1\n  }\n  : (f) => {\n    return 2\n  }\nglobalThis.__r = [c()]\n',
    'ternary-fn.mjs': 'var c = true\nconst s = c ? function (f) { return 1 }\n  : 2\nexport const t = c ? () => { return 3 }\n  : 4\nglobalThis.__r = [s(), t()]\n',
    'member.mjs': 'const b = function () { return this.v }\n  .bind({ v: 5 })\nconst l = [1, 2].map((x) => { return x * 2 })\n  .length\nglobalThis.__r = [b(), l]\n',
    'operators.mjs': 'const f = function () { return 1 }\n  || 2\nconst g = null\n  ?? function () { return 3 }\nconst list = [function () {}\n  , 7]\nglobalThis.__r = [f(), g(), list[1]]\n',
    // A new statement after the body still starts one.
    'next.mjs': 'const f = function () { return 1 }\nconst g = () => { return 2 }\nlet n = 0\nfunction h() { n++ }\nh()\nglobalThis.__r = [f(), g(), n]\n',
  });
  await assertSameAsNode(tmp, ['ternary.mjs', 'ternary-fn.mjs', 'member.mjs', 'operators.mjs', 'next.mjs']);
  // After the body of a function expression or class, a line that starts with `(`, `[`, `+` or a template goes on
  // with the expression. After the body of an arrow function it starts a statement.
  writeFiles(tmp, {
    'called.mjs': 'const f = function () { return () => 7 }\n(1)\nexport const g = function () { return () => 8 }\n(1)\nglobalThis.__r = [typeof f, f(), g()]\n',
    'indexed.mjs': 'const f = function () { return [5, 6] }\n[0]\nconst C = class { static v = 1 }\n["v"]\nglobalThis.__r = [typeof f, C]\n',
    'tagged.mjs': 'const f = function (s) { return s[0] }\n`x`\nconst p = function () {}\n+ 1\nglobalThis.__r = [f, typeof p]\n',
    'arrow.mjs': 'let q = 0\nconst m = () => { q++ }\n(() => { q += 10 })()\nglobalThis.__r = [typeof m, q]\n',
  });
  await assertSameAsNode(tmp, ['called.mjs', 'indexed.mjs', 'tagged.mjs', 'arrow.mjs']);
}));

test('the body of a function expression ends an operand, and a block ends a statement', withTmp('pulsec-sol4-stmt-', async (tmp) => {
  writeFiles(tmp, {
    // A block of its own after a declaration: the next line is a new statement.
    'block.mjs': 'let x = 0;\nexport const f = 0\n{}\n(1), x = 2;\nglobalThis.__r = [x];\n',
    'block-index.mjs': 'let x = [0];\nconst f = 0\n{}\n[x[0]] = [3];\nglobalThis.__r = [x, f];\n',
    'division.mjs': 'export const f = function () {}\n/2; globalThis.__r = [Number.isNaN(f)];\n',
    'division-class.mjs': 'const C = class {}\n/2; globalThis.__r = [Number.isNaN(C)];\n',
    'assign.mjs': 'let f, g;\nf = function () { return () => 7 }\n(1)\ng = function () {}\n/2\nglobalThis.__r = [typeof f, f(), Number.isNaN(g)];\n',
    'return.mjs': 'function mk() { return function () { return 6 }\n/2 }\nglobalThis.__r = [Number.isNaN(mk())];\n',
    // A declaration, an arrow function body and a control block still end the statement.
    'declaration.mjs': 'function d() {}\n(function () { globalThis.__q = 1 })()\nlet v = 0; if (true) { v = 1 }\n/x/.test("x") && (v = 2)\nglobalThis.__r = [typeof d, globalThis.__q, v];\n',
  });
  await assertSameAsNode(tmp, ['block.mjs', 'block-index.mjs', 'division.mjs', 'division-class.mjs', 'assign.mjs', 'return.mjs', 'declaration.mjs']);
}));

test('keepNames reads a function or class body that starts on the line after its header', withTmp('pulsec-sol4-kn-', async (tmp) => {
  const entry = 'import { f as g } from "./d.mjs";\nexport const f = 2;\nglobalThis.__r = [g.name, typeof g()];\n';
  const cases = {
    fn: 'export const f = () => function ()\n{};\n',
    cls: 'export const f = () => class\n{};\n',
    block: 'export const f = () => 1\n{ globalThis.__blk = 1 }\n',
    own: 'export const f = function ()\n{ return 1 }\n',
  };
  for (const [name, source] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': entry, 'd.mjs': source });
    await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  }
}));

test('an import() that never runs and an unused namespace import read no CommonJS keys', withTmp('pulsec-sol4-star-', async (tmp) => {
  const chain = {
    'a.mjs': 'export const x = 3;\nexport * from "./b.mjs";\n',
    'b.mjs': 'export * from "./d.cjs";\n',
    'd.cjs': 'exports.x = 2;\nmodule.exports = new Proxy({ x: 2 }, { ownKeys() { throw new Error("ownKeys"); } });\n',
  };
  const entries = {
    dropped: 'import { x } from "./a.mjs";\nconst unused = () => import("./a.mjs");\nglobalThis.__r = [x];\n',
    kept: 'import { x } from "./a.mjs";\nglobalThis.__keep = () => import("./a.mjs");\nglobalThis.__r = [x];\n',
    namespace: 'import { x } from "./a.mjs";\nimport * as n from "./a.mjs";\nconst unused = () => n.y;\nglobalThis.__r = [x];\n',
  };
  for (const [name, source] of Object.entries(entries)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': source, ...chain });
    await assertSameAsNode(dir, 'e.mjs');
  }
  // The namespace that import() returns still has the names of the CommonJS module.
  const dir = path.join(tmp, 'read');
  fs.mkdirSync(dir);
  writeFiles(dir, { 'e.mjs': 'import { x } from "./a.mjs";\nexport const r = import("./a.mjs").then((n) => [x, n.x, n.y]);\n',
    'a.mjs': chain['a.mjs'], 'b.mjs': chain['b.mjs'], 'd.cjs': 'exports.x = 2;\nexports.y = 5;\n' });
  const file = path.join(dir, 'out.mjs');
  fs.writeFileSync(file, bundle({ entry: path.join(dir, 'e.mjs'), format: 'esm' }).code);
  assert.deepEqual(await (await importFile(file)).r, [3, 3, 5]);
}));

test('the code of a direct eval with an escaped NUL or a line continuation is diagnosed', withTmp('pulsec-sol4-eval-', async (tmp) => {
  const reads = (source, format) => {
    writeFiles(tmp, { 'e.mjs': `export {};\n${source}\n` });
    try { bundle({ entry: path.join(tmp, 'e.mjs'), format }); return null; } catch (err) { return String(err.message); }
  };
  for (const source of ['globalThis.__r = eval("/*\\0*/ this");', 'globalThis.__r = eval("/*\\x00*/ this");', 'globalThis.__r = eval("/*\\u0000*/ this");',
    'globalThis.__r = eval("/*\\u{00}*/ this");', 'globalThis.__r = eval("th\\\nis");']) {
    assert.match(reads(source, 'iife') ?? '', /calls eval\(\) directly/, JSON.stringify(source));
    assert.equal(reads(source, 'esm'), null, JSON.stringify(source));
  }
  assert.match(reads('globalThis.__r = eval("typeof argu\\\nments");', 'cjs') ?? '', /the code reads `arguments`/);
  // Other escapes are read: no word, no diagnostic.
  assert.equal(reads('globalThis.__r = eval("\'\\u0041\\x41\' + 1");', 'iife'), null);
}));

test('a function after a name or a line break is a declaration; one in a template substitution is an expression', withTmp('pulsec-sol5-fn-', async (tmp) => {
  writeFiles(tmp, {
    'd.mjs': 'export const y = 2;\n',
    // `of` is a plain name here: the function is a declaration and the next line a new statement.
    'of.mjs': 'let z = 0;\nexport const of = 0;\nof\nfunction f() {}\n(1), z = 2;\nglobalThis.__r = [z];\n',
    'of-regex.mjs': 'export const of = 0;\nof\nfunction f() {}\n/foo{1}/.test("foo") && (globalThis.__q = 1);\nglobalThis.__r = [globalThis.__q];\n',
    'yield.mjs': 'import { y as x } from "./d.mjs";\nfunction* g() { yield\nfunction f() {}\nglobalThis.__r = [/x/.source + x] }\n[...g()];\n',
    'return.mjs': 'function g() { return\nfunction f() {}\n/x/.test("x") }\nglobalThis.__r = [String(g())];\n',
    'for-of.mjs': 'const out = [];\nfor (const v of function* () { yield 4 }()) out.push(v);\nglobalThis.__r = out;\n',
    'template.mjs': 'import { y as x } from "./d.mjs";\nexport const v = `${function () {} / x / 2}`;\nglobalThis.__r = [v, `${1}${function () {} / x / 2}`];\n',
  });
  await assertSameAsNode(tmp, ['of.mjs', 'of-regex.mjs', 'yield.mjs', 'return.mjs', 'for-of.mjs', 'template.mjs']);
}));

test('keepNames reads the body of an arrow function that starts on the next line', withTmp('pulsec-sol5-kn-', async (tmp) => {
  const entry = 'import { f as g } from "./d.mjs";\nexport const f = 2;\nglobalThis.__r = [g.name, typeof g()];\n';
  const cases = { newline: 'export const f = () =>\n{};\n', comment: 'export const f = () => /* a\n b */ {};\n', object: 'export const f = () =>\n({});\n' };
  for (const [name, source] of Object.entries(cases)) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    writeFiles(dir, { 'e.mjs': entry, 'd.mjs': source });
    await assertSameAsNode(dir, 'e.mjs', { bundleOptions: { keepNames: true } });
  }
}));

test('the code of a direct eval with a CR LF line continuation or an escaped name is diagnosed', withTmp('pulsec-sol5-eval-', async (tmp) => {
  const reads = (source, format) => {
    writeFiles(tmp, { 'e.mjs': `export {};\n${source}\n` });
    try { bundle({ entry: path.join(tmp, 'e.mjs'), format }); return null; } catch (err) { return String(err.message); }
  };
  for (const source of ['globalThis.__r = eval("typeof \\\r\narguments");', 'globalThis.__r = eval("typeof \\\\u0061rguments");', 'globalThis.__r = eval("typeof argu\\\\u006dents");']) {
    assert.match(reads(source, 'cjs') ?? '', /the code reads `arguments`/, JSON.stringify(source));
    assert.equal(reads(source, 'esm'), null, JSON.stringify(source));
  }
  // A string with a CR LF continuation is one token: the words after it are not rewritten.
  writeFiles(tmp, { 's.mjs': 'import { y as x } from "./d.mjs";\nglobalThis.__r = ["a \\\r\n x", x];\n', 'd.mjs': 'export const y = 2;\n' });
  await assertSameAsNode(tmp, 's.mjs');
}));

test('a split entry imports the loader of a CommonJS module in another chunk to read a star name', withTmp('pulsec-sol6-split-', async (tmp) => {
  writeFiles(tmp, { 'e.mjs': 'import { y } from "./a.mjs";\nglobalThis.__r6 = y;\n', 'other.mjs': 'export * from "./a.mjs";\n',
    'a.mjs': 'export * from "./c.cjs";\n', 'c.cjs': 'exports.x = 1;\nexports.y = 2;\n' });
  for (const minify of [false, true]) {
    const out = path.join(tmp, `out-${minify}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    const res = bundle({ entries: [path.join(tmp, 'e.mjs'), path.join(tmp, 'other.mjs')], format: 'esm', splitting: true, minify });
    for (const chunk of res.chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    const entries = res.chunks.filter((c) => c.isEntry).map((c) => c.fileName);
    delete globalThis.__r6;
    await importFile(path.join(out, entries.find((n) => n.startsWith('e'))));
    const other = await importFile(path.join(out, entries.find((n) => n.startsWith('other'))));
    assert.deepEqual([globalThis.__r6, { ...other }], [2, { x: 1, y: 2 }], `minify=${minify}`);
  }
}));

test('a function after for-of, await and case is an expression', withTmp('pulsec-sol6-fn-', async (tmp) => {
  writeFiles(tmp, {
    'd.mjs': 'export const y = 2;\n',
    'for-of.mjs': 'import { y as x } from "./d.mjs";\nfor (const v of function () {} / x / 2 || [7]) globalThis.__r = [v];\n',
    'case.mjs': 'import { y as x } from "./d.mjs";\nswitch (0) { case function () {} / x / 2: break; default: globalThis.__r = [2]; }\n',
  });
  await assertSameAsNode(tmp, ['for-of.mjs', 'case.mjs']);
  // Top-level await has no cjs or iife form: esm only.
  writeFiles(tmp, { 'await.mjs': 'import { y as x } from "./d.mjs";\nexport const r = String(await\nfunction () {} / x / 2);\n' });
  const file = path.join(tmp, 'await-out.mjs');
  fs.writeFileSync(file, bundle({ entry: path.join(tmp, 'await.mjs'), format: 'esm' }).code);
  assert.equal((await importFile(file)).r, 'NaN');
  // The code of a direct eval is read the same way.
  writeFiles(tmp, { 'eval.mjs': 'export {};\nglobalThis.__r = eval("switch(0){case function(){} / (typeof arguments === \'object\' && 1) / 2:}");\n' });
  assert.throws(() => bundle({ entry: path.join(tmp, 'eval.mjs'), format: 'cjs' }), /the code reads `arguments`/);
}));

// The seventh Sol review.
async function runSplitEntries(tmp, files, options) {
  writeFiles(tmp, files);
  const results = [];
  for (const minify of [false, true]) {
    const out = path.join(tmp, `out-${options.splitting}-${minify}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    const res = bundle({ entries: [path.join(tmp, 'e.mjs'), path.join(tmp, 'other.mjs')], format: 'esm', minify, ...options });
    for (const chunk of res.chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    const names = res.chunks.map((c) => c.fileName);
    const e = await importFile(path.join(out, names.find((n) => /^e\./.test(n))));
    const other = await importFile(path.join(out, names.find((n) => /^other\./.test(n))));
    results.push([{ ...e }, { ...other }]);
  }
  return results;
}

test('a split star of a CommonJS module shows the values it had when it finished loading', withTmp('pulsec-sol7-split-', async (tmp) => {
  const results = await runSplitEntries(tmp, { 'e.mjs': 'import c from "./c.cjs";\nc.x = 3;\n', 'other.mjs': 'export * from "./a.mjs";\n',
    'a.mjs': 'export * from "./c.cjs";\n', 'c.cjs': 'exports.x = 1;\n' }, { splitting: true });
  assert.deepEqual(results, [[{}, { x: 1 }], [{}, { x: 1 }]]);
}));

test('entries that share a module each hold it when splitting is off', withTmp('pulsec-sol7-entries-', async (tmp) => {
  const files = { 'e.mjs': 'import { x } from "./a.mjs";\nexport const e = x;\n', 'other.mjs': 'import { x } from "./a.mjs";\nexport const other = x;\n',
    'a.mjs': 'export const x = 2;\n' };
  for (const splitting of [false, true]) {
    assert.deepEqual(await runSplitEntries(tmp, files, { splitting }), [[{ e: 2 }, { other: 2 }], [{ e: 2 }, { other: 2 }]], `splitting=${splitting}`);
  }
  const names = (splitting) => bundle({ entries: ['/v/a/index.mjs', '/v/b/index.mjs'], files: { '/v/a/index.mjs': 'export const a = 1;', '/v/b/index.mjs': 'export const b = 2;' }, format: 'esm', splitting })
    .chunks.map((c) => c.fileName);
  assert.deepEqual(names(false), names(true));
  // A renamed chunk and its source map agree on the name.
  for (const splitting of [false, true]) {
    const res = bundle({ entries: ['/v/a/e.mjs', '/v/b/e.mjs'], files: { '/v/a/e.mjs': 'export const x = 1;', '/v/b/e.mjs': 'export const y = 2;' }, format: 'esm', splitting, sourcemap: true });
    assert.deepEqual(res.chunks.map((c) => [c.fileName, JSON.parse(c.map).file]), [['e.js', 'e.js'], ['e-1.js', 'e-1.js']], `splitting=${splitting}`);
  }
}));

test('a name that the source of a CommonJS module shows reads as undefined when the object lacks it', withTmp('pulsec-sol7-shown-', async (tmp) => {
  writeFiles(tmp, { 'shown.mjs': 'import { x } from "./a.mjs";\nglobalThis.__r = [String(x)];\n', 'a.mjs': 'export * from "./d.cjs";\n', 'd.cjs': 'if (false) exports.x = 1;\n' });
  await assertSameAsNode(tmp, ['shown.mjs']);
  // A name that the source does not show is still an error.
  writeFiles(tmp, { 'missing.mjs': 'import { zz } from "./a.mjs";\nglobalThis.__r = [String(zz)];\n' });
  const file = path.join(tmp, 'missing-out.mjs');
  fs.writeFileSync(file, bundle({ entry: path.join(tmp, 'missing.mjs'), format: 'esm' }).code);
  await assert.rejects(importFile(file), /does not provide an export named 'zz'/);
}));

// The eighth Sol review.
test('a split named import reads the values a CommonJS module had when it finished loading', withTmp('pulsec-sol8-split-', async (tmp) => {
  const load = async (files, tag) => {
    writeFiles(tmp, files);
    const all = [];
    for (const minify of [false, true]) {
      const out = path.join(tmp, `out-${tag}-${minify}`);
      fs.mkdirSync(out);
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      const entries = Object.keys(files).filter((f) => f === 'e.mjs' || f === 'other.mjs');
      const res = bundle({ entries: entries.map((f) => path.join(tmp, f)), format: 'esm', splitting: true, minify });
      for (const chunk of res.chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      const seen = [];
      for (const f of entries) {
        const ns = await importFile(path.join(out, f.replace(/\.mjs$/, '.js')));
        seen.push(Object.fromEntries(Object.keys(ns).map((k) => [k, String(ns[k])])));
      }
      all.push(seen);
    }
    return all;
  };
  // A getter of a name that nothing reads may throw: its error stays inside, as in Node.
  assert.deepEqual(await load({ 'e.mjs': 'import { y } from "./c.cjs";\nexport const value = y;\n',
    'c.cjs': 'exports.y = 2;\nif (false) exports.x = 1;\nObject.defineProperty(exports, "x", { enumerable: true, get() { throw Error("read x"); } });\n' }, 'getter'),
  [[{ value: '2' }], [{ value: '2' }]]);
  const base = { 'e.mjs': 'import c from "./c.cjs";\nc.x = 3;\n', 'a.mjs': 'export * from "./c.cjs";\n', 'c.cjs': 'exports.x = 1;\n' };
  assert.deepEqual(await load({ ...base, 'other.mjs': 'import { x } from "./a.mjs";\nexport const value = x;\n' }, 'named'), [[{}, { value: '1' }], [{}, { value: '1' }]]);
  // The ninth Sol review: a getter runs once, and a later delete or redefinition does not reach the names.
  delete globalThis.__hits;
  assert.deepEqual(await load({ 'e.mjs': 'import { x } from "./c.cjs";\nexport { x };\n',
    'c.cjs': 'exports.x = 0;\nObject.defineProperty(exports, ["x"].join(""), { get() { return globalThis.__hits = (globalThis.__hits || 0) + 1; } });\n' }, 'once'),
  [[{ x: '1' }], [{ x: '2' }]]);
  assert.equal(globalThis.__hits, 2); // one call for each of the two builds
  delete globalThis.__hits;
  const star = { 'other.mjs': 'export * from "./c.cjs";\n', 'c.cjs': 'exports.x = 1;\n' };
  assert.deepEqual(await load({ 'e.mjs': 'import c from "./c.cjs";\ndelete c.x;\n', ...star }, 'deleted'), [[{}, { x: '1' }], [{}, { x: '1' }]]);
  assert.deepEqual(await load({ 'e.mjs': 'import c from "./c.cjs";\nObject.defineProperty(c, "x", { get() { return 3; } });\n', ...star }, 'redefined'), [[{}, { x: '1' }], [{}, { x: '1' }]]);
  // A name that the object lacked when the module finished loading does not take a later value.
  assert.deepEqual(await load({ ...base, 'other.mjs': 'export * from "./c.cjs";\n', 'c.cjs': 'if (false) exports.x = 1;\n' }, 'absent'), [[{}, { x: 'undefined' }], [{}, { x: 'undefined' }]]);
}));

// The tenth Sol review: regressions of the fixes above.
test('keeping the names of a split CommonJS module touches nothing that Node would not', withTmp('pulsec-sol10-split-', async (tmp) => {
  for (const minify of [false, true]) {
    // An entry that only requires the module does not fail on a name that another entry imports.
    writeFiles(tmp, { 'r.cjs': 'module.exports = require("./c.cjs").x;\n', 'e.mjs': 'import { x } from "./c.cjs";\nexport { x };\n',
      'c.cjs': 'exports.x = 1;\nif (false) exports.y = 2;\nmodule.exports = new Proxy(exports, { getOwnPropertyDescriptor(target, key) { if (key === "y") throw new Error("descriptor y"); return Reflect.getOwnPropertyDescriptor(target, key); } });\n' });
    const out = path.join(tmp, `out-r-${minify}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'r.cjs'), path.join(tmp, 'e.mjs')], format: 'esm', splitting: true, minify }).chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    assert.equal((await importFile(path.join(out, 'r.js'))).default, 1, `minify=${minify}`);
    // A property that is not enumerable is not in the namespace, with or without splitting.
    writeFiles(tmp, { 'k.mjs': 'import * as ns from "./n.cjs";\nexport const keys = Object.keys(ns).sort();\nexport const x = ns.x;\n',
      'n.cjs': 'exports.x = 1;\nObject.defineProperty(exports, "x", { enumerable: false });\n' });
    const file = path.join(out, 'k.js');
    for (const chunk of bundle({ entries: [path.join(tmp, 'k.mjs')], format: 'esm', splitting: true, minify }).chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    const k = await importFile(file);
    assert.deepEqual([k.keys, k.x], [['default'], undefined], `minify=${minify}`);
  }
}));

test('the same file named twice is one entry when splitting is off', () => {
  const files = { '/v/e.mjs': 'globalThis.runs = (globalThis.runs || 0) + 1;\n' };
  for (const splitting of [false, true]) {
    assert.deepEqual(bundle({ entries: ['/v/e.mjs', '/v/./e.mjs'], files, format: 'esm', splitting }).chunks.map((c) => c.fileName), ['e.js'], `splitting=${splitting}`);
  }
  // The resolver decides what is the same module: an extension it completes is, two distinct virtual files are not.
  assert.deepEqual(bundle({ entries: ['e', 'e.mjs'], files: { 'e.mjs': 'globalThis.runs = 1;\n' }, format: 'iife', splitting: false }).chunks.map((c) => c.fileName), ['e.js']);
  const two = bundle({ cwd: '/virtual-review', entries: ['e.mjs', '/virtual-review/e.mjs'], format: 'iife', splitting: false,
    files: { 'e.mjs': 'globalThis.runs = (globalThis.runs || []).concat(1);\n', '/virtual-review/e.mjs': 'globalThis.runs = (globalThis.runs || []).concat(2);\n' } });
  const sandbox = {};
  vm.createContext(sandbox);
  for (const chunk of two.chunks) vm.runInContext(chunk.code, sandbox);
  assert.equal(String(sandbox.runs), '1,2');
});

test('a split CommonJS getter that throws still throws when the namespace property is read', withTmp('pulsec-sol11-getter-', async (tmp) => {
  for (const minify of [false, true]) {
    writeFiles(tmp, { 'c.cjs': 'exports.x = 0;\nObject.defineProperty(exports, "x", { get() { throw Error("read x"); } });\n',
      'e.mjs': 'import * as ns from "./c.cjs";\nexport const read = () => { try { return ns.x; } catch (e) { return e.message; } };\n' });
    const out = path.join(tmp, `out-${minify}`);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'e.mjs')], format: 'esm', splitting: true, minify }).chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    assert.equal((await importFile(path.join(out, 'e.js'))).read(), 'read x', `minify=${minify}`);
  }
}));

test('multiple entries without splitting count shared dependencies once in totalModules and liveModules', withTmp('pulsec-sol22-totals-', async (tmp) => {
  const unusedShared = {
    '/v/package.json': '{"sideEffects":false}',
    '/v/a.mjs': 'import { shared } from "./dep.mjs"; export const a = 1;\n',
    '/v/b.mjs': 'import { shared } from "./dep.mjs"; export const b = 2;\n',
    '/v/dep.mjs': 'export const shared = 3;\n',
  };
  const usedShared = {
    '/v/package.json': '{"sideEffects":false}',
    '/v/a.mjs': 'import { shared } from "./dep.mjs"; export const a = shared + 1;\n',
    '/v/b.mjs': 'import { shared } from "./dep.mjs"; export const b = shared + 2;\n',
    '/v/dep.mjs': 'export const shared = 3;\n',
  };
  for (const splitting of [false, true]) {
    const rUnused = bundle({ entries: ['/v/a.mjs', '/v/b.mjs'], splitting, format: 'esm', files: unusedShared });
    assert.equal(rUnused.totalModules, 3, `unused splitting=${splitting}`);
    assert.equal(rUnused.liveModules, 2, `unused splitting=${splitting}`);
    const outUnused = path.join(tmp, `unused-${splitting}`);
    fs.mkdirSync(outUnused, { recursive: true });
    fs.writeFileSync(path.join(outUnused, 'package.json'), '{"type":"module"}');
    for (const chunk of rUnused.chunks) fs.writeFileSync(path.join(outUnused, chunk.fileName), chunk.code);
    assert.equal((await importFile(path.join(outUnused, 'a.js'))).a, 1);
    assert.equal((await importFile(path.join(outUnused, 'b.js'))).b, 2);

    const rUsed = bundle({ entries: ['/v/a.mjs', '/v/b.mjs'], splitting, format: 'esm', files: usedShared });
    assert.equal(rUsed.totalModules, 3, `used splitting=${splitting}`);
    assert.equal(rUsed.liveModules, 3, `used splitting=${splitting}`);
    const outUsed = path.join(tmp, `used-${splitting}`);
    fs.mkdirSync(outUsed, { recursive: true });
    fs.writeFileSync(path.join(outUsed, 'package.json'), '{"type":"module"}');
    for (const chunk of rUsed.chunks) fs.writeFileSync(path.join(outUsed, chunk.fileName), chunk.code);
    assert.equal((await importFile(path.join(outUsed, 'a.js'))).a, 4);
    assert.equal((await importFile(path.join(outUsed, 'b.js'))).b, 5);
  }
}));

test('splitting does not read CommonJS default getter twice when default is imported', withTmp('pulsec-sol24-default-getter-', async (tmp) => {
  for (const minify of [false, true]) {
    writeFiles(tmp, {
      'data.cjs': 'exports.__esModule = true;\nexports.default = 0;\nlet reads = 0;\nObject.defineProperty(exports, "default", { get() { return ++reads; } });\nexports.x = 1;\nexports.getReads = () => reads;\n',
      'a.mjs': 'import d, { x, getReads } from "./data.cjs";\nexport const result = [d, x, getReads()];\n',
    });
    const out = path.join(tmp, `out-${minify}`);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'a.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    }
    const mod = await importFile(path.join(out, 'a.js'));
    assert.deepEqual(mod.result, [1, 1, 1], `minify=${minify}`);
  }
}));

test('splitting does not pre-read __esModule getter or primitive module.exports properties', withTmp('pulsec-sol25-esmodule-getter-', async (tmp) => {
  for (const minify of [false, true]) {
    // 1. __esModule getter called once on default import, and 0 times when default is not imported.
    writeFiles(tmp, {
      'data.cjs': 'let reads = 0;\nexports.__esModule = true;\nObject.defineProperty(exports, "__esModule", { get() { return ++reads === 1; } });\nexports.default = 7;\nexports.getReads = () => reads;\n',
      'a.mjs': 'import d, { getReads } from "./data.cjs";\nexport const result = [d === 7, getReads()];\n',
      'named.mjs': 'import { getReads } from "./data.cjs";\nexport const reads = getReads();\n',
    });
    for (const splitting of [false, true]) {
      const outA = path.join(tmp, `out-a-${minify}-${splitting}`);
      fs.mkdirSync(outA, { recursive: true });
      fs.writeFileSync(path.join(outA, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'a.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(outA, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(outA, 'a.js'))).result, [true, 1], `a minify=${minify} splitting=${splitting}`);

      const outN = path.join(tmp, `out-n-${minify}-${splitting}`);
      fs.mkdirSync(outN, { recursive: true });
      fs.writeFileSync(path.join(outN, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'named.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(outN, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(outN, 'named.js'))).reads, 0, `named minify=${minify} splitting=${splitting}`);
    }

    // 2. Throwing __esModule getter propagates boom:1 on default import and never fires on named-only import.
    writeFiles(tmp, {
      'boom.cjs': 'let reads = 0;\nexports.__esModule = true;\nObject.defineProperty(exports, "__esModule", { get() { throw Error("boom:" + ++reads); } });\nexports.x = 1;\nexports.getReads = () => reads;\n',
      'boom-d.mjs': 'import d, { x } from "./boom.cjs";\nexport const out = [d, x];\n',
      'boom-n.mjs': 'import { x, getReads } from "./boom.cjs";\nexport const out = [x, getReads()];\n',
    });
    const outBd = path.join(tmp, `out-bd-${minify}`);
    fs.mkdirSync(outBd, { recursive: true });
    fs.writeFileSync(path.join(outBd, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'boom-d.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(outBd, chunk.fileName), chunk.code);
    }
    await assert.rejects(() => importFile(path.join(outBd, 'boom-d.js')), /boom:1/, `boom-d minify=${minify}`);

    const outBn = path.join(tmp, `out-bn-${minify}`);
    fs.mkdirSync(outBn, { recursive: true });
    fs.writeFileSync(path.join(outBn, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'boom-n.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(outBn, chunk.fileName), chunk.code);
    }
    assert.deepEqual((await importFile(path.join(outBn, 'boom-n.js'))).out, [1, 0], `boom-n minify=${minify}`);

    // 3. Primitive module.exports ("hello") must not expose string.length via fn.n pre-read.
    writeFiles(tmp, {
      'prim.cjs': 'if (false) exports.length = 1;\nmodule.exports = "hello";\n',
      'prim-e.mjs': 'import d, { length } from "./prim.cjs";\nexport const out = [d, length];\n',
    });
    const outP = path.join(tmp, `out-p-${minify}`);
    fs.mkdirSync(outP, { recursive: true });
    fs.writeFileSync(path.join(outP, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'prim-e.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(outP, chunk.fileName), chunk.code);
    }
    assert.deepEqual((await importFile(path.join(outP, 'prim-e.js'))).out, ['hello', undefined], `prim minify=${minify}`);
  }
}));

test('splitting evaluates a module.exports getter only once on initial load', withTmp('pulsec-sol26-mod-exports-getter-', async (tmp) => {
  writeFiles(tmp, {
    'data.cjs': 'const api = exports;\nexports.x = 0;\nObject.defineProperty(module, "exports", { get() { api.x++; return api; } });\n',
    'entry.mjs': 'import { x } from "./data.cjs";\nexport const result = x;\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `out-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out, 'entry.js'))).result, 1, `splitting=${splitting} minify=${minify}`);
    }
  }
}));

test('splitting handles named getters that replace module.exports without triggering stale Proxy ownKeys or changing default', withTmp('pulsec-sol27-replace-mod-exports-', async (tmp) => {
  // M1: named getter replaces module.exports, old Proxy throws on ownKeys after read (single chunk & shared chunk).
  writeFiles(tmp, {
    'data1.cjs': 'exports.x = 1;\nlet read = false;\nObject.defineProperty(exports, "x", { enumerable: true, get() { read = true; module.exports = { x: 1 }; return 1; } });\nmodule.exports = new Proxy(exports, { ownKeys(target) { if (read) throw new Error("ownKeys after x"); return Reflect.ownKeys(target); } });\n',
    'entry1.mjs': 'import { x } from "./data1.cjs";\nexport const result = x;\n',
    'entry1b.mjs': 'import { x } from "./data1.cjs";\nexport const other = x;\n',
  });
  for (const minify of [false, true]) {
    const outSingle = path.join(tmp, `m1-single-${minify}`);
    fs.mkdirSync(outSingle, { recursive: true });
    fs.writeFileSync(path.join(outSingle, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'entry1.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(outSingle, chunk.fileName), chunk.code);
    }
    assert.equal((await importFile(path.join(outSingle, 'entry1.js'))).result, 1, `m1 single minify=${minify}`);

    const outShared = path.join(tmp, `m1-shared-${minify}`);
    fs.mkdirSync(outShared, { recursive: true });
    fs.writeFileSync(path.join(outShared, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'entry1.mjs'), path.join(tmp, 'entry1b.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(outShared, chunk.fileName), chunk.code);
    }
    assert.equal((await importFile(path.join(outShared, 'entry1.js'))).result, 1, `m1 shared minify=${minify}`);
  }

  // M2: named getter replaces module.exports; default and named must both see 1.
  writeFiles(tmp, {
    'data2.cjs': 'exports.x = 1;\nObject.defineProperty(exports, "x", { enumerable: true, get() { module.exports = { x: 2 }; return 1; } });\n',
    'entry2.mjs': 'import d, { x } from "./data2.cjs";\nexport const result = [d.x, x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry2.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry2.js'))).result, [1, 1], `m2 splitting=${splitting} minify=${minify}`);
    }
  }
}));

test('CommonJS re-require, cyclic module.loaded mutation, descriptor reads, and delete module.exports match Node', withTmp('pulsec-sol28-cjs-', async (tmp) => {
  // M1: second require() sees replaced module.exports.
  writeFiles(tmp, {
    'dep1.cjs': 'exports.value = 1;\nexports.replace = () => { module.exports = { value: 2 }; };\n',
    'entry1.cjs': 'const first = require("./dep1.cjs");\nfirst.replace();\nmodule.exports = [first.value, require("./dep1.cjs").value];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry1.cjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry1.js'))).default, [1, 2], `m1 splitting=${splitting} minify=${minify}`);
    }
  }

  // M2: setting module.loaded = true mid-evaluation does not break cyclic require().
  writeFiles(tmp, {
    'entry2.cjs': 'module.exports = require("./a2.cjs");\n',
    'a2.cjs': 'exports.value = 1;\nmodule.loaded = true;\nexports.seen = require("./b2.cjs");\n',
    'b2.cjs': 'module.exports = require("./a2.cjs").value;\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry2.cjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry2.js'))).default, { value: 1, seen: 1 }, `m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // M3: plain require() without named pre-reads does not call Object.getOwnPropertyDescriptor(module, 'exports').
  writeFiles(tmp, {
    'dep3.cjs': 'const desc = Object.getOwnPropertyDescriptor;\nlet reads = 0;\nObject.getOwnPropertyDescriptor = (obj, key) => { if (obj === module && key === "exports") reads++; return desc(obj, key); };\nexports.reads = () => { Object.getOwnPropertyDescriptor = desc; return reads; };\n',
    'entry3.cjs': 'const dep = require("./dep3.cjs");\nmodule.exports = dep.reads();\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m3-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry3.cjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out, 'entry3.js'))).default, 0, `m3 splitting=${splitting} minify=${minify}`);
    }
  }

  // M4: named getter deleting module.exports does not trigger stale Proxy ownKeys.
  writeFiles(tmp, {
    'dep4.cjs': 'exports.x = 1;\nlet read = false;\nObject.defineProperty(exports, "x", { enumerable: true, get() { read = true; delete module.exports; return 1; } });\nmodule.exports = new Proxy(exports, { ownKeys(target) { if (read) throw new Error("ownKeys after x"); return Reflect.ownKeys(target); } });\n',
    'entry4.mjs': 'import { x } from "./dep4.cjs";\nexport const result = x;\n',
  });
  for (const minify of [false, true]) {
    const out = path.join(tmp, `m4-${minify}`);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    for (const chunk of bundle({ entries: [path.join(tmp, 'entry4.mjs')], format: 'esm', splitting: true, minify }).chunks) {
      fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
    }
    assert.equal((await importFile(path.join(out, 'entry4.js'))).result, 1, `m4 minify=${minify}`);
  }
}));

test('Sol 29th review: inherited module.exports on first require and zero descriptor reads on named import', withTmp('pulsec-pre-cjs-sol29-', async (tmp) => {
  // M1: inherited module.exports after `delete module.exports` is preserved on first require().
  writeFiles(tmp, {
    'dep1.cjs': 'exports.x = 1;\nObject.setPrototypeOf(module, { exports });\ndelete module.exports;\n',
    'pre1.cjs': 'module.exports = require("./dep1.cjs")?.x;\n',
    'entry1.mjs': 'import first from "./pre1.cjs";\nimport { x } from "./dep1.cjs";\nexport const result = [first, x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry1.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry1.js'))).result, [1, 1], `m1 splitting=${splitting} minify=${minify}`);
    }
  }

  // M2: named import does not invoke user-patched Object.getOwnPropertyDescriptor(module, 'exports').
  writeFiles(tmp, {
    'dep2.cjs': 'const get = Object.getOwnPropertyDescriptor;\nlet reads = 0;\nObject.getOwnPropertyDescriptor = (object, key) => { if (object === module && key === "exports") reads++; return get(object, key); };\nexports.x = 1;\nexports.reads = () => { Object.getOwnPropertyDescriptor = get; return reads; };\n',
    'entry2.mjs': 'import { x, reads } from "./dep2.cjs";\nexport const result = [x, reads()];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry2.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry2.js'))).result, [1, 0], `m2 splitting=${splitting} minify=${minify}`);
    }
  }
}));

test('Sol 30th review + Carbon consult: external throwing getter, prototype Proxy trap, post-require default replace, and throwing named getter', withTmp('pulsec-pre-cjs-sol30-', async (tmp) => {
  // M1: external boot module defining throwing getter on Object.getPrototypeOf does not break plain CJS default import.
  writeFiles(tmp, {
    'boot.mjs': 'Object.defineProperty(Object, "getPrototypeOf", { configurable: true, get() { throw new Error("unexpected getPrototypeOf read"); } });\n',
    'dep1.cjs': 'module.exports = 42;\n',
    'entry1.mjs': 'import "./boot.mjs";\nimport x from "./dep1.cjs";\nexport const result = x;\n',
  });
  const origGpo = Object.getOwnPropertyDescriptor(Object, 'getPrototypeOf');
  try {
    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const out = path.join(tmp, `m1-${splitting}-${minify}`);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
        fs.copyFileSync(path.join(tmp, 'boot.mjs'), path.join(out, 'boot.mjs'));
        for (const chunk of bundle({ entries: [path.join(tmp, 'entry1.mjs')], format: 'esm', external: ['./boot.mjs'], splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
        }
        try {
          assert.equal((await importFile(path.join(out, 'entry1.js'))).result, 42, `m1 splitting=${splitting} minify=${minify}`);
        } finally {
          Object.defineProperty(Object, 'getPrototypeOf', origGpo);
        }
      }
    }
  } finally {
    Object.defineProperty(Object, 'getPrototypeOf', origGpo);
  }

  // M2: inherited module.exports via prototype Proxy does not trigger extra getOwnPropertyDescriptor trap.
  writeFiles(tmp, {
    'dep2.cjs': 'let reads = 0;\nexports.x = 1;\nexports.reads = () => reads;\nObject.setPrototypeOf(module, new Proxy({ exports }, { getOwnPropertyDescriptor(target, key) { if (key === "exports") reads++; return Reflect.getOwnPropertyDescriptor(target, key); } }));\ndelete module.exports;\n',
    'entry2.mjs': 'import { x, reads } from "./dep2.cjs";\nexport const result = [x, reads()];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry2.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry2.js'))).result, [1, 0], `m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Carbon prevention 1: replacing module.exports via require() before default import is reflected by `import d from`.
  writeFiles(tmp, {
    'dep3.cjs': 'exports.v = 1;\nexports.replace = () => { module.exports = { v: 2 }; };\n',
    'pre3.cjs': 'require("./dep3.cjs").replace();\n',
    'entry3.mjs': 'import "./pre3.cjs";\nimport d from "./dep3.cjs";\nexport const result = d.v;\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `p1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry3.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out, 'entry3.js'))).result, 2, `p1 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 31st M1: wrapped Object.getOwnPropertyDescriptor throwing on key === "exports" does not break split named import.
  writeFiles(tmp, {
    'boot-gopd.mjs': 'const original = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (obj, key) => { if (key === "exports") throw new Error("descriptor exports"); return original(obj, key); };\n',
    'dep4.cjs': 'module.exports = {};\nmodule.exports.x = 42;\n',
    'entry4.mjs': 'import "./boot-gopd.mjs";\nimport { x } from "./dep4.cjs";\nexport const result = x;\n',
  });
  const origGopd = Object.getOwnPropertyDescriptor;
  try {
    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const out = path.join(tmp, `sol31-m1-${splitting}-${minify}`);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
        for (const chunk of bundle({ entries: [path.join(tmp, 'entry4.mjs')], format: 'esm', splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
        }
        try {
          assert.equal((await importFile(path.join(out, 'entry4.js'))).result, 42, `sol31-m1 splitting=${splitting} minify=${minify}`);
        } finally {
          Object.getOwnPropertyDescriptor = origGopd;
        }
      }
    }
  } finally {
    Object.getOwnPropertyDescriptor = origGopd;
  }

  // Sol 31st M2: getter that throws on load but succeeds after enable() returns 42 on first ns.x read.
  writeFiles(tmp, {
    'dep5.cjs': 'let ready = false;\nexports.x = 0;\nObject.defineProperty(exports, "x", { get() { if (!ready) throw new Error("not ready"); return 42; } });\nexports.enable = () => { ready = true; };\n',
    'entry5.mjs': 'import * as ns from "./dep5.cjs";\nns.enable();\nexport const result = ns.x;\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol31-m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry5.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out, 'entry5.js'))).result, 42, `sol31-m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 32nd M1: first-read throwing getter propagates its error (and repeated throwing getter throws boom:1).
  writeFiles(tmp, {
    'dep6.cjs': 'let reads = 0;\nexports.x = 0;\nObject.defineProperty(exports, "x", { get() { if (++reads === 1) throw new Error("first x read"); return 42; } });\n',
    'entry6.mjs': 'import { x } from "./dep6.cjs";\nexport const result = x;\n',
    'dep7.cjs': 'let reads = 0;\nexports.x = 0;\nObject.defineProperty(exports, "x", { get() { throw new Error("boom:" + ++reads); } });\n',
    'entry7.mjs': 'import { x } from "./dep7.cjs";\nexport const result = x;\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out6 = path.join(tmp, `sol32-m1a-${splitting}-${minify}`);
      fs.mkdirSync(out6, { recursive: true });
      fs.writeFileSync(path.join(out6, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry6.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out6, chunk.fileName), chunk.code);
      }
      await assert.rejects(importFile(path.join(out6, 'entry6.js')), /first x read/, `sol32-m1a splitting=${splitting} minify=${minify}`);

      const out7 = path.join(tmp, `sol32-m1b-${splitting}-${minify}`);
      fs.mkdirSync(out7, { recursive: true });
      fs.writeFileSync(path.join(out7, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry7.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out7, chunk.fileName), chunk.code);
      }
      await assert.rejects(importFile(path.join(out7, 'entry7.js')), /boom:1/, `sol32-m1b splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 32nd M2: wrapped Object.getOwnPropertyDescriptor counting key === "exports" stays 0.
  writeFiles(tmp, {
    'boot-count.mjs': 'const original = Object.getOwnPropertyDescriptor;\nglobalThis.exportsDescriptorReads = 0;\nObject.getOwnPropertyDescriptor = (obj, key) => { if (key === "exports") globalThis.exportsDescriptorReads++; return original(obj, key); };\n',
    'dep8.cjs': 'module.exports = {};\nmodule.exports.x = 42;\n',
    'entry8.mjs': 'import "./boot-count.mjs";\nimport { x } from "./dep8.cjs";\nexport const result = [x, globalThis.exportsDescriptorReads];\n',
  });
  try {
    for (const splitting of [false, true]) {
      for (const minify of [false, true]) {
        const out = path.join(tmp, `sol32-m2-${splitting}-${minify}`);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
        for (const chunk of bundle({ entries: [path.join(tmp, 'entry8.mjs')], format: 'esm', splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
        }
        try {
          assert.deepEqual((await importFile(path.join(out, 'entry8.js'))).result, [42, 0], `sol32-m2 splitting=${splitting} minify=${minify}`);
        } finally {
          Object.getOwnPropertyDescriptor = origGopd;
          delete globalThis.exportsDescriptorReads;
        }
      }
    }
  } finally {
    Object.getOwnPropertyDescriptor = origGopd;
    delete globalThis.exportsDescriptorReads;
  }

  // Sol 33rd M1: Proxy get trap returning a different value than the data descriptor is respected.
  writeFiles(tmp, {
    'dep9.cjs': 'exports.x = 1;\nmodule.exports = new Proxy(exports, { get(target, key, receiver) { return key === "x" ? 42 : Reflect.get(target, key, receiver); } });\n',
    'entry9.mjs': 'import { x } from "./dep9.cjs";\nimport * as ns from "./dep9.cjs";\nexport const result = [x, ns.x, ns.default.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol33-m1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry9.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry9.js'))).result, [42, 42, 42], `sol33-m1 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 33rd M2: Proxy ownKeys hiding a statically detected name keeps it out of namespace keys and lookup.
  writeFiles(tmp, {
    'dep10.cjs': 'exports.x = 1;\nmodule.exports = new Proxy(exports, { ownKeys() { return []; } });\n',
    'entry10.mjs': 'import * as ns from "./dep10.cjs";\nexport const result = [Object.keys(ns), ns.x === undefined, ns.default.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol33-m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry10.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry10.js'))).result, [['default'], true, 1], `sol33-m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 34th M1: enumerating namespace keys does not perform a second getOwnPropertyDescriptor lookup on sv keys.
  writeFiles(tmp, {
    'dep11.cjs': 'exports.x = 1;\nlet count = 0;\nmodule.exports = new Proxy(exports, { getOwnPropertyDescriptor(target, key) { if (key === "x" && ++count === 2) throw new Error("second lookup"); return Reflect.getOwnPropertyDescriptor(target, key); } });\n',
    'entry11.mjs': 'import * as ns from "./dep11.cjs";\nexport const result = Object.keys(ns).sort();\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol34-m1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry11.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry11.js'))).result, ['default', 'x'], `sol34-m1 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 34th M2: Proxy ownKeys hiding x does not trigger late getOwnPropertyDescriptor lookup or restore x.
  writeFiles(tmp, {
    'dep12.cjs': 'exports.x = 1;\nlet hidden = false;\nlet late = 0;\nObject.defineProperty(exports, "late", { configurable: true, get: () => late });\nmodule.exports = new Proxy(exports, { ownKeys() { hidden = true; return []; }, getOwnPropertyDescriptor(target, key) { if (hidden && key === "x") { late++; throw new Error("hidden x"); } return Reflect.getOwnPropertyDescriptor(target, key); } });\n',
    'entry12.mjs': 'import * as ns from "./dep12.cjs";\nexport const result = [Object.keys(ns), ns.x === undefined, ns.default.x, ns.default.late];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol34-m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry12.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry12.js'))).result, [['default'], true, 1, 0], `sol34-m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 35th M1: Proxy returning key in ownKeys but undefined from getOwnPropertyDescriptor keeps key out of namespace.
  writeFiles(tmp, {
    'dep13.cjs': 'exports.x = 1;\nlet listed = false;\nmodule.exports = new Proxy(exports, { ownKeys() { listed = true; return ["x"]; }, getOwnPropertyDescriptor(target, key) { if (listed && key === "x") { listed = false; return undefined; } return Reflect.getOwnPropertyDescriptor(target, key); } });\n',
    'entry13.mjs': 'import * as ns from "./dep13.cjs";\nexport const result = [Object.keys(ns), Object.hasOwn(ns, "x")];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol35-m1-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry13.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry13.js'))).result, [['default'], false], `sol35-m1 splitting=${splitting} minify=${minify}`);
    }
  }

  // Carbon consult 35 M2: replacing module.exports after initial require() does not leak stale fn.v/fn.a into namespace.
  writeFiles(tmp, {
    'dep14.cjs': 'exports.x = 1;\nif (false) exports.y = 2;\nexports.replace = () => { module.exports = { x: 99, y: 42 }; };\n',
    'pre14.cjs': 'require("./dep14.cjs").replace();\n',
    'entry14.mjs': 'import "./pre14.cjs";\nimport * as ns from "./dep14.cjs";\nexport const result = [ns.x, ns.y];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol35-c2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry14.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry14.js'))).result, [99, 42], `sol35-c2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 36th M1: temporarily patched hasOwnProperty or gopd inside dep.cjs does not drop real exports.
  writeFiles(tmp, {
    'dep15.cjs': 'exports.x = 1;\n',
    'pre15.cjs': 'const hasOwn = Object.prototype.hasOwnProperty;\nObject.prototype.hasOwnProperty = function (key) { if (key === "x" && this.x === 1) return false; return hasOwn.call(this, key); };\ntry { require("./dep15.cjs"); } finally { Object.prototype.hasOwnProperty = hasOwn; }\n',
    'entry15.mjs': 'import "./pre15.cjs";\nimport * as ns from "./dep15.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
    'dep15b.cjs': 'exports.x = 1;\nconst orig = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (o, k) => (o === exports && k === "x" ? undefined : orig(o, k));\nexports.restore = () => { Object.getOwnPropertyDescriptor = orig; };\n',
    'pre15b.cjs': 'require("./dep15b.cjs").restore();\n',
    'entry15b.mjs': 'import "./pre15b.cjs";\nimport * as ns from "./dep15b.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol36-m1a-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry15.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry15.js'))).result, [['default', 'x'], 1], `sol36-m1a splitting=${splitting} minify=${minify}`);

      const outB = path.join(tmp, `sol36-m1b-${splitting}-${minify}`);
      fs.mkdirSync(outB, { recursive: true });
      fs.writeFileSync(path.join(outB, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry15b.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(outB, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(outB, 'entry15b.js'))).result, [['default', 'restore', 'x'], 1], `sol36-m1b splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 36th M2: redefining accessor to data property before namespace creation keeps ns.x pinned to 2 after later assignment.
  writeFiles(tmp, {
    'dep16.cjs': 'exports.x = 0;\nObject.defineProperty(exports, "x", { configurable: true, enumerable: true, get() { return 1; } });\n',
    'pre16.cjs': 'const dep = require("./dep16.cjs");\nObject.defineProperty(dep, "x", { value: 2, writable: true });\n',
    'entry16.mjs': 'import "./pre16.cjs";\nimport * as ns from "./dep16.cjs";\nconst before = ns.x;\nns.default.x = 3;\nexport const result = [before, ns.default.x, ns.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol36-m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry16.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry16.js'))).result, [2, 3, 2], `sol36-m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 37th M1: gopd patched before require() and restored inside dep.cjs (or after require() in finally) keeps real x.
  writeFiles(tmp, {
    'dep17.cjs': 'exports.x = 1;\nglobalThis.restoreDescriptor();\n',
    'pre17.cjs': 'const original = Object.getOwnPropertyDescriptor;\nglobalThis.restoreDescriptor = () => { Object.getOwnPropertyDescriptor = original; };\nObject.getOwnPropertyDescriptor = (obj, key) => (key === "x" ? undefined : original(obj, key));\nrequire("./dep17.cjs");\n',
    'entry17.mjs': 'import "./pre17.cjs";\nimport * as ns from "./dep17.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
    'dep17b.cjs': 'exports.x = 1;\n',
    'pre17b.cjs': 'const original = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (obj, key) => (key === "x" ? undefined : original(obj, key));\ntry { require("./dep17b.cjs"); } finally { Object.getOwnPropertyDescriptor = original; }\n',
    'entry17b.mjs': 'import "./pre17b.cjs";\nimport * as ns from "./dep17b.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol37-m1a-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry17.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry17.js'))).result, [['default', 'x'], 1], `sol37-m1a splitting=${splitting} minify=${minify}`);
      delete globalThis.restoreDescriptor;

      const outB = path.join(tmp, `sol37-m1b-${splitting}-${minify}`);
      fs.mkdirSync(outB, { recursive: true });
      fs.writeFileSync(path.join(outB, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry17b.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(outB, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(outB, 'entry17b.js'))).result, [['default', 'x'], 1], `sol37-m1b splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 37th M2: temporarily throwing Object.create during require() does not break CJS load.
  writeFiles(tmp, {
    'dep18.cjs': 'exports.x = 1;\n',
    'pre18.cjs': 'const original = Object.create;\nObject.create = () => { throw new Error("temporary"); };\ntry { require("./dep18.cjs"); } finally { Object.create = original; }\n',
    'entry18.mjs': 'import "./pre18.cjs";\nimport * as ns from "./dep18.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      const out = path.join(tmp, `sol37-m2-${splitting}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry18.mjs')], format: 'esm', splitting, minify }).chunks) {
        fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      }
      assert.deepEqual((await importFile(path.join(out, 'entry18.js'))).result, [['default', 'x'], 1], `sol37-m2 splitting=${splitting} minify=${minify}`);
    }
  }

  // Sol 38th M1-M3: prototype Proxy has-trap, fake g2 descriptor for absent x, and gopd getter (single- and multi-chunk).
  writeFiles(tmp, {
    'dep19.cjs': 'if (false) exports.x = 1;\nObject.setPrototypeOf(exports, new Proxy({}, { has() { throw new Error("unexpected has"); } }));\n',
    'pre19.cjs': 'require("./dep19.cjs");\n',
    'entry19.mjs': 'import "./pre19.cjs";\nimport * as ns from "./dep19.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
    'extra19.mjs': 'import * as ns from "./dep19.cjs";\nexport const extra = Object.keys(ns).sort();\n',
    'dep20.cjs': 'if (false) exports.x = 1;\nconst original = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (obj, key) => (key === "x" ? { value: 99, enumerable: true } : original(obj, key));\n',
    'pre20.cjs': 'const original = Object.getOwnPropertyDescriptor;\ntry { require("./dep20.cjs"); } finally { Object.getOwnPropertyDescriptor = original; }\n',
    'entry20.mjs': 'import "./pre20.cjs";\nimport * as ns from "./dep20.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
    'extra20.mjs': 'import * as ns from "./dep20.cjs";\nexport const extra = Object.keys(ns).sort();\n',
    'dep21.cjs': 'exports.x = 1;\nconst original = Object.getOwnPropertyDescriptor;\nObject.defineProperty(Object, "getOwnPropertyDescriptor", { configurable: true, get() { globalThis.descriptorReads++; return original; } });\n',
    'pre21.cjs': 'globalThis.descriptorReads = 0;\nconst original = Object.getOwnPropertyDescriptor(Object, "getOwnPropertyDescriptor");\ntry { require("./dep21.cjs"); } finally { Object.defineProperty(Object, "getOwnPropertyDescriptor", original); }\n',
    'entry21.mjs': 'import "./pre21.cjs";\nimport * as ns from "./dep21.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x, globalThis.descriptorReads];\n',
    'extra21.mjs': 'import * as ns from "./dep21.cjs";\nexport const extra = Object.keys(ns).sort();\n',
  });
  for (const splitting of [false, true]) {
    for (const minify of [false, true]) {
      for (const multi of [false, true]) {
        if (multi && !splitting) continue;
        const tag = `${splitting}-${minify}-${multi}`;
        const out19 = path.join(tmp, `sol38-m1-${tag}`);
        fs.mkdirSync(out19, { recursive: true });
        fs.writeFileSync(path.join(out19, 'package.json'), '{"type":"module"}');
        const entries19 = multi ? [path.join(tmp, 'entry19.mjs'), path.join(tmp, 'extra19.mjs')] : [path.join(tmp, 'entry19.mjs')];
        for (const chunk of bundle({ entries: entries19, format: 'esm', splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out19, chunk.fileName), chunk.code);
        }
        assert.deepEqual((await importFile(path.join(out19, 'entry19.js'))).result, [['default'], undefined], `sol38-m1 ${tag}`);

        const out20 = path.join(tmp, `sol38-m2-${tag}`);
        fs.mkdirSync(out20, { recursive: true });
        fs.writeFileSync(path.join(out20, 'package.json'), '{"type":"module"}');
        const entries20 = multi ? [path.join(tmp, 'entry20.mjs'), path.join(tmp, 'extra20.mjs')] : [path.join(tmp, 'entry20.mjs')];
        for (const chunk of bundle({ entries: entries20, format: 'esm', splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out20, chunk.fileName), chunk.code);
        }
        assert.deepEqual((await importFile(path.join(out20, 'entry20.js'))).result, [['default'], undefined], `sol38-m2 ${tag}`);

        const out21 = path.join(tmp, `sol38-m3-${tag}`);
        fs.mkdirSync(out21, { recursive: true });
        fs.writeFileSync(path.join(out21, 'package.json'), '{"type":"module"}');
        const entries21 = multi ? [path.join(tmp, 'entry21.mjs'), path.join(tmp, 'extra21.mjs')] : [path.join(tmp, 'entry21.mjs')];
        for (const chunk of bundle({ entries: entries21, format: 'esm', splitting, minify }).chunks) {
          fs.writeFileSync(path.join(out21, chunk.fileName), chunk.code);
        }
        assert.deepEqual((await importFile(path.join(out21, 'entry21.js'))).result, [['default', 'x'], 1, 0], `sol38-m3 ${tag}`);
        delete globalThis.descriptorReads;
      }
    }
  }

  // Sol 39th M1-M3: multi-chunk absent x with prototype Proxy has-trap, inherited x + fake gopd, and gopd getter.
  writeFiles(tmp, {
    'pre22.cjs': 'globalThis.reads = 0;\nconst saved = Object.getOwnPropertyDescriptor(Object, "getOwnPropertyDescriptor");\ntry { require("./dep22.cjs"); } finally { Object.defineProperty(Object, "getOwnPropertyDescriptor", saved); }\n',
    'dep22.cjs': 'if (false) exports.x = 1;\nObject.setPrototypeOf(exports, new Proxy({}, { has() { globalThis.reads++; return true; } }));\nconst original = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (obj, key) => (obj === exports && key === "x" ? { get() { return 7; }, enumerable: true } : original(obj, key));\n',
    'entry22.mjs': 'import "./pre22.cjs";\nimport * as ns from "./dep22.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x, globalThis.reads];\n',
    'extra22.mjs': 'import * as ns from "./dep22.cjs";\nexport const extra = Object.keys(ns);\n',
    'pre23.cjs': 'globalThis.reads = 0;\nconst saved = Object.getOwnPropertyDescriptor(Object, "getOwnPropertyDescriptor");\ntry { require("./dep23.cjs"); } finally { Object.defineProperty(Object, "getOwnPropertyDescriptor", saved); }\n',
    'dep23.cjs': 'if (false) exports.x = 1;\nObject.setPrototypeOf(exports, { x: 7 });\nconst original = Object.getOwnPropertyDescriptor;\nObject.getOwnPropertyDescriptor = (obj, key) => (obj === exports && key === "x" ? { value: 99, enumerable: true } : original(obj, key));\n',
    'entry23.mjs': 'import "./pre23.cjs";\nimport * as ns from "./dep23.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x, globalThis.reads];\n',
    'extra23.mjs': 'import * as ns from "./dep23.cjs";\nexport const extra = Object.keys(ns);\n',
    'pre24.cjs': 'globalThis.reads = 0;\nconst saved = Object.getOwnPropertyDescriptor(Object, "getOwnPropertyDescriptor");\ntry { require("./dep24.cjs"); } finally { Object.defineProperty(Object, "getOwnPropertyDescriptor", saved); }\n',
    'dep24.cjs': 'if (false) exports.x = 1;\nconst original = Object.getOwnPropertyDescriptor;\nObject.defineProperty(Object, "getOwnPropertyDescriptor", { configurable: true, get() { globalThis.reads++; return original; } });\n',
    'entry24.mjs': 'import "./pre24.cjs";\nimport * as ns from "./dep24.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x, globalThis.reads];\n',
    'extra24.mjs': 'import * as ns from "./dep24.cjs";\nexport const extra = Object.keys(ns);\n',
  });
  for (const minify of [false, true]) {
    for (const [id, eName, xName] of [['m1', 'entry22', 'extra22'], ['m2', 'entry23', 'extra23'], ['m3', 'entry24', 'extra24']]) {
      const out = path.join(tmp, `sol39-${id}-${minify}`);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
      const res = bundle({ entries: [path.join(tmp, `${eName}.mjs`), path.join(tmp, `${xName}.mjs`)], format: 'esm', splitting: true, minify });
      assert.ok(res.chunks.length >= 3, `sol39-${id} chunks=${res.chunks.length}`);
      for (const chunk of res.chunks) fs.writeFileSync(path.join(out, chunk.fileName), chunk.code);
      assert.deepEqual((await importFile(path.join(out, `${eName}.js`))).result, [['default'], undefined, 0], `sol39-${id} minify=${minify}`);
      delete globalThis.reads;
    }
  }

  // Sol 40th M1-M3 + Carbon consult 40: unexecuted require getter, Function.prototype.* throwing getters, host gopd restore, pre-require mutation, and CJS entry ESM load.
  writeFiles(tmp, {
    'dep25.cjs': 'exports.x = 1;\n',
    'loader25.cjs': 'module.exports = () => require("./dep25.cjs").x;\n',
    'entry25.mjs': 'import load from "./loader25.cjs";\nexport const result = [typeof load, globalThis.reads];\n',
    'extra25.mjs': 'import * as ns from "./dep25.cjs";\nexport const extra = ns.x;\n',
    'entry26.mjs': 'import * as ns from "./dep25.cjs";\nexport const result = ns.x;\n',
    'pre27.cjs': 'Object.getOwnPropertyDescriptor = globalThis.realGopd;\nrequire("./dep25.cjs");\n',
    'entry27.mjs': 'import "./pre27.cjs";\nimport * as ns from "./dep25.cjs";\nexport const result = [Object.keys(ns).sort(), ns.x];\n',
    'dep28.cjs': 'exports.x = 1;\n',
    'pre28.cjs': 'const d = require("./dep28.cjs");\nd.x = 2;\n',
    'entry28.mjs': 'import "./pre28.cjs";\nimport * as ns from "./dep28.cjs";\nns.default.x = 3;\nexport const result = ns.x;\n',
    'extra28.mjs': 'export * from "./dep28.cjs";\n',
    'dep29.cjs': 'exports.x = 1;\n',
    'other29.mjs': 'export * from "./dep29.cjs";\n',
  });
  const savedGopdDesc = Object.getOwnPropertyDescriptor(Object, 'getOwnPropertyDescriptor');
  const realGopd = Object.getOwnPropertyDescriptor;
  const fpKeys = ['g', 'n', 'v', 'a', 'd', 'm', 's', 'e', 'l'];
  try {
    for (const minify of [false, true]) {
      // M1: unexecuted require() never invokes host getter on Object.getOwnPropertyDescriptor.
      const out25 = path.join(tmp, `sol40-m1-${minify}`);
      fs.mkdirSync(out25, { recursive: true });
      fs.writeFileSync(path.join(out25, 'package.json'), '{"type":"module"}');
      const res25 = bundle({ entries: [path.join(tmp, 'entry25.mjs'), path.join(tmp, 'extra25.mjs')], format: 'esm', splitting: true, minify });
      assert.ok(res25.chunks.length >= 3, `sol40-m1 chunks=${res25.chunks.length}`);
      for (const chunk of res25.chunks) fs.writeFileSync(path.join(out25, chunk.fileName), chunk.code);
      globalThis.reads = 0;
      Object.defineProperty(Object, 'getOwnPropertyDescriptor', { configurable: true, get() { globalThis.reads++; return realGopd; } });
      try {
        assert.deepEqual((await importFile(path.join(out25, 'entry25.js'))).result, ['function', 0], `sol40-m1 minify=${minify}`);
      } finally {
        Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
        delete globalThis.reads;
      }

      // M2: Function.prototype throwing getters/setters on g,n,v,a,d,m,s,e,l do not break CJS import.
      const out26 = path.join(tmp, `sol40-m2-${minify}`);
      fs.mkdirSync(out26, { recursive: true });
      fs.writeFileSync(path.join(out26, 'package.json'), '{"type":"module"}');
      const res26 = bundle({ entries: [path.join(tmp, 'entry26.mjs'), path.join(tmp, 'extra25.mjs')], format: 'esm', splitting: true, minify });
      assert.ok(res26.chunks.length >= 3, `sol40-m2 chunks=${res26.chunks.length}`);
      for (const chunk of res26.chunks) fs.writeFileSync(path.join(out26, chunk.fileName), chunk.code);
      for (const k of fpKeys) Object.defineProperty(Function.prototype, k, { configurable: true, get() { throw new Error(`fp get ${k}`); }, set() { throw new Error(`fp set ${k}`); } });
      try {
        assert.equal((await importFile(path.join(out26, 'entry26.js'))).result, 1, `sol40-m2 minify=${minify}`);
      } finally {
        for (const k of fpKeys) delete Function.prototype[k];
      }

      // M3: host replaces gopd before import, pre.cjs restores it before require(), ns.x stays 1 (not 99).
      const out27 = path.join(tmp, `sol40-m3-${minify}`);
      fs.mkdirSync(out27, { recursive: true });
      fs.writeFileSync(path.join(out27, 'package.json'), '{"type":"module"}');
      const res27 = bundle({ entries: [path.join(tmp, 'entry27.mjs'), path.join(tmp, 'extra25.mjs')], format: 'esm', splitting: true, minify });
      assert.ok(res27.chunks.length >= 3, `sol40-m3 chunks=${res27.chunks.length}`);
      for (const chunk of res27.chunks) fs.writeFileSync(path.join(out27, chunk.fileName), chunk.code);
      globalThis.realGopd = realGopd;
      Object.getOwnPropertyDescriptor = (obj, key) => (key === 'x' ? { value: 99, enumerable: true } : realGopd(obj, key));
      try {
        assert.deepEqual((await importFile(path.join(out27, 'entry27.js'))).result, [['default', 'x'], 1], `sol40-m3 minify=${minify}`);
      } finally {
        Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
        delete globalThis.realGopd;
      }

      // Carbon 40 #4: pre-require mutation before first ESM import is visible (2), post-ESM mutation (3) is not.
      const out28 = path.join(tmp, `sol40-c4-${minify}`);
      fs.mkdirSync(out28, { recursive: true });
      fs.writeFileSync(path.join(out28, 'package.json'), '{"type":"module"}');
      const res28 = bundle({ entries: [path.join(tmp, 'entry28.mjs'), path.join(tmp, 'extra28.mjs')], format: 'esm', splitting: true, minify });
      for (const chunk of res28.chunks) fs.writeFileSync(path.join(out28, chunk.fileName), chunk.code);
      assert.equal((await importFile(path.join(out28, 'entry28.js'))).result, 2, `sol40-c4 entry minify=${minify}`);
      assert.equal((await importFile(path.join(out28, 'extra28.js'))).x, 2, `sol40-c4 extra minify=${minify}`);

      // Carbon 40 #5: CJS entry loaded via ESM import() snapshots before caller mutates default.x = 3.
      const out29 = path.join(tmp, `sol40-c5-${minify}`);
      fs.mkdirSync(out29, { recursive: true });
      fs.writeFileSync(path.join(out29, 'package.json'), '{"type":"module"}');
      const res29 = bundle({ entries: [path.join(tmp, 'dep29.cjs'), path.join(tmp, 'other29.mjs')], format: 'esm', splitting: true, minify });
      for (const chunk of res29.chunks) fs.writeFileSync(path.join(out29, chunk.fileName), chunk.code);
      const m1 = await importFile(path.join(out29, 'dep29.js'));
      m1.default.x = 3;
      const m2 = await importFile(path.join(out29, 'other29.js'));
      assert.equal(m2.x, 1, `sol40-c5 minify=${minify}`);
    }

    // Sol 41st M1: cached namespace reuse in mode 2 does not re-evaluate module.exports getter.
    writeFiles(tmp, {
      'dep30.cjs': 'exports.x = 1;\nObject.defineProperty(module, "exports", { get() { globalThis.reads++; return exports; } });\n',
      'entry30.mjs': 'import { x } from "./dep30.cjs";\nexport const result = [x, globalThis.reads];\n',
      'extra30.mjs': 'import { x } from "./dep30.cjs";\nexport const result = [x, globalThis.reads];\n',
    });
    for (const minify of [false, true]) {
      const out30a = path.join(tmp, `sol41-m1-nosplit-${minify}`);
      fs.mkdirSync(out30a, { recursive: true });
      fs.writeFileSync(path.join(out30a, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry30.mjs')], format: 'esm', splitting: false, minify }).chunks) {
        fs.writeFileSync(path.join(out30a, chunk.fileName), chunk.code);
      }
      globalThis.reads = 0;
      assert.deepEqual((await importFile(path.join(out30a, 'entry30.js'))).result, [1, 1], `sol41-m1 nosplit minify=${minify}`);

      const out30b = path.join(tmp, `sol41-m1-split-${minify}`);
      fs.mkdirSync(out30b, { recursive: true });
      fs.writeFileSync(path.join(out30b, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry30.mjs'), path.join(tmp, 'extra30.mjs')], format: 'esm', splitting: true, minify }).chunks) {
        fs.writeFileSync(path.join(out30b, chunk.fileName), chunk.code);
      }
      globalThis.reads = 0;
      assert.deepEqual((await importFile(path.join(out30b, 'entry30.js'))).result, [1, 1], `sol41-m1 split entry1 minify=${minify}`);
      assert.deepEqual((await importFile(path.join(out30b, 'extra30.js'))).result, [1, 1], `sol41-m1 split entry2 minify=${minify}`);
      delete globalThis.reads;
    }

    // Sol 42nd M1: Object.prototype.value does not cause snap() to misclassify an accessor descriptor as a data property.
    writeFiles(tmp, {
      'dep31.cjs': 'exports.x = 0;\nObject.defineProperty(exports, "x", { configurable: true, enumerable: true, get() { return 7; } });\nObject.prototype.value = 91;\n',
      'side31.mjs': 'import "./dep31.cjs";\ndelete Object.prototype.value;\nexport const result = 0;\n',
      'named31.mjs': 'import { x } from "./dep31.cjs";\nexport const result = x;\n',
    });
    for (const minify of [false, true]) {
      const out31 = path.join(tmp, `sol42-m1-${minify}`);
      fs.mkdirSync(out31, { recursive: true });
      fs.writeFileSync(path.join(out31, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'side31.mjs'), path.join(tmp, 'named31.mjs')], format: 'esm', splitting: true, minify }).chunks) {
        fs.writeFileSync(path.join(out31, chunk.fileName), chunk.code);
      }
      try {
        assert.equal((await importFile(path.join(out31, 'side31.js'))).result, 0, `sol42-m1 side minify=${minify}`);
        assert.equal((await importFile(path.join(out31, 'named31.js'))).result, 7, `sol42-m1 named minify=${minify}`);
      } finally {
        delete Object.prototype.value;
      }
    }

    // Sol 43rd M1 & M2: computed class property in template and division after contextual keyword `of` preserve namespace `this`.
    writeFiles(tmp, {
      'dep43a.mjs': 'export const x = 1;\nexport function f() { return `${new (class { [this.x] = 7 })()[1]}`; }\n',
      'entry43a.mjs': 'import * as ns from "./dep43a.mjs";\nexport const result = ns.f();\n',
      'dep43b.mjs': 'export const x = 4;\nexport function f(of = 8) { return of / this.x / 2; }\n',
      'entry43b.mjs': 'import * as ns from "./dep43b.mjs";\nexport const result = ns.f();\n',
    });
    for (const minify of [false, true]) {
      const out43a = path.join(tmp, `sol43-m1-${minify}`);
      fs.mkdirSync(out43a, { recursive: true });
      fs.writeFileSync(path.join(out43a, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry43a.mjs')], format: 'esm', splitting: false, treeshake: true, minify }).chunks) {
        fs.writeFileSync(path.join(out43a, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out43a, 'entry43a.js'))).result, '7', `sol43-m1 minify=${minify}`);

      const out43b = path.join(tmp, `sol43-m2-${minify}`);
      fs.mkdirSync(out43b, { recursive: true });
      fs.writeFileSync(path.join(out43b, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'entry43b.mjs')], format: 'esm', splitting: false, treeshake: true, minify }).chunks) {
        fs.writeFileSync(path.join(out43b, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out43b, 'entry43b.js'))).result, 1, `sol43-m2 minify=${minify}`);
    }

    // Sol 46th M2: split export * and named import of same CJS getter evaluate getter once.
    writeFiles(tmp, {
      'dep46.cjs': 'exports.x = 0;\nlet reads = 0;\nObject.defineProperty(exports, "x", { get() { if (++reads > 1) throw new Error("x read twice"); return 7; } });\n',
      'a46.mjs': 'export * from "./dep46.cjs";\n',
      'b46.mjs': 'import { x } from "./dep46.cjs";\nexport const result = x;\n',
    });
    for (const minify of [false, true]) {
      const out46 = path.join(tmp, `sol46-m2-${minify}`);
      fs.mkdirSync(out46, { recursive: true });
      fs.writeFileSync(path.join(out46, 'package.json'), '{"type":"module"}');
      for (const chunk of bundle({ entries: [path.join(tmp, 'a46.mjs'), path.join(tmp, 'b46.mjs')], format: 'esm', splitting: true, minify }).chunks) {
        fs.writeFileSync(path.join(out46, chunk.fileName), chunk.code);
      }
      assert.equal((await importFile(path.join(out46, 'a46.js'))).x, 7, `sol46-m2 a minify=${minify}`);
      assert.equal((await importFile(path.join(out46, 'b46.js'))).result, 7, `sol46-m2 b minify=${minify}`);
    }
  } finally {
    Object.defineProperty(Object, 'getOwnPropertyDescriptor', savedGopdDesc);
    for (const k of fpKeys) delete Function.prototype[k];
    delete globalThis.reads;
    delete globalThis.realGopd;
  }
}));
