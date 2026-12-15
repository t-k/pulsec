import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const bin = resolve(process.argv[2] || join(import.meta.dirname, '../../build/pulsec-check-c'))
const root = join(import.meta.dirname, '../build')
mkdirSync(root, { recursive: true })
function project(t, source, files = {}, config = {}) {
  const dir = mkdtempSync(join(root, 'unit-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const tsconfig = { compilerOptions: { strict: true, target: 'ES2022', types: [] }, include: ['src/**/*.ts'], ...config }
  for (const [name, text] of Object.entries({ 'tsconfig.json': JSON.stringify(tsconfig), 'src/main.ts': source, ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return (mode, status, ...args) => {
    const result = spawnSync(bin, [mode, '-p', dir, ...args], {
      env: { ...process.env, PULSEC_NATIVE_STATS: '1' }, encoding: 'utf8'
    })
    assert.equal(result.status, status, JSON.stringify(result))
    assert.doesNotMatch(result.stderr, /Sanitizer|runtime error:/)
    const stats = JSON.parse(result.stderr)
    const reports = args.includes('--json') ? JSON.parse(result.stdout) : undefined
    if (reports) assert.equal(stats.Diagnostics, reports.length)
    return { reports, stats, file: join(dir, 'src/main.ts'), output: result.stdout }
  }
}
const rows = readFileSync(join(import.meta.dirname, 'cli.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
for (const row of rows) {
  const [mode, input, format] = row.split('\t')
  test(row, t => {
    const source = { clean: 'const x: number = 42;', error: 'const x: number = "no"; debugger;', unsupported: 'const x = "unterminated' }[input]
    const status = { clean: 0, error: 1, unsupported: 2 }[input]
    const { file, output, stats } = project(t, source)(mode, status, ...(format === 'json' ? ['--json'] : []))
    assert.equal(stats.Unsupported, Number(status === 2))
    assert.equal(stats.Independent, Number(status !== 2))
    if (status === 2) return
    const check = mode === 'check'
    const message = check ? "Type 'string' is not assignable to type 'number'." : 'Unexpected debugger statement.'
    const report = { fileName: file, line: 1, column: check ? 7 : 25, ...(check ? { code: 2322, category: 'error' } : { ruleId: 'no-debugger' }), message }
    const text = file + ':1:' + report.column + (check ? ' TS2322  ' : ' no-debugger ') + message + '\n'
    assert.equal(output, format === 'json' ? JSON.stringify(status ? [report] : []) + '\n' : status ? text : '')
  })
}
test('JSONC inheritance, exclusion, relative and package edges', t => {
  const run = project(t, 'import { n } from "../lib.js"; import { task } from "pkg"; const x: string = n; task();', {
    'base.json': '{/*test*/"include":["src"],"exclude":["**/*.spec.ts"],}',
    'src/broken.spec.ts': 'debugger; const bad: number = false;',
    'lib.ts': 'export const n: number = 1;',
    'node_modules/pkg/package.json': '{"types":"./main.d.ts"}',
    'node_modules/pkg/main.d.ts': 'export declare function task(): Promise<void>;'
  }, { extends: './base', include: undefined })
  const { reports, stats } = run('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  assert.equal(stats.Independent, 3)
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.ruleId), ['no-floating-promises'])
})
test('floating promises, collections, handlers, and skipped contexts', t => {
  const run = project(t, [
    'async function work(): Promise<void> {}',
    'work();', 'void work();', 'const p = work();', 'p;', 'p.catch(() => {});',
    'p.then(() => {});', 'p.then(undefined, () => {});', 'p.finally(() => {});',
    '[work()];', 'true && work();', 'Promise.resolve(42);', 'debugger;'
  ].join('\n'))
  assert.deepEqual(run('lint', 1, '--json', '--rule', 'no-floating-promises').reports.map(r => r.line), [2, 5, 7, 9, 10, 11, 12])
  assert.deepEqual(run('lint', 1, '--json', '--rule', 'no-debugger').reports.map(r => r.line), [13])
})
test('UTF-16 positions, comments, regex and property names', t => {
  const src = '/* debugger */ const s = "debugger"; const r = /debugger/;\r\nconst obj = { debugger: 1 }; obj.debugger; /*😀*/ debugger;'
  const { reports } = project(t, src)('lint', 1, '--json', '--rule', 'no-debugger')
  assert.deepEqual(reports.map(r => [r.line, r.column]), [[2, src.split('\n')[1].lastIndexOf('debugger') + 1]])
})
test('function return diagnostics and primitive narrowing', t => {
  const run = project(t, 'function f(x: string | number): number { if (typeof x === "number") return x; return "bad"; }')
  assert.deepEqual(run('check', 1, '--json').reports.map(r => r.code), [2322])
})
test('aliases, arrays, interfaces and generic identity', t => {
  const run = project(t, 'interface Point { x: number; } type Count = number; function id<T>(x: T): T { return x; } const p: Point = {x: id(1)}; const a: Count[] = [p.x];')
  run('check', 0, '--json')
})
for (const source of ['const x: Missing = 1;', 'const x = unknownName;', 'const x = 1; x = 2;', 'class X { bad: string = 1; }', 'const x: number = 1; const x: number = 2;', 'const x: number = 1 as string;', 'const x: number = 1 + false;', 'function f(): number {}', 'const x = `hello ${missing}`;']) {
  test('never certify ' + source, t => {
    const { stats } = project(t, source)('check', 2, '--json')
    assert.equal(stats.Unsupported, 1)
  })
}
test('invalid flags', () => {
  assert.equal(spawnSync(bin, ['check', '--rule', 'no-debugger']).status, 2)
})
test('inferred returns and explicit void', t => {
  const run = project(t, "function f() { return 'ok'; } const s: string = f(); function bad(): void { return 1; }")
  const { reports } = run('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.message), ["Type 'number' is not assignable to type 'void'."])
})
test('expression boundaries and nested functions', t => {
  const run = project(t, "const p = Promise.resolve(1)\np\nPromise.resolve(2)\nconst f = () => { debugger; p; };\nconst n = 'ok'; n satisfies string;")
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.line), [2, 3, 4, 4])
})
test('structural thenable and nullable promise', t => {
  const run = project(t, 'interface T { then(cb: () => void): void; } declare const t: T; declare const p: Promise<string> | undefined; t; p;')
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.ruleId), ['no-floating-promises', 'no-floating-promises'])
})
test('utility types and library calls', t => {
  const run = project(t, 'interface P { x: number; y: string; } const p: Pick<P, "x"> = {x: Math.round(1.5)}; const d: Date = new Date(); const b: boolean = /ok/.test("ok"); const v: Promise<number> = Promise.resolve(d.getTime());')
  run('check', 0, '--json')
})
for (const source of ['const p: {x: number} = {x: 1, y: 2};', 'const p: Promise<string> = Promise.resolve(1);', 'const a: number = "x" + 1;', 'const a: number = 1; const x = a + true;', 'function f(x: string, x: string) {}', 'const f = () => { return missing; };']) {
  test('reject ' + source, t => {
    project(t, source)('check', source.includes('"x" +') ? 1 : 2, '--json')
  })
}
test('numeric property access cannot be swallowed by the lexer', t => {
  project(t, 'const n: number = 1..missing;')('check', 2, '--json')
})
test('unary binds more tightly than addition', t => {
  const { reports } = project(t, 'const x: boolean = !1 + "a";')('check', 1, '--json')
  assert.equal(reports[0].message, "Type 'string' is not assignable to type 'boolean'.")
})
test('class static blocks and methods', t => {
  const run = project(t, 'class C { static { debugger; } f() { Promise.resolve(1); } }')
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.ruleId), ['no-debugger', 'no-floating-promises'])
})
test('include outside config directory', t => {
  const run = project(t, 'const x = 1;', {
    'shared/bad.ts': 'const bad: string = false;',
    'app/tsconfig.json': '{"include":["../src", "../shared"]}'
  }, { extends: './app/tsconfig.json', include: undefined })
  const { reports } = run('check', 1, '--json')
  assert.match(reports[0].fileName, /shared\/bad.ts$/)
})
test('typed lint matrix from native/lint_test.go', t => {
  const run = project(t, [
    'declare let p:Promise<number>;', 'declare let u:number|Promise<string>;',
    'declare let tuple:[string, Promise<string>];', 'declare let thenable:{then(cb:()=>void):void};',
    'declare let plain:{then(n:number):void};', 'declare let obj:{finally():Promise<void>; catch(fn:()=>void):Promise<void>};',
    'declare let xs:Promise<number>[];', 'p;', '(p);', 'p.then(x=>x);', 'p.then(x=>x,console.error);',
    'p.catch(console.error);', 'p.catch(undefined);', 'p.finally(()=>{});', 'p.catch(console.error).finally(()=>{});',
    'obj.finally();', 'obj.catch(()=>{});', 'xs;', 'tuple;', 'thenable;', 'plain;', 'u;', 'void p;',
    'p=Promise.resolve(0);', 'true?p:1;', 'false||p;', '(p,0);', 'async function run(){ await p; p.catch(); }'
  ].join('\n'))
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.line), [8, 9, 10, 13, 14, 16, 17, 18, 19, 20, 22, 25, 26, 27, 28])
})
test('record index signatures and string transformations', t => {
  project(t, 'const map: Record<string, number> = {a: 42}; const x: Uppercase<"abc"> = "ABC";')('check', 0, '--json')
})
test('parameterized builtins and generic calls', t => {
  const source = [
    'const m: Map<string, number> = new Map<string, number>();',
    'const s: Set<string> = new Set<string>();',
    'const bytes: Uint8Array = new Uint8Array(3);',
    'const p: Promise<number> = Promise.resolve<number>(1);',
    'function id<T>(v: T): T { return v; }',
    'const x: string = id<string>("ok");'
  ].join('\n')
  project(t, source)('check', 0, '--json')
})
test('infer a promise from a local return value', t => {
  const run = project(t, 'function task() { return Promise.resolve(1); } task();')
  assert.equal(run('lint', 1, '--json').reports[0].ruleId, 'no-floating-promises')
})
test('do not infer void from a failed return lowering', t => {
  project(t, 'function task() { return opaque(); } task();')('lint', 2, '--json')
})
test('do not lose calls inside an explicitly typed arrow', t => {
  const run = project(t, 'const f = (): void => { Promise.resolve(1); debugger; };')
  assert.equal(run('lint', 1, '--json').reports.length, 2)
})
test('propagate unsupported syntax from JSX during check', t => {
  project(t, 'export {};', { 'src/view.tsx': 'export const view = <div>{missing}</div>;' },
    { include: ['src/**/*'] })('check', 2, '--json')
})
test('partial checking must retain a later proven diagnostic', t => {
  const run = project(t, 'class X { broken: number = ""; }\nconst bad: number = "x";')
  const { reports, stats } = run('check', 2, '--json')
  assert.deepEqual(reports.map(r => [r.code, r.line]), [[2322, 2]])
  assert.equal(stats.Unsupported, 1)
})
test('deterministic ordering and worker isolation', t => {
  const files = {}
  for (let i = 0; i < 16; i++) files['src/' + i + '.ts'] = 'export const bad: number = "x";'
  const run = project(t, 'export const n: number = 1;', files)
  const { reports, stats, output } = run('check', 1, '--json')
  assert.equal(stats.Independent, 17)
  assert.equal(reports.length, 16)
  assert.equal(run('check', 1, '--json').output, output)
})
for (const source of ['const x: Promise<number> = Promise.resolve<string>("x");',
  'const x: number = true ? 1 : "a";', 'const x = 1; const y = x as any;',
  'let n: number = 1; n = true as any;', 'const fn = (x: string) => 1; fn(2);',
  'const x: number = (1, "bad");', 'function f(x: number) { return x; } f();',
  'const t: number = "a" as unknown as number;', 'const t = Promise.resolve(1); t.then(null);',
  'const n: number = (null as any).foo;', 'const n: boolean = typeof missing === "number";',
  'const x: unknown = "x"; const y: number = x;', 'type Bad = Missing;']) {
  test('unsupported check ' + source, t => { project(t, source)('check', 2, '--json') })
}
test('overlapping global scripts cannot be independently accepted', t => {
  project(t, 'const duplicated = 1;', { 'src/b.ts': 'const duplicated = 2;' })('check', 2, '--json')
})
test('invalid compiler option values cannot certify a project', t => {
  project(t, 'const x = 1;', {}, { compilerOptions: { target: 'not-a-target' } })('check', 2, '--json')
})
test('type-only import used in a value position', t => {
  project(t, 'import type { Point } from "./point"; const p = Point;', { 'src/point.ts': 'export interface Point { x: number; }' })('check', 2, '--json')
})
test('thenables with a non-callable then parameter are values', t => {
  project(t, 'declare const x: { then(n: number): void; }; x;')('lint', 0, '--json')
})
test('promise returned in a JSX callback is not a statement', t => {
  const run = project(t, 'export const v = 1;', { 'src/view.tsx': 'export const el = <div onClick={() => { debugger; }} />;' }, { include: ['src/**/*'] })
  assert.equal(run('lint', 1, '--json', '--rule', 'no-debugger').reports.length, 1)
})
test('unverified source directives', t => {
  project(t, '// @ts-expect-error\nconst x = 1;')('check', 2, '--json')
})
test('strict capability check for unsupported expressions inside a function', t => {
  project(t, 'const bad: string = "x"; function f(): number { return missing; }')('check', 2, '--json')
})
test('typed class methods and function expressions', t => {
  const run = project(t, 'class C { f(): void { debugger; Promise.resolve(1); } } const fn = function (): void { debugger; };')
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.ruleId), ['no-debugger', 'no-floating-promises', 'no-debugger'])
})
test('syntax-only and typed counts are disjoint', t => {
  const run = project(t, 'const x = 42;')
  for (const [mode, flags, syntax, typed] of [
    ['check', [], 0, 0], ['lint', [], 0, 1], ['lint', ['--rule', 'no-debugger'], 1, 0]
  ]) {
    const { stats } = run(mode, 0, '--json', ...flags)
    assert.deepEqual([stats.SyntaxOnly, stats.TypedLint], [syntax, typed])
  }
})
test('arrow parameters and explicit result types', t => {
  project(t, 'const f = (x: number): number => x + 1; const n: number = f(1); const g = (s: string) => s.trim(); const v: string = g("ok");')('check', 0, '--json')
})
test('a newline after return starts a separate expression statement', t => {
  const run = project(t, 'function f() { return\nPromise.resolve(1); }')
  assert.equal(run('lint', 1, '--json').reports[0].line, 2)
})
test('invalid async result annotations cannot pass', t => {
  project(t, 'async function f(): void {}')('check', 2, '--json')
})
test('a bare type alias must not supply a runtime value', t => {
  project(t, 'type Foo = string; const a = Foo;')('check', 2, '--json')
})
test('a re-export does not introduce a binding into the lint root', t => {
  const run = project(t, 'export { task } from "../lib"; Promise.resolve(1);', {
    'lib.ts': 'export async function task(): Promise<void> {} debugger; const bad: number = "x";'
  })
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.ruleId), ['no-floating-promises'])
  assert.deepEqual(run('check', 2, '--json').reports.map(r => r.code), [2322])
})
for (const source of [
  'function id<T extends string>(x: T): T { return x; } const s: string = id("ok");',
  'function id<T extends number>(x: T): T { return x; } const n: number = id<number>(1);',
  'type U = "h" | "min"; const a: Uppercase<U> = "MIN"; const b: Capitalize<U> = "H";',
  'type U = "DAY" | "Hour"; const x: Lowercase<U> = "day"; const y: Uncapitalize<U> = "hour";',
  'function f(x: number | string): number { if (typeof x === "string") return x.length; return x + 1; }',
  'function f(x: number | string): number { if (typeof x !== "string") return x; else return x.length; }',
  'let i = 0; do { if (++i > 2) break; continue; } while (i < 10);',
  'let n = 3; while (n > 0) { n--; if (n === 1) continue; }',
  'const bytes = new Uint8Array(8); const n: number = bytes[0]; bytes.set(bytes.subarray(1), 0);',
  'const n: number = Math.max(Math.trunc(1.2), Math.min(1, 2)); const y: number = new Date(0).valueOf();',
  'const b: boolean = new RegExp("a", "i").test("A"); const x: number = "abc".indexOf("a", 0);',
  'function f(x: string, y?: number): string { return x; } const s: string = f("x");',
  'function f(x: string): number { return g(x); } function g(x: string): number { return x.length; }'
]) test('lower ' + source, t => project(t, source)('check', 0, '--json'))
for (const source of [
  'function id<T extends number>(x: T): T { return x; } id("x");',
  'function id<T extends number>(x: T): T { return x; } id<string>("x");',
  'type Bad = Uppercase<"ß">;', 'type Bad = Lowercase<"Ä">;', 'type Bad = Capitalize<"é">;', 'type Bad = Uncapitalize<"É">;',
  'type Bad = Uppercase<"a" | "ß">;',
  'const x: Lowercase<"YES"> = "no";', 'do { continue; } while (missing);',
  'function f(): number { do { break; } while (true); }',
  'function f(): number { do { continue; } while (false); }',
  'function f(x: string | number) { if (typeof x === "string") {} return x.trim(); }',
  'const Math = { x: 1 }; Math.max(1, 2);', 'const Date = 1; new Date();',
  'const Uint8Array = true; new Uint8Array(1);', 'const RegExp = {}; new RegExp("a");',
  'Math.max(1, false);', 'new Uint8Array(3).set("abc");', 'new RegExp("a", 1);',
  'new Date().getTime(1);', 'new RegExp();', 'const y: number = f("a"); function f(x: number) { return x; }'
]) test('keep incomplete ' + source, t => project(t, source)('check', 2, '--json'))
for (const source of [
  'do { const bad: string = 1; break; } while (false);',
  'const bad: string = new Date().valueOf();',
  'function f(x: string | number): string { if (typeof x === "string") return x; return x; }'
]) test('retain TS2322 ' + source, t => {
  assert.deepEqual(project(t, source)('check', 1, '--json').reports.map(r => r.code), [2322])
})
for (const source of [
  'export namespace N { export function f<T extends Array<string>>(xs: T) { Promise.resolve(1); } }',
  'export type infer<T> = T; const x = { Æ: "a" }; Promise.resolve(1);',
  'const xs: number[] = []; xs.push(1); xs.forEach(() => { Promise.resolve(1); });',
  'function* gen() { yield Promise.resolve(0); Promise.resolve(1); }',
  'class A extends Error { constructor() { super("x"); Promise.resolve(1); } }',
  'declare const obj: {push(x: number): Promise<void>}; obj.push(1);',
  'const Promise = { resolve: () => 1 }; async function task() {} Promise.resolve(); task();',
  'async function f() { await Promise.resolve([Promise.resolve(1)]); }',
  'function f(x: {task(): Promise<void>}) { x.task(); }',
  'export function f<T>(): { x: T } { Promise.resolve(1); throw 1; }'
]) test('typed lint ' + source, t => {
  assert.deepEqual(project(t, source)('lint', 1, '--json').reports.map(r => r.ruleId), ['no-floating-promises'])
})
for (const source of ['opaque.push(1);', 'unknownCall();', 'const xs = opaque(); xs.forEach(() => {});']) {
  test('unresolved lint ' + source, t => project(t, source)('lint', 2, '--json'))
}
test('imported arrow bodies are visited only in their own root', t => {
  const run = project(t, 'import { f } from "./lib"; f().forEach(() => {});', {
    'src/lib.ts': 'export const f = (): string[] => { debugger; return []; };'
  })
  const result = run('lint', 1, '--json')
  assert.equal(result.reports.length, 1)
  assert.match(result.reports[0].fileName, /lib.ts$/)
})
test('nested methods retain parameter and class scopes', t => {
  const run = project(t, 'class C { f(task: (x: X) => Promise<void>): Map<string, number> { task(1); return new Map(); } }')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('promise executor and array reducer visit nested callbacks', t => {
  const run = project(t, 'const xs = [1]; const a = xs.reduce((items, n) => { items.push(n); return items; }, [] as number[]); const p = new Promise((ok, fail) => { fail(1); Promise.resolve(1); });')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('a discarded promise element remains visible', t => {
  const run = project(t, 'declare const xs: Promise<void>[]; xs.pop();')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('class unions resolve constructor properties and declared method returns', t => {
  const run = project(t, 'import { Pair } from "./lib"; declare const p: Pair<number[], string[]>; if (p.left()) { p.x.push(1); } p.map(); p.run();', {
    'src/lib.ts': 'export type Pair<T, U> = L<T, U> | R<T, U>; export class L<T, U> { constructor(readonly x: T) {} map(): Pair<T, U> { return this; } run(): Promise<void> { throw 0; } } export class R<T, U> { constructor(readonly y: U) {} map(): Pair<T, U> { return this; } run(): Promise<void> { throw 0; } }'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('numeric template patterns use their actual suffix set', t => {
  const declaration = 'type Units = "s" | "ms"; type Time = `${number}${Units}`; '
  project(t, declaration + 'function f(n: number): Time { return `${n}ms`; }')('check', 0, '--json')
  for (const value of ['`${n}x`', '`${missing}ms`', '`${"x"}s`']) {
    project(t, declaration + 'function f(n: number): Time { return ' + value + '; }')('check', 2, '--json')
  }
})
test('check every interpolation and nested statement', t => {
  project(t, 'const x = `a${1}b${missing}`;')('check', 2, '--json')
  project(t, 'const x = `a${1}b${Math.round(1.5)}`;')('check', 0, '--json')
  project(t, 'const x = `${(() => { Promise.resolve(1); })()}`;')('lint', 1, '--json')
})
test('overload signatures require a compatible implementation', t => {
  const decl = 'function f(x: string): number; function f(x: number): string; '
  project(t, decl + 'function f(x: string | number): string | number { return x; }')('check', 0, '--json')
  project(t, decl + 'function f(x: number): string { return ""; }')('check', 2, '--json')
  project(t, decl)('check', 2, '--json')
})
test('exhaustiveness checks require all switch cases', t => {
  const body = 'function f(x: "a" | "b"): number { switch (x) { case "a": return 1; CASE default: x satisfies never; throw new Error("x"); } }'
  project(t, body.replace('CASE', 'case "b": return 2;'))('check', 0, '--json')
  project(t, body.replace('CASE', ''))('check', 2, '--json')
})
test('named regexp captures require a guard before destructuring', t => {
  const body = 'function f(x: string): number { const m = /(?<age>[0-9]+)/.exec(x); GUARD const { age } = m.groups as {age: string}; return parseFloat(age); }'
  project(t, body.replace('GUARD', 'if (!m?.groups) return NaN;'))('check', 0, '--json')
  project(t, body.replace('GUARD', ''))('check', 2, '--json')
})
for (const source of [
  'function f(x: { d?: Date }): number { if (x.d) return x.d.valueOf(); return 0; }',
  'function f(x: { a: string | undefined }): string { return x.a == null ? "" : x.a.trim(); }',
  'function f(x: string | undefined): string { if (!x) return ""; return x.trim(); }',
  'function f(o?: { fn?: (x: string) => string }) { const fn = o?.fn ?? g; return fn("x"); } function g(x: string) { return x.trim(); }',
  'const obj: Record<string, number> = {}; const k = "x"; obj[k] = 3; const n: number = obj[k];',
  'let s = ""; for (let i = 0; i < 2; i++) { s += "a"; }',
  'function f(s: string): string { try { return decodeURIComponent(s); } catch (e) { return s; } }',
  'type A = {a:string; b:number; c:boolean}; const x: Omit<A, "a" | "b"> = {c:true};',
  'const C = (function () {}) as unknown as {new (): any}; const x: number = new C();',
  'function f(x: string, y: {a?: "a" | "b"}) { if (x === "a" || x === "b") y.a = x; }'
]) test('flow ' + source, t => project(t, source)('check', 0, '--json'))
for (const source of [
  'function f(x: { d?: Date }) { return x.d.valueOf(); }',
  'function f(x: { d?: Date }) { if (x.d) { x.d = undefined; return x.d.valueOf(); } }',
  'const x: Readonly<{a:number}> = {a:1}; x.a = 2;',
  'const obj: Record<string, number> = {}; obj[missing] = 3;',
  'function f(x: string, y: {a?: "a" | "b"}) { if (x === "a" || x === "c") y.a = x; }',
  'function f(x: string) { const f = () => 1; return f(missing); }',
  'const C = (function () { missing(); }) as unknown as {new (): any};'
]) test('reject unsafe flow ' + source, t => project(t, source)('check', 2, '--json'))
test('follow star exports only when referenced from imports', t => {
  const run = project(t, 'import { run, log } from "../api"; run(); log();', {
    'api.ts': 'export * from "./tasks";',
    'tasks.ts': 'export function run(): Promise<void> { debugger; throw 0; } export function log() {}'
  })
  const { reports, stats } = run('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.ruleId), ['no-floating-promises'])
  assert.equal(stats.Independent, 1)
})
test('ambiguous star exports remain unresolved', t => {
  project(t, 'import { run } from "../api"; run();', {
    'api.ts': 'export * from "./a"; export * from "./b";',
    'a.ts': 'export function run(): Promise<void> { throw 0; }',
    'b.ts': 'export function run(): void {}'
  })('lint', 2, '--json')
})
test('cycles in a barrel have a bounded unresolved result', t => {
  project(t, 'import { run } from "../api"; run();', {
    'api.ts': 'export * from "./other";', 'other.ts': 'export * from "./api";'
  })('lint', 2, '--json')
})
test('a closure can call a later declared void function', t => {
  project(t, 'function outer() { inner(); function inner() { if (true) return; } }')('lint', 0, '--json')
})
test('implicit return discovery cannot discard a returned promise', t => {
  project(t, 'function outer() { inner(); function inner() { if (true) return Promise.resolve(1); } }')('lint', 2, '--json')
})
test('a forward async call still floats', t => {
  project(t, 'function outer() { inner(); async function inner() {} }')('lint', 1, '--json')
})
test('only published overloads participate in calls', t => {
  const declaration = 'function f(x: string): number; function f(x: string | number): number { return 0; } '
  project(t, declaration + 'f(1);')('check', 2, '--json')
  project(t, declaration + 'const n: number = f("x");')('check', 0, '--json')
})
test('optional destructuring does not remove undefined', t => {
  project(t, 'function f(o: { x?: number }): number { const { x } = o; return x; }')('check', 2, '--json')
})
test('a single boolean case does not exhaust both values', t => {
  project(t, 'function f(x: boolean) { switch (x) { case true: return; default: x satisfies never; } }')('check', 2, '--json')
})
test('shared unions are traversed once per node', t => {
  let source = 'type A0 = "a"; type A1 = "b";'
  for (let i = 2; i <= 50; i++) source += 'type A' + i + '= A' + (i - 1) + ' | A' + (i - 2) + ';'
  project(t, source + 'const x: A50 = "a";')('check', 0, '--json')
})
test('nested syntax on multiple parser stacks', t => {
  const content = 'export const x = ' + '('.repeat(32) + '1' + ')'.repeat(32) + ';'
  project(t, content, { 'src/next.ts': content, 'src/more.ts': content })('check', 0, '--json')
})
test('ASI after as const and a class with generic constraints', t => {
  project(t, 'const opts = {} as const\nexport class C<T extends string = never> extends Error { constructor() { super("x"); Promise.resolve(1) } }')('lint', 1, '--json')
})
test('preserve returned targets of standard object operations', t => {
  const run = project(t, 'const p = Promise.resolve(1); Object.defineProperty(p, "x", {value:1}); const o = {}; Object.defineProperty(o, "x", {value:1});')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
  project(t, 'declare const Object: {defineProperty(): Promise<void>}; Object.defineProperty();')('lint', 1, '--json')
})
test('nested generic map and promise handling', t => {
  const run = project(t, 'const m = new Map<string, Promise<number>>(); const p = m.get("x") || Promise.resolve(1); m.set("y", p); const done = () => {}; p.then(done, done); p;')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('a generic executor has a single resolve parameter', t => {
  project(t, 'const p = new Promise<number>(resolve => { resolve(1); }); p;')('lint', 1, '--json')
})
test('typed callback parameters can have default implementations', t => {
  project(t, 'const run = () => {}; function f(log = run) { log(); }')('lint', 0, '--json')
})
test('recursive array and nested function callbacks', t => {
  project(t, 'const recurse = (v: any) => { if (v) recurse(v); }; function f() { const g = () => { inner(); }; function inner() {} }')('lint', 0, '--json')
})
test('inherited member projection preserves promise returns', t => {
  const run = project(t, 'import type { D } from "../x"; declare const d: D; d.run(); d.map.set("x", true);', {
    'x.ts': 'interface B { run(): Promise<void>; map: Map<string, boolean>; } export interface D extends B { missing: Unknown; }'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('class and constructor properties have independent scopes', t => {
  const run = project(t, 'class A { list: number[] = []; constructor(readonly done: () => Promise<void>) {} f() { this.list.push(1); this.done(); } }')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('close over destructured and optional members', t => {
  const run = project(t, 'interface S { list?: number[]; task: () => Promise<void> } function f(s: S) { const {list, task} = s; if (list) list.push(1); task(); }')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('an unresolved interface method cannot be certified', t => {
  project(t, 'interface X { f(): Missing; } declare const x: X; x.f();')('lint', 2, '--json')
})
test('generic callable constraints and promise return projections', t => {
  const run = project(t, 'function f<T extends () => Promise<void>>(task: T) { const p = task() as ReturnType<T>; p.catch(() => {}); task(); }')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('preserve promise fields through generic factories', t => {
  project(t, 'import { make } from "../make"; const req = make<void>(); req.reject(); req.promise;', {
    'make.ts': 'export interface Task<T> { promise: Promise<T>\nresolve: (x: T) => void\nreject: () => void } export function make<T>(): Task<T> { throw 0; }'
  })('lint', 1, '--json')
})
test('structural self-reference inside a closure', t => {
  project(t, 'interface Fn { cancel(): void; } const f = (() => { f.cancel(); }) as Fn;')('lint', 0, '--json')
})
test('repeated nullable map access and typed assignment', t => {
  project(t, 'interface S { m?: Map<string, boolean> } function f(s: S) { const m = (s.m = new Map()); m.set("x", true); s.m!.clear(); }')('lint', 0, '--json')
})
test('shadowed array guard cannot establish a library receiver', t => {
  project(t, 'declare const Array: { isArray(v: unknown): boolean }; function f(x: unknown) { if (Array.isArray(x)) x.forEach(() => {}); }')('lint', 2, '--json')
})
test('nested method constraints retain promises', t => {
  const run = project(t, 'const obj = { f<T extends object>(create: () => T) { Object.defineProperty(create(), "x", {}); }, g<T extends Promise<void>>(create: () => T) { create(); } };')
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('identity with optional flags preserves the first argument', t => {
  const run = project(t, 'import { id } from "../id"; id(1, true); id(Promise.resolve(), true);', {
    'id.ts': 'export function id<T>(arg: T, flag?: boolean): T { return arg; }'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('a named expression returns its typed argument', t => {
  project(t, 'const f = (function rec(x: Promise<number>) { if (x) rec(x); return x; })(Promise.resolve(1));')('lint', 1, '--json')
})
test('forward and recursive return of an any parameter', t => {
  project(t, 'function f(x: any) { if (x) f(x); return x; }')('lint', 0, '--json')
})
test('narrow a union by a qualified discriminant', t => {
  project(t, 'enum E { A, B } interface A { tag: E.A; f(): Promise<void> } interface B { tag: E.B; g(): void } function test(s: A | B) { if (s.tag === E.A) s.f(); }')('lint', 1, '--json')
})
test('contextual callback parameters from a typed array', t => {
  project(t, 'interface Task { run(): Promise<void> } function f(a: ((x: Task) => void)[]) { a.push(function cb(x) { x.run(); }); }')('lint', 1, '--json')
})
test('numeric for loop keeps array element types', t => {
  project(t, 'function f(list: Promise<void>[]) { for (let i = list.length - 1; i >= 0; i--) { list[i]; } }')('lint', 1, '--json')
})
test('property descriptor setter and proxy handler target', t => {
  project(t, 'declare const desc: PropertyDescriptor | undefined; if (desc?.set) desc.set.call({}, 1); const h: ProxyHandler<{ work(): Promise<void> }> = { deleteProperty(x, k) { x.work(); return true; } };')('lint', 1, '--json')
})
test('callback type ends before the next declaration', t => {
  project(t, 'type Handler = (x: number) => void\ntype Next = string\ndeclare const h: Handler; h(42);')('lint', 0, '--json')
})
test('nullable union of maps with a typed get', t => {
  project(t, 'interface Base { m: Map<string, number[]> | undefined } interface A extends Base {} interface B extends Base {} function f(s: A | B) { s.m!.set("x", []); const m = (s.m = new Map()); const a = m.get("x") || []; a.push(1); }')('lint', 0, '--json')
})
test('a local overload keeps its public return type', t => {
  project(t, 'function id<T>(x: T): T; function id<T>(x: any): T { return x; } id(Promise.resolve());')('lint', 1, '--json')
})
test('an inferred local retains the assigned promise', t => {
  project(t, 'function f() { let value; value = Promise.resolve(); value; }')('lint', 1, '--json')
})
test('imported accessor and projected tuple propagate promises', t => {
  const run = project(t, 'import { access, key, get, pair } from "../lib"; access(key).run(); get().run(); const [a, b] = pair(0); b.run();', {
    'lib.ts': 'interface Task { run(): Promise<void> } const registry: { task?: Task } = {}; type R = typeof registry; export const key = "task"; export function access<K extends keyof R>(k: K): Exclude<R[K], undefined> { throw 0; } let current: Task | undefined; export const get = () => current!; export function pair<T>(a: T): [T, Task] { throw 0; }'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 3)
})
test('non-null getter with ASI and following local', t => {
  project(t, 'import { get } from "../get"; get().run();', { 'get.ts': 'interface T { run(): Promise<void> }\nlet x: T | undefined\nexport let get = () => x!\nlet other = 1' })('lint', 1, '--json')
})
test('discarded unresolved tuple slot stays incomplete', t => {
  project(t, 'declare function f(): [Missing, number]; const [x, y] = f(); x;')('lint', 2, '--json')
})
test('deferred array conditional has no common then member', t => {
  project(t, 'type Out<T> = T extends readonly (infer U)[] ? Record<string, U> : Promise<void>; function outer<T extends object>(x: Out<T>) { const f = (function rec(v: Out<T>) { if (v) rec(v); return v; })(x); }')('lint', 0, '--json')
})
test('concrete conditional result cannot use the deferred constraint', t => {
  project(t, 'type Out<T> = T extends readonly (infer U)[] ? Record<string, U> : Promise<void>; declare function read(): Out<string>; read();')('lint', 2, '--json')
})
test('guarded getPrototypeOf, symbol membership and object tag', t => {
  project(t, 'function f(x: unknown): boolean { if (x === null || typeof x !== "object") return false; const p = Object.getPrototypeOf(x); if (p !== null && p !== Object.prototype) return false; if (Symbol.iterator in x) return false; return Object.prototype.toString.call(x) === "[object Module]"; }')('check', 0, '--json')
})
test('symbol membership rejects primitive right operands', t => {
  project(t, 'const bad = Symbol.toStringTag in 1;')('check', 2, '--json')
})
test('shadowed prototype utilities preserve the declared result', t => {
  project(t, 'function f(Object: { getPrototypeOf: (x: object) => string }, x: object) { const wrong: number = Object.getPrototypeOf(x); }')('check', 1, '--json')
})
test('an outer promise is visible without payload information', t => {
  project(t, 'function f(p: Promise<Missing>) { p; }')('lint', 1, '--json')
})
for (const source of [
  'function f(p: Missing) { p; }',
  'function f(xs: Missing[]) { xs.pop(); }',
  'function f(xs: Missing[]) { xs; }',
  'declare function f(): [Missing, number]; f();',
  'const f = () => missing(); f();'
]) test('discarded unresolved type ' + source, t => project(t, source)('lint', 2, '--json'))
test('async recursion preserves its implicit promise', t => {
  project(t, 'const task = async function run() { run(); };')('lint', 1, '--json')
})
test('flow retains a promise assigned after a non-promise', t => {
  project(t, 'function f() { let x; x = 0; x = Promise.resolve(); x; }')('lint', 1, '--json')
})
test('keyof any retains a non-promise element', t => {
  project(t, 'function f(path: (keyof any)[]) { path.pop(); }')('lint', 0, '--json')
})
test('plain classes and classes with constructor then properties differ', t => {
  project(t, 'class A { constructor(readonly n: number) {} } function f(xs: A[]) { xs.splice(0, 1); }')('lint', 0, '--json')
  project(t, 'class A { constructor(readonly then: (cb: () => void) => void) {} } function f(xs: A[]) { xs.splice(0, 1); }')('lint', 2, '--json')
})
test('explicit mutable annotation preserves callback evidence', t => {
  project(t, 'function f(p: any) { let x: (() => Promise<void>) | undefined; x = p.get(); x!(); }')('lint', 1, '--json')
})
test('a promise constraint shadows a type of the same name', t => {
  project(t, 'type T = string; function f<T extends Promise<void>>(v: T) { v; }')('lint', 1, '--json')
})
test('an overload set with different promise results needs resolution', t => {
  project(t, 'function f(x: number): Promise<void>; function f(x: string): void; function f(x: any): any {} f(1);')('lint', 2, '--json')
})
test('iterator symbol cannot conceal a then member', t => {
  project(t, 'class X { *[Symbol.iterator]() { yield 1; } then(f: () => void) {} } declare const x: X; x;')('lint', 2, '--json')
})
test('a shared graph of lint types is bounded', t => {
  let source = 'type A0 = "a"; type A1 = "b";'
  for (let i = 2; i <= 50; i++) source += 'type A' + i + ' = A' + (i - 1) + ' | A' + (i - 2) + ';'
  project(t, source + 'declare const x: A50; x;')('lint', 0, '--json')
})
test('bare return in an undefined callback', t => {
  project(t, 'const f = (): undefined => { return; };')('check', 0, '--json')
  project(t, 'const f = (): number => { return; };')('check', 1, '--json')
})
test('optional call keeps the union of return types', t => {
  project(t, 'function f(onAbort?: () => void | Promise<void>) { onAbort?.(); }')('lint', 1, '--json')
  project(t, 'function f(onAbort?: () => void) { onAbort?.(); }')('lint', 0, '--json')
})
test('Object.assign with a promise target still floats', t => {
  project(t, 'const p = Promise.resolve(1); Object.assign(p, { key: 1 });')('lint', 1, '--json')
  project(t, 'declare const Object: { assign(a: Promise<number>, b: object): void }; Object.assign(Promise.resolve(1), {});')('lint', 0, '--json')
})
test('discarded tuples include their promise elements', t => {
  project(t, 'const stack: [number, Promise<void>][] = []; stack.pop();')('lint', 1, '--json')
})
test('unresolved arrow return annotations do not imply void', t => {
  project(t, 'const task = (): Missing => { return Promise.resolve(); }; task();')('lint', 2, '--json')
})
const calls = readFileSync(join(import.meta.dirname, 'calls.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
for (const row of calls) {
  const [origin, invocation, result] = row.split('\t')
  test('call ' + row, t => {
    const type = { sync: 'void', async: 'Promise<void>', mixed: 'void | Promise<void>', unknown: 'Missing' }[result]
    const declaration = 'declare function task(): ' + type + ';'
    const files = origin === 'local' ? {} : { 'tasks.ts': 'export ' + declaration }
    if (origin === 'barrel') files['api.ts'] = 'export * from "./tasks";'
    const prefix = origin === 'local' ? declaration : 'import { task } from "../' + (origin === 'barrel' ? 'api' : 'tasks') + '";'
    const call = { direct: 'task();', optional: 'task?.();', discarded: 'void task();' }[invocation]
    const status = invocation === 'discarded' || result === 'sync' ? 0 : result === 'unknown' ? 2 : 1
    const { reports } = project(t, prefix + ' ' + call, files)('lint', status, '--json')
    assert.deepEqual(reports.map(r => r.ruleId), status === 1 ? ['no-floating-promises'] : [])
  })
}
