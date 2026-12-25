// A JSON module is data: whatever the file holds, the bundle gives what JSON.parse gives, or the build fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { bundle, createBundler } = require('../dist/index.cjs');
const CONFIGS = ['cjs', 'iife'].flatMap((format) => [false, true].map((minify) => ({ format, minify })));

function load(json: string | Uint8Array, main = 'import d from "./d.json";\nout(d);\n'): unknown[] {
  return CONFIGS.map((config) => {
    const { code } = bundle({ entry: 'main.mjs', files: { 'main.mjs': main, 'd.json': json }, ...config });
    assert.doesNotMatch(code, /[\u2028\u2029]/, 'line separators must be escaped');
    let value: unknown;
    let pwned = false;
    vm.runInNewContext(code, { out: (v: unknown) => { value = v; }, pwn: () => { pwned = true; }, module: { exports: {} }, exports: {} });
    assert.equal(pwned, false, code);
    return value;
  });
}

const VALID = [
  '{}', '[]', '0', '-0', '-1.5e+3', '1E400', '123456789012345678901234567890', 'true', 'false', 'null', '""', ' \t\r\n[ 1 , 2 ]\n ',
  '"\\u0000\\u001f\\b\\f\\n\\r\\t\\"\\\\\\/"', '"\\ud83d\\ude00 \\ud800"', '"\u2028\u2029"', '"</script><!--"', '"\u007f\u0080é値😀"', '"\'`${x}"',
  '{"__proto__":{"polluted":1},"a":2}', '{"constructor":1,"toString":2,"hasOwnProperty":3}', '{"a":1,"a":2}', '{"JSON":1,"exports":2,"module":3,"require":4}',
  '{"nested":{"__proto__":null,"deep":[[[[{"x":[]}]]]]}}', `${'['.repeat(500)}${']'.repeat(500)}`, '{"":{"":""}}', '\uFEFF{"bom":true}',
];

test('valid files give the value of JSON.parse', () => {
  for (const json of VALID) {
    const expected = JSON.stringify(JSON.parse(json.replace(/^\uFEFF/, '')));
    for (const value of load(json)) assert.equal(JSON.stringify(value), expected, json.slice(0, 80));
  }
  // Deeply nested JSON (3000 levels) verified iteratively so Windows 1 MiB V8 stack does not overflow in JSON.stringify.
  const deepJson = `${'['.repeat(3000)}${']'.repeat(3000)}`;
  for (const value of load(deepJson)) {
    let cur: unknown = value;
    let depth = 0;
    while (Array.isArray(cur)) {
      depth++;
      cur = cur[0];
    }
    assert.equal(depth, 3000);
    assert.equal(cur, undefined);
  }
});

test('"__proto__" is an ordinary own property and has no named export', () => {
  for (const value of load('{"__proto__":{"polluted":1},"a":2}')) {
    assert.deepEqual(Object.getOwnPropertyNames(value), ['__proto__', 'a']);
    assert.equal((value as { polluted?: number }).polluted, undefined);
  }
  assert.throws(() => load('{"__proto__":1}', 'import { __proto__ as p } from "./d.json";\nout(p);\n'), /does not provide an export named '__proto__'/);
});

test('names that the bundle itself uses do not get in the way', () => {
  const main = 'import d, { JSON as j, module as m, a } from "./d.json";\nout([d.JSON, j, m, a, JSON.stringify([1])]);\n';
  for (const value of load('{"JSON":1,"module":3,"exports":2,"a":4}', main)) assert.equal(JSON.stringify(value), '[1,1,3,4,"[1]"]');
});

const INVALID: Array<[string, string]> = [
  ['(pwn(),1)', '1:1'], ['pwn()', '1:1'], ['1;pwn()', '1:2'], ['{"a":pwn()}', '1:6'], ['[1,pwn()]', '1:4'], ['{"a":1}\n;pwn()', '2:1'], ['{[pwn()]:1}', '1:2'],
  ['{"a":1,}', '1:8'], ['[1,]', '1:4'], ['[,1]', '1:2'], ['{a:1}', '1:2'], ["{'a':1}", '1:2'], ['{"a" 1}', '1:6'], ['{"a":}', '1:6'], ['[1 2]', '1:4'],
  ['01', '1:1'], ['+1', '1:1'], ['.5', '1:1'], ['1.', '1:1'], ['1e', '1:1'], ['0x10', '1:2'], ['NaN', '1:1'], ['Infinity', '1:1'], ['-', '1:1'], ['undefined', '1:1'],
  ['tru', '1:1'], ['nullx', '1:5'], ['"a', '1:3'], ['"\\x41"', '1:2'], ['"\\u12g4"', '1:2'], ['"a\nb"', '1:3'], ['"a\tb"', '1:3'], ['// c\n1', '1:1'], ['/* c */1', '1:1'],
  ['', '1:1'], ['  ', '1:3'], ['[', '1:2'], ['{', '1:2'], [']', '1:1'], ['[}', '1:2'], ['{"a":1]', '1:7'], ['1 1', '1:3'], ['\u00a01', '1:1'], ['`a`', '1:1'], ['"\0"', '1:2'],
];

test('anything else fails the build and names the place', () => {
  for (const [json, place] of INVALID) {
    assert.throws(() => JSON.parse(json), SyntaxError, JSON.stringify(json));
    for (const main of ['import d from "./d.json";\nout(d);\n', 'import "./d.json";\n', 'import { a } from "./d.json";\nout(a);\n', 'import("./d.json").then(out);\n']) {
      for (const config of CONFIGS) {
        assert.throws(
          () => bundle({ entry: 'main.mjs', files: { 'main.mjs': main, 'd.json': json }, ...config }),
          (err: Error) => /d\.json:\d+:\d+: Invalid JSON: unexpected/.test(err.message),
          JSON.stringify([json, main]),
        );
      }
    }
    assert.throws(() => bundle({ entry: 'main.mjs', files: { 'main.mjs': 'import d from "./d.json";\nout(d);\n', 'd.json': json } }),
      (err: Error) => err.message.includes(`d.json:${place}: Invalid JSON`) || assert.fail(`${JSON.stringify(json)}: expected ${place}, got ${err.message}`));
  }
});

test('a JSON file that changes in a dev build is data as well', () => {
  const files = { 'main.mjs': 'import d from "./d.json";\nconsole.log(d);\nimport.meta.hot.accept("./d.json", () => {});\n', 'd.json': '{"a":1}' };
  const context = createBundler({ entry: 'main.mjs', files });
  context.build();
  const update = (json: string) => context.update('d.json', { files: { 'd.json': json } });
  const good = update('{"__proto__":{"p":1},"s":"\u2028"}');
  assert.equal(good.type, 'update');
  const module = { exports: {} };
  new Function('module', good.updates[0].code)(module);
  assert.equal(JSON.stringify(module.exports), '{"__proto__":{"p":1},"s":"\u2028"}');
  const bad = update('(globalThis.pwned = 1)');
  assert.equal(bad.type, 'full-reload');
  assert.deepEqual(bad.updates, []);
  assert.match(JSON.stringify(bad.diagnostics), /Invalid JSON/);
  context.dispose();
});
