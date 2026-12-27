import assert from 'node:assert/strict';
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { describe, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createHooks, LoaderFsCache, register, transformFile } from '../dist/index.mjs';

const require = createRequire(import.meta.url);
const registerUrl = pathToFileURL(path.resolve(import.meta.dirname, '../dist/register.mjs')).href;
const cli = path.resolve(import.meta.dirname, '../dist/bin/pulsec-node.mjs');
const windows = process.platform === 'win32';
const manifest = (type?: string) => JSON.stringify(type ? { type } : {});

function project(t: TestContext, files: Record<string, string>): string {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-node-review-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  return cwd;
}

interface Run { status: number | null; signal: string | null; stdout: string; stderr: string }

function finished(child: ChildProcess): Promise<Run> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function start(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, stdio: StdioOptions = 'pipe'): ChildProcess {
  return spawn(process.execPath, args, { cwd, stdio, env: { ...process.env, NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined, ...env } });
}

const viaRegister = (cwd: string, entry: string, ...flags: string[]) => finished(start(cwd, [...flags, '--import', registerUrl, entry]));
const viaCli = (cwd: string, ...args: string[]) => finished(start(cwd, [cli, ...args]));

function parses(code: string): boolean {
  try { new vm.Script(code); return true; } catch { return false; }
}

function assertOutput(run: Run, expected: string): void {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), expected, run.stderr);
}

describe('review regressions', { concurrency: 8 }, () => {
  test('spread preserves dynamic import in CommonJS', t => {
    const cwd = project(t, { 'entry.cts': 'export const obj = { ...import("./dep.mjs") };' });
    const code = transformFile(path.join(cwd, 'entry.cts'))!.code;
    assert.match(code, /\bimport\s*\(/);
    assert.doesNotMatch(code, /\brequire\s*\(/);
  });

  test('encoded relative and absolute imports prefer TypeScript and preserve URL suffixes', t => {
    const cwd = project(t, { 'a b.js': '', 'a b.ts': '' });
    const parentURL = pathToFileURL(path.join(cwd, 'entry.mts')).href;
    for (const cache of [false, new LoaderFsCache()] as const) {
      const { resolve } = createHooks({ cache });
      const context = { conditions: ['import'], importAttributes: {}, parentURL };
      const relative = './a%20b.js?q=%23#part';
      const url = new URL(relative, parentURL);
      for (const specifier of [relative, url.href, url.pathname + url.search + url.hash]) {
        const result = resolve(specifier, context, () => assert.fail('fell through: ' + specifier));
        assert.equal(result.url, new URL('./a%20b.ts?q=%23#part', parentURL).href);
      }
      const literal = path.join(cwd, 'a%20b.js');
      const required = resolve(literal, { ...context, conditions: ['require'] }, () => ({ url: 'next' }));
      assert.equal(required.url, 'next');
    }
  });

  // 1. CommonJSの中の`require()`
  const nested = {
    'package.json': manifest('commonjs'),
    'js.ts': 'export const v: string = "js";\n',
    'cjs.cts': 'export const v: string = "cjs";\n',
    'mjs.mts': 'export const v: string = "mjs";\n',
    'bare.tsx': 'export const v: string = "bare";\n',
    'dir/index.tsx': 'export const v: string = "dir";\n',
    'main.cts': `import path = require("node:path");
const all: string[] = ["./js.js", "./cjs.cjs", "./bare", "./dir", path.join(__dirname, "js.js")].map(s => require(s).v);
all.push(...["./js.js", "./mjs.mjs"].map(s => path.basename(require.resolve(s))));
// Node.js 22のフック経由のCommonJSは、解決できてもESMを\`require()\`できない(cjsCacheにないため。ローダーなしでも同じ)。
all.push(process.versions.node.startsWith("22.") ? "mjs" : require("./mjs.mjs").v);
let missing = "";
try { require("./none.js"); } catch (e: any) { missing = e.code; }
console.log([...all, missing].join());
`,
    'via.mts': 'import "./main.cjs";\n',
  };
  const nestedOutput = 'js,cjs,bare,dir,js,js.ts,mjs.mts,mjs,MODULE_NOT_FOUND';
  test('#1 require() inside CommonJS reaches TypeScript files', async t => {
    assertOutput(await viaRegister(project(t, nested), 'main.cts'), nestedOutput);
  });
  test('#1 require() works in CommonJS that an ES module imports', async t => {
    assertOutput(await viaRegister(project(t, nested), 'via.mts'), nestedOutput);
  });
  test('#1 unregister() restores Module._resolveFilename in any order', t => {
    const Module = require('node:module');
    const original = Module._resolveFilename;
    const cwd = project(t, { 'parent.cjs': '', 'b.ts': '', 'other/far.ts': '', 'plain/far.js': '' });
    const parentRequire = createRequire(path.join(cwd, 'parent.cjs'));
    const first = register();
    const second = register();
    assert.notEqual(Module._resolveFilename, original);
    first.unregister();
    first.unregister();
    assert.equal(parentRequire.resolve('./b.js'), path.join(cwd, 'b.ts'));
    assert.equal(parentRequire.resolve('./far.js', { paths: [cwd, path.join(cwd, 'other')] }), path.join(cwd, 'other/far.ts'));
    assert.equal(parentRequire.resolve('./far.js', { paths: [path.join(cwd, 'plain'), path.join(cwd, 'other')] }), path.join(cwd, 'plain/far.js'));
    second.unregister();
    assert.equal(Module._resolveFilename, original);
    assert.throws(() => parentRequire.resolve('./b.js'), { code: 'MODULE_NOT_FOUND' });

    // ほかのツールが上から包んだ状態で外しても、元の解決に戻り、再登録もできる。
    const third = register();
    const ours = Module._resolveFilename;
    const wrapper = function (this: unknown, ...args: unknown[]) { return ours.apply(this, args); };
    Module._resolveFilename = wrapper;
    try {
      third.unregister();
      assert.equal(Module._resolveFilename, wrapper);
      assert.throws(() => parentRequire.resolve('./b.js'), { code: 'MODULE_NOT_FOUND' });
      const fourth = register();
      assert.equal(parentRequire.resolve('./b.js'), path.join(cwd, 'b.ts'));
      Module._resolveFilename = ours;
      fourth.unregister();
      assert.equal(Module._resolveFilename, original);
    } finally {
      Module._resolveFilename = original;
    }
  });

  // 2. ソースマップ
  const throwing = 'enum E { A = 1, B = 2 }\nclass P {\n  constructor(public a: number, private b: number) {}\n}\nexport function run(): void {\n  void E; throw new Error("boom" + new P(1, 2).a);\n}\nrun();\n';
  const position = /at (?:\S+\.)?run \(.*a\.ts:6:17\)/;
  for (const type of ['module', 'commonjs', undefined]) {
    test(`#2 stack traces keep the line and column with --sourcemap (type: ${type})`, async t => {
      const cwd = project(t, { 'package.json': manifest(type), 'a.ts': throwing });
      const [mapped, nodeFlag, plain] = await Promise.all([
        viaCli(cwd, '--sourcemap', 'a.ts'), viaRegister(cwd, 'a.ts', '--enable-source-maps'), viaCli(cwd, 'a.ts'),
      ]);
      assert.match(mapped.stderr, position);
      assert.match(nodeFlag.stderr, position);
      // 変換が位置を変えない入力では、この検査がマップの有無を見分けられない。
      assert.doesNotMatch(plain.stderr, position);
    });
  }
  test('#2 register() turns source maps on, and unregister() restores them', () => {
    const before = process.sourceMapsEnabled;
    try {
      process.setSourceMapsEnabled(false);
      const outer = register({ sourceMap: true });
      const inner = register({ sourceMap: true });
      outer.unregister();
      assert.equal(process.sourceMapsEnabled, true);
      inner.unregister();
      assert.equal(process.sourceMapsEnabled, false);
      process.setSourceMapsEnabled(true);
      register({ sourceMap: true }).unregister();
      assert.equal(process.sourceMapsEnabled, true);
    } finally {
      process.setSourceMapsEnabled(before);
    }
  });

  // 3. CLIのシグナル、IPC、起動の失敗
  const noExecve = 'data:text/javascript,process.execve=undefined';
  const waiting = 'for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { console.log("got", s); process.exit(7); });\nsetInterval(() => {}, 1000);\nconsole.log("pid", process.pid);\n';
  for (const preload of [[], ['--import', noExecve]]) {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      test(`#3 ${signal} reaches the target${preload.length ? ' through a child' : ''}`, { skip: windows }, async t => {
        const child = start(project(t, { 'a.mts': waiting }), [...preload, cli, 'a.mts']);
        const pid = new Promise<number>(resolve => child.stdout?.on('data', chunk => {
          const found = /pid (\d+)/.exec(String(chunk));
          if (found) resolve(Number(found[1]));
        }));
        const done = finished(child);
        const target = await Promise.race([pid, done.then(run => assert.fail(run.stderr))]);
        // 不具合が戻ると本体は残り、標準出力も閉じない。必ず止めて、テストを固まらせない。
        const cleanup = setTimeout(() => { try { process.kill(target, 'SIGKILL'); } catch { /* 終了済み */ } }, 20_000);
        t.after(() => clearTimeout(cleanup));
        child.kill(signal);
        const run = await done;
        assert.equal(target === child.pid, preload.length === 0);
        assert.equal(run.status, 7, run.stderr);
        assert.match(run.stdout, new RegExp(`got ${signal}`));
        assert.throws(() => process.kill(target, 0), { code: 'ESRCH' });
      });
    }
  }
  test('#3 the child path passes on a fatal signal and the exit status', { skip: windows }, async t => {
    const cwd = project(t, { 'kill.mts': 'process.kill(process.pid, "SIGKILL");\nsetInterval(() => {}, 1000);\n', 'exit.mts': 'process.exit(5);\n' });
    const [killed, exited] = await Promise.all(['kill.mts', 'exit.mts'].map(name => finished(start(cwd, ['--import', noExecve, cli, name]))));
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(exited.status, 5);
  });
  for (const serialization of ['json', 'advanced'] as const) {
    test(`#3 IPC messages pass in both directions (${serialization})`, async t => {
      const cwd = project(t, { 'a.mts': 'process.on("message", (m: any) => { process.send!({ echo: m, map: m.v instanceof Map }); process.disconnect(); });\n' });
      const child = spawn(process.execPath, [cli, 'a.mts'], { cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization });
      const messages: any[] = [];
      child.on('message', message => messages.push(message));
      // CLIの起動を待たずに送っても失われない。
      child.send({ v: serialization === 'advanced' ? new Map([[1, 2]]) : 'x' });
      const run = await finished(child);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].map, serialization === 'advanced');
      if (serialization === 'json') assert.deepEqual(messages[0].echo, { v: 'x' });
    });
  }
  test('#3 a failure to start is reported', async t => {
    const cwd = project(t, { 'a.mts': '' });
    const broken = 'data:text/javascript,process.execPath="/nonexistent/node";';
    const run = await finished(start(cwd, ['--import', `${broken}process.execve=undefined`, cli, 'a.mts']));
    assert.equal(run.status, 1);
    assert.match(run.stderr, /pulsec-node: failed to start .*nonexistent.*ENOENT/);
    if (windows) return;
    const replaced = await finished(start(cwd, ['--import', broken, cli, 'a.mts']));
    assert.notEqual(replaced.status, 0);
    assert.match(replaced.stderr, /ENOENT/);
  });

  // 4. CommonJSの`import()`
  const esmOnly = {
    'node_modules/only/package.json': JSON.stringify({ name: 'only', type: 'module', exports: { import: './i.js' } }),
    'node_modules/only/i.js': 'export const v = "only";\n',
    'tla.mts': 'export const v: string = await Promise.resolve("tla");\n',
  };
  const dynamic = `import path = require("node:path");
import type { Stats } from "node:fs";
enum E { A = 1 }
type Fs = typeof import("node:fs");
const text = 'import("x")'; // import("y")
export async function main(s: string, _fs?: Fs, _st?: Stats): Promise<void> {
  const a = await import("only");
  const b = await import(/* kept */ "./tla.mjs");
  const c = await import(s);
  console.log([a.v, b.v, c.v, text, E.A, typeof path.join, typeof module].join());
}
main("./tla.mjs");
`;
  for (const [name, type] of [['a.cts', 'module'], ['a.ts', 'commonjs']]) {
    test(`#4 import() stays import() in CommonJS (${name})`, async t => {
      const cwd = project(t, { ...esmOnly, 'package.json': manifest(type), [name]: dynamic });
      for (const run of await Promise.all([viaRegister(cwd, name), viaCli(cwd, '--sourcemap', name)])) {
        assertOutput(run, 'only,tla,tla,import("x"),1,function,object');
      }
    });
  }
  test('CommonJS preserves a runtime typeof import() of an ESM with top-level await', async t => {
    const cwd = project(t, {
      'a.cts': 'export const kind = typeof import("./dep.mjs");\nconsole.log(kind);\n',
      'dep.mjs': 'await Promise.resolve();\nconsole.log("loaded");\n',
    });
    const code = transformFile(path.join(cwd, 'a.cts'))!.code;
    assert.match(code, /typeof\s+import\(["']\.\/dep\.mjs["']\)/);
    assertOutput(await viaRegister(cwd, 'a.cts'), 'object\nloaded');
  });
  test('#4 import() stays in a CommonJS script without a package type', async t => {
    const cwd = project(t, { ...esmOnly, 'package.json': '{}', 'a.ts': 'const x: string = "only";\nimport(x).then((m: any) => console.log(m.v, typeof module));\n' });
    assertOutput(await viaRegister(cwd, 'a.ts'), 'only object');
  });
  test('#4 a module whose module syntax is only types keeps the __esModule mark', t => {
    const cwd = project(t, {
      'a.cts': 'import type { Stats } from "node:fs";\nexports.load = (_s?: Stats) => import("only");\n',
      'b.cts': 'exports.load = (s: string) => import(s);\n',
    });
    const [typed, script] = ['a.cts', 'b.cts'].map(name => transformFile(path.join(cwd, name))!.code);
    for (const code of [typed, script]) assert.match(code, /=> import\(/);
    assert.match(typed, /"__esModule"/);
    assert.doesNotMatch(script, /__esModule/);
  });
  test('#26 only top-level declarations mark scripts with dynamic imports', t => {
    for (const prefix of [
      '/*\nexport const example = 0;\n*/',
      'const text = `\nimport x from "x";\n`;',
      'const text = "a\\\nexport const example = 0;";',
      'declare namespace N {\nexport type T = number;\n}',
    ]) {
      const cwd = project(t, { 'script.cts': prefix + '\nexports.load = (s: string) => import(s);' });
      const code = transformFile(path.join(cwd, 'script.cts'))!.code;
      assert.match(code, /=> import\(/);
      assert.doesNotMatch(code, /__esModule/, prefix);
    }
  });
  test('#4 both steps of the conversion share one exact source map', t => {
    const source = 'import fs from "node:fs";\nenum E { A = 1, B = 2 }\nclass P {\n  constructor(public a: number) {}\n}\nvoid P;\nexport const load = () => import("only");\nexport function run(): void { void fs; void E; throw new Error("boom"); }\n';
    const file = path.join(project(t, { 'a.cts': source }), 'a.cts');
    const result = transformFile(file, { sourceMap: true });
    assert.match(result!.code, /import\("only"\)/);
    const map = new SourceMap(result!.sourceMap as any);
    const generated = result!.code.split('\n');
    assert.notEqual(generated.findIndex(text => text.includes('new Error')), 8);
    const original = source.split('\n');
    for (const word of ['new Error', 'import("only")']) {
      const line = generated.findIndex(text => text.includes(word));
      const entry = map.findEntry(line, generated[line].indexOf(word)) as any;
      const expected = original.findIndex(text => text.includes(word));
      assert.deepEqual([entry.originalLine, entry.originalColumn], [expected, original[expected].indexOf(word)], word);
    }
  });

  // 5. V8が読めない構文
  const modern = `function d(v: any, c: any): void { console.log("d", c.name); }
class A { @d m(): void {} accessor x: number = 1; }
{ using r = { [Symbol.dispose]() { console.log("disposed"); } }; void r; }
console.log(new A().x);
`;
  for (const [name, type, extra] of [['a.ts', 'module', 'export {};\n'], ['a.ts', undefined, ''], ['a.cts', 'module', 'void module;\n']] as const) {
    test(`#5 decorators, accessor and using run (${name}, type: ${type})`, async t => {
      assertOutput(await viaRegister(project(t, { 'package.json': manifest(type), [name]: modern + extra }), name), 'd m\ndisposed\n1');
    });
  }
  test('#5 a script with new syntax keeps the CommonJS format', t => {
    const cwd = project(t, { 'package.json': '{}', 'a.ts': 'class A { accessor x = 1 }\nmodule.exports = A;\n' });
    assert.equal(transformFile(path.join(cwd, 'a.ts'))!.format, 'commonjs');
  });
  test('#5 the same words elsewhere do not cause lowering', t => {
    const code = '/** @d using x\n * accessor y */\nexport const s = "@d accessor x using y";\nconst accessor = 1, using = 2;\nexport const n = [accessor in {}, using, /@d/];\n';
    const cwd = project(t, { 'a.mts': code });
    const result = transformFile(path.join(cwd, 'a.mts'));
    assert.equal(result!.code.trim(), code.trim());
    assert.notEqual(result!.backend, 'typescript');
  });
  test('#5 the strip mode names the syntax and the remedy', { skip: parses('(class { accessor x })') }, t => {
    const cwd = project(t, { 'a.mts': 'export class A { accessor x: number = 1 }\n' });
    assert.throws(() => transformFile(path.join(cwd, 'a.mts'), { mode: 'strip' }), /UNSUPPORTED_SYNTAX: .*`accessor` fields.*transform mode/);
  });
  test('#5 without TypeScript 5.9-6.x the error names the syntax and the remedy', { skip: parses('(class { @d m() {} })') }, async t => {
    const cwd = project(t, {
      'package.json': manifest('module'),
      'ts7/package.json': JSON.stringify({ name: 'typescript', version: '7.1.2', main: 'index.js' }),
      'ts7/index.js': 'module.exports = { version: "7.1.2" };\n',
      'a.ts': modern,
    });
    const run = await finished(start(cwd, ['--import', registerUrl, 'a.ts'], { PULSEC_TS_PATH: path.join(cwd, 'ts7') }));
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /UNSUPPORTED_SYNTAX: .*decorators.*typescript@6/);
  });

  // 6. JSXの自動ランタイムと形式の判定
  const runtime = {
    'package.json': '{}',
    'node_modules/react/package.json': JSON.stringify({ name: 'react', exports: { './jsx-runtime': './r.js' } }),
    'node_modules/react/r.js': 'exports.jsx = exports.jsxs = type => "<" + type + ">";\n',
  };
  for (const ext of ['jsx', 'tsx']) {
    test(`#6 .${ext} without a package type runs in the format it is written in`, async t => {
      const cwd = project(t, {
        ...runtime,
        [`c.${ext}`]: 'const p = require("node:path");\nmodule.exports = <div/>;\nconsole.log(module.exports, typeof p.join, typeof module);\n',
        [`e.${ext}`]: 'import p from "node:path";\nexport const a = <div/>;\nconsole.log(a, typeof p.join, typeof module);\n',
      });
      const [commonjs, esm] = await Promise.all([viaRegister(cwd, `c.${ext}`), viaRegister(cwd, `e.${ext}`)]);
      assertOutput(commonjs, '<div> function object');
      assertOutput(esm, '<div> function undefined');
    });
  }

  // 7. JavaScriptとTypeScriptが並ぶ場合
  const pair = { 'package.json': manifest('module'), 'a.js': 'console.log("js");\n', 'a.ts': 'console.log("ts" as string);\n' };
  test('#7 an existing JavaScript entry runs instead of its TypeScript neighbor', async t => {
    const cwd = project(t, pair);
    const [script, typed, registered] = await Promise.all([viaCli(cwd, 'a.js'), viaCli(cwd, 'a.ts'), viaRegister(cwd, 'a.js')]);
    assertOutput(script, 'js');
    assertOutput(typed, 'ts');
    assertOutput(registered, 'js');
  });
  test('#7 a JavaScript parent gets the JavaScript file, a TypeScript parent the TypeScript file', async t => {
    const cwd = project(t, { ...pair, 'p.mjs': 'import "./a.js";\n', 'q.mts': 'import "./a.js";\n', 'only.ts': 'console.log("only" as string);\n', 'r.mjs': 'import "./only.js";\n' });
    const [fromJs, fromTs, fallback] = await Promise.all(['p.mjs', 'q.mts', 'r.mjs'].map(name => viaRegister(cwd, name)));
    assertOutput(fromJs, 'js');
    assertOutput(fromTs, 'ts');
    assertOutput(fallback, 'only');
  });
  test('#7 require() without an extension follows the parent too', async t => {
    const cwd = project(t, {
      'package.json': manifest('commonjs'), 'a.js': 'module.exports = "js";\n', 'a.ts': 'module.exports = "ts" as string;\n',
      'd/index.js': 'module.exports = "js";\n', 'd/index.ts': 'module.exports = "ts" as string;\n',
      'p.js': 'console.log(require("./a"), require("./d"));\n', 'q.cts': 'console.log(require("./a"), require("./d"));\n',
    });
    const [fromJs, fromTs] = await Promise.all([viaRegister(cwd, 'p.js'), viaRegister(cwd, 'q.cts')]);
    assertOutput(fromJs, 'js js');
    assertOutput(fromTs, 'ts ts');
  });
  test('#7 a TypeScript wrapper reaches the JavaScript file of the same name', async t => {
    const cwd = project(t, { 'build.mjs': 'console.log("built");\n', 'build.mts': 'import "./build.mjs";\n' });
    const [script, wrapper] = await Promise.all([viaCli(cwd, 'build.mjs'), viaCli(cwd, 'build.mts')]);
    assertOutput(script, 'built');
    assertOutput(wrapper, 'built');
    for (const cache of [false, new LoaderFsCache()] as const) {
      const { resolve } = createHooks({ cache });
      const next = (specifier: string) => ({ url: `next:${specifier}` });
      const context = { conditions: ['import'], importAttributes: {}, parentURL: pathToFileURL(path.join(cwd, 'build.mts')).href };
      assert.equal(resolve('./build.mjs', context, next).url, 'next:./build.mjs');
      // JavaScriptのファイルがなければ、自分自身のimportはそのまま使える。
      fs.renameSync(path.join(cwd, 'build.mjs'), path.join(cwd, 'moved.mjs'));
      assert.equal(resolve('./build.mjs', context, next).url, context.parentURL);
      fs.renameSync(path.join(cwd, 'moved.mjs'), path.join(cwd, 'build.mjs'));
    }
  });
});

for (const [name, files] of Object.entries<Record<string, string>>({
  main: { 'lib/package.json': '{"main":"dist/index.js"}', 'lib/dist/index.js': 'module.exports = "main";' },
  json: { 'lib/index.json': '"json"' },
})) {
  test(`#30 CommonJS prefers the native ${name} entry over index.ts`, async t => {
    const cwd = project(t, {
      ...files,
      'main.cjs': 'console.log(require("./lib"));',
      'lib/index.ts': 'module.exports = "ts" as string;',
    });
    assertOutput(await viaRegister(cwd, 'main.cjs'), name);
  });
}

test('#24 CommonJS directory requests skip sibling files', async t => {
  const cwd = project(t, {
    'q.ts': 'module.exports = 0',
    'q/index.ts': 'module.exports = 1',
    'main.cts': 'console.log(require("./q/"), require("./q/."), require("./q"))',
  });
  assertOutput(await viaRegister(cwd, 'main.cts'), '1 1 0');
  for (const cache of [false, new LoaderFsCache()] as const) {
    const { resolve } = createHooks({ cache });
    for (const [parent, request] of [['main.cts', './q/'], ['main.cts', './q/.'], ['main.cts', './q/sub/..'], ['q/a.cts', '.'], ['q/sub/a.cts', '..']]) {
      const context = { conditions: ['require'], importAttributes: {}, parentURL: pathToFileURL(path.join(cwd, parent)).href };
      assert.equal(resolve(request, context, () => assert.fail(request)).url, pathToFileURL(path.join(cwd, 'q/index.ts')).href);
    }
  }
});

test('R7 #23 import equals keeps the CommonJS module marker with dynamic import', t => {
  const cwd = project(t, { 'entry.cts': 'import path=require("node:path"); exports.p=path; exports.load=()=>import("only"); exports.flag=!!exports.__esModule;' });
  const code = transformFile(path.join(cwd, 'entry.cts'), { target: 'es2022' })!.code;
  assert.match(code, /import\(["']only["']\)/);
  const exports = {};
  vm.runInNewContext(code, { exports, require });
  assert.equal(Reflect.get(exports, 'flag'), true);
  assert.equal(Object.getOwnPropertyDescriptor(exports, '__esModule')?.enumerable, false);
});
