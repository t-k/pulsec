import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const cli = path.resolve(import.meta.dirname, '../dist/bin/pulsec-node.mjs');
// 三項演算子の中の型引数付きの式は、ネイティブの変換が受け付けずTypeScriptに頼る。
const pick = 'function f<T>(x?: T) { return x }\nconst g = (b: boolean) => b ? f<string> : f<number>;\n';
let supportsNodeTransform = true;
try { stripTypeScriptTypes('enum E { A = 1 }', { mode: 'transform' }); } catch { supportsNodeTransform = false; }

/** TypeScript 7だけが見つかる環境。7は変換用のJavaScript APIを持たない。 */
function workspace(t: test.TestContext, files: Record<string, string>) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-ts7-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const all = {
    'ts7/package.json': JSON.stringify({ name: 'typescript', version: '7.1.2', main: 'index.js' }),
    'ts7/index.js': 'module.exports = { version: "7.1.2" }\n',
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  return (entry: string, ...flags: string[]) =>
    spawnSync(process.execPath, [cli, ...flags, entry], {
      cwd, encoding: 'utf8', env: { ...process.env, PULSEC_TS_PATH: path.join(cwd, 'ts7'), NODE_OPTIONS: '' },
    });
}

test('modules run without TypeScript 5.9-6.x in every package type', t => {
  for (const [name, manifest, text] of [
    ['a.ts', '{"type":"module"}', pick + 'export { g };\nconsole.log(typeof g(true));\n'],
    ['a.mts', '{}', pick + 'export { g };\nconsole.log(typeof g(true));\n'],
    ['a.ts', '{}', pick + 'export { g };\nconsole.log(typeof g(true));\n'],
    ['a.ts', '{}', pick + 'console.log(typeof g(true), typeof module);\n'],
    ['a.ts', '{"type":"commonjs"}', pick + 'console.log(typeof g(true), typeof module);\n'],
    ['a.cts', '{"type":"module"}', pick + 'console.log(typeof g(true), typeof module);\n'],
    ['a.ts', '{"type":"module"}', 'enum E { A = "function" }\n' + pick + 'void g;\nconsole.log(E.A);\n'],
  ]) {
    const run = workspace(t, { 'package.json': manifest, [name]: text });
    for (const flags of [[], ['--strip']]) {
      if ((flags.length || !supportsNodeTransform) && text.includes('enum')) continue;
      const result = run(name, ...flags);
      assert.equal(result.status, 0, name + manifest + result.stderr);
      assert.equal(result.stdout, text.includes('typeof module') ? 'function object\n' : 'function\n');
    }
  }
});

test('stack traces keep the source position with --sourcemap', t => {
  const run = workspace(t, { 'package.json': '{"type":"module"}', 'a.ts': pick + 'void g;\nexport const n: number = (() => { throw new Error("boom") })();\n' });
  const result = run('a.ts', '--sourcemap');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a\.ts:4:\d+/);
  assert.match(result.stderr, /boom/);
});

test('code that erasing types cannot run keeps the TypeScript error', t => {
  const manifest = '{"type":"module"}';
  for (const [name, text] of [
    // V8はデコレーターも`import =`も読めない。
    ['a.ts', 'function d(...a: any[]) {}\n' + pick + 'export class A { constructor(@d x: number) { void g } }\n'],
    ['a.ts', 'function d(...a: any[]) {}\n' + pick + '@d export class A { m() { void g } }\n'],
    ['a.ts', pick + 'import fs = require("fs");\nexport { g, fs };\n'],
    // CommonJSと決まっているファイルのexportは、消去だけではCommonJSにならない。
    ['a.cts', pick + 'export { g };\n'],
  ]) {
    const result = workspace(t, { 'package.json': manifest, [name]: text })(name);
    assert.notEqual(result.status, 0, text);
    assert.match(result.stderr, /TYPESCRIPT_UNSUPPORTED_VERSION: TypeScript 5\.9\.3-6\.x is required; found 7\.1\.2/, text);
  }
});

test('ordinary syntax errors are reported as they are', t => {
  const result = workspace(t, { 'package.json': '{"type":"module"}', 'a.ts': 'export const x: = 1;\n' })('a.ts');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /failed to compile|SyntaxError/);
});

test('an at sign in a comment or a literal is no decorator', t => {
  const body = pick + 'export const v = await Promise.resolve(typeof g(true));\nconsole.log(v);\n';
  for (const extra of ['/** @param x a value */\n', '// @ts-check\n', 'const mail = "a@b.com";\n', 'const at = /@/g;\n', 'const text = `@${1}@`;\n']) {
    const run = workspace(t, { 'package.json': '{"type":"module"}', 'a.ts': extra + body });
    const result = run('a.ts');
    assert.equal(result.status, 0, extra + result.stderr);
    assert.equal(result.stdout, 'function\n');
  }
  for (const code of ['@d export class A { m() { void g } }\n', 'export class A { @d m() { void g } }\n', 'export const A = @d class {};\n']) {
    const source = '/** @x */\nfunction d(...a: any[]) {}\n' + body + code;
    const result = workspace(t, { 'package.json': '{"type":"module"}', 'a.ts': source })('a.ts');
    assert.notEqual(result.status, 0, code);
    assert.match(result.stderr, /TYPESCRIPT_UNSUPPORTED_VERSION/, code);
  }
});
