import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { compile } from '../dist/compiler.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { awaitWithoutOperand, awaitsWithoutPlainOperand } = require('../dist/compiler-ts-lower.cjs');

// TypeScript's own answer, which is the reference. An .mts file is a module whatever it holds.
function typescriptAccepts(source, file = 'a.ts') {
  const result = ts.transpileModule(source, {
    fileName: file.replace(/\.mts$/, '.ts'),
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, verbatimModuleSyntax: true, jsx: ts.JsxEmit.ReactJSX,
      ...(file.endsWith('.mts') ? { moduleDetection: ts.ModuleDetectionKind.Force } : {}),
    },
  });
  return !(result.diagnostics ?? []).some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error);
}

// `await` is the operator wherever an expression may start in a module, so each of these lacks an
// operand. They were accepted through several routes: a relaxation of Node's rejections that Node.js
// 26.14 newly reaches, the route for sources that are plain JavaScript, and the one for `import =`.
const operatorWithoutOperand = [
  'var await; f(await, 0); export {};',
  'var await; const a = [await]; export {};',
  'var await: any; [await]; export {};',
  'var await: any; g(1, await); export {};',
  'var await: any; if (await) {} export {};',
  'var await: any; const v = a ? await : 1; export {};',
  'var eval: any; var await: any; f(await, 0); export {};',
  'export const x = await;',
  'class C { static { f(await, 0); } }\nexport {};',
  'class C { static { [await]; } }\nexport {};',
  'import { x as await } from "./m"; const a = [await];',
  'import await from "./m"; f(await, 0);',
  'import fs = require("fs"); var await: any; f(await, 0);',
  'var await: any; f(await, 0); export = 1;',
];

test('a module that uses await as a value without an operand is rejected, as TypeScript rejects it', () => {
  for (const source of operatorWithoutOperand) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    for (const input of [Buffer.from(source + '\n'), source + '\n']) {
      for (const file of ['a.ts', 'a.mts', 'a.tsx']) {
        const result = compile(input, { file });
        assert.equal(result.code, null, file + ': ' + source);
        assert.equal(result.backend, 'typescript', file + ': ' + source);
      }
    }
  }
});

// Where `await` is the operator depends on the function around it: an async function and a static
// block make it the operator, also inside a function that is not async. Each of these lacks an operand.
const operatorInScope = [
  'function f() { async function g() { h(await, 0); } }\nexport {};',
  'function f() { return async () => (await); }\nexport {};',
  'function f() { return async x => [await]; }\nexport {};',
  'function f() { return async x => x + g(await, 0); }\nexport {};',
  'function f() { return async (x = [await]) => x; }\nexport {};',
  'function f() { return async (x) => (a)(await, 0); }\nexport {};',
  'function f() { return async (x): Promise<{ a: 1 }> => g(await, 0); }\nexport {};',
  'function f() { return async <T,>(x: T) => g(await, 0); }\nexport {};',
  'function f() { return { async m() { g(await, 0); } }; }\nexport {};',
  'function f() { class C { async *m(): AsyncGenerator<number> { g(await, 0); } } }\nexport {};',
  'function f() { class C { static { g(await, 0); } } }\nexport {};',
  'function f() { class C { static { (() => { class D { static { [await]; } } }); } } }\nexport {};',
  'function f() { return async () => `${await}`; }\nexport {};',
  'function f(a = async () => (await)) {}\nexport {};',
  'function f() { [await]; } [await];\nexport {};',
  'async function f(x = await) {}\nexport {};',
  'class C { static { { [await]; } } }\nexport {};',
  'class C { static { class D extends f(await, 0) {} } }\nexport {};',
  'class C { static { (async () => (await)); } }\nexport {};',
  'class C { [await]() {} }\nexport {};',
  'const f = () => (1), g = [await];\nexport {};',
  'f(() => (await), await);\nexport {};',
  'const f: () => void = g(await, 0);\nexport {};',
  'var { a = [await] } = {};\nexport {};',
  'var { [await]: x } = {};\nexport {};',
  'const s = `${await}`;\nexport {};',
];

test('await without an operand in an async function or a static block is rejected, whatever is around it', () => {
  for (const source of operatorInScope) {
    assert.equal(typescriptAccepts(source), false, 'TypeScript must reject: ' + source);
    assert.equal(awaitWithoutOperand(source), true, source);
    for (const input of [Buffer.from(source + '\n'), source + '\n']) {
      for (const file of ['a.ts', 'a.mts', 'a.tsx']) {
        const result = compile(input, { file });
        assert.equal(result.code, null, file + ': ' + source);
      }
    }
  }
});

// In a function that is not async `await` is a name, also inside a static block or an async function,
// and so is a binding in a pattern. TypeScript accepts these, and they are not handed to it.
const nameInFunction = [
  'class C { static { (() => ({ await })); } }\nexport {};',
  'var await = 0;\nclass C { static { (function (x = await) { return await; })(); } }\nexport {};',
  'class C { static { var { await } = {}; } }\nexport {};',
  'class C { static { function f() { g(await, 0); } } }\nexport {};',
  'class C { static { const f = (x = [await]) => x; } }\nexport {};',
  'function f() { g(await, 0); }\nexport {};',
  'function f(x = [await]) { return a ? await : 1; }\nexport {};',
  'function f() { class C { static { (() => ({ await })); } } }\nexport {};',
  'function f() { return async () => { return () => (await); }; }\nexport {};',
  'function f() { const o = { async: 1, b: [await] }; }\nexport {};',
  'function f() { return `${await}`; }\nexport {};',
  'function f() { const g = [async x => x + 1]; return (await); }\nexport {};',
  'async function f() { function g() { h(await, 0); } }\nexport {};',
  'async function f() { return () => { g(await, 0); }; }\nexport {};',
  'const f = (x = await) => { g(await, 0); };\nexport {};',
  'const f = () => (await);\nexport {};',
  'const f = x => [await];\nexport {};',
  'export default function (a = [await]) { }',
  'var [a, { b: [await] }] = [];\nexport {};',
  'for (const { await } of x) {}\nexport {};',
];

test('await in a function that is not async is a name, and is not handed to TypeScript', () => {
  for (const source of nameInFunction) {
    assert.equal(typescriptAccepts(source), true, 'TypeScript must accept: ' + source);
    assert.equal(awaitWithoutOperand(source), false, source);
    for (const file of ['a.ts', 'a.mts']) {
      const result = compile(source + '\n', { file });
      assert.notEqual(result.code, null, file + ': ' + source);
    }
  }
});

// Whatever this compiler does with await in a module, the answer is TypeScript's.
test('a module with await in other places is accepted or rejected as TypeScript does', () => {
  for (const source of [
    'var await: any; typeof await; export {};',
    'var await: any; const o = { ...await }; export {};',
    'var await: any; export { await };',
    'const o = { await: 1 }; export { o };',
    'function f() { await; } export {};',
    'function g(await: any) { return await } export { g };',
    'export const value = (await: number) => await;',
    'export async function f() { return await g(); }',
    'export const v = await fetch("x");',
    'await: for (;;) break await; export {};',
    'export const o = { a: x.await, b: y?.await };',
    'class C { m() { g(await, 0); } }\nexport {};',
    'class C { x = [await]; }\nexport {};',
    'async function f() { class C { x = [await]; } }\nexport {};',
    'const f = () => g(await, 0);\nexport {};',
    'function f<T>(a: T) { g(await, 0); }\nexport {};',
    'function f() { return c ? async (x) : y => (await); }\nexport {};',
    'namespace N { g(await, 0); }\nexport {};',
    'const o = { await };\nexport {};',
    'class C { static { ({ await }); } }\nexport {};',
    'var a = 1, { await } = {};\nexport {};',
  ]) {
    const result = compile(source + '\n', { file: 'a.ts' });
    assert.equal(result.code !== null, typescriptAccepts(source), source);
  }
});

test('await as the name of an import or export specifier is compiled as TypeScript compiles it', () => {
  for (const source of [
    'import * as await from "./m";\nexport { await as x };',
    'import await, { y } from "./m";\nexport { await as z, y };',
    'import { a as await } from "./m";\nexport { await };',
  ]) {
    assert.equal(typescriptAccepts(source), true, 'TypeScript must accept: ' + source);
    const result = compile(Buffer.from(source + '\n'), { file: 'a.ts' });
    assert.notEqual(result.code, null, source);
    assert.match(result.code, /\bawait\b/, source);
    assert.equal(awaitWithoutOperand(source), false, source);
  }
});

test('a script may name a binding await', () => {
  for (const source of ['var await; f(await, 0);', 'var await = 1; const a = [await];']) {
    const result = compile(Buffer.from(source + '\n'), { file: 'a.ts' });
    assert.notEqual(result.code, null, source);
    assert.equal(awaitWithoutOperand(source), false, source);
  }
});

// What TypeScript reads as a module does not show in every source: an .mts file, a file with a
// JSX tag compiled for the automatic runtime, `import.meta`, a decorated export.
function gateOptions(file, source) {
  const jsx = /\.tsx$/.test(file);
  return { jsx, module: /\.mts$/.test(file) || (jsx && source.includes('<')) };
}

// The same bytes however they are handed over, also in memory that is shared.
function inputForms(source) {
  const bytes = Buffer.from(source);
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  return [source, bytes, new Uint8Array(bytes), shared];
}

// Each of these was accepted while TypeScript rejects it. They differ in what ends the operand
// (`:`, a keyword on the next line, white space outside ASCII), in what makes the file a module,
// in a keyword that is a member name, and in what this compiler's lexer takes for a string.
const rejectedByTypeScript = [
  ['switch(x){case await: break;} export {};'],
  ['switch (x) { case 1, await: break; } export {};'],
  ['x ? y + await : 1; export {};'],
  ['obj.const[await]; export {};'],
  ['obj.let[await]; export {};'],
  ['obj.var\nawait; export {};'],
  ['class C { static #function(){}; static { this.#function(await); } } export {};'],
  ['class C { static #let = []; static { this.#let[await]; } } export {};'],
  ['import.meta; [await];'],
  ['function f() { return import\n.meta; } [await];'],
  ['export @d class Q {} [await];'],
  ['[await];', 'a.mts'],
  ['const el = <div/>; [await];', 'a.tsx'],
  ['await\nexport const n = 1;'],
  ['async function f() { await\nlet [z] = y; }\nexport {};'],
  ['async function f() { await\ntype T = 1; }\nexport {};'],
  ['async function f() { x = await\n  a += 1; }\nexport {};'],
  ['class C { static { await\nx => 1; } }\nexport {};'],
  ['await ; export {};'],
  ['await　; export {};'],
  ['[　await]; export {};'],
  ['var await: any; await(...a); export {};'],
  ['var await: any; await(a,); export {};'],
  ['var await: any; await(); export {};'],
  ['class C { static { (await, b) => 1; } }\nexport {};'],
  ['function g() {}\n/a\'b/.test(s); f(await, 0); /c\'d/.test(t); export {};'],
  ['x! / 2; f(await, 0); y! / 3; export {};'],
  ['export const a = <p>don\'t</p>; f(await, 0); const b = <p>won\'t</p>;', 'a.tsx'],
  ['export const a = <p>export {await}</p>;', 'a.tsx'],
  // A script: `await` is the operator in a static block and in an async function, and TypeScript
  // rejects some of what follows the name elsewhere.
  ['class C { static { [await]; } }'],
  ['const f = async () => { g(await, 0); };'],
  ['function f() { await instanceof O; }'],
  ['var await: any;\nawait ~c;'],
  ['await\n/re/.test(s);\nimport("m");'],
  ['function f() { await ** 2; }'],
  // Read as a name, `await` has no operand behind it: in a method, in a field, in a script.
  ['class C { m() { await !c; } }\nexport {};'],
  ['async function f() { class D { x = await ~c; } }\nexport {};'],
  ['function f(a = await {}) {}\nexport {};'],
  ['await !c;\nimport("m");'],
  ['var await: any;\nawait / 2 / 1;\nexport = 1;'],
  // Next to JSX a quote in its text can hide code from this compiler's lexer.
  ['export const a = <p>don\'t</p>; const s = "a\'b // c" + f(await, 0);', 'a.tsx'],
  ['export const a = [<a>http://x</a>, f(await, 0)];', 'a.tsx'],
  ['export const a = <p>x // {f(await, 0)}</p>;', 'a.tsx'],
];

test('an await that TypeScript rejects is rejected, however the source is handed over', () => {
  for (const [source, file = 'a.ts'] of rejectedByTypeScript) {
    assert.equal(typescriptAccepts(source, file), false, 'TypeScript must reject: ' + source);
    assert.equal(awaitWithoutOperand(source, gateOptions(file, source)), true, source);
    for (const input of inputForms(source)) {
      const result = compile(input, { file });
      assert.equal(result.code, null, file + ': ' + source);
    }
  }
  const [first, ...others] = inputForms('export const x = await;').map(input => compile(input, { file: 'a.ts' }));
  assert.equal(first.diagnostics[0].code, 1109);
  for (const other of others) assert.deepEqual(other, first);
});

test('the compiler says what TypeScript reads as a module whatever it holds', () => {
  const lower = require('../dist/compiler-ts-lower.cjs');
  const original = lower.awaitGate;
  const asked = [];
  lower.awaitGate = (source, options) => {
    asked.push(options);
    return original(source, options);
  };
  try {
    for (const [source, options, expected] of [
      ['f(await, 0);', { file: 'a.mts' }, { jsx: false, module: true }],
      ['f(await, 0);', { file: 'a.ts' }, { jsx: false, module: false }],
      ['const el = <div/>; f(await, 0);', { file: 'a.tsx' }, { jsx: true, module: true }],
      ['if (0 < 1) f(await, 0);', { file: 'a.tsx' }, { jsx: true, module: false }],
      ['const el = <div/>; f(await, 0);', { file: 'a.tsx', jsx: 'classic' }, { jsx: true, module: false }],
      ['f(await, 0);', { file: 'a.tsx' }, { jsx: true, module: false }],
    ]) {
      asked.length = 0;
      compile(source, options);
      assert.deepEqual(asked[0], expected, JSON.stringify([source, options]));
    }
  } finally {
    lower.awaitGate = original;
  }
});

// TypeScript accepts these, and nothing in them needs it: `await` is a name of a member, a key or
// a binding, has its operand, or stands in a comment or a string.
const leftToThisCompiler = [
  'class C { await() {} }\nexport {};',
  'class C { async await(): Promise<void> {} static await = 1; await; }\nexport {};',
  'interface I { await(): void; await: number }\nexport {};',
  'enum E { await }\nexport {};',
  'const o = { await: 1, b: { a: 2 } }; export { o };',
  'const o = { await() {} };\nexport {};',
  'class C { #await = 1; m() { return this.#await; } }\nexport {};',
  'export const o = { a: x.await, b: y?.await };',
  'export async function f(p: any) { return [await p, await (p), await (await p).q, await new P(), await `t`]; }',
  'export async function f(p: any) { const v = await\n  p.then(String);\n  return await\n    new P(v) }',
  'var f = async (await): Promise<void> => {};',
  '// then await; then go on\nexport const s = "await;";',
  '// awaitを使う。await、async\nexport const x: number = 1;',
  '/* await */ export const r = /await;/;',
];

test('an await that is a name, has its operand or is no code is not handed to TypeScript', () => {
  for (const source of leftToThisCompiler) {
    assert.equal(typescriptAccepts(source), true, 'TypeScript must accept: ' + source);
    assert.equal(awaitWithoutOperand(source), false, source);
    assert.notEqual(compile(source + '\n', { file: 'a.ts' }).code, null, source);
  }
});

test('awaits with their operands are found without tokens, whatever their number', () => {
  for (const count of [2000, 8000]) {
    const source = 'export async function f(p) {return [' + Array(count).fill('await p').join(',') + '];}';
    // No `await` is left for the tokens to decide, so the time is that of one pass over the text.
    assert.deepEqual(awaitsWithoutPlainOperand(source), []);
    assert.equal(awaitWithoutOperand(source), false);
    assert.equal(compile(source, { file: 'a.ts', module: 'cjs' }).backend, 'pulse');
  }
  assert.deepEqual(awaitsWithoutPlainOperand('f(await, 0); await p; x.await; await\n(p);'), [2, 31]);
});

// A process that cannot load TypeScript, so only the native routes can answer.
function compileWithoutTypeScript(cases) {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'typescript') throw Object.assign(new Error('typescript is not installed'), { code: 'MODULE_NOT_FOUND' });
      return next(specifier, context);
    } });
    const { compile } = await import(${JSON.stringify(new URL('../dist/compiler.mjs', import.meta.url).href)});
    console.log(JSON.stringify(${JSON.stringify(cases)}.map(([source, options]) => {
      const result = compile(source, options);
      return { backend: result.backend, compiled: result.code !== null, code: result.diagnostics[0]?.code };
    })));
  `], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('JSX with await in an attribute or in its text needs no TypeScript', () => {
  const sources = [
    'export const el = <div title="await">hello</div>;',
    'export const el = <p title="await">don\'t</p>;',
    'export const C = () => (\n  <code>await</code>\n);',
    '// await fetch(url)\nexport async function C(p) { const v = await p; return <p>await the result of {v}</p>; }',
  ];
  const cases = sources.flatMap(source => ['cjs', 'preserve'].map(module => [source, { file: 'a.tsx', module }]));
  for (const [index, result] of compileWithoutTypeScript(cases).entries()) {
    assert.equal(result.compiled, true, JSON.stringify(cases[index]) + ' ' + result.code);
    assert.notEqual(result.backend, 'typescript', JSON.stringify(cases[index]));
  }
  // Code as it is written: every await has its operand, in an async function, method or arrow
  // function, and what looks like an await without one stands in a string or a comment.
  const forms = [
    'await !x;', 'await ~x;', 'await -x;', 'await {then(r){r(1)}};', 'await /re/.exec(s);', 'await <T>x;', 'if (c) { await !x; } else { for (const i of l) await ~i; }',
    'await f() // trailing await,', 'const s = "we await, then";', 'const s = "it\'s await, then"; // don\'t await;', '/* then await; */ await f();', '// awaitを使う。await、async\nawait f();', 'await\n  f();', 'const v = await\n  a.b() + 1;',
    'await // c\n f();', 'await /* c */ f();', 'await (cond ? a() : b());', 'await (await fetch(u)).json();', 'await new Foo();', 'await `a${b}`;', 'for await (const x of y) {}',
  ];
  const withJsx = [
    'const r = await fetch(u); return <div>{r.status}</div>;', 'const d = await load(); return <p>don\'t {d.x} won\'t</p>;', 'await f(); // await,\nreturn <i/>;',
    'const s = "await,"; await f(); return <i>{s}</i>;', 'await !x; return <p>{/* await; */}</p>;',
  ];
  const wraps = [s => 'export async function f(o: any) {\n  ' + s + '\n}', s => 'export class C extends B { async m() {\n ' + s + '\n} }', s => 'export const h = async (o: any) => {\n ' + s + '\n};'];
  const written = [];
  for (const wrap of wraps) {
    for (const form of forms) {
      written.push([wrap(form), { file: 'a.ts', module: 'cjs' }]);
      if (!form.includes('<T>')) written.push([wrap(form), { file: 'a.tsx', module: 'cjs' }]);
    }
    for (const form of withJsx) written.push([wrap(form), { file: 'a.tsx', module: 'cjs' }]);
  }
  for (const [index, result] of compileWithoutTypeScript(written).entries()) {
    assert.equal(result.compiled, true, JSON.stringify(written[index]) + ' ' + result.code);
  }
});

// The check hands more to TypeScript than TypeScript rejects. Without TypeScript the other routes
// compile such a source as they did before the check existed, so the check costs no valid program.
test('a source that the check hands to TypeScript is compiled by the other routes where TypeScript is not installed', () => {
  const cases = [
    ['export async function f() { return await <i/>; }', { file: 'a.tsx', module: 'cjs' }],
    ['export async function f(p) { return await\n p?.(); }', { file: 'a.ts', module: 'cjs' }],
    ['export async function f(of) { return await of; }', { file: 'a.ts', module: 'cjs' }],
    ['var await = 1; void import("m"); [await];', { file: 'a.ts' }],
    ['export const C = () => <p title="don\'t await!">foo</p>;', { file: 'a.tsx', module: 'cjs' }],
    ['export async function C() { return <code>await</code>; }', { file: 'a.tsx', module: 'cjs' }],
  ];
  for (const [source, options] of cases) {
    assert.equal(typescriptAccepts(source, options.file), true, 'TypeScript must accept: ' + source);
    assert.notEqual(compile(source, options).code, null, source);
  }
  for (const [index, result] of compileWithoutTypeScript(cases).entries()) {
    assert.equal(result.compiled, true, JSON.stringify(cases[index]) + ' ' + result.code);
    assert.notEqual(result.backend, 'typescript', JSON.stringify(cases[index]));
  }
});

// The memory changes after the check has read it. What is compiled is what the check read.
test('a Buffer over shared memory is read once, like any other view of it', () => {
  const source = 'export const x = await p;\n';
  const lower = require('../dist/compiler-ts-lower.cjs');
  const check = lower.awaitGate;
  for (const view of [bytes => Buffer.from(bytes), bytes => new Uint8Array(bytes)]) {
    const memory = new SharedArrayBuffer(Buffer.byteLength(source));
    Buffer.from(memory).write(source);
    let checked = 0;
    lower.awaitGate = (...rest) => {
      checked++;
      Buffer.from(memory).write(' ', source.indexOf('p;'));
      return check(...rest);
    };
    try {
      const result = compile(view(memory), { file: 'a.ts' });
      assert.equal(checked, 1);
      assert.match(result.code, /await p;/);
    } finally {
      lower.awaitGate = check;
    }
  }
});

test('the six previously missed TypeScript syntax errors around await are rejected with matching diagnostics', () => {
  const missed = [
    ['await[];', 1011],
    ['await\n[];', 1011],
    ['async function f(x, a) { await [x] = a; }', 1005],
    ['async function f(x, a) { await [x] =(a); }', 1005],
    ['async function f(x, a) { await [x] =-a; }', 1005],
    ['async function f(x, a) { await [x] =!a; }', 1005],
    ['async function f(x, a) { await [x] +=-a; }', 1005],
    ['(let[await]); export {};', 1109],
    ['function f(x) { return await instanceof\u00a0x; }', 1109],
    ['class C { #import; static { this.#import\nawait; } }', 1109],
    ['[await]; export\u00a0{};', 1109],
    ['import.meta; aw\\u0061it(arg);', 1260],
    ['import.meta; aw\\u0061it\u00a0(arg);', 1260],
  ];
  for (const [source, expectedCode] of missed) {
    const tsRes = ts.transpileModule(source, {
      fileName: 'a.ts',
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, verbatimModuleSyntax: true },
    });
    const tsFirst = tsRes.diagnostics.find(d => d.category === ts.DiagnosticCategory.Error);
    assert.ok(tsFirst, 'TypeScript must reject: ' + source);
    assert.equal(tsFirst.code, expectedCode, source);
    for (const input of inputForms(source)) {
      const result = compile(input, { file: 'a.ts' });
      assert.equal(result.code, null, source);
      assert.equal(result.diagnostics[0].code, tsFirst.code, source);
      assert.equal(result.diagnostics[0].start, tsFirst.start, source);
    }
  }
  // Valid counterparts must still be accepted.
  for (const valid of [
    'async function f() { await []; }',
    'var await = []; await[0] = 1;',
    'const s = "aw\\u0061it";',
    'for (let [await] of x) {} export {};',
    'function f(x) { return await instanceofx; }',
  ]) {
    assert.equal(typescriptAccepts(valid), true, 'TypeScript must accept: ' + valid);
    assert.notEqual(compile(valid, { file: 'a.ts' }).code, null, valid);
  }
});

test('scripts with dynamic import, object keys, or TSX comparisons are not misclassified as modules', () => {
  for (const [source, options] of [
    ['var await = 1; void import("m"); [await];', { jsx: false, module: false }],
    ['var await = 1; const o = { import: 0, export: 1 }; [await];', { jsx: false, module: false }],
    ['var await = 1; class C { #import = 1; m() { return this.#import; } } [await];', { jsx: false, module: false }],
    ['var await = 1; if (0 < 1) [await];', { jsx: true, module: false }],
    ['/* /> */ [await];', { jsx: true, module: false }],
    ['const x = 1 < 2; const s = "</"; [await];', { jsx: true, module: false }],
  ]) {
    assert.equal(typescriptAccepts(source, options.jsx ? 'a.tsx' : 'a.ts'), true, source);
    assert.equal(awaitWithoutOperand(source, options), false, source);
  }
  assert.equal(awaitWithoutOperand('const e = <div / >; [await];', { jsx: true, module: true }), true);
  assert.equal(require('../dist/compiler-ts-lower.cjs').hasJsxElement('/* /> */ [await];'), false);
  assert.equal(require('../dist/compiler-ts-lower.cjs').hasJsxElement('const x = 1 < 2; const s = "</"; [await];'), false);
  assert.equal(require('../dist/compiler-ts-lower.cjs').hasJsxElement('const e = <div / >; [await];'), true);
});

test('without TypeScript, definitely invalid await forms are rejected while valid ambiguous forms still compile', () => {
  const definiteInvalid = [
    ['export const x = await;', { file: 'a.ts' }],
    ['var await; [await]; export {};', { file: 'a.ts' }],
    ['var await: any; f(await, 0); export {};', { file: 'a.ts' }],
    ['async function f() { return (await); }', { file: 'a.ts' }],
    ['class C { static { [await]; } }', { file: 'a.ts' }],
    ['function f() { await ** 2; }', { file: 'a.ts' }],
    ['function f() { await instanceof O; }', { file: 'a.ts' }],
    ['function f() { return await instanceof\u00a0x; }', { file: 'a.ts' }],
    ['var await: any; const f = () => f()\nconst v = [await]; export {};', { file: 'a.ts' }],
    ['var await: any; const f = () => f()\nconst v = [await]; export {};', { file: 'a.ts', mode: 'strip' }],
    ['var await: any; const f = () => x < y, g = [await]; export {};', { file: 'a.ts', mode: 'strip' }],
  ];
  const validWithoutTs = [
    ['export async function f() { return await <i/>; }', { file: 'a.tsx', module: 'cjs' }],
    ['export async function f(p) { return await\n p?.(); }', { file: 'a.ts', module: 'cjs' }],
    ['export async function f(of) { return await of; }', { file: 'a.ts', module: 'cjs' }],
    ['async function f(as) { return await as; }', { file: 'a.ts' }],
    ['async function f(as) { return await as; }', { file: 'a.ts', mode: 'strip' }],
    ['async function f(satisfies) { return await satisfies; }', { file: 'a.ts' }],
    ['async function f(satisfies) { return await satisfies; }', { file: 'a.ts', mode: 'strip' }],
    ['type await = number; export type X = Record<await, string>;', { file: 'a.ts' }],
    ['type await = number; export type X = Record<await, string>;', { file: 'a.ts', mode: 'strip' }],
    ['type await = number; export type X = {} & await;', { file: 'a.ts' }],
    ['type await = number; export type X = {} & await;', { file: 'a.ts', mode: 'strip' }],
    ['type await = number; export const x = 1 as await;', { file: 'a.ts', mode: 'strip' }],
    ['async function f(){ return () => (1) + await; }', { file: 'a.ts' }],
    ['async function f(){ return () => (1) + await; }', { file: 'a.ts', mode: 'strip' }],
    ['async function f(){ return () => (1)\n + await; }', { file: 'a.ts' }],
    ['async function f(){ return () => (1)\n + await; }', { file: 'a.ts', mode: 'strip' }],
    ['async function f(){ return () => foo<A,B>(await); }', { file: 'a.ts' }],
    ['async function f(){ return () => foo<A,B>(await); }', { file: 'a.ts', mode: 'strip' }],
    ['async\nfunction f(){ return await; }', { file: 'a.ts' }],
    ['async\nfunction f(){ return await; }', { file: 'a.ts', mode: 'strip' }],
    ['async function f(){ const o = { if(){ return await; } }; }', { file: 'a.ts' }],
    ['async function f(){ const o = { if(){ return await; } }; }', { file: 'a.ts', mode: 'strip' }],
    ['async function f(){ const o = true ? {} : { if(){ return await; } }; }', { file: 'a.ts' }],
    ['async function f(){ const o = true ? {} : { if(){ return await; } }; }', { file: 'a.ts', mode: 'strip' }],
    ['export const f = (await, b) => 1;', { file: 'a.ts' }],
    ['await: for (;;) break await;', { file: 'a.ts' }],
    ['var await = 1; void import("m"); [await];', { file: 'a.ts' }],
    ['export const C = () => <p title="don\'t await!">foo</p>;', { file: 'a.tsx', module: 'cjs' }],
  ];
  const { awaitGate } = require('../dist/compiler-ts-lower.cjs');
  assert.notEqual(awaitGate('export const f = (await: number) => await;', { jsx: false, module: false }), 'definite');
  assert.notEqual(awaitGate('export const o = { await };', { jsx: false, module: false }), 'definite');
  assert.notEqual(awaitGate('type await = number; export const x = 1 as await;', { jsx: false, module: false }), 'definite');
  const all = [...definiteInvalid, ...validWithoutTs];
  const results = compileWithoutTypeScript(all);
  for (let i = 0; i < definiteInvalid.length; i++) {
    assert.equal(results[i].compiled, false, 'Must reject without TS: ' + definiteInvalid[i][0]);
  }
  for (let i = definiteInvalid.length; i < all.length; i++) {
    assert.equal(results[i].compiled, true, 'Must accept without TS: ' + all[i][0] + ' ' + results[i].code);
  }
});

test('experimentalDecorators route applies the await gate without breaking legacy decorator CJS output', () => {
  for (const [source, options] of [
    ['export const x = await;', { file: 'a.ts', experimentalDecorators: true }],
    ['@d class C { static { [await]; } } export {};', { file: 'a.ts', experimentalDecorators: true }],
    ['export const x = await;', { file: 'a.cts', experimentalDecorators: true }],
  ]) {
    assert.equal(compile(source, options).code, null, source);
  }
  const cjsDec = compile('@d export class C { m() { return await; } }', {
    file: 'a.cts', module: 'cjs', experimentalDecorators: true,
  });
  assert.notEqual(cjsDec.code, null, JSON.stringify(cjsDec.diagnostics));
});

test('strip mode rejects invalid await without breaking position-preserving erasure on valid inputs', () => {
  for (const source of [
    '[await]; export {};',
    'var await: any; f(await, 0); export {};',
    'class C { static { [await]; } }',
    'await[];',
  ]) {
    const res = compile(source, { file: 'a.ts', mode: 'strip' });
    assert.equal(res.code, null, source);
    assert.equal(res.backend, 'node-strip', source);
  }
  const validStrip = compile('export async function f(p: Promise<number>) { return await p; }', { file: 'a.ts', mode: 'strip' });
  assert.equal(validStrip.backend, 'node-strip');
  assert.equal(validStrip.code.length, 'export async function f(p: Promise<number>) { return await p; }'.length);

  const scriptStrip = compile('var await: any = 1; [await];', { file: 'a.ts', mode: 'strip' });
  assert.equal(scriptStrip.backend, 'node-strip');
  assert.notEqual(scriptStrip.code, null);

  // Strip syntax check must not trigger runtime export verification (e.g. when no native addon is loaded).
  const typeRefStrip = compile('type await = number; const x: await = 1; export { x };', { file: 'a.ts', mode: 'strip' });
  assert.equal(typeRefStrip.backend, 'node-strip');
  assert.notEqual(typeRefStrip.code, null);
  assert.deepEqual(typeRefStrip.diagnostics, []);

  const noTsStrip = compileWithoutTypeScript([
    ['[await]; export {};', { file: 'a.ts', mode: 'strip' }],
    ['export async function f(p: Promise<number>) { return await p; }', { file: 'a.ts', mode: 'strip' }],
  ]);
  assert.equal(noTsStrip[0].compiled, false);
  assert.equal(noTsStrip[1].compiled, true);
});

test('deeply nested blocks scale linearly in awaitWithoutOperand', () => {
  const build = (depth, count, isAsync) => {
    const body = Array(count).fill('use(await);').join('\n');
    return (isAsync ? 'async ' : '') + 'function f() {\n' + '{'.repeat(depth) + '\n' + body + '\n' + '}'.repeat(depth) + '\n}\nexport {};';
  };
  const syncSmall = build(200, 2000, false);
  const syncLarge = build(800, 8000, false);
  // Warm up once, then compare 4x depth & 4x count (quadratic would grow ~16x).
  assert.equal(awaitWithoutOperand(syncSmall), false);
  const tSmall0 = performance.now();
  assert.equal(awaitWithoutOperand(syncSmall), false);
  const tSmall = performance.now() - tSmall0;

  const tLarge0 = performance.now();
  assert.equal(awaitWithoutOperand(syncLarge), false);
  const tLarge = performance.now() - tLarge0;
  assert.ok(tLarge < Math.max(tSmall * 10, 500), `Expected linear scaling, got ${tSmall.toFixed(1)}ms -> ${tLarge.toFixed(1)}ms`);

  const asyncDeep = build(800, 100, true);
  assert.equal(awaitWithoutOperand(asyncDeep), true);

  // Many `<` comparisons in a `.tsx` file without JSX elements must also stay linear.
  const lt4k = 'export async function f(x: any) { return await x; }\n' + '1 < 2;\n'.repeat(4000);
  const lt16k = 'export async function f(x: any) { return await x; }\n' + '1 < 2;\n'.repeat(16000);
  assert.notEqual(compile(lt4k, { file: 'a.tsx' }).code, null);
  const t4k0 = performance.now();
  assert.notEqual(compile(lt4k, { file: 'a.tsx' }).code, null);
  const t4k = performance.now() - t4k0;
  const t16k0 = performance.now();
  const ltRes = compile(lt16k, { file: 'a.tsx' });
  const t16k = performance.now() - t16k0;
  assert.notEqual(ltRes.code, null);
  assert.ok(t16k < Math.max(t4k * 10, 1000), `Expected linear TSX comparison compile, got ${t4k.toFixed(1)}ms -> ${t16k.toFixed(1)}ms`);
});

test('PICT matrix for await gate across contexts, forms, modes, and TypeScript availability', () => {
  const rows = readFileSync(new URL('../verification/pict/compiler-await-gate.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  const wrapContext = (context, body) => {
    switch (context) {
      case 'ModuleTop': return body + '\nexport {};';
      case 'AsyncFn': return `async function f(x: any, a: any) { ${body} }`;
      case 'StaticBlock': return `class C { #import: any; static { ${body} } }`;
      case 'SyncFn': return `function f(x: any, a: any) { ${body} }`;
      case 'ScriptTop': return body;
      default: throw new Error('Unknown context: ' + context);
    }
  };
  const makeSource = (context, form) => {
    switch (form) {
      case 'BareSemi': return wrapContext(context, 'var await: any; [await];');
      case 'EmptySubscript': return wrapContext(context, 'await[];');
      case 'ArrayAssign': return wrapContext(context, 'await [x] = a;');
      case 'ParenLetSubscript': return wrapContext(context, '(let[await]);');
      case 'InstanceofNbsp': return wrapContext(context, 'await instanceof\u00a0x;');
      case 'PrivateImportLineBreak': return context === 'StaticBlock'
        ? 'class C { #import: any; static { this.#import\nawait; } }'
        : wrapContext(context, 'class Inner { #import: any; static { this.#import\nawait; } }');
      case 'EscapedAwait': return wrapContext(context, 'aw\\u0061it(a);');
      case 'DynamicImportScript': return wrapContext(context, 'var await: any = 1; void import("m"); [await];');
      case 'ValidOperand': return wrapContext(context, 'async function g(p: any) { return await p; }');
      case 'ValidName': return wrapContext(context, 'function g() { var await: any = 1; return [await]; }');
      default: throw new Error('Unknown form: ' + form);
    }
  };
  const missingBatch = [];
  for (const row of rows) {
    const [context, form, mode, fileKind, tsAvail] = row.split('\t');
    const file = fileKind === 'Mts' ? 'a.mts' : fileKind === 'Tsx' ? 'a.tsx' : 'a.ts';
    const options = mode === 'Strip'
      ? { file, mode: 'strip' }
      : mode === 'TransformDecorators'
        ? { file, experimentalDecorators: true }
        : { file };
    const source = makeSource(context, form);
    const tsOk = typescriptAccepts(source, file);
    if (tsAvail === 'Installed') {
      const res = compile(source, options);
      assert.equal(res.code !== null, tsOk, `Installed mismatch for ${row}: ${source}`);
    } else {
      missingBatch.push({ row, source, options, tsOk });
    }
  }
  const missingRes = compileWithoutTypeScript(missingBatch.map(b => [b.source, b.options]));
  const { awaitGate } = require('../dist/compiler-ts-lower.cjs');
  for (let i = 0; i < missingBatch.length; i++) {
    const { row, source, options, tsOk } = missingBatch[i];
    const [context, form, , fileKind] = row.split('\t');
    const jsx = /\.tsx$/i.test(options.file);
    const mod = /\.mts$/i.test(options.file) || (jsx && require('../dist/compiler-ts-lower.cjs').hasJsxElement(source));
    const verdict = awaitGate(source, { jsx, module: mod });
    if (tsOk) {
      assert.notEqual(verdict, 'definite', `Valid code must never be definite for ${row}: ${source}`);
      if (fileKind === 'Ts' && (form === 'ValidOperand' || form === 'ValidName' || form === 'DynamicImportScript')) {
        assert.equal(missingRes[i].compiled, true, `Valid code must compile without TS for ${row}: ${source} (${missingRes[i].code})`);
      }
    } else if (verdict === 'definite' || (form === 'BareSemi' && (context === 'ModuleTop' || context === 'AsyncFn' || context === 'StaticBlock'))) {
      assert.equal(missingRes[i].compiled, false, `Definite invalid code must reject without TS for ${row}: ${source}`);
    }
  }
});
