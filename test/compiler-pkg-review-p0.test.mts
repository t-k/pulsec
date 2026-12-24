import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compile, emitDeclaration } from '../dist/compiler.mjs';
import { emitDeclarationsSync } from '../dist/dts-batch.cjs';

const load = async (code: string) => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
/** Small files, files of 8 KiB and more, and `.mts` files take different routes through the compiler. */
const PADDING = `// ${'x'.repeat(9000)}\n`;
const routes = (source: string) => [
  compile(source, { file: 'a.ts' }),
  compile(PADDING + source, { file: 'a.ts' }),
  compile(source, { file: 'a.mts' }),
  compile(PADDING + source, { file: 'a.mts' }),
  compile(PADDING + source, { file: 'a.ts', sourceMap: true }),
];
const reference = (source: string) =>
  ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;

test('an erased modifier does not join a class member to the initializer above it', async () => {
  const befores = ['a = make()', 'a = 1;', 'a: any', 'a', 'a = {}', 'm() {}', 'a = make() // note;', 'a = `;`', ''];
  const members = [
    'public readonly [K] = 1', 'private [K](): number { return 1 }', 'protected *gen(): any { yield 1 }', 'public in = 1',
    'readonly instanceof = 1', 'public static [K] = 1', 'override [K]: number = 1', 'public async *gen() {}', 'public b = 1',
  ];
  for (const before of befores) {
    for (const member of members) {
      const source = `const K: unique symbol = Symbol.for("k");\nconst make = (): any => ({});\nclass Base {}\n` +
        `class R extends Base {\n  ${before}\n  ${member}\n}\n` +
        'const describe = (o: any) => Reflect.ownKeys(o).map(String).sort();\n' +
        'const r: any = new R();\nexport const shape = [describe(r), describe(R.prototype), describe(R), typeof r.a, r[K as any] === 1];\n';
      const expected = (await load(reference(source))).shape;
      for (const { code } of routes(source)) assert.deepEqual((await load(code)).shape, expected, code.replace(PADDING, ''));
    }
  }
});

test('type arguments that span lines leave no line break behind `return`, `yield`, `throw` and `async`', async () => {
  const forms = [
    'export const run = () => (function () { return <\n  T,\n>(x: T) => x })()(7);',
    'export const run = () => (function () { return <\r\n  T\r\n>(x: T): T => x })()(7);',
    'export const run = () => (function* () { yield <\n  T,\n>(x: T) => x })().next().value!(7);',
    'export const run = () => { try { throw <\n  T,\n>(x: T) => x } catch (f: any) { return f(7) } };',
    'const f = async <\n  T,\n>(x: T) => x;\nexport const run = () => f(7);',
    'export const run = () => (function (x: any) { return <\n  number\n>x })(7);',
    'export const run = () => (<\n  T,\n>(x: T) => x)(7);',
  ];
  for (const source of forms) {
    for (const { code } of routes(source)) assert.equal(await (await load(code)).run(), 7, code.replace(PADDING, ''));
  }
});

const dtsReference = (source: string) =>
  ts.transpileDeclaration(source, { fileName: 'a.ts', reportDiagnostics: true, compilerOptions: { isolatedDeclarations: true, declaration: true } });

/** The declared names and types, without layout. */
const tokens = (code: string) => code.replace(/export \{\};/g, '').replace(/[\s;,]+/g, ' ').replace(/ ?([{}()]) ?/g, '$1').trim();

test('enum constants follow the precedence and the int32 results of JavaScript', async () => {
  const terms = ['1', '3', '0', '-1', '-7', '31', '33', '2147483648', '4294967295', '4294967296', '0x80000000', 'A', 'E.B'];
  const operators = ['|', '<<'];
  let seed = 20261224;
  const pick = <T,>(list: T[]): T => list[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % list.length];
  const expressions = ['A | B | 1 << 3', '2 << 30', '-1 | 0', '1 << 31', '1 << 3 | 1', '1 << 1 << 2', '1 << -1', '4294967296'];
  for (let i = 0; i < 400; i++) {
    let expression = pick(terms);
    for (let n = 1 + (i % 4); n > 0; n--) expression += ` ${pick(operators)} ${pick(terms)}`;
    expressions.push(expression);
  }
  const source = expressions.map((e, i) => `export enum E${i} { A = 1, B = 2, X = ${e.replaceAll('E.', `E${i}.`)}, Y }`).join('\n');
  const actual = emitDeclaration(source, { file: 'a.ts' });
  assert.equal(actual.backend, 'native');
  expressions.forEach((expression, i) => {
    const value = new Function('A', 'B', 'E', `return ${expression}`)(1, 2, { A: 1, B: 2 }) as number;
    const body = new RegExp(`enum E${i} \\{[^}]*\\bX = (-?\\d+),\\s*Y = (-?\\d+)`).exec(actual.code!);
    assert.deepEqual(body?.slice(1).map(Number), [value + 0, value + 1], expression);
  });
});

test('members behind a private method without a return type are declared', () => {
  const source = `export class A {
  #a() { return 1 }
  b(): number { return this.#a() }
  #c<T>(x: T) { if (x) { return 1 } }
  add(m: string): void {}
  static #s() { return {} }
  static t(): void { A.#s() }
  async #z() {}
  q: string = ""
}`;
  const { code } = emitDeclaration(source, { file: 'a.ts' });
  assert.equal(tokens(code!), tokens(dtsReference(source).outputText));
});

test('a property assigned to a declared function is reported like in TypeScript', () => {
  const expando = [
    'export function f(): void {}\nf.a = 1;', 'f.a = 1;\nexport function f(): void {}', 'export function f(): void {}\nf["a"] = 1;',
    'export function f(): void {}\nif (1) { f.a = 1; }', 'export function f(): void {}\nconst q = (f.b = f.a = 1);',
    'export const f = (): void => {};\nf.a = 1;', 'export const f = function (): void {};\nf\n  .a = 1;',
    'function f(): void {}\nf.a = 1;\nexport { f };', 'function f(): void {}\nf.a = 1;\nexport const x: typeof f = f;',
    'export default function f(): void {}\nf.a = 1;', 'export function g(): void {}\nexport function f<T>(x: T): T { return x }\nf.a = 1;',
  ];
  for (const source of expando) {
    const result = emitDeclaration(source, { file: 'a.ts' });
    assert.ok(result.diagnostics.length > 0, source);
    assert.equal(result.diagnostics.length, dtsReference(source).diagnostics!.length, source);
    const [batch] = emitDeclarationsSync([{ file: 'a.ts', source }]);
    assert.equal(batch.diagnostics.length, result.diagnostics.length, source);
  }
  const plain = [
    'export const o: { a?: number } = {};\no.a = 1;', 'export class C { static a: number; }\nC.a = 1;',
    'export function f(): void {}\nglobalThis.x = 1;\nconst o = { a: 0 };\no.a = 2;', 'function f(): void {}\nf.a = 1;\nexport const x: number = 1;',
    'export function f(): boolean { const o = { a: 1 }; o.a = 2; return o.a == 1 }',
  ];
  for (const source of plain) {
    const result = emitDeclaration(source, { file: 'a.ts' });
    assert.deepEqual([result.backend, result.diagnostics], ['native', []], source);
  }
});

test('deeply nested types never take the process down', async () => {
  // A crash is a signal, not an exception, so each depth runs in a process of its own.
  const compiler = JSON.stringify(new URL('../dist/compiler.mjs', import.meta.url).href);
  const batch = JSON.stringify(fileURLToPath(new URL('../dist/dts-batch.cjs', import.meta.url)));
  const script = `
    import { createRequire } from 'node:module';
    import { emitDeclaration } from ${compiler};
    const { emitDeclarations, emitDeclarationsSync } = createRequire(import.meta.url)(${batch});
    const depth = Number(process.env.DEPTH), head = process.env.HEAD;
    const source = head + '{a:'.repeat(depth) + '1' + '}'.repeat(depth);
    const filler = 'export const x: number = 1;\\n'.repeat(3000);
    const outcome = async run => { try { await run(); } catch (error) { if (!(error instanceof Error)) throw error; } };
    await outcome(() => emitDeclaration(source, { file: 'a.ts' }));
    const entries = Array.from({ length: 8 }, (_, i) => ({ file: i + '.ts', source: i % 2 ? source : filler }));
    await outcome(() => emitDeclarationsSync(entries, { concurrency: 4 }));
    await outcome(() => emitDeclarations(entries, { concurrency: 4 }));
    process.stdout.write('done');`;
  await Promise.all(['export interface A ', 'export type A = ', 'export declare const a: '].map(async HEAD => {
    for (const DEPTH of ['127', '129', '1000', '3000', '10000']) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HEAD, DEPTH }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const [status, signal] = await once(child, 'close');
      assert.deepEqual([signal, status, stdout], [null, 0, 'done'], `${HEAD}${DEPTH}: ${stderr.slice(0, 500)}`);
    }
  }));
  const shallow = `export interface A ${'{a:'.repeat(100)}1${'}'.repeat(100)}`;
  assert.equal(emitDeclaration(shallow, { file: 'a.ts' }).backend, 'native');
});
