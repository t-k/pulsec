import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import ts from 'typescript';
import elision from '../dist/compiler-import-elision.cjs';
import { compile as compileModule, compileBatch, createProject, disposeCompilePool } from '../dist/compiler.mjs';

// `verbatimModuleSyntax: false` drops the imports that only types read, as TypeScript does with that option.
// The option is not in the public types yet, so the calls below go through a wider signature.

type Options = Parameters<typeof compileModule>[1] & { verbatimModuleSyntax?: unknown };
const compile = (source: string | Uint8Array, options: Options = {}) => compileModule(source, options as Parameters<typeof compileModule>[1]);
const elided = (source: string, options: Options = {}) => compile(source, { verbatimModuleSyntax: false, ...options });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsec-import-elision-'));
after(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  await disposeCompilePool();
});

const report = 'import { v, Foo as F2 } from "./t.js";\nconst b: F2 = { x: 1 };\nconsole.log(b.x + v);\n';

function reference(source: string, file: string, options: { module?: string; target?: string; jsx?: string } = {}): string {
  const module = options.module === 'cjs' || file.endsWith('.cts') ? ts.ModuleKind.CommonJS : options.module === 'esm' ? ts.ModuleKind.ESNext : ts.ModuleKind.Preserve;
  return ts.transpileModule(source, {
    fileName: file.replace(/\.[cm]ts$/, '.ts'),
    compilerOptions: {
      module, target: options.target === 'es2018' ? ts.ScriptTarget.ES2018 : ts.ScriptTarget.ESNext,
      jsx: options.jsx === 'classic' ? ts.JsxEmit.React : options.jsx === 'preserve' ? ts.JsxEmit.Preserve : ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
      ...(file.endsWith('.mts') ? { moduleDetection: ts.ModuleDetectionKind.Force } : {}),
    },
  }).outputText;
}

// The imports, requires and exports of a file, without the layout around them.
function links(code: string, preserved = false): string[] {
  const file = ts.createSourceFile('output.jsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const printer = ts.createPrinter({ removeComments: true });
  const found: string[] = [];
  const print = (node: ts.Node) => found.push(printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\s+/g, ' ').replace(/, }/g, ' }'));
  for (const statement of file.statements) {
    // The names of the JSX helpers, and a mark that `module: 'preserve'` keeps where it is written, differ by design.
    if (/["'][^"']*jsx-runtime["']/.test(statement.getText())) continue;
    if (preserved && /^export \{\s*\};?$/.test(statement.getText())) continue;
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) print(statement);
    else if (/\brequire\(/.test(statement.getText())) print(statement);
    else if (/__esModule/.test(statement.getText())) found.push('__esModule');
  }
  return found;
}

const forms: Record<string, [string, string]> = {
  // the import, and the local name that the use reads
  named: ['import { A } from "./t.js";', 'A'],
  alias: ['import { B as A } from "./t.js";', 'A'],
  stringName: ['import { "b-c" as A } from "./t.js";', 'A'],
  default: ['import A from "./t.js";', 'A'],
  namespace: ['import * as A from "./t.js";', 'A'],
  defaultAndNamed: ['import D, { A } from "./t.js";\nconsole.log(D);', 'A'],
  defaultAndNamespace: ['import D, * as A from "./t.js";\nconsole.log(D);', 'A'],
  two: ['import {\n  v, // a value\n  A,\n} from "./t.js";\nconsole.log(v);', 'A'],
  typeSpecifier: ['import { type T, A } from "./t.js";', 'A'],
  empty: ['import {} from "./t.js";\nimport { A } from "./u.js";', 'A'],
  sideEffect: ['import "./t.js";\nimport { A } from "./u.js";', 'A'],
  attribute: ['import A from "./t.json" with { type: "json" };', 'A'],
};
const uses: Record<string, string> = {
  never: '',
  type: 'const x: A | null = null; function f(p: A): A { return p as A }',
  typeQuery: 'const x: typeof A | null = null;',
  value: 'console.log(A);',
  both: 'const x: A = A;',
  shadowed: 'function f(A: number) { return A + 1 }',
  partlyShadowed: 'function f(A: number) { return A + 1 }\nf(A as any);',
  exported: 'export { A };',
  typeExported: 'export type { A }; export type X = A;',
  shorthand: 'console.log({ A });',
  key: 'console.log({ A: 1 }.A, o.A); class C { A = 1 }',
  template: 'console.log(`A ${A}`, "A");',
  jsx: 'console.log(<A.B x="A">it\'s A</A.B>);',
};

test('the rows that have to be covered are in the PICT table', () => {
  const read = (name: string) => fs.readFileSync(new URL(`compiler-import-elision${name}.tsv`, import.meta.url), 'utf8').trimEnd().split(/\r?\n/);
  const rows = new Set(read(''));
  for (const row of read('.seed')) assert.ok(rows.has(row), row);
});

test('the same imports are left as TypeScript leaves', () => {
  const rows = fs.readFileSync(new URL('compiler-import-elision.tsv', import.meta.url), 'utf8').trimEnd().split(/\r?\n/).slice(1);
  for (const row of rows) {
    const [form, use, extension, module, map, target] = row.split('\t');
    const source = `${forms[form][0]}\ndeclare const o: any;\n${uses[use]}\n`;
    const file = `input.${extension}`;
    const result = elided(source, { file, module: module as 'esm', sourceMap: map === 'true', target: target as 'esnext' });
    assert.deepEqual(result.diagnostics, [], row);
    const preserved = module === 'preserve';
    assert.deepEqual(links(result.code!, preserved), links(reference(source, file, { module, target }), preserved), `${row}\n--- source\n${source}\n--- output\n${result.code}`);
    assert.equal(result.sourceMap === null, map !== 'true', row);
  }
});

test('only local exports read imported bindings', () => {
  const prefix = 'import { A } from "./types.js";\n';
  for (const clause of ['{ A as Public }', 'type { A as Public }', '* as A']) {
    const statement = `export ${clause} from "./impl.js";`;
    assert.equal(elision.elideUnusedImports(prefix + statement)?.trim(), statement);
  }
  const local = prefix + 'export { A as Public };';
  assert.equal(elision.elideUnusedImports(local), local);
});

test('the reported import keeps the value and drops the type, natively', () => {
  const { backend, code, diagnostics } = elided(report);
  assert.equal(backend, 'pulse');
  assert.deepEqual(diagnostics, []);
  assert.match(code!, /import \{ v, +\} from "\.\/t\.js"/);
  assert.equal(code!.split('\n').length, report.split('\n').length);
});

test('the reported program runs once the type is dropped', () => {
  const dir = fs.mkdtempSync(path.join(root, 'run-'));
  fs.writeFileSync(path.join(dir, 't.js'), elided('export interface Foo { x: number }\nexport const v = 1;\n').code!);
  const run = (code: string) => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, 'm.js'), code);
    return spawnSync(process.execPath, [path.join(dir, 'm.js')], { encoding: 'utf8' });
  };
  assert.equal(run(elided(report).code!).stdout, '2\n');
  assert.match(run(compile(report).code!).stderr, /does not provide an export named 'Foo'/);
});

test('without the option, and with true, imports stay as they are written', () => {
  for (const options of [{}, { module: 'esm' as const }, { sourceMap: true }, { module: 'cjs' as const }]) {
    const expected = compile(report, options);
    assert.deepEqual(compile(report, { ...options, verbatimModuleSyntax: true }), expected);
    if (options.module !== 'cjs') assert.match(expected.code!, /import \{ v, Foo as F2 \} from/);
  }
});

const cases: Record<string, string> = {
  'only types, so the file has to stay a module': 'import { A } from "./t.js";\nlet x: A;\n',
  'an export keeps it a module': 'import { A } from "./t.js";\nexport let x: A;\n',
  'a type-only re-export': 'export { type A } from "./t.js";\nexport { type B, c } from "./t.js";\n',
  'an empty export': 'import { A } from "./t.js";\nlet x: A;\nexport {};\n',
  'a re-export of an import': 'import { A } from "./t.js";\nexport { A as B };\n',
  'an exported name that is also an import': 'import { A, B } from "./t.js";\nexport { B as A, B as default };\n',
  'a default export of an import': 'import { A } from "./t.js";\nexport default A;\n',
  'an export star': 'import { A } from "./t.js";\nexport * from "./t.js";\nexport * as ns from "./t.js";\n',
  'two names of one import': 'import { A, A as B } from "./t.js";\nconsole.log(B);\n',
  'dynamic import and import.meta': 'import { A } from "./t.js";\nconst m = import("./u.js"), u = import.meta.url;\n',
  'the word in strings, comments and expressions': 'import { A } from "./t.js";\n// A\nconst s = "A", r = /A/, m = o.A, n = o?.A;\ndeclare const o: any;\n',
  'an object key and a method': 'import { A } from "./t.js";\nconst x = { A: 1 }, y = { b: 1, A: 2 }, z = { b() {}, [`c`]: 1, A: 3 };\n',
  'the last operand of a case': 'import { A, B, C } from "./t.js";\nswitch (1 as any) { case A: case 0, B: { const x = { b: 1, C: 1 } } }\n',
  'a conditional operand in front of a colon': 'import { A, B } from "./t.js";\nconst x = y ? { z, A } : B;\nconst w = y ? A : 1;\ndeclare const y: any, z: any;\n',
  'a computed key and a default': 'import { A, B } from "./t.js";\nconst { [A]: x = B } = {} as any;\n',
  'a destructuring source and key': 'import { A } from "./t.js";\nconst { A: x } = {} as any;\n',
  'class heritage and implements': 'import { A, B } from "./t.js";\nclass C extends A implements B {}\n',
  'fields and methods of the same name': 'import { A, B, C, D } from "./t.js";\nclass K { static A: A; get B(): B { return 1 as any } async *C() {} D = 1; }\n',
  'an initializer, a computed name and a decorator in a class':
    'import { A, B, C, D, E } from "./t.js";\nclass K { x = A; [B] = 1; @C y = 1; D = 2; E() {} }\nclass L { x = E }\n',
  'a class in an initializer and behind a class head': 'import { A, B, C } from "./t.js";\nclass K extends f({ A: 1 }) { x = class { B = 1 }; C = (() => { return C })() }\ndeclare const f: any;\n',
  'a type argument': 'import { A } from "./t.js";\nconst m = new Map<string, A>();\n',
  'a shadow in a sibling block': 'import { A } from "./t.js";\n{ let A = 1; A++ }\n{ A }\n',
  'a catch binding': 'import { A } from "./t.js";\ntry { f() } catch (A) { A }\ndeclare function f(): void;\n',
  'an import-equals declaration': 'import { A } from "./t.js";\nimport B = A.C;\nlet x: B;\n',
  'an escaped name': 'import { A } from "./t.js";\nconsole.log(\\u0041);\n',
  'comments in the import': 'import /* one */ { A /* two */, B /* three */ } /* four */ from "./t.js"; // five\nconsole.log(B);\n',
  'no semicolons': 'import { A } from "./t.js"\nimport { B } from "./t.js"\nconsole.log(B)\n',
  'one line': 'import{A}from"./t.js";import B from"./t.js";import*as C from"./t.js";console.log(B)\n',
  'line breaks of Windows': 'import { A, B } from "./t.js";\r\nconsole.log(B);\r\n',
  'names outside ASCII': 'import { \u00c4, \u00d6 } from "./t.js";\nlet x: \u00c4 = \u00d6;\n',
  'a name with a dollar sign': 'import { $, _ } from "./t.js";\nlet x: $ = _;\n',
};

for (const [name, source] of Object.entries(cases)) {
  test(`agrees with TypeScript on ${name}`, () => {
    for (const module of ['preserve', 'esm', 'cjs'] as const) {
      if (module === 'cjs' && /import\.meta/.test(source)) continue;
      const result = elided(source, { module });
      assert.deepEqual(result.diagnostics, [], module);
      const preserved = module === 'preserve';
      assert.deepEqual(links(result.code!, preserved), links(reference(source, 'input.ts', { module }), preserved), `${module}\n${result.code}`);
    }
  });
}

test('JSX: the factory of the classic runtime is a use, and preserved JSX is read by TypeScript', () => {
  const source = 'import React from "react";\nimport { A, T } from "./t.js";\nexport const x = <A y={1 as T}>it\'s</A>;\n';
  for (const jsx of ['classic', 'preserve'] as const) {
    const result = elided(source, { file: 'input.tsx', jsx });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(links(result.code!), links(reference(source, 'input.tsx', { jsx })), jsx);
  }
  const text = 'import { A, T } from "./t.js";\nexport const x = <A>{1 as T} T </A>;\n';
  assert.deepEqual(links(elided(text, { file: 'input.tsx', jsx: 'preserve' }).code!), links(reference(text, 'input.tsx', { jsx: 'preserve' })));
  // The automatic runtime does not read `React`. TypeScript drops it in a program; `transpileModule` cannot tell.
  const { code } = elided(source, { file: 'input.tsx' });
  assert.doesNotMatch(code!, /React/);
  assert.match(code!, /import \{ A, +\} from "\.\/t\.js"/);
});

test('a label, and a field behind an initializer without a semicolon, count as a use and keep the import', () => {
  assert.match(elided('import { A } from "./t.js";\nclass K { x = 1\n A = 2 }\n').code!, /import \{ A \}/);
  assert.match(elided('import { A } from "./t.js";\nA: for (;;) { break A }\n').code!, /import \{ A \}/);
});

test('files stay modules where the output format is one', () => {
  const source = 'import { A } from "./t.js";\nlet x: A;\n';
  assert.match(elided(source, { module: 'esm' }).code!, /export \{\};\n$/);
  assert.match(elided(source, { file: 'input.mts' }).code!, /export \{\};\n$/);
  assert.match(elided(source, { module: 'cjs' }).code!, /__esModule/);
  // As for a file whose imports are all written with `type`.
  assert.equal(elided(source).code!.trim(), compile(source.replace('import', 'import type')).code!.trim());
});

test('a name in front of a colon is a use behind `case`, and a key in an object', () => {
  // The compiler hands `case 0, A:` to TypeScript today, so the output is given here as it is.
  const kept = 'import { A } from "./t.js";\nswitch (q) { case 0, A: f() }\n';
  assert.equal(elision.elideUnusedImports(kept), kept);
  assert.doesNotMatch(elision.elideUnusedImports('import { A } from "./t.js";\nf({ b: [0], A: 1 });\n'), /import/);
});

test('a direct eval keeps every import, because it can read any name', () => {
  assert.match(elided('import { A } from "./t.js";\neval("A");\n').code!, /import \{ A \}/);
});

test('the source map still leads every kept token to its source', () => {
  const { code, sourceMap } = elided(report, { sourceMap: true });
  const map = new SourceMap(sourceMap as never);
  const lines = code!.split('\n'), sources = report.split('\n');
  for (const word of ['v,', 'console', 'b.x']) {
    const line = lines.findIndex(text => text.includes(word)), column = lines[line].indexOf(word);
    const entry = map.findEntry(line, column) as { originalLine: number; originalColumn: number };
    assert.ok(sources[entry.originalLine].slice(entry.originalColumn).startsWith(word), word);
  }
});

test('JavaScript files keep their imports', () => {
  for (const file of ['input.js', 'input.mjs']) assert.match(elided('import { A } from "./t.js";\n', { file }).code!, /import \{ A \}/);
});

test('bytes and strings give the same result', () => {
  const expected = elided(report).code;
  const shared = new Uint8Array(new SharedArrayBuffer(Buffer.byteLength(report)));
  shared.set(Buffer.from(report));
  for (const input of [Buffer.from(report), new Uint8Array(Buffer.from(report)), shared]) {
    assert.equal(compile(input, { verbatimModuleSyntax: false }).code, expected);
  }
});

test('an option that is no boolean, and strip mode, are refused', () => {
  for (const value of ['false', 0, null]) assert.throws(() => compile(report, { verbatimModuleSyntax: value }), /boolean verbatimModuleSyntax/);
  assert.throws(() => elided(report, { mode: 'strip' }), /transform mode/);
});

test('fallback: none refuses what only TypeScript can decide', () => {
  const result = elided(cases['an import-equals declaration'], { fallback: 'none' });
  assert.equal(result.code, null);
  assert.equal(result.diagnostics[0].code, 'FALLBACK_DISALLOWED');
  assert.equal(elided(report, { fallback: 'none' }).code, elided(report).code);
});

test('certification does not speak for the elided output', () => {
  assert.equal(elided(report, { certification: 'optional' }).certification, 'unsupported');
  const required = elided(report, { certification: 'required' });
  assert.equal(required.code, null);
  assert.equal(required.diagnostics.at(-1)!.code, 'CERTIFICATION_REQUIRED');
});

test('the cache keeps both outputs apart', () => {
  const cacheDir = path.join(root, 'cache');
  for (let round = 0; round < 2; round++) {
    assert.match(compile(report, { cacheDir }).code!, /Foo as F2/);
    assert.doesNotMatch(elided(report, { cacheDir }).code!, /Foo/);
  }
});

test('a batch and a project take the option', async () => {
  const batch = await compileBatch([{ file: 'm.ts', source: report }] as never, { verbatimModuleSyntax: false } as never);
  assert.equal(batch[0].code, elided(report).code);

  const dir = fs.mkdtempSync(path.join(root, 'project-'));
  fs.writeFileSync(path.join(dir, 'm.ts'), report);
  for (const [setting, dropped] of [[undefined, false], [true, false], [false, true]] as const) {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'esnext', module: 'esnext', verbatimModuleSyntax: setting }, files: ['m.ts'],
    }));
    const project = await createProject({ cwd: dir, tsconfig: 'tsconfig.json' });
    assert.ok(!project.unsupportedOptions.includes('verbatimModuleSyntax'));
    const [{ code }] = await project.build();
    assert.equal(!code!.includes('Foo'), dropped, `verbatimModuleSyntax: ${setting}`);
    await project.dispose();
  }
});

// Whether an import survives, against TypeScript: where a name may be used, times the form of the use. Keeping too much
// is allowed; an import that TypeScript keeps must never be dropped.
test('no surrounding of a use hides it', () => {
  const heritage = ['(A)', 'M(A)', 'n.M(A)', 'M(q, A)', 'M(M)(A)', 'M(N(A))', 'n[0](A)', 'n?.M(A)', 'M`x`(A)', 'M`${q}`(A)', '(0, M)(A)', 'new M(A)', 'A', 'A(q)', 'M({ A })', 'M([A])', 'class extends A {}'];
  const heads = ['class X extends H {}', 'export class X extends H { m(q) { return q } }', 'export default class extends H {}', 'const X = class extends H {};', 'const X = class Y extends H {};', '{ class X extends H {} }', 'class O { static x = class extends H {} }', 'f(class extends H {});'];
  const words = ['class', 'if', 'function', 'import', 'extends', 'return', 'new', 'catch', 'for', 'while', 'with', 'switch', 'typeof', 'case', 'm'];
  const bodies = words.flatMap(word => ['', 'get ', 'async ', '*', 'async *'].flatMap(prefix => [
    `f({ ${prefix}${word}() { return A } });`, `f({ q, ${prefix}${word}() { return M(A) } });`, `class X { ${prefix}${word}() { return A } }`, `class X { static ${prefix}${word}() { return A } }`,
  ]));
  const sources = [...heads.flatMap(head => heritage.map(use => head.replace('H', use))), ...bodies];
  const globals = 'declare const M: any, N: any, n: any, q: any, f: any;';
  let kept = 0;
  for (const body of sources) {
    const source = `import { A } from "./t.js";\n${globals}\n${body}\n`;
    const expected = /["']\.\/t\.js["']/.test(reference(source, 'input.ts', { module: 'esm' }));
    if (!expected) continue;
    kept++;
    const { code, diagnostics } = elided(source, { module: 'esm' });
    assert.deepEqual(diagnostics, [], source);
    assert.match(code!, /import \{ A \} from "\.\/t\.js"/, `${source}\n--- output\n${code}`);
  }
  assert.ok(kept > 350, String(kept));
  // A parameter of a method still hides the import.
  for (const body of ['class X extends M(q) { m(A: any) { return A } }', 'f({ m(A: any) { return A } });', 'f({ extends(A: any) { return A } });']) {
    assert.doesNotMatch(elided(`import { A } from "./t.js";\n${globals}\n${body}\n`, { module: 'esm' }).code!, /t\.js/, body);
  }
});

test('mixins and a method named `class` run in both module formats', () => {
  const dir = fs.mkdtempSync(path.join(root, 'mixin-'));
  const source = `import { EventEmitter } from "node:events";
import { join } from "node:path";
const Mixin = <T extends new (...a: any[]) => object>(B: T) => class extends B {};
class X extends Mixin(EventEmitter) {}
const h = { class(v: string): string { return join("a", v); } };
console.log(typeof (new X() as any).on, h.class("b").length);
`;
  for (const [module, file] of [['esm', 'm.mjs'], ['cjs', 'm.cjs']] as const) {
    fs.writeFileSync(path.join(dir, file), elided(source, { module }).code!);
    const { stdout, stderr } = spawnSync(process.execPath, [path.join(dir, file)], { encoding: 'utf8' });
    assert.equal(stdout, 'function 3\n', module + stderr);
  }
});

test('the statements around a dropped import stay apart', () => {
  const load = (code: string) => Function('log', 'f', 'g', code.replace(/export \{\};?/g, ''));
  const run = (code: string) => {
    const log: string[] = [];
    const f = (...values: unknown[]) => { log.push(`f${values.length}`); return f; };
    const g = () => { log.push('g'); return 1; };
    load(code)(log, f, g);
    return log.join();
  };
  const globals = 'declare const log: any, f: any, g: any;\n';
  const imports = ['import { T } from "./t.js";', 'import { T } from "./t.js"', 'import T from "./t.js"\nimport { U } from "./u.js"', 'import type { U } from "./u.js";\nimport * as T from "./t.js"', 'export {} from "./t.js"'];
  const nexts = ['(g)()', '[g()].length', '`${g()}`', '+g()', '-g()', '/g/.test(g())', 'g()', '++log.n', '{ g() }'];
  for (const before of ['f()', 'f();', 'let x = f', 'if (f) { f() }', 'const o = { f }', '']) {
    for (const lines of imports) {
      for (const next of nexts) {
        const source = `${globals}${before}\n${lines}\n${next}\n`;
        const expected = run(`${before};\n${next}\n`);
        const { code, diagnostics } = elided(source, { module: 'esm' });
        assert.deepEqual(diagnostics, [], source);
        assert.doesNotMatch(code!, /[tu]\.js/, source);
        assert.equal(run(code!), expected, `${source}\n--- output\n${code}`);
        assert.equal(code!.split('\n').findIndex(line => line.includes(next)), source.split('\n').indexOf(next), source);
      }
    }
  }
  assert.doesNotMatch(elision.elideUnusedImports('f();\nimport { T } from "./t.js";\n(g)()\n'), /;\s*;/);
});

test('every line terminator ends a comment', () => {
  for (const end of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    const used = `import { x } from "./dep.js"; // comment${end}export const result = x;${end}`;
    assert.equal(elision.elideUnusedImports(used), used, JSON.stringify(end));
    assert.match(elided(used.replace('const result', 'const result: any'), { module: 'esm' }).code!, /import \{ x \}/, JSON.stringify(end));
    const unused = `import { x } from "./dep.js"; // x${end}export const result = 1; // x${end}`;
    assert.doesNotMatch(elision.elideUnusedImports(unused), /import/, JSON.stringify(end));
    // The parameters of a method are read across the same line breaks.
    const shadowed = `import { x } from "./dep.js"; // x${end}export const o = { m(x) { return x } };${end}`;
    assert.doesNotMatch(elision.elideUnusedImports(shadowed), /import/, JSON.stringify(end));
  }
});

test('keeps imports read between a default regex and division', () => {
  const source = 'import { value } from "./dep.js";\nexport default /a+/.test(value) ? 1 / 2 : 0;';
  assert.match(elided(source).code!, /import\s*\{\s*value\s*\}/);
});

test('division after a private keyword keeps the imported divisor live', () => {
  const source = 'import { value } from "./dep.js"; export class C { #default = 8; f() { return this.#default / value / 2; } }';
  const esm = elided(source, { file: 'private.ts' });
  assert.match(esm.code!, /import.*value/);
  const cjs = elided(source, { file: 'private.ts', module: 'cjs' });
  assert.ok(cjs.code);
  const C = new Function('require', 'exports', cjs.code + '\nreturn exports.C;')(() => ({ value: 2 }), {});
  assert.equal(new C().f(), 2);
});

test('postfix updates end a declaration before a comma expression reading an import', () => {
  for (const op of ['++', '--']) {
    const source = `import { x } from "./dep"; export function f(n: number) { let t = n${op}\nn, x; return x; }`;
    const { code } = elided(source, { file: 'asi.mts' });
    assert.ok(code);
    assert.match(code, /import\s*\{\s*x\s*\}\s*from/);
  }
});

test('a regex initializer ends before a comma expression reading an import', () => {
  for (const regex of ['/a/', '/a/gi']) {
    const source = `import { x } from "./dep"; export function f(n: number) { let r = ${regex}\nn, x; return x; }`;
    const { code } = elided(source, { file: 'regex-asi.mts' });
    assert.ok(code);
    assert.match(code, /import\s*\{\s*x\s*\}\s*from/);
  }
});

test('a standalone block ends the declaration before a comma expression reading an import', () => {
  for (const init of ['/a/', 'n', '1', '"s"', '(n)', '[n]', 'n++', 'n--']) {
    const source = `import { x } from "./dep"; export function f(n: number) { let r = ${init}\n{ n++; } n++, x; return x; }`;
    const { code } = elided(source, { file: 'block-asi.mts' });
    assert.ok(code);
    assert.match(code, /import\s*\{\s*x\s*\}\s*from/, init);
  }
});

test('a newline before a function body preserves subsequent declarator bindings', () => {
  for (const head of ['function()', 'function named()', 'function* gen()']) {
    const source = `import { T } from "./dep.js"; export function f() { let r = ${head}\n{}, T = 1; return T; }`;
    const file = 'function-asi.mts';
    const { code } = elided(source, { file });
    assert.ok(code);
    assert.deepEqual(links(code), links(reference(source, file)), head);
  }
});
