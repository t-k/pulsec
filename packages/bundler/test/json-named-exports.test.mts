// Named imports of JSON modules, and a guard that no bundle refers to an identifier it does not declare.
// Every bundle is executed and its values are compared with `JSON.parse` of the source. The free identifiers are also
// read from the output with the TypeScript checker, which sees code that the test does not run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire, SourceMap } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { bundle } = require('../dist/index.cjs');

const FORMATS = ['esm', 'cjs', 'iife'];
const CONFIGS = FORMATS.flatMap((format) => [false, true].flatMap((minify) => [true, false].map((treeshake) => ({ format, minify, treeshake }))));
const KNOWN_GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), 'require', 'module', 'exports']);

function withTmp(fn) {
  return async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-json-'));
    try {
      await fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function writeFiles(dir, files) {
  for (const [name, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), source);
  }
}

/** The names that `code` reads and neither declares nor finds among the globals. Fails on a syntax error. */
function freeIdentifiers(code, format) {
  const fileName = format === 'esm' ? '/bundle.mjs' : '/bundle.cjs';
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const host = {
    getSourceFile: (name) => (name === fileName ? sourceFile : undefined),
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile() {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? code : undefined),
  };
  const program = ts.createProgram([fileName], {
    allowJs: true, checkJs: true, noLib: true, noResolve: true, noEmit: true, types: [],
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
  }, host);
  const text = (d) => ts.flattenDiagnosticMessageText(d.messageText, '\n');
  assert.deepEqual(program.getSyntacticDiagnostics(sourceFile).map(text), [], `syntax errors in:\n${code}`);
  const names = new Set();
  for (const d of program.getSemanticDiagnostics(sourceFile)) {
    const found = /^(?:Cannot find name|No value exists in scope for the shorthand property) '([^']+)'/.exec(text(d));
    if (found && !KNOWN_GLOBALS.has(found[1])) names.add(found[1]);
  }
  return [...names].sort();
}

let serial = 0;
/** Runs a bundle and returns its exports. */
async function runBundle(code, format, dir) {
  if (format === 'esm') {
    const file = path.join(dir, `out-${serial++}.mjs`);
    fs.writeFileSync(file, code);
    return import(pathToFileURL(file).href);
  }
  if (format === 'cjs') {
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
    return mod.exports;
  }
  const context = vm.createContext({});
  vm.runInContext(code, context);
  return context.Lib;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

/** Bundles `entry` in every configuration, and checks the `out` export and the free identifiers of each output. */
async function assertOut(dir, entry, expected, label = entry) {
  for (const config of CONFIGS) {
    const tag = `${label} ${JSON.stringify(config)}`;
    const { code } = bundle({ entry: path.join(dir, entry), globalName: config.format === 'iife' ? 'Lib' : undefined, ...config });
    assert.deepEqual(freeIdentifiers(code, config.format), [], `${tag}: undefined identifiers in:\n${code}`);
    const exports = await runBundle(code, config.format, dir);
    assert.deepEqual(plain(await exports.out), plain(expected), `${tag}:\n${code}`);
  }
}

function assertMissing(dir, entry, name) {
  for (const config of CONFIGS) {
    assert.throws(
      () => bundle({ entry: path.join(dir, entry), ...config }),
      (err) => err.message.includes(`does not provide an export named '${name}'`),
      `${entry} ${JSON.stringify(config)}: the build must fail for '${name}'`,
    );
  }
}

const DATA = `{
  "k": 42,
  "k2" : "two",\t"nested": { "inner": { "k": 1 }, "deepOnly": [1, { "k2": 2 }] },
  "list": [1, "]", { "inList": "}" }],
  "flag": true, "off": false, "nothing": null, "neg": -1.5e3,
  "text": "a \\" } , \\"fake\\": 1 \\\\",
  "quo\\"ted": "not an identifier",
  "\\u0075ni": "escaped key",
  "a-b": "not an identifier", "1x": "not an identifier", "": "empty",
  "class": "reserved", "default": "own default",
  "\\u540d\\u524d": "escaped non-ASCII", "値": "raw non-ASCII", "😀": "not an identifier",
  "$": "dollar", "_under": "underscore"
}
`;
const PARSED = JSON.parse(DATA);

test('the free identifier check finds what a broken bundle leaves undefined', () => {
  assert.deepEqual(freeIdentifiers('var out = k;\nexport { out };\n', 'esm'), ['k']);
  assert.deepEqual(freeIdentifiers('(() => { function never() { return missing; } })();\n', 'iife'), ['missing']);
  assert.deepEqual(freeIdentifiers('exports.out = { short };\n', 'cjs'), ['short']);
  assert.deepEqual(freeIdentifiers('const a = 1; exports.out = [a, Object.keys({}), console];\n', 'cjs'), []);
});

test('named, aliased, default, namespace and re-exported JSON imports have the values of the file', withTmp(async (tmp) => {
  const cases = {
    single: ['import { k } from "./d.json";\nexport const out = k;\n', PARSED.k],
    multiple: ['import { k, k2, nested, list, flag, off, nothing, neg, text } from "./d.json";\nexport const out = [k, k2, nested, list, flag, off, nothing, neg, text];\n',
      [PARSED.k, PARSED.k2, PARSED.nested, PARSED.list, true, false, null, -1500, PARSED.text]],
    aliased: ['import { k as first, k2 as second } from "./d.json";\nconst k = "local";\nexport const out = [first, second, k];\n', [42, 'two', 'local']],
    default: ['import d from "./d.json";\nexport const out = d;\n', PARSED],
    mixed: ['import d, { k, k2 as alias, nested } from "./d.json";\nexport const out = [d, k, alias, d.nested === nested];\n', [PARSED, 42, 'two', true]],
    namespace: ['import * as d from "./d.json";\nexport const out = [d.k, d.k2, d.default.nested.inner.k, d.absent === undefined];\n', [42, 'two', 1, true]],
    namespaceKeys: ['import * as d from "./d.json";\nexport const out = ["k", "uni", "default", "class", "a-b", "inner"].map((n) => Object.keys(d).includes(n));\n',
      [true, true, true, false, false, false]],
    identifiers: ['import { uni, 名前, 値, $, _under } from "./d.json";\nexport const out = [uni, 名前, 値, $, _under];\n',
      ['escaped key', 'escaped non-ASCII', 'raw non-ASCII', 'dollar', 'underscore']],
    inFunction: ['import { k } from "./d.json";\nfunction read() { return k; }\nexport const never = () => k + 1;\nexport const out = read();\n', 42],
    shorthand: ['import { k, k2 } from "./d.json";\nexport const out = { k, k2 };\n', { k: 42, k2: 'two' }],
    reexport: ['import { k, renamed, all } from "./barrel.mjs";\nexport const out = [k, renamed, all.k];\n', [42, 'two', 42]],
    starEntry: ['import { k, text } from "./star.mjs";\nexport const out = [k, text];\n', [42, PARSED.text]],
    dynamic: ['export const out = import("./d.json").then((m) => [m.k, m.default.k2]);\n', [42, 'two']],
    required: ['import c from "./user.cjs";\nimport { k } from "./d.json";\nexport const out = [c, k];\n', [PARSED, 42]],
  };
  writeFiles(tmp, {
    'd.json': DATA,
    'barrel.mjs': 'export { k, k2 as renamed, default as all } from "./d.json";\n',
    'star.mjs': 'export * from "./d.json";\n',
    'user.cjs': 'module.exports = require("./d.json");\n',
    ...Object.fromEntries(Object.entries(cases).map(([name, [source]]) => [`${name}.mjs`, source])),
  });
  for (const [name, [, expected]] of Object.entries(cases)) await assertOut(tmp, `${name}.mjs`, expected);
}));

test('an entry that re-exports JSON names exports them', withTmp(async (tmp) => {
  writeFiles(tmp, {
    'd.json': DATA,
    'named.mjs': 'export { k, k2 as renamed, default as all } from "./d.json";\n',
    'star.mjs': 'export * from "./d.json";\n',
  });
  for (const config of CONFIGS) {
    const tag = JSON.stringify(config);
    const options = { globalName: config.format === 'iife' ? 'Lib' : undefined, ...config };
    for (const entry of ['named.mjs', 'star.mjs', 'd.json']) {
      const { code } = bundle({ entry: path.join(tmp, entry), ...options });
      assert.deepEqual(freeIdentifiers(code, config.format), [], `${entry} ${tag}:\n${code}`);
      const ns = await runBundle(code, config.format, tmp);
      assert.equal(ns.k, 42, `${entry} ${tag}:\n${code}`);
      if (entry === 'named.mjs') assert.deepEqual([ns.renamed, plain(ns.all)], ['two', PARSED], tag);
      if (entry === 'star.mjs') assert.deepEqual([ns.uni, ns['値'], ns.class], ['escaped key', 'raw non-ASCII', undefined], tag);
    }
  }
}));

test('JSON keys spelled like globals and contextual keywords do not hide them', withTmp(async (tmp) => {
  const words = ['Object', 'Promise', 'Symbol', 'console', 'undefined', 'NaN', 'Infinity', 'eval', 'arguments', 'async', 'of', 'get', 'set',
    'as', 'from', 'target', 'meta', 'exports', 'module', 'require', 'constructor', 'toString', '__esmR', '__commonJS'];
  writeFiles(tmp, {
    'd.json': JSON.stringify(Object.fromEntries(words.map((w) => [w, `json ${w}`]))),
    'other.mjs': 'export const real = [Object.keys({ a: 1 }), typeof Promise.resolve, typeof Symbol.iterator, undefined === void 0, NaN !== NaN, Infinity > 1];\n',
    'entry.mjs': `import { real } from "./other.mjs";\nimport { ${words.map((w, i) => `${w} as w${i}`).join(', ')} } from "./d.json";\nexport const out = [real, ${words.map((_, i) => `w${i}`).join(', ')}];\n`,
    'ns.mjs': 'import { real } from "./other.mjs";\nimport * as d from "./d.json";\nexport const out = [real, Object.keys(d).length];\n',
  });
  const real = [['a'], 'function', 'symbol', true, true, true];
  await assertOut(tmp, 'entry.mjs', [real, ...words.map((w) => `json ${w}`)]);
  await assertOut(tmp, 'ns.mjs', [real, words.length + 1]);
}));

test('top-level keys are read past layout, a byte order mark, repeats and many entries', withTmp(async (tmp) => {
  const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`key${i}`, i]));
  writeFiles(tmp, {
    'bom.json': '\uFEFF{"a":1}',
    'crlf.json': '\r\n{\r\n\t"a"\r\n:\r\n1\r\n,\r\n"b":[ ]\r\n}\r\n',
    'repeat.json': '{"a":1,"\\u0061":2,"a":3}',
    'many.json': JSON.stringify(many),
    'bom.mjs': 'import { a } from "./bom.json";\nexport const out = a;\n',
    'crlf.mjs': 'import { a, b } from "./crlf.json";\nexport const out = [a, b];\n',
    'repeat.mjs': 'import d, { a } from "./repeat.json";\nexport const out = [a, d.a];\n',
    'many.mjs': 'import { key0, key17, key499 } from "./many.json";\nexport const out = [key0, key17, key499];\n',
  });
  await assertOut(tmp, 'bom.mjs', 1);
  await assertOut(tmp, 'crlf.mjs', [1, []]);
  await assertOut(tmp, 'repeat.mjs', [3, 3]);
  await assertOut(tmp, 'many.mjs', [0, 17, 499]);
}));

test('a name that the JSON module does not have fails the build', withTmp(async (tmp) => {
  const roots = { array: '[{"k":1}]', number: '1', string: '"k"', null: 'null', empty: '{}', malformed: '{"k":1,}' };
  writeFiles(tmp, { 'd.json': DATA, ...Object.fromEntries(Object.entries(roots).map(([name, json]) => [`${name}.json`, json])) });
  const missing = (file, source, name) => {
    writeFiles(tmp, { [file]: source });
    assertMissing(tmp, file, name);
  };
  // Not a key at all, keys of nested values, and text inside a string.
  for (const name of ['absent', 'inner', 'deepOnly', 'inList', 'fake']) {
    missing(`missing-${name}.mjs`, `import { ${name} } from "./d.json";\nexport const out = ${name};\n`, name);
  }
  // Keys that are not identifiers, or that no `var` can declare.
  missing('dash.mjs', 'import { "a-b" as x } from "./d.json";\nexport const out = x;\n', 'a-b');
  missing('digit.mjs', 'import { "1x" as x } from "./d.json";\nexport const out = x;\n', '1x');
  missing('reserved.mjs', 'import { class as x } from "./d.json";\nexport const out = x;\n', 'class');
  for (const root of Object.keys(roots)) {
    missing(`root-${root}.mjs`, `import { k } from "./${root}.json";\nexport const out = k;\n`, 'k');
  }
  missing('unused.mjs', 'import { absent } from "./d.json";\nexport const out = 1;\n', 'absent');
  missing('reexport.mjs', 'export { absent } from "./d.json";\n', 'absent');
  writeFiles(tmp, { 'star.mjs': 'export * from "./d.json";\n' });
  missing('through-star.mjs', 'import { absent } from "./star.mjs";\nexport const out = absent;\n', 'absent');
  missing('typed.ts', 'import { absent } from "./d.json";\nexport const out: number = absent;\n', 'absent');
  missing('typed-reexport.ts', 'export { absent } from "./d.json";\n', 'absent');
}));

test('a JSON module whose root is not an object still has a default export', withTmp(async (tmp) => {
  const roots = { array: [1, { k: 2 }], number: -1.5, string: 'text', nothing: null, yes: true, empty: {} };
  for (const [name, value] of Object.entries(roots)) {
    writeFiles(tmp, {
      [`${name}.json`]: JSON.stringify(value),
      [`${name}.mjs`]: `import d from "./${name}.json";\nexport const out = [d];\n`,
    });
    await assertOut(tmp, `${name}.mjs`, [value]);
  }
}));

test('tree shaking drops the JSON names and files that nothing reads', withTmp(async (tmp) => {
  writeFiles(tmp, {
    'd.json': '{"used":1,"unusedKey":{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":{"i":"deep"}}}}}}}}}}',
    'default.mjs': 'import d from "./d.json";\nexport const out = d.used;\n',
    'named.mjs': 'import { used } from "./d.json";\nexport const out = used;\n',
    'unread.mjs': 'import { used } from "./d.json";\nexport const out = 7;\n',
  });
  for (const format of FORMATS) {
    const build = (entry) => bundle({ entry: path.join(tmp, entry), format, treeshake: true }).code;
    assert.doesNotMatch(build('default.mjs'), /\.unusedKey\b/, format);
    assert.doesNotMatch(build('named.mjs'), /\.unusedKey\b/, format);
    assert.doesNotMatch(build('unread.mjs'), /"deep"/, format);
  }
}));

test('chunks share the names of a JSON module', withTmp(async (tmp) => {
  writeFiles(tmp, {
    'd.json': DATA,
    'a.mjs': 'import { k } from "./d.json";\nexport const out = k;\n',
    'b.mjs': 'import d, { k2, 値 as v } from "./d.json";\nexport const out = [k2, v, d.k];\n',
  });
  for (const minify of [false, true]) {
    const dir = path.join(tmp, `split-${minify}`);
    const result = bundle({ entries: ['a.mjs', 'b.mjs'].map((f) => path.join(tmp, f)), format: 'esm', splitting: true, minify });
    writeFiles(dir, { 'package.json': '{"type":"module"}', ...Object.fromEntries(result.chunks.map((c) => [c.fileName, c.code])) });
    const outs = [];
    for (const chunk of result.chunks) {
      assert.deepEqual(freeIdentifiers(chunk.code, 'esm'), [], chunk.code);
      if (chunk.isEntry) outs.push((await import(pathToFileURL(path.join(dir, chunk.fileName)).href)).out);
    }
    assert.deepEqual(new Set(outs.map((o) => JSON.stringify(o))), new Set(['42', '["two","raw non-ASCII",42]']));
  }
}));

test('source maps of a JSON module stay inside the file', withTmp(async (tmp) => {
  const json = '{\n  "first": 1,\n  "second": 2\n}';
  writeFiles(tmp, { 'd.json': json, 'entry.mjs': 'import d, { first, second } from "./d.json";\nexport const out = [d, first, second];\n' });
  for (const format of FORMATS) {
    const { code, map } = bundle({ entry: path.join(tmp, 'entry.mjs'), format, sourceMap: true });
    const sourceMap = new SourceMap(JSON.parse(map));
    const lines = code.split('\n');
    let mapped = 0;
    for (const [line, text] of lines.entries()) {
      const entry = sourceMap.findEntry(line, Math.max(0, text.length - 1));
      if (!entry.originalSource?.endsWith('d.json')) continue;
      mapped++;
      assert.ok(entry.originalLine < json.split('\n').length, `${format}: line ${line} maps to line ${entry.originalLine}: ${text}`);
    }
    assert.ok(mapped > 0, `${format}: the JSON module has mappings`);
  }
}));

test('bundles of other module kinds leave no identifier undefined', withTmp(async (tmp) => {
  writeFiles(tmp, {
    'lib.mjs': 'export let count = 0;\nexport function inc() { return ++count; }\nexport class Box { constructor(v) { this.v = v; } }\nexport default function named() { return "d"; }\nexport const unused = () => inc();\n',
    'dep.cjs': 'exports.a = 1;\nexports.b = function () { return this === undefined; };\n',
    'star.mjs': 'export * from "./lib.mjs";\nexport * as ns from "./lib.mjs";\n',
    'typed.ts': 'export enum Color { Red, Green }\nexport type T = number;\nexport const pick = (c: Color): T => c;\n',
    'esm.mjs': 'import def, { inc, count, Box as B } from "./lib.mjs";\nimport * as ns from "./lib.mjs";\ninc();\nexport const out = [def(), count, new B(3).v, ns.count, typeof ns.unused];\n',
    'interop.mjs': 'import cjs, { a } from "./dep.cjs";\nimport * as c from "./dep.cjs";\nexport const out = [cjs.a, a, c.a];\n',
    'barrel.mjs': 'import { inc, ns, count } from "./star.mjs";\ninc();\nexport const out = [count, ns.count, Object.keys(ns).length];\n',
    'types.ts': 'import { Color, pick, type T } from "./typed.ts";\nconst t: T = pick(Color.Green);\nexport const out = [t, Color[0]];\n',
    'lazy.mjs': 'export const out = import("./lib.mjs").then((m) => [m.inc(), m.default()]);\n',
  });
  await assertOut(tmp, 'esm.mjs', ['d', 1, 3, 1, 'function']);
  await assertOut(tmp, 'interop.mjs', [1, 1, 1]);
  await assertOut(tmp, 'barrel.mjs', [1, 1, 5]);
  await assertOut(tmp, 'types.ts', [1, 'Red']);
  await assertOut(tmp, 'lazy.mjs', [1, 'd']);
}));
