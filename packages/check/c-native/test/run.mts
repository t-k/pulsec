import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'

const bin = resolve(process.argv[2] || join(import.meta.dirname, '../../build/pulsec-check-c'))
const root = join(import.meta.dirname, '../build')
mkdirSync(root, { recursive: true })
const unitRoot = realpathSync(tmpdir())
function projectDirectory(t, source, files = {}, config = {}) {
  const dir = mkdtempSync(join(unitRoot, 'pulsec-unit-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const tsconfig = { compilerOptions: { strict: true, target: 'ES2022', types: [] }, include: ['src/**/*.ts'], ...config }
  for (const [name, text] of Object.entries({ 'tsconfig.json': JSON.stringify(tsconfig), 'src/main.ts': source, ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}
function cliProject(t, ...inputs) {
  const dir = projectDirectory(t, ...inputs)
  const run = (mode, status, ...args) => {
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
  return Object.assign(run, { dir })
}
const project = cliProject
const rows = readFileSync(join(import.meta.dirname, 'cli.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
for (const row of rows) {
  const [mode, input, format] = row.split('\t')
  test(row, t => {
    const source = { clean: 'const x: number = 42;', error: mode === 'lint' ? 'const x: number = "no"; debugger;' : 'const x: number = "no";', unsupported: 'const x = "unterminated' }[input]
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
test('default check reports unresolved types like explicit v2', t => {
  const run = project(t, 'const x: Missing = 1;')
  const actual = run('check', 1, '--json')
  assert.deepEqual(actual.reports.map(r => r.code), [2304])
  assert.equal(actual.output, run('check', 1, '--v2', '--json').output)
})

{
  // Shadow mode exposes the legacy check/lint results asserted by this legacy suite.
  function project(t, ...inputs) {
    const run = cliProject(t, ...inputs)
    return (mode, status, ...args) => {
      // シャドー実行は旧エンジンの終了コードを返す。エラーを期待するケースは、既定のv2が受理しないことも確かめる。
      if (mode === 'check' && status === 1 && !args.some(arg => arg.startsWith('--v2'))) {
        const result = spawnSync(bin, ['check', '-p', run.dir, ...args], { encoding: 'utf8' })
        assert.ok(result.status === 1 || result.status === 2,
          'default v2 must reject what the legacy engine rejects: ' + JSON.stringify(result))
      }
      return (mode === 'check' || mode === 'lint')
        ? run(mode, status, '--v2-shadow', ...args)
        : run(mode, status, ...args)
    }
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
  'type Bad = Missing;']) {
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
test('check directives apply only to diagnostics on the next code line', t => {
  const bad = 'const x: number = "x";'
  for (const tag of ['@ts-ignore', '@ts-expect-error']) {
    const src = '  // ' + tag + ': reason\r\n// explanation\r\n\r\n' + bad + ' const y: string = 2;\nconst z: number = "z";'
    assert.deepEqual(project(t, src)('check', 1, '--json').reports.map(r => [r.code, r.line]), [[2322, 5]])
    project(t, '// ' + tag + '\nconst x = missing;')('check', 2)
    project(t, 'const text = "// ' + tag + '";\n' + bad)('check', 1)
  }
  project(t, '// @ts-ignore\nconst x = 1;')('check', 0)
  const src = '  // @ts-expect-error\nconst x = 1;\n// @ts-expect-error'
  const reports = project(t, src)('check', 1, '--json').reports
  assert.deepEqual(reports.map(r => [r.code, r.line, r.column, r.message]), [1, 3].map(line =>
    [2578, line, line === 1 ? 3 : 1, "Unused '@ts-expect-error' directive."]))
  project(t, '// @ts-expect-error\n// @ts-ignore\n' + bad)('check', 1)
  project(t, '/* @ts-expect-error */\n' + bad)('check', 0)
  project(t, '// @ts-ignore\ndebugger;')('lint', 1)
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
  assert.deepEqual(run('check', 1, '--json').reports.map(r => r.code), [2322])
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

function tsx(t, source) {
  return project(t, '', { 'src/main.tsx': source }, {
    compilerOptions: { strict: true, jsx: 'preserve' }, include: ['src/**/*.tsx']
  })
}
for (const row of readFileSync(join(import.meta.dirname, 'jsx.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [container, position, result] = row.split('\t')
  test('JSX ' + row, t => {
    const body = { promise: 'Promise.resolve(1)', discarded: 'void Promise.resolve(1)', unknown: 'unknownCall()' }[result]
    const callback = '{() => { ' + body + '; }}'
    const inner = position === 'attribute' ? '<Item onClick=' + callback + ' />' : '<Item>' + callback + '</Item>'
    const outer = { element: inner, fragment: '<>' + inner + '</>', nested: '<UI.Box {...props} title=">">it\'s me ' + inner + '</UI.Box>' }[container]
    const { reports } = tsx(t, 'const x = (\n' + outer + '\n);\nPromise.resolve(2);')('lint', result === 'unknown' ? 2 : 1, '--json')
    assert.deepEqual(reports.map(r => r.line), result === 'promise' ? [2, 4] : [4])
  })
}
test('JSX closing names must match', t => {
  for (const invalid of ['<a></b>', '<><a /></x>', '<a x={1}>', '<a><b></a>'])
    tsx(t, 'const node = ' + invalid + ';')('lint', 2)
})
test('JSX generic arrow and comparison are not tags', t => {
  tsx(t, 'const f = <T,>(x: T) => x; const ok = 1 < 3; const el = <b>{f(1)}</b>; debugger;')('lint', 1)
})
test('namespace tuple projections preserve mixed callback results', t => {
  const run = project(t, 'import * as api from "./api"; for (const [n, item] of api.all()) { item.run(); item.sync(); }', {
    'src/api.ts': 'import type * as m from "./models"; export declare function all(): [number, m.Item<void>][];',
    'src/models.ts': 'export interface Item<in T> { run(): void | Promise<void>; sync(): void; }'
  })
  assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.column), [68])
})
test('inherited async methods in imported classes', t => {
  const run = project(t, 'import { Stream } from "./io"; class Local extends Stream {} const s = new Local(); s.close();', {
    'src/io.ts': 'export class Stream { async close() {} }'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('instanceof Promise guard and optional rejection handler', t => {
  const src = 'function f(e: unknown, retry?: () => void) { if (e instanceof Promise) { e.then(retry, retry); } }'
  project(t, src)('lint', 1)
})
test('async exported arrow and typed tuple element', t => {
  const run = project(t, 'import { go } from "./async"; declare const items: [3, () => Promise<void>][]; go(); items.pop();', {
    'src/async.ts': 'export const go = async () => {};'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('imported generic overloads with a plain interface result', t => {
  project(t, 'import { node } from "./factory"; node(0); node<number>(1);', {
    'src/factory.ts': 'export interface Box<T> { value: T } export declare function node(n: number): Box<number>; export declare function node<T>(n: T): Box<T>;'
  })('lint', 0)
})
test('thenable and inherited interface projections stay incomplete', t => {
  for (const body of ['{ then(cb: () => void): void }', 'extends Promise<void> {}'])
    project(t, 'interface Box<T> ' + body + ' declare const x: Box<number>; x;')('lint', 2)
})
test('fixed tuple slot across shorter alternatives', t => {
  project(t, 'type C = [0, () => Promise<void>] | [1]; function f(c: C) { if (c[1]) c[1](); }')('lint', 1)
})
test('contextual callbacks keep non-leading parameters and nested calls', t => {
  const run = project(t, 'import { step } from "./api"; step<string>((x, emit) => { emit(x); });', {
    'src/api.ts': 'export declare function step<T>(cb: (item: T, emit: (value: T) => Promise<void>) => void): void;'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('typed rest array and iterator return', t => {
  project(t, 'function f(...sources: Iterator<string>[]) { for (const it of sources) { it.return?.(); } }')('lint', 0)
  project(t, 'interface Iterator<T> { return(): Promise<void> } function f(it: Iterator<string>) { it.return(); }')('lint', 1)
})
test('re-exported function through two levels of star exports', t => {
  project(t, 'import { go } from "./api"; go();', {
    'src/api.ts': 'export * from "./layer";', 'src/layer.ts': 'export * from "./impl";',
    'src/impl.ts': 'export function go(): Promise<void> { throw 1; }'
  })('lint', 1)
})
test('web types distinguish synchronous methods from promise results', t => {
  const run = project(t, 'declare const r: Response; r.headers.set("x", "y"); r.text(); const a = new AbortController(); a.abort(); a.signal.addEventListener("abort", () => { r.json(); });')
  assert.equal(run('lint', 1, '--json').reports.length, 2)
})
test('web API signatures check arguments and typed results', t => {
  const run = project(t, 'const data: Uint8Array = new TextEncoder().encode("test"); const s: string = new TextDecoder().decode(data); declare const key: CryptoKey; const x: boolean = key.extractable; const digest: Promise<ArrayBuffer> = crypto.subtle.digest("SHA-256", data);')
  run('check', 0)
  project(t, 'const bad: number = new TextDecoder().decode();')('check', 1)
  project(t, 'new TextEncoder().encode(1);')('check', 2)
  project(t, 'crypto.subtle.digest("sha", "oops");')('check', 2)
})
test('web builtin shadowing', t => {
  project(t, 'interface Response { text(): string } declare const r: Response; r.text();')('lint', 0)
  project(t, 'declare const crypto: { subtle: { digest(): number } }; const x: number = crypto.subtle.digest();')('check', 0)
})
test('await distributes over mixed promises without discarding arrays', t => {
  project(t, 'declare function f(): void | PromiseLike<void>; async function run() { await f(); }')('lint', 0)
  project(t, 'declare function f(): void | Promise<Promise<void>[]>; async function run() { await f(); }')('lint', 1)
})
test('unicode property regex before a promise statement', t => {
  project(t, 'const pattern = /\\p{Lu}+|\\p{Emoji_Presentation}/gu; Promise.resolve();')('lint', 1)
  project(t, 'const pattern = /\\p{NotARealProperty}/u;')('lint', 2)
})
test('branch assignments retain promise alternatives', t => {
  project(t, 'let x; if (true) { x = Promise.resolve(); } else { x = 1; } x;')('lint', 1)
})
test('generic indexed values and bounded identity', t => {
  project(t, 'function visit<T>(obj: T, key: keyof T) { const value = obj[key]; value; }')('lint', 0)
  project(t, 'function visit<T extends Promise<void>[]>(obj: T) { obj[0]; }')('lint', 1)
})
test('Web APIs with an explicit non-DOM library stay unresolved', t => {
  project(t, 'const s = new TextEncoder();', {}, { compilerOptions: { strict: true, lib: ["ES2022"] } })('check', 2)
})
test('non-leading identity returns require a unique argument', t => {
  const files = { 'src/lib.ts': 'export function own<T>(target: object, key: string, value: T, flag = true): T { return value; }' }
  project(t, 'import * as api from "./lib"; api.own({}, "k", Promise.resolve());', files)('lint', 1)
  project(t, 'import { own } from "./lib"; own({}, "key", 1);', files)('lint', 0)
  project(t, 'import { own } from "./lib"; own(...args);', files)('lint', 2)
  project(t, 'import { both } from "./dual"; both(0, Promise.resolve());', {
    'src/dual.ts': 'export function both<T>(a: T, b: T): T { return b; }'
  })('lint', 2)
})
test('recursive generic identity preserves the argument', t => {
  project(t, 'function recurse<T>(x: T): T { recurse(Promise.resolve()); return x; }')('lint', 1)
})
test('private fields and inherited arrow methods', t => {
  project(t, 'class Parent { protected readonly job = (): Promise<void> => Promise.resolve(); } class Worker extends Parent { #tasks: Promise<void>[] = []; work() { this.#tasks.pop(); this.job(); } }')('lint', 1, '--json').reports.forEach(r => assert.equal(r.ruleId, 'no-floating-promises'))
})
test('long string unions still check discarded promises', t => {
  const keys = Array.from({length: 110}, (_, i) => JSON.stringify('x' + i)).join(' | ')
  project(t, 'type Key = ' + keys + '; declare const k: Key | Promise<void>; k;')('lint', 1)
})
test('nested array inference, distribution and recursive aliases', t => {
  const alias = 'type Flat<T> = T extends Array<infer E> ? Flat<E> : T; '
  project(t, alias + 'const x: Flat<number[][]> = 42; const y: Flat<string[] | number[]> = "ok";')('check', 0)
  project(t, alias + 'const x: Flat<number[][]> = "wrong";')('check', 1)
  project(t, 'type Loop<T> = T extends string ? Loop<T> : T;')('check', 2)
  project(t, 'type Bad<T> = T extends Array<infer E> ? E : Missing; const x: Bad<string[]> = "ok";')('check', 2)
})
test('tuple head and rest inference', t => {
  const alias = 'type Head<T> = T extends [infer H, ...infer R] ? H : never; type Tail<T> = T extends [infer H, ...infer R] ? R : never; '
  project(t, alias + 'const x: Head<Tail<[number, string]>> = "ok";')('check', 0)
  project(t, alias + 'const x: Head<[number, string]> = "wrong";')('check', 1)
  const {reports} = project(t, alias + 'const x: Head<[]> = 1;')('check', 1, '--json')
  assert.equal(reports[0].message, "Type '1' is not assignable to type 'never'.")
})
test('mapped records preserve fields and readonly modifiers', t => {
  const alias = 'type Mutable<T> = { -readonly [K in keyof T]: T[K] }; '
  project(t, alias + 'declare const p: Mutable<Readonly<{ x: number }>>; p.x = 2;')('check', 0)
  project(t, alias + 'declare const p: Mutable<{ x: number }>; const y: string = p.x;')('check', 1)
  project(t, 'type Bad<T> = { [K in keyof T]: T[Missing] };')('check', 2)
})
test('simple class methods check bodies and calls', t => {
  const cls = 'class Codec { encode(s: string): Uint8Array { return new TextEncoder().encode(s); } size(n: number): number { return n; } } '
  project(t, cls + 'const data: Uint8Array = new Codec().encode("ok");')('check', 0)
  project(t, cls + 'const x: string = new Codec().size(1);')('check', 1)
  project(t, cls + 'new Codec().size("bad");')('check', 2)
  project(t, 'class C { n(): number { return "wrong"; } }')('check', 1)
})
test('typed rest and default arguments', t => {
  const def = 'function f(prefix = "x", ...values: number[]): string { return prefix; } '
  project(t, def + 'f(); f("x", 1, 2);')('check', 0)
  project(t, def + 'f("x", "bad");')('check', 2)
  project(t, def + 'const x: number = f("x");')('check', 1)
})
test('typed async iteration visits the body and the following statement', t => {
  const src = 'async function* f(stream: AsyncIterableIterator<number>) { for await (const n of stream) { yield n; Promise.resolve(); } Promise.resolve(); }'
  assert.equal(project(t, src)('lint', 1, '--json').reports.length, 2)
})
test('abstract class and unique symbol async methods', t => {
  const src = 'const sym: unique symbol = Symbol(); abstract class Base { async [sym](): Promise<void> {} run() { this[sym](); } }'
  project(t, src)('lint', 1)
})
test('getters and renamed fields preserve promise types', t => {
  const src = 'class Box { get item(): Promise<void> { return Promise.resolve(); } } const {item: p} = new Box(); p;'
  project(t, src)('lint', 1)
})
test('contextual middleware result types apply to returned arrows', t => {
  const run = project(t, 'import type { Handler } from "./lib"; const factory = (): Handler => { return async (r, next) => { r.headers.delete("x"); await next(); next(); }; };', {
    'src/lib.ts': 'type Next = () => Promise<void>; export type Handler = (r: Response, next: Next) => Promise<Response | void>;'
  })
  assert.equal(run('lint', 1, '--json').reports.length, 1)
})
test('anonymous default exports and type predicate return records', t => {
  project(t, 'export default function (): { x: number } { Promise.resolve(); return {x: 1}; } function has(x: unknown): x is {length: number} { return true; }')('lint', 1)
})
test('branch-local shadows do not overwrite outer declarations', t => {
  project(t, 'let x = Promise.resolve(); if (true) { let x = 1; } else { let x = 2; } x;')('lint', 1)
  project(t, 'let x = 1; if (true) { x = Promise.resolve(); } x;')('lint', 1)
})
test('generic overload arguments cannot leak across signatures', t => {
  project(t, 'import { node } from "./factory"; node<Promise<void>>(Promise.resolve()).value;', {
    'src/factory.ts': 'export interface Box<T> { value: T } export declare function node(n: number): Box<number>; export declare function node<T>(n: T): Box<T>;'
  })('lint', 2)
})
test('rest signatures never use fixed-array calling conventions', t => {
  const def = 'function f(...xs: number[]): number { return 0; } '
  project(t, 'function f(...xs: number[]): number; ' + def + 'declare const ns: number[]; f(ns);')('check', 2)
  project(t, def + 'const g: (xs: number[]) => number = f;')('check', 2)
})
test('generic method boundary and destructuring with fallback', t => {
  project(t, 'interface I { one(): void\n work<T>(): Promise<T> } declare const i: I; i.work();')('lint', 1)
  project(t, 'function f(o?: { task?: () => Promise<void> }) { const {task} = o || {}; task?.(); }')('lint', 1)
})
test('alias and infer names cannot mask the array constructor or recursion', t => {
  project(t, 'export type Array<T> = T extends Array<infer E> ? E : never;')('check', 2)
  project(t, 'type Flat<T> = T extends Array<infer Flat> ? Flat<Flat> : T;')('check', 2)
})
test('Unicode properties cannot serve as character range endpoints', t => {
  for (const re of ['/[a-\\p{Lu}]/u', '/[\\p{Lu}-z]/u']) project(t, 'const re = ' + re + ';')('lint', 2)
})
test('abstract signatures do not capture later method parameters', t => {
  const src = 'abstract class A { abstract f(x: number): void\n async g<T>(o?: { work(): Promise<void> }): Promise<void> { const {work} = o || {}; work?.(); } }'
  project(t, src)('lint', 1)
})
test('conditional class alternatives preserve the selected result', t => {
  const source = 'class Job<T> { run(): Promise<T[]> { throw 1; } } class Done { ok: boolean = true; } type Choose<T> = T extends number ? Job<Done> : Job<Done>; '
  project(t, source + 'async function f(a: Choose<number>) { await a.run(); a.run(); }')('lint', 1)
  project(t, source.replace(': Job<Done>;', ': Job<Promise<void>>;') + 'async function f(a: Choose<string>) { await a.run(); }')('lint', 2)
})
test('rest arrows check each argument and overloaded implementations stay conservative', t => {
  const def = 'const f = (...xs: number[]) => 0; '
  project(t, def + 'f(1,2,3);')('check', 0)
  project(t, def + 'declare const xs: number[]; f(xs);')('check', 2)
  project(t, 'function f(x: number[]): number; function f(...xs: number[]): number { return 0; }')('check', 2)
})
test('conditional call arguments are visited before the colon', t => {
  project(t, 'declare function use(fn: () => void): void; const x = true ? use(() => { Promise.resolve(); }) : 1;')('lint', 1)
})
test('assertions and predicates are synchronous, even when asserting promise types', t => {
  project(t, 'function assertString(v: unknown): asserts v is string { throw 1; } function isTask(v: unknown): v is Promise<void> { return true; } isTask(1); assertString("x");')('lint', 0)
})
test('typed Web Streams controllers and shadowed stream types', t => {
  project(t, 'function f(c: ReadableStreamDefaultController<string>, t: TransformStreamDefaultController<number>) { c.enqueue("x"); c.close(); t.enqueue(1); t.terminate(); } new URL("https://example.org");')('lint', 0)
  project(t, 'export interface ReadableStreamDefaultController<T> { close(): Promise<T> } declare const c: ReadableStreamDefaultController<string>; c.close();')('lint', 1)
})
test('a barrel cycle visits each module only once and retains the named export', t => {
  const files = { 'src/a.ts': 'export * from "./b";', 'src/b.ts': 'export * from "./a"; export declare function job(): Promise<void>;' }
  const { reports, stats } = project(t, 'import {job} from "./a"; job();', files)('lint', 1, '--json')
  assert.equal(reports.length, 1)
  assert.equal(stats.Independent, 3)
})
test('named class imports keep type and value bindings separate', t => {
  const files = {'src/lib.ts': 'export class Codec { encode(s: string): Uint8Array { return new TextEncoder().encode(s); } }'}
  const src = 'import {Codec as C} from "./lib"; const c: C = new C(); '
  project(t, src + 'const data: Uint8Array = c.encode("x");', files)('check', 0)
  project(t, src + 'const data: number = c.encode("x").length;', files)('check', 0)
  project(t, src + 'const data: string = c.encode("x").length;', files)('check', 1)
  project(t, 'import type { Codec } from "./lib"; new Codec();', files)('check', 2)
  project(t, 'import { Codec } from "./lib"; new Codec();', {'src/lib.ts': 'export class Codec { constructor(n: number) {} }'})('check', 2)
})
test('imported class bodies report errors only in the declaring file', t => {
  const run = project(t, 'import { C } from "./lib"; new C().size();', {'src/lib.ts': 'export class C { size(): number { return "oops"; } }'})
  const {reports} = run('check', 1, '--json')
  assert.equal(reports.length, 1)
  assert.match(reports[0].fileName, /lib\.ts$/)
})
test('renamed recursive type imports preserve their own declaration', t => {
  const files = {'src/lib.ts': 'export type Flat<T> = T extends Array<infer E> ? Flat<E> : T;'}
  const src = 'import type { Flat as Item } from "./lib"; const x: Item<string[][]> = '
  project(t, src + '"ok";', files)('check', 0)
  project(t, src + '1;', files)('check', 1)
})
test('direct exports take precedence over indexed star reexports', t => {
  const files = {
    'src/lib.ts': 'export * from "./a"; export * from "./b"; export declare function job(): Promise<void>;',
    'src/a.ts': 'export declare function job(): number;',
    'src/b.ts': 'export declare function job(): string;'
  }
  project(t, 'import {job} from "./lib"; job();', files)('lint', 1)
})
test('relative imports with a parent segment reuse the first resolution candidate', t => {
  const files = {
    'src/lib.ts': 'export declare function job(): Promise<void>;',
    'src/lib.d.ts': 'export declare function job(): string;',
    'src/nested/b.ts': 'import { job } from "../lib.js"; job();'
  }
  const {stats, reports} = project(t, 'export {};', files)('lint', 1, '--json')
  assert.equal(stats.Independent, 3)
  assert.equal(reports.length, 1)
})
test('parallel root discovery retains ordered diagnostics and late dependencies', t => {
  const files = {'lib.ts': 'export declare function work(): Promise<void>;'}
  for (let i = 0; i < 40; i++)
    files['src/file' + String(i).padStart(2, '0') + '.ts'] = 'import {work} from "../lib"; work();'
  const {stats, reports} = project(t, 'export {};', files)('lint', 1, '--json')
  assert.equal(stats.Independent, 41)
  assert.equal(reports.length, 40)
  assert.deepEqual(reports.map(r => r.fileName.split('/').pop()), Object.keys(files).slice(1).map(k => k.slice(4)))
})
test('assertions narrow subsequent uses and type guards narrow only the positive branch', t => {
  const src = 'declare function isTask(v: unknown): v is Promise<void>; declare const x: unknown; if (isTask(x)) { x; } else { x; } x;'
  assert.equal(project(t, src)('lint', 1, '--json').reports.length, 1)
  const files = {'src/lib.ts': 'export declare function expectTask(v: unknown): asserts v is Promise<void>;'}
  const run = project(t, 'import {expectTask} from "./lib"; declare const x: unknown; expectTask(x); x;', files)
  assert.equal(run('lint', 1, '--json').reports.length, 1)
  project(t, 'declare function expect(v: unknown): asserts v is Missing; declare let v: unknown; expect(v); v;')('lint', 2)
})
test('mutable predicate refinements do not escape the branch', t => {
  const src = 'declare function isTask(v: unknown): v is Promise<void>; declare let x: unknown; if (isTask(x)) { x; } x;'
  assert.equal(project(t, src)('lint', 1, '--json').reports.length, 1)
  project(t, 'declare function ensure(v: unknown): asserts v is object; const x = Promise.resolve(); ensure(x); x;')('lint', 1)
})

test('unknown assigned to a primitive gives a precise diagnostic', t => {
  const { reports } = project(t, 'const x: unknown = "x"; const y: number = x;')('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code, r.message]), [[2322, "Type 'unknown' is not assignable to type 'number'."]])
})
test('catch variables respect inherited and explicit types and stay local', t => {
  const src = 'const e = 1; try { throw 1; } catch (e) { const s: string = e; } const n: number = e;'
  const files = { 'base.json': '{"compilerOptions":{"strict":true,"useUnknownInCatchVariables":false}}' }
  const config = { extends: './base' }
  project(t, src, files, config)('check', 0)
  const override = { extends: './base', compilerOptions: { useUnknownInCatchVariables: true } }
  for (const opts of [{}, override]) {
    const { reports } = project(t, src, files, opts)('check', 1, '--json')
    assert.deepEqual(reports.map(r => [r.code, r.message]), [[2322, "Type 'unknown' is not assignable to type 'string'."]])
  }
  project(t, src.replace('(e)', '(e: any)'))('check', 0)
  project(t, src.replace('(e)', '(e: unknown)'), files, config)('check', 1)
  project(t, src.replace('(e)', '(e: string)'), files, config)('check', 2)
  project(t, src, files, { compilerOptions: { useUnknownInCatchVariables: 'false' } })('check', 2)
})
test('direct named re-exports validate source names and collisions', t => {
  const files = { 'src/lib.ts': 'export const n = 1; export type T = number; const hidden = 2;' }
  const src = 'export { n as v, type T } from "./lib";'
  project(t, src, files)('check', 0)
  for (const bad of ['export {hidden} from "./lib";', 'export {missing} from "./lib";', src + 'export {n as v} from "./lib";', src + 'export const v = 1;'])
    project(t, bad, files)('check', 2)
  const { reports } = project(t, src + 'export const x: number = "bad";', files)('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})
for (const row of readFileSync(join(import.meta.dirname, 'streams.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [kind, syntax, body] = row.split('\t')
  test('stream ' + row, t => {
    const ctor = kind === 'readable' ? 'ReadableStream<string>' : 'TransformStream<string, string>'
    const method = kind === 'readable' ? 'pull' : 'transform'
    const args = kind === 'readable' ? '(c)' : '(chunk, c)'
    const head = syntax === 'arrow' ? method + ': ' + args + ' =>' : (syntax === 'async' ? 'async ' : '') + method + args
    const extra = { clean: '', floating: 'Promise.resolve(1);', unknown: 'mystery();' }[body]
    const src = 'const s = new ' + ctor + '({ ' + head + ' { c.enqueue("x");\n' + extra + ' } });'
    const { reports } = project(t, src)('lint', body === 'clean' ? 0 : body === 'floating' ? 1 : 2, '--json')
    assert.deepEqual(reports.map(r => r.line), body === 'floating' ? [2] : [])
  })
}
test('controller context never replaces explicit types or unrelated parameters', t => {
  project(t, 'new ReadableStream({pull(c: {close(): Promise<void>}) { c.close(); }});')('lint', 1)
  for (const src of [
    'declare const ReadableStream: any; new ReadableStream({ pull(c) { c.close(); } });',
    'new ReadableStream({ cancel(c) { c.close(); } });',
    'new TransformStream({ transform(c, other) { c.enqueue(1); } });',
    'new ReadableStream({ pull(c) { function f(c: unknown) { c.close(); } } });'
  ]) project(t, src)('lint', 2)
})
test('async iterator protocol retains promise results and shadowing', t => {
  const src = 'async function f(xs: AsyncIterable<string, void>) { const it = xs[Symbol.asyncIterator](); await it.return?.();\nit.next(); }'
  assert.deepEqual(project(t, src)('lint', 1, '--json').reports.map(r => r.line), [2])
  project(t, 'declare const Symbol: any; ' + src)('lint', 2)
  project(t, 'interface AsyncIterable<T, R> {} ' + src)('lint', 2)
})
test('tuple iteration and array methods require evidence from every alternative', t => {
  const src = 'interface Item { run(): Promise<void> } declare const xs: [Item, ...Item[]]; for (const x of xs) { x.run(); }'
  project(t, src)('lint', 1)
  project(t, 'declare const xs: [number] | [string, ...string[]] | undefined; xs?.push();')('lint', 0)
  project(t, 'declare const xs: [number] | {push(): Promise<number>}; xs.push();')('lint', 1)
  project(t, 'declare const xs: [number] | Missing; xs.push();')('lint', 2)
})
test('projected assertion and predicate methods have synchronous returns', t => {
  const src = 'interface C<T> { init(x: unknown): asserts x is T; test(x: unknown): x is T; } declare const c: C<Promise<void>>; c.init(1); c.test(2);'
  project(t, src)('lint', 0)
  project(t, 'interface C<T> { init(x: unknown): Promise<T> } declare const c: C<void>; c.init(1);')('lint', 1)
})
test('type-only method bodies and variable declarations are not expression statements', t => {
  project(t, 'interface F<T> { f(): T extends number ? T : Array<{ n: T; data: T }>; } declare var p: Promise<void>; var a,b; p;')('lint', 1)
  project(t, 'var a,b; a = Promise.resolve(1); a;')('lint', 1)
  project(t, 'var a = (() => { Promise.resolve(1); })();')('lint', 2)
})
test('callable getter interfaces require a uniform overload result', t => {
  const src = 'interface Write<T> { (v: T): void; <K extends string>(k: K, v: T): void; } class C { get write(): Write<string> { return () => {}; } } declare const c: C; c.write("x");'
  project(t, src)('lint', 0)
  project(t, src.replace('v: T): void;', 'v: T): Promise<void>;'))('lint', 2)
  project(t, src + 'interface Write<T> { (): Promise<void>; }')('lint', 2)
})
test('namespace functions retain their declared return type', t => {
  const files = {'src/lib.ts': 'export namespace N { export function fail(): never { throw 1; } export async function work(): Promise<void> {} }'}
  const src = 'import {N as api} from "./lib"; api.fail();\napi.work();'
  assert.deepEqual(project(t, src, files)('lint', 1, '--json').reports.map(r => r.line), [2])
  project(t, src + 'api.unknown();', files)('lint', 2)
})
test('web globals and form data preserve shadowing and callback traversal', t => {
  const src = 'const u = new URL("/"); u.searchParams.append("k","v"); const p = new URLSearchParams(); p.set("x","a"); const data = new FormData(); data.append("k","v"); data.forEach(() => { Promise.resolve(1); }); queueMicrotask(() => {}); requestAnimationFrame(() => {}); atob("YQ==");'
  project(t, src)('lint', 1)
  project(t, src, {}, { compilerOptions: { strict: true, lib: ["ES2022"] } })('lint', 2)
  project(t, 'class FormData { append(): Promise<void> { return Promise.resolve(); } } new FormData().append();')('lint', 1)
  project(t, 'declare function queueMicrotask(): Promise<void>; queueMicrotask();')('lint', 1)
})
test('compound assignments keep visiting nested executable expressions', t => {
  project(t, 'let a = 0; a <<= (() => { Promise.resolve(1); return 2; })();')('lint', 1)
})
test('two-parameter aliases distribute and merge array elements', t => {
  const alias = 'type Combine<A, B> = A extends Array<infer X> ? B extends Array<infer Y> ? Array<X | Y> : B | Array<X> : B | A; '
  project(t, alias + 'const a: Combine<number[], string[]> = [1]; const b: Combine<number, string> = "x";')('check', 0)
  project(t, alias + 'const a: Combine<number[], string[]> = [false];')('check', 2)
  project(t, alias + 'const a: Combine<number[], string> = "x";')('check', 0)
  const recurse = 'type Deep<A, B> = A extends Array<infer E> ? Deep<E, B> : B; '
  project(t, recurse + 'const a: Deep<string[][], number> = "bad";')('check', 1)
  project(t, 'import type {Deep} from "./lib"; const a: Deep<number[] | string, number> = 2;', { 'src/lib.ts': 'export ' + recurse })('check', 0)
  for (const bad of ['Deep<A, B>', 'Deep<E, A>', 'Missing', 'Deep<B, E>'])
    project(t, recurse.replace('Deep<E, B>', bad))('check', 2)
  for (const bad of ['Deep<number>', 'Deep<number, number, number>', 'Deep<any, number>'])
    project(t, recurse + 'const a: ' + bad + ' = 1;')('check', 2)
  project(t, 'type Bad<A, B> = A extends Array<infer E> ? B : E;')('check', 2)
  project(t, 'type Bad<A, B> = A extends Array<infer E> ? B : Missing;')('check', 2)
})
test('shared keys of closed records project indexed values', t => {
  const alias = 'type Common<A,B> = { -readonly [K in keyof A & keyof B]: A[K] }; '
  const src = alias + 'declare const x: Common<Readonly<{ shared: number; a: string }>, { shared: string; b: boolean }>; '
  project(t, src + 'x.shared = 1;')('check', 0)
  project(t, src + 'const s: string = x.shared;')('check', 1)
  project(t, src + 'const s: string = x.a;')('check', 2)
  project(t, alias.replace('A[K]', 'A[Missing]'))('check', 2)
})
test('contextual object methods retain their declared receiver and parameter', t => {
  const defs = 'interface Listener { next(): Promise<void> } interface Api { cache: {set(): Promise<void>}; start: (listener: Partial<Listener>) => void; } '
  const obj = '{ cache: { set: async () => {} }, start(listener) { this.cache.set();\nlistener.next?.(); } }'
  const files = { 'src/lib.ts': 'export function wrap<T extends object>(arg: Omit<T,"extra"> & ThisType<T>): T { return arg as T; }' }
  for (const src of ['const x: Api = ' + obj, 'function f(): Api { return ' + obj + '; }', 'function f(): Api { return wrap(' + obj + '); }']) {
    const run = project(t, 'import {wrap} from "./lib"; ' + defs + src, files)
    assert.deepEqual(run('lint', 1, '--json').reports.map(r => r.line), [1,2])
  }
  project(t, defs + 'function f(): Api { return unknown(' + obj + '); }')('lint', 2)
  project(t, defs + 'const x: Api = { start(listener: unknown) { listener.next(); } };')('lint', 2)
})
test('a recursive async arrow retains its own promise result', t => {
  project(t, 'const visit = async (x: number) => { if (x) { await visit(x-1); } visit(0); };')('lint', 1)
})
test('unused locals and parameters follow reads, scopes and export visibility', t => {
  const config = {compilerOptions: {strict: true, noUnusedLocals: true, noUnusedParameters: true}}
  const src = 'export function f(arg: number, _x: string) { const lost = 3; let unused = 1; unused = 2; }\nconst unused = 1;\ntype Local = number;\ninterface Other { x:number }\nfunction g() {}'
  const {reports} = project(t, src, {}, config)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.line,r.column,r.code]), [[1,19,6133],[1,52,6133],[1,66,6133],[2,7,6133],[3,6,6196],[4,11,6196],[5,10,6133]])
  assert.equal(reports[0].message, "'arg' is declared but its value is never read.")
  assert.equal(reports[4].message, "'Local' is declared but never used.")
  project(t, 'type N = number; const n: N = 1; export function use(a: N) { return n+a; }', {}, config)('check', 0)
  project(t, 'const global = 1; function f(n: number) { return n; }', {}, config)('check', 0)
  project(t, 'export const x = (a: number) => 1;', {}, config)('check', 1)
  project(t, 'export const x = (a: number) => a;', {}, config)('check', 0)
  project(t, 'export function f(a: number) { const n = 0; { const n = 1; return a+n; } }', {}, config)('check', 1)
  project(t, 'export function f(a: number) { const b = 0; }', { 'base.json': JSON.stringify(config) },
    {extends: './base', compilerOptions: {noUnusedLocals: false, noUnusedParameters: false}})('check', 0)
  project(t, 'const x = 1;', {}, {compilerOptions: {noUnusedLocals: 1}})('check', 2)
  project(t, 'export function f<T>(x: number): number { return x; }', {}, config)('check', 2)
})
test('forward lexical bindings and hoisted var cannot expose a global fallback', t => {
  project(t, 'export function f() { queueMicrotask(); } const queueMicrotask = async () => {};')('lint', 1)
  project(t, 'export function f() { atob(); } const atob = make();')('lint', 2)
  project(t, 'const p = 1; function f() { { var p; p = Promise.resolve(1); } p; }')('lint', 2)
})
test('only plain built-in Error subclasses have a known non-thenable result', t => {
  const src = 'class Failure extends Error { constructor(message: string) { super(message); } } declare const e: Failure; Object.defineProperty(e, "x", {});'
  project(t, src)('lint', 0)
  project(t, 'class Error { then(cb: () => void) {} } ' + src)('lint', 2)
  project(t, src.replace('constructor', 'then(cb: () => void) {} constructor'))('lint', 2)
})
test('generic byte arrays retain the library set method only on the global type', t => {
  project(t, 'const x = new Uint8Array<ArrayBuffer>(2); x.set([1]); declare const y: Uint8Array<ArrayBuffer>; y.set([1]);')('lint', 0)
  project(t, 'class Uint8Array<T> { set(): Promise<void> { throw 1; } } new Uint8Array<number>().set();')('lint', 1)
})
test('string-indexed schema and readonly array projections preserve element methods', t => {
  const src = 'interface Item { work(): Promise<void> } interface Entries { [key: string]: Item } declare const entries: Entries; declare const key: string; entries[key].work();\ndeclare const items: Readonly<Item[]>; items[0].work();'
  assert.deepEqual(project(t, src)('lint', 1, '--json').reports.map(r => r.line), [1,2])
  project(t, src.replace('Item } declare', 'Missing } declare'))('lint', 2)
})
test('unknown absorbs unions before conditional distribution', t => {
  project(t, 'type F<A,B> = A extends Array<infer X> ? X : B; const x: F<unknown | string[], number> = "bad";')('check', 1)
})
test('catch redeclaration and flow-changing writes stay incomplete', t => {
  project(t, 'try { throw 1; } catch (e: unknown) { const e = 1; }')('check', 2)
  project(t, 'try { throw 1; } catch (e: unknown) { e = 1; const n: number = e; }')('check', 2)
  project(t, 'export function f(){ let n=0; return n++; }', {}, {compilerOptions:{ strict:true, noUnusedLocals:true }})('check', 0)
})
test('omitted properties do not leak through the replacement type', t => {
  const src = 'interface A<T> { task(): void; keep(): Promise<T> } type B = Omit<A<void>, "task"> & {task(): Promise<void>}; declare const x: B; x.task();\nx.keep();'
  assert.deepEqual(project(t, src)('lint', 1, '--json').reports.map(r => r.line), [1,2])
  project(t, 'interface A { task(): Promise<void> } declare const x: Omit<A,"task">; x.task();')('lint', 2)
})
test('string keys in for-in loops and nullish optional calls', t => {
  const src = 'interface D { [s: string]: {task(): Promise<void>} } declare const values: D; for (const k in values) { values[k].task(); }'
  project(t, src)('lint', 1)
  project(t, 'interface Empty { value?: undefined } declare const obj: Empty; obj.value?.run();')('lint', 0)
  project(t, 'interface Mixed { value?: { run(): Promise<void> } } declare const obj: Mixed; obj.value?.run();')('lint', 1)
  project(t, 'interface Missing { value?: Unresolved } declare const obj: Missing; obj.value?.run();')('lint', 2)
})
test('fresh collections refine only unambiguous writes to unknown fields', t => {
  const start = 'interface State { data: unknown } function f(s: State, condition: boolean) { s.data = []; '
  project(t, start + 'if (condition) { s.data.push(1); } }')('lint', 0)
  for (const change of ['s.data = other;', 'if (condition) { s.data = other; }', 's[key] = other;', 's = other;', 's.data += other;', 's.data <<= other;'])
    project(t, start + change + 's.data.push(1); }')('lint', 2)
  project(t, start + 's.data.pop(); }')('lint', 2)
  project(t, start.replace('unknown', '{ push(): Promise<void> }') + 's.data.push(); }')('lint', 1)
  project(t, start.replace('[]', 'new Set()') + 's.data.add(1); }')('lint', 0)
  project(t, start.replace('[]', 'new Map()') + 's.data.set("x", 1); }')('lint', 0)
})
test('array sort preserves floating promise collections', t => {
  project(t, 'declare const values: Promise<void>[]; values.sort();')('lint', 1)
  project(t, 'declare const values: number[]; values.sort();')('lint', 0)
})
test('awaited tuples preserve each promise and opaque result independently', t => {
  const src = 'async function f() { const [n, item] = await Promise.all([Promise.resolve(1), Promise.resolve([Promise.resolve(1)])]); n;\nitem; }'
  assert.deepEqual(project(t, src)('lint', 1, '--json').reports.map(r => r.line), [2])
  project(t, 'async function f() { const [n, value] = await Promise.all([1, missing()]); value; }')('lint', 2)
  project(t, 'const pair = [Promise.resolve(1), 1] as const; pair;')('lint', 1)
})
test('array mapping supplies item and index types and preserves the awaited row', t => {
  const src = 'interface Job { run(): Promise<void> } declare const jobs: Job[]; async function f() { const rows = await Promise.all(jobs.map(async (job,i) => [i,job] as const)); for (const [i,job] of rows) { i;\njob.run(); } }'
  assert.deepEqual(project(t, src)('lint', 1, '--json').reports.map(r => r.line), [2])
  project(t, 'declare const jobs: number[]; jobs.map(async (job) => job);')('lint', 1)
  project(t, 'declare const jobs: number[]; jobs.map((job) => job);')('lint', 0)
  project(t, 'declare const jobs: number[]; jobs.map((job) => missing(job));')('lint', 2)
  project(t, 'declare const jobs: number[]; jobs.map((job) => Promise.resolve(job));')('lint', 1)
})
test('entries and tuple callbacks retain declared task results', t => {
  const src = 'interface Job { run(): Promise<void> } interface Jobs { [key: string]: Job } declare const jobs: Jobs; async function f() { const rows = await Promise.all(Object.entries(jobs).map(async ([k,j]) => [k,j] as const)); for (const [k,j] of rows) { j.run(); } }'
  project(t, src)('lint', 1)
  project(t, src.replace('string]: Job', 'string]: Missing'))('lint', 2)
  project(t, 'declare const Object: { entries(jobs: unknown): unknown }; ' + src)('lint', 2)
  project(t, 'declare const xs: Set<Promise<number>>; [...xs];')('lint', 1)
  project(t, 'function f(x: unknown) { if (x instanceof Set) { [...x]; } }')('lint', 2)
})
test('identity mapped aliases preserve members without assuming arbitrary mappings are identity', t => {
  const src = 'type View<T> = { [K in keyof T]: T[K] } & {}; declare const row: View<{ jobs: Promise<void>[] }>; row.jobs;'
  project(t, src)('lint', 1)
  project(t, src.replace('T[K]', 'unknown'))('lint', 2)
  project(t, src.replace('keyof T', 'keyof T as "other"'))('lint', 2)
  const dict = 'type Index<T> = Record<T extends object ? keyof T : string, [Promise<void>, ...Promise<void>[]]>; declare const d: Index<undefined>; d["field"];'
  project(t, dict)('lint', 1)
})
test('a string index signature cannot override an explicit then method', t => {
  const src = 'interface Items { [name: string]: unknown } declare const table: Items; Object.assign({}, table);'
  project(t, src)('lint', 0)
  project(t, src.replace('unknown', 'unknown; then(ok: () => void, fail: () => void): void'))('lint', 2)
  project(t, src.replace('name: string', 'computed'))('lint', 2)
  project(t, 'interface Items { then(): void } ' + src)('lint', 2)
})
test('opaque overloads retain the implementation traversal under the visit budget', t => {
  const overloads = 'function f(x: number): number; function f(x: string): string; ' +
    'function f(x: [number, number, number, number, number, number, number, number]): string; '.repeat(850)
  const src = overloads + 'function f(x: unknown): unknown { Promise.resolve(x); return x; }'
  project(t, src)('lint', 1)
  project(t, src + ' f(1);')('lint', 2)
})
test('a single indexed write supplies the immediately awaited array element', t => {
  const src = 'interface Job { run(): Promise<void> } declare function load(): Promise<Job>; async function f() { const tasks = []; for (let i = 0; i < 3; i++) { tasks[i] = load(); } const rows = await Promise.all(tasks); rows[0].run(); }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('= load()', '= missing()'))('lint', 2)
  project(t, src.replace('= load()', '= load(); tasks[i] = other()'))('lint', 2)
  project(t, src.replace('const rows', 'tasks.push(other()); const rows'))('lint', 2)
  project(t, src.replace('= load()', '= load(tasks)'))('lint', 2)
  project(t, src.replace('rows[0].run();', 'rows[0].run(); tasks.pop();'))('lint', 2)
})
test('length is numeric on both arms of a string or array union', t => {
  project(t, 'function f(x: string | number[]) { const more = () => { return 0 < x.length; }; more(); }')('lint', 0)
  project(t, 'declare const x: string | { length: Promise<void> }; x.length;')('lint', 1)
  project(t, 'declare const x: string | Missing; x.length;')('lint', 2)
})
test('symbolic disposal retains the result and requires the library', t => {
  const config = {compilerOptions: {strict: true, lib: ['ES2023','ESNext.Disposable']}}
  const src = 'function f<T>(value: T) { const x = value as T & Partial<Disposable>; const fn = x[Symbol.dispose]; fn?.call(x); }'
  const async = src.replace('Disposable','AsyncDisposable').replace('Symbol.dispose','Symbol.asyncDispose')
  project(t, src, {}, config)('lint', 0)
  project(t, async, {}, config)('lint', 1)
  project(t, async.replace('function', 'async function').replace('fn?.', 'await fn?.'), {}, config)('lint', 0)
  project(t, src)('lint', 2)
  project(t, 'declare const Symbol: unknown; ' + src, {}, config)('lint', 2)
  project(t, 'interface Disposable { [Symbol.dispose](): Promise<void> } ' + src, {}, config)('lint', 2)
  project(t, src.replace('Symbol.dispose','Symbol.asyncDispose'), {}, config)('lint', 2)
})
test('primitive PromiseLike payloads are awaited without promising the full Promise API', t => {
  const decl = 'declare const p: PromiseLike<number>; '
  project(t, decl + 'const q: PromiseLike<number> = Promise.resolve(1);')('check', 0)
  project(t, decl + 'const q: PromiseLike<number> = p;')('check', 0)
  project(t, decl + 'const q: Promise<number> = Promise.resolve(p);')('check', 0)
  project(t, decl + 'async function get(): Promise<number> { return await p; }')('check', 0)
  project(t, decl + 'async function get(): Promise<string> { return await p; }')('check', 1)
  project(t, decl + 'const q: Promise<number> = p;')('check', 2)
  project(t, decl + 'const q: PromiseLike<string> = Promise.resolve(1);')('check', 2)
  project(t, decl + 'const q: PromiseLike<string> = p;')('check', 2)
  project(t, decl + 'async function get(): PromiseLike<number> { return 1; }')('check', 2)
  project(t, decl + 'p.catch(() => {});')('check', 2)
  project(t, 'type PromiseLike<T> = { value: T }; ' + decl + 'const q: PromiseLike<number> = Promise.resolve(1);')('check', 2)
  project(t, decl + 'p;')('lint', 1)
})
test('overloads may omit an optional implementation tail', t => {
  const decl = 'function f(x: number): number; function f(x: string): string; function f(x: string | number, y?: number): string | number { return x; } '
  project(t, decl + 'const n: number = f(1); const s: string = f("x");')('check', 0)
  project(t, decl + 'const n: number = f("x");')('check', 1)
  project(t, decl + 'f(1, 2);')('check', 2)
  project(t, decl.replace('y?:', 'y:'))('check', 2)
  project(t, decl.replace('x: string | number', 'x: number'))('check', 2)
})
test('await unwraps nested promise-like payloads before comparison', t => {
  const src = 'declare const p: Promise<PromiseLike<number>>; async function f() { const n: number = await p; }'
  project(t, src)('check', 0)
  project(t, src.replace('n: number', 'n: PromiseLike<number>'))('check', 2)
  project(t, src.replace('n: number', 'n: string'))('check', 1)
  project(t, 'declare const p: PromiseLike<number>; const n: Promise<number> = Promise.resolve<PromiseLike<number>>(p);')('check', 0)
})
test('unused named imports are grouped per declaration with source locations', t => {
  const files = {'src/lib.ts': 'export const a: number = 1; export const b: string = "x"; export type T = string; export type U = number;'}
  const config = {compilerOptions: {strict: true, noUnusedLocals: true}}
  const check = (src, expected) => {
    const {reports} = project(t, src, files, config)('check', expected.length ? 1 : 0, '--json')
    assert.deepEqual(reports.map(r => [r.line, r.column, r.code]), expected)
  }
  check('import {a,b} from "./lib";', [[1,1,6192]])
  check('import type {T,U} from "./lib";', [[1,1,6192]])
  check('import {a as unused} from "./lib";', [[1,14,6133]])
  check('import type {T} from "./lib";', [[1,14,6196]])
  check('import {type T} from "./lib";', [[1,14,6133]])
  check('import {a as _a,b} from "./lib";', [[1,17,6133]])
  check('import {a as _a,b as _b} from "./lib";', [])
  check('import {a,b} from "./lib";\nimport type {T,U} from "./lib";\nexport const value:T=b;', [[1,9,6133],[2,16,6196]])
  check('import {a,b} from "./lib";\nimport type {T,U} from "./lib";', [[1,1,6192],[2,1,6192]])
  check('import {type T,b} from "./lib"; export const x:T=b;', [])
  project(t, 'import {a} from "./lib"; export const x: string = a;', files, config)('check', 1)
  project(t, 'import {a} from "./lib";', files, {compilerOptions: {noUnusedParameters: true}})('check', 0)
})

for (const row of readFileSync(join(import.meta.dirname, 'variants.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  test('literal discriminator ' + row, t => {
    const [tag, left, right] = row.split('\t')
    const result = { sync: 'void', promise: 'Promise<void>', unknown: 'Missing' }
    const src = `interface A { kind: 'left'; run(): ${result[left]} }
      interface B { kind: 'right'; run(): ${result[right]} }
      function f(x: A | B) { if (x.kind === "${tag}") { x.run(); } }`
    const selected = tag === 'left' ? left : right
    project(t, src)('lint', { sync: 0, promise: 1, unknown: 2 }[selected])
  })
}
test('impossible field does not suppress the rest of the branch', t => {
  const src = 'interface Input<T> { issues?: undefined } function f(x: Input<number>) { if (x.issues) { x.issues.push(0); Promise.resolve(); } }'
  project(t, src)('lint', 1)
  project(t, src.replace('undefined', 'Missing'))('lint', 2)
  project(t, src.replace('undefined', '{ push(x:number): Promise<void> }').replace(' Promise.resolve();', ''))('lint', 1)
})
test('contextual method arguments come from the inherited signature', t => {
  const src = 'interface Observer<T> { next: (v: T) => void } interface Parent<T> { subscribe(o: Partial<Observer<T>>): void } interface Child<T> extends Parent<T> {} const api: Child<number> = { subscribe(o) { o.next?.(1); } };'
  project(t, src)('lint', 0)
  project(t, src.replace('=> void', '=> Promise<void>'))('lint', 1)
  project(t, src.replace('subscribe(o)', 'subscribe(o: Missing)'))('lint', 2)
})
test('typeof function guard distinguishes a callable from a cleanup object', t => {
  const src = "interface Cleanup { unsubscribe(): void } type Action = Cleanup | (() => void) | void; function f(x: Action | null) { if (typeof x === 'function') { x(); } else if (x) { x.unsubscribe(); } }"
  project(t, src)('lint', 0)
  project(t, src.replace('=> void', '=> Promise<void>'))('lint', 1)
  project(t, src.replace('unsubscribe(): void', 'unsubscribe(): Promise<void>'))('lint', 1)
  project(t, src.replace('Cleanup |', 'Missing |'))('lint', 2)
})
test('narrowing an indexed tuple union keeps all matching alternatives', t => {
  const src = `interface NoList { kind: 'none' }
    interface Value { kind: 'field'; data: Record<string, unknown> }
    interface Other { kind: 'other'; data: Promise<void> }
    type First<T> = T[0];
    type WithList<T> = Omit<First<T>, 'list'> & { readonly list: T };
    function visit(x: NoList | WithList<readonly [Other, ...(Other | Value)[]]>) {
      if ('list' in x) { for (const v of x.list) { if (v.kind === 'field') { Object.assign({}, v.data); } } }
    }`
  project(t, src)('lint', 0)
  project(t, src.replace('Record<string, unknown>', 'Promise<void>'))('lint', 1)
  project(t, src.replace('Record<string, unknown>', 'Missing'))('lint', 2)
  project(t, src.replace("=== 'field'", "=== 'other'"))('lint', 1)
})
test('forward const calls retain the result of the receiver method', t => {
  const src = 'interface Factory { make(): { done(): void } } function f(x: Factory) { function close() { sub.done(); } const sub = x.make(); }'
  project(t, src)('lint', 0)
  project(t, src.replace('done(): void', 'done(): Promise<void>'))('lint', 1)
  project(t, src.replace('x: Factory', 'x: Missing'))('lint', 2)
})
test('forward const arrow signatures distinguish explicit promise results', t => {
  const src = 'function f() { g(); } const g = (): void => {};'
  project(t, src)('lint', 0)
  project(t, src.replace('void => {}', 'Promise<void> => Promise.resolve()'))('lint', 1)
  project(t, src.replace('void', 'Missing'))('lint', 2)
})
test('fluent methods retain the receiver including thenable uncertainty', t => {
  const src = 'class Chain<T> { add(value: T): this { return this } } function use(c: Chain<number>) { c.add(0); }'
  project(t, src)('lint', 0)
  project(t, src.replace('add(value', 'then(f: () => void) {} add(value'))('lint', 2)
  project(t, src.replace(': this', ': Promise<this>'))('lint', 1)
})
test('DOM receivers, listeners and insertion results', t => {
  const src = 'const e = document.createElement("button"); e.setAttribute("k","v"); document.head.appendChild(e); e.remove(); function f(ev: MouseEvent) { ev.preventDefault(); }'
  project(t, src)('lint', 0)
  project(t, src, {}, { compilerOptions: { lib: ['ES2022'] } })('lint', 2)
  project(t, 'interface HTMLElement { remove(): Promise<void> } function f(x: HTMLElement) { x.remove(); }')('lint', 1)
  project(t, 'declare const document: { head: { appendChild(x: unknown): Promise<void> } }; document.head.appendChild(1);')('lint', 1)
  project(t, 'document.head.appendChild(mystery());')('lint', 2)
  project(t, 'document.head.appendChild(Promise.resolve());')('lint', 1)
})
test('stream readers and writers distinguish promises from releaseLock', t => {
  const src = 'async function f(r: ReadableStream, w: WritableStream<Uint8Array>, res: Response) { const reader = r.getReader(); const writer = w.getWriter(); reader.releaseLock(); writer.releaseLock(); await reader.cancel(); await writer.write(new Uint8Array()); await writer.close(); await r.pipeTo(w); await res.body?.cancel(); }'
  project(t, src)('lint', 0)
  const { reports } = project(t, src.replaceAll('await ', ''))('lint', 1, '--json')
  assert.equal(reports.length, 5)
  project(t, 'class ReadableStream { getReader(): Missing { throw 0 } } new ReadableStream().getReader().releaseLock();')('lint', 2)
  project(t, 'const s = new WritableStream(); s.getWriter().close();')('lint', 1)
})
test('crypto retains the input type and respects a local declaration', t => {
  project(t, 'crypto.getRandomValues(new Uint8Array(8));')('lint', 0)
  project(t, 'declare const crypto: { getRandomValues(x: unknown): Promise<void> }; crypto.getRandomValues(0);')('lint', 1)
  project(t, 'crypto.getRandomValues(missing());')('lint', 2)
})
test('labels and type literals never conceal nested statements', t => {
  const src = 'class C { get x(): Array<{ v: number }> { return []; } } top: for (const n of [1]) { if (n) { break top; } }'
  project(t, src)('lint', 0)
  project(t, src.replace('break top;', 'Promise.resolve(); break top;'))('lint', 1)
  project(t, src.replace('return [];', 'Promise.resolve(); return [];'))('lint', 1)
  project(t, src.replace('break top;', 'missing(); break top;'))('lint', 2)
})
test('typed callbacks retain method declaration context through nested calls', t => {
  const src = 'import { Doc } from "./doc"; function f(doc: Doc) { doc.indented((d) => { d.indented((child) => { child.write(); }); }); }'
  const files = text => ({'src/doc.ts': 'export class Doc { indented(fn: (d: Doc) => void) { fn(this); } write(): ' + text + ' { throw 1; } }'})
  project(t, src, files('void'))('lint', 0)
  project(t, src, files('Promise<void>'))('lint', 1)
  project(t, src, files('Missing'))('lint', 2)
  project(t, src.replace('(child)', '(child: Missing)'), files('void'))('lint', 2)
})
test('assign from a partially declared union needs a plain surviving field', t => {
  const src = "interface Base<T> { kind: 'info'; type: string } interface Info<T> extends Base<T> { data: T } function f(x: Base<number> | Info<Record<string, unknown>>) { Object.assign({}, x.data); }"
  project(t, src)('lint', 0)
  project(t, src.replace('Record<string, unknown>', 'Promise<void>'))('lint', 2)
  project(t, src.replace('Record<string, unknown>', 'Missing'))('lint', 2)
  project(t, src.replace('type: string', 'data: Promise<void>'))('lint', 1)
})
test('platform member tables are gated on the declared receiver', t => {
  const src = 'function f(s: CSSStyleSheet, c: Cache, e: EventSource, form: HTMLFormElement) { s.insertRule("a{}"); e.close(); e.addEventListener("event", () => {}); form.dispatchEvent(new Event("foo")); c.put("k", new Response()); }'
  project(t, src)('lint', 1)
  project(t, src.replace('c.put', 'void c.put'))('lint', 0)
  project(t, src.replace('CSSStyleSheet', 'Missing'))('lint', 2)
  project(t, 'interface EventSource { close(): Promise<void> } function f(e: EventSource) { e.close(); }')('lint', 1)
})
test('factory result infers a later callback and a nested assignment', t => {
  const factory = 'export interface Factory<T> { init(x: T): void } export declare function make<T>(name: string, init: (x: T) => void): Factory<T>;'
  const src = `import * as api from "./factory";
    interface Payload { issues: { push(n: number): void } }
    interface Schema { internals: { parse(p: Payload): void } }
    const s: api.Factory<Schema> = api.make("s", (x) => { x.internals.parse = (p) => { p.issues.push(0); }; });`
  const files = { 'src/factory.ts': factory }
  project(t, src, files)('lint', 0)
  project(t, src.replace('number): void', 'number): Promise<void>'), files)('lint', 1)
  project(t, src.replace('(x) =>', '(x: Missing) =>'), files)('lint', 2)
  project(t, src.replace('api.make', 'missing'), files)('lint', 2)
  project(t, src, { 'src/factory.ts': factory.replace('Factory<T>;', 'Factory<string>;') })('lint', 2)
})
test('later callback arguments use their own signature', t => {
  const src = 'function visit(a: number, cb: (arg: { run(): void }) => void) {} visit(1, (x) => { x.run(); });'
  project(t, src)('lint', 0)
  project(t, src.replace('run(): void', 'run(): Promise<void>'))('lint', 1)
  project(t, src.replace('run(): void', 'run(): Missing'))('lint', 2)
  project(t, src.replace('(x)', '(x: Missing)'))('lint', 2)
})
test('callback variable annotations are scoped to the actual initializer', t => {
  const src = 'type Fn = (arg: { run(): void }) => void; const f: Fn = (arg) => { arg.run(); };'
  project(t, src)('lint', 0)
  project(t, src.replace('run(): void', 'run(): Promise<void>'))('lint', 1)
  project(t, src.replace('arg.run();', 'other((arg) => { arg.run(); });'))('lint', 2)
})
test('curried callbacks retain the outer lexical parameters', t => {
  const src = 'const f = (x: { run(): void }) => (n: number) => { x.run(); };'
  project(t, src)('lint', 0)
  project(t, src.replace('run(): void', 'run(): Promise<void>'))('lint', 1)
  project(t, src.replace('n: number', 'x: Missing'))('lint', 2)
})
test('namespace arguments are resolved in the using module and defaults in the owner', t => {
  const files = {'src/defs.ts': 'interface Job { run(): void } export interface Box<T = Job> { item: T }'}
  const src = 'import type * as defs from "./defs"; interface Job { run(): Promise<void> } function f(x: defs.Box<Job>, y: defs.Box) { x.item.run(); y.item.run(); }'
  assert.equal(project(t, src, files)('lint', 1, '--json').reports.length, 1)
  project(t, src.replace('Box<Job>', 'Box<Missing>'), files)('lint', 2)
})
test('large typed module still diagnoses its last statement', t => {
  const src = Array.from({length: 850}, (_, i) => `function f${i}(x: [number, string, number]): void {}`).join('\n')
  project(t, src + '\nPromise.resolve(1);')('lint', 1)
  project(t, src + '\nmissing();')('lint', 2)
})
test('indexed type and chained assertion keep the final result', t => {
  const src = 'interface State { jobs: { go(): void } } function f(x: State["jobs"]) { x.go(); } const v = 1 as unknown as { go(): void }; v.go();'
  project(t, src)('lint', 0)
  assert.equal(project(t, src.replaceAll('go(): void', 'go(): Promise<void>'))('lint', 1, '--json').reports.length, 2)
  project(t, src.replace('jobs: { go(): void }', 'jobs: Missing'))('lint', 2)
})
test('this parameters and classes with array fields', t => {
  const src = 'class Writer { items: number[] = []; async run(): Promise<Writer> { return this; } } function f(this: { items: number[] }) { this.items.push(1); } async function g(w: Writer) { await w.run(); }'
  project(t, src)('lint', 0)
  project(t, src.replace('await ', ''))('lint', 1)
  project(t, src.replace('items: number[] = [];', '["then"](f: () => void) {}'))('lint', 2)
  project(t, src.replace('this: { items: number[] }', 'this: { items: {push(x:number):Promise<void>} }'))('lint', 1)
})
test('array callbacks bind destructured fields only at the direct call', t => {
  const src = 'interface Job<T> { run: () => void } function f(jobs: ReadonlyArray<Job<number>> | null) { jobs?.forEach(({run}) => { run(); }); }'
  project(t, src)('lint', 0)
  project(t, src.replace('=> void', '=> Promise<void>'))('lint', 1)
  project(t, src.replace('run();', 'nested(({run}) => { run(); });'))('lint', 2)
  project(t, src.replace('=> void', '=> Missing'))('lint', 2)
})
test('primitive overloads can agree on plainness without agreeing on type', t => {
  const src = 'function f(x: number): string; function f(x: number, y: boolean): string | null; function f(x: number, y?: boolean) { return "x"; } f(1, true);'
  project(t, src)('lint', 0)
  project(t, src.replace('string | null', 'Promise<string>'))('lint', 2)
})
test('boolean-literal fallback of a guarded callback', t => {
  const src = 'function f(cb: false | (() => void) | undefined) { if (cb) { cb(); } }'
  project(t, src)('lint', 0)
  project(t, src.replace('void', 'Promise<void>'))('lint', 1)
  project(t, src.replace('void', 'Missing'))('lint', 2)
})
test('only false is removed from a boolean fallback in the true branch', t => {
  for (const other of ['true', 'boolean', 'Missing'])
    project(t, `function f(cb: ${other} | (() => void) | undefined) { if (cb) { cb(); } }`)('lint', 2)
})
test('object shorthand and non-callable then aliases', t => {
  const src = 'type Entry = { then?: boolean | Entry; data?: string[] }; function f(x: Entry) { x; } const run = () => {}; const obj = { run }; obj.run();'
  project(t, src)('lint', 0)
  project(t, src.replace('run = ()', 'run = async ()'))('lint', 1)
  project(t, src.replace('boolean | Entry', 'Missing'))('lint', 2)
  project(t, src.replace('boolean | Entry', '(cb: () => void) => void'))('lint', 2)
})
test('a scoped array call uses the element type through non-null access', t => {
  const src = 'function f(h: Headers) { const text = h.get("x"); if (text) { text.split(",").map((x) => x.trim()).forEach((s) => { h.delete(s); }); } }'
  project(t, src)('lint', 0)
  project(t, src.replace('h.delete(s);', 'Promise.resolve(s);'))('lint', 1)
  project(t, src.replace('Headers', 'Missing'))('lint', 2)
})
test('named re-export preserves the class method result', t => {
  const files = {'src/barrel.ts': 'export { Router } from "./lib";', 'src/lib.ts':'export class Router<T> { add(x: T) { void [x].map(() => { return x; }); } }'}
  const src = 'import { Router } from "./barrel"; const r = new Router<number>(); r.add(1);'
  project(t, src, files)('lint', 0)
  project(t, src, {...files,'src/lib.ts':files['src/lib.ts'].replace('add(x:', 'async add(x:')})('lint', 1)
  const inferred = files['src/lib.ts'].replace('}); }', '}); return Promise.resolve(); }')
  project(t, src, {...files,'src/lib.ts':inferred})('lint', 2)
  project(t, src, {...files,'src/lib.ts':inferred.replace('add(x: T)', 'add(x: T): Promise<void>')})('lint', 1)
  project(t, src, {...files,'src/lib.ts':files['src/lib.ts'].replace('void [x]', '[x]')})('lint', 2)
  project(t, src, {...files,'src/barrel.ts':'export { Other as Router } from "./other"; export * from "./lib";','src/other.ts':'export class Other<T> { async add(x:T) {} }'})('lint', 2)
  project(t, src, {...files,'src/barrel.ts':'export { Router } from "./absent";'})('lint', 2)
})
test('generic overloaded tuple slots need compatible call results', t => {
  const src = 'type Fn<T> = (arg: T) => void; type Use = { <T>(x: T): [T, Fn<T>]; <T>(): [T, Fn<T>]; }; declare const use: Use; const [value, set] = use(1); set(2);'
  project(t, src)('lint', 0)
  project(t, src.replace('=> void', '=> Promise<void>'))('lint', 1)
  project(t, src.replace('Fn<T>]; };', '() => Promise<void>]; };'))('lint', 2)
  project(t, src.replace('set(2);', 'value;'))('lint', 2)
})
test('typed callback aliases keep the module and result', t => {
  const files = { 'src/api.ts': 'type Fn<T> = (job: { run(): T }) => void; export declare function visit<T>(fn: Fn<T>): void;' }
  const src = 'import { visit } from "./api"; type Fn<T> = () => void; visit<Promise<void>>((job) => { job.run(); });'
  project(t, src, files)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'), files)('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'), files)('lint', 2)
})
test('nullable receivers preserve all concrete alternatives', t => {
  const src = 'function f(h: Headers, opt: Headers | undefined, a: Set<string>, b: Set<string>) { const x = opt ?? h; x.append("a","b"); const y = a ?? b; y.add("x"); }'
  project(t, src)('lint', 0)
  project(t, src.replace('opt: Headers', 'opt: Missing'))('lint', 2)
  project(t, src.replace('a: Set<string>', 'a: Missing'))('lint', 2)
})
test('nested replacement invalidates an impossible field', t => {
  project(t, 'interface Input<T> { issues?: undefined } function f(x: Input<number>) { if (x.issues) { if (true) { x.issues = other; x.issues.push(0); } } }')('lint', 2)
})
test('void alias ends before a declaration without a semicolon', t => {
  const src = 'type SetValue<T> = (value: T | (() => T)) => void\nconst other = 0\ntype Use = { <T>(x:T): [T, SetValue<T>]\n<T = undefined>(): [T | undefined, SetValue<T | undefined>] }\ndeclare const use: Use; const [,set] = use(1); set(3);'
  project(t, src)('lint', 0)
  project(t, src.replace('=> void', '=> Promise<void>'))('lint', 1)
  project(t, src.replace('=> void', '=> Missing'))('lint', 2)
})
test('generator function value still visits its body', t => {
  const src = 'declare function id<T>(x: T): T; id(function* () { yield 1; });'
  project(t, src)('lint', 0)
  project(t, src.replace('yield 1;', 'Promise.resolve(); yield 1;'))('lint', 1)
  project(t, src.replace('yield 1;', 'unknownCall();'))('lint', 2)
})
test('generic curried callbacks retain their outer array', t => {
  const src = 'const f = <T>(values: T[]): Function => () => { values.pop(); };'
  project(t, src)('lint', 0)
  project(t, src.replace('T[]', 'Promise<void>[]'))('lint', 1)
  project(t, src.replace('T[]', 'Missing[]'))('lint', 2)
})
test('guarded fields inside a loop retain independent diagnostics', t => {
  const src = 'interface Input<T> { issues?: undefined } function f(x: Input<number>) { if (x.issues) { for (const i of [1]) { x.issues.push(i); } } }'
  project(t, src)('lint', 0)
  project(t, src.replace('push(i);', 'push(i); Promise.resolve();'))('lint', 1)
})
test('a generic array result permits push but does not certify its elements', t => {
  const src = 'const wrap = <T>(x:T): T[] => [x]; const xs = wrap(Promise.resolve()); xs.push(Promise.resolve());'
  project(t, src)('lint', 0)
  project(t, src.replace('xs.push(Promise.resolve());', 'xs.pop();'))('lint', 2)
  project(t, src.replace('T[] => [x]', 'T[] => { Promise.resolve(); return [x]; }'))('lint', 1)
})
test('argument object after a ternary arrow is not a function body', t => {
  const src = 'declare function f(a: any,b: any): void; f(flag ? (v) => (v) : other, { value: options });'
  project(t, src)('lint', 0)
  project(t, src.replace('value: options', 'value: () => { Promise.resolve(); }'))('lint', 1)
})
test('array normalization only proves the outer shape', t => {
  const src = 'function f(x: unknown) { const items = Array.isArray(x) ? x : [x]; items.forEach(() => {}); }'
  project(t, src)('lint', 0)
  project(t, src.replace('items.forEach(() => {})', 'items.pop()'))('lint', 2)
  project(t, src.replace('x: unknown', 'x: unknown, Array: any'))('lint', 2)
  project(t, src.replace('() => {}', '() => { Promise.resolve(); }'))('lint', 1)
})
test('filter on a mapped array preserves element uncertainty', t => {
  const src = 'const xs = [1].map((v) => { return missing(v); }).filter(Boolean); xs.unshift(1);'
  project(t, src)('lint', 0)
  project(t, src.replace('xs.unshift(1)', 'xs.pop()'))('lint', 2)
  project(t, src.replace('missing(v)', 'Promise.resolve(v)').replace('xs.unshift(1)', 'xs.pop()'))('lint', 1)
})
test('typed array element aliases and labelled tuple indices', t => {
  const src = 'interface It { pull(): void } const xs: Array<[job: It, result: unknown]> = []; let entry: (typeof xs)[number] | null = null; entry = xs.shift()!; entry[0].pull();'
  project(t, src)('lint', 0)
  project(t, src.replace('pull(): void', 'pull(): Promise<void>'))('lint', 1)
  project(t, src.replace('job: It', 'job: Missing'))('lint', 2)
})
test('typed set iterator values reach nested async map', t => {
  const src = 'interface It { destroy(): Promise<void> } const items = new Set<It>(); async function f() { await Promise.all(Array.from(items.values()).map(async (it) => { await it.destroy(); })); }'
  project(t, src)('lint', 0)
  project(t, src.replace('await it', 'it'))('lint', 1)
  project(t, src.replace('Set<It>', 'Set<Missing>'))('lint', 2)
})
test('deferred record projection uses the declared callback result', t => {
  const src = 'import { make } from "./defer"; const job = make(); job.resolve();'
  const lib = 'export function make<T = void>() { let resolve: () => void; const promise = new Promise<T>((r) => { resolve = () => {}; }); return { promise, resolve: resolve! }; }'
  const files = { 'src/defer.ts':lib }
  project(t, src, files)('lint', 0)
  project(t, src.replace('resolve()', 'promise'), files)('lint', 1)
  project(t, src, { 'src/defer.ts':lib.replace('=> void;', '=> Promise<void>;') })('lint', 1)
  project(t, src, { 'src/defer.ts':lib.replace('=> void;', '=> Missing;') })('lint', 2)
  project(t, src, { 'src/defer.ts':lib.replace('let resolve', 'if (flag) return other; let resolve') })('lint', 2)
})
test('generic return records require a known method', t => {
  const src = 'function make<T,U>() { function pull() {} return { pull }; } type Item<T,U> = ReturnType<typeof make<T,U>>; declare const item: Item<number,string>; item.pull();'
  project(t, src)('lint', 0)
  project(t, src.replace('function pull', 'async function pull'))('lint', 1)
  project(t, src.replace('typeof make', 'typeof missing'))('lint', 2)
})
test('rest callback binding does not erase the other fields', t => {
  const src = 'interface Job { run(): Promise<void> } declare const jobs: Job[]; const rows = jobs.map(({run, ...rest}) => { return { rest }; });'
  project(t, src)('lint', 0)
  project(t, src.replace('return { rest }', 'run(); return { rest }'))('lint', 1)
  project(t, src.replace('return { rest }', 'rest.unknown(); return { rest }'))('lint', 2)
})
test('indexed declaration lookup checks full names and module boundaries', t => {
  const files = { 'src/api.ts': 'export interface Job { run(): Promise<void> } export interface Jab { run(): void }' }
  const src = 'import type { Job, Jab } from "./api"; declare const job: Job; declare const jab: Jab; jab.run(); job.run();'
  assert.deepEqual(project(t, src, files)('lint', 1, '--json').reports.map(r => r.column), [src.indexOf('job.run()') + 1])
  project(t, src.replace('job: Job', 'job: Jeb'), files)('lint', 2)
})
test('namespace declarations retain executable initializers and invalid bodies', t => {
  const src = 'export namespace N { export type A = number; export const f = (a: A) => { void a; }; }'
  project(t, src)('lint', 0)
  project(t, src.replace('void a;', 'Promise.resolve(a);'))('lint', 1)
  project(t, src.replace('void a;', 'unresolved();'))('lint', 2)
  project(t, src.replace('void a;', 'const = ;'))('lint', 2)
})
test('class string index signatures keep method diagnostics', t => {
  const src = 'class E extends Error { [key: string]: unknown; constructor() { super(); void 1; } }'
  project(t, src)('lint', 0)
  project(t, src.replace('void 1;', 'Promise.resolve(1);'))('lint', 1)
  project(t, src.replace('void 1;', 'unresolved();'))('lint', 2)
  project(t, src.replace('key: string', 'key: string = fail()'))('lint', 2)
})
test('inherited error interfaces require plain unshadowed ancestors', t => {
  const src = 'interface Parent<T> extends Error { issues: T[] } interface Child<T> extends Parent<T> {} function f(e: Child<number>) { Object.defineProperty(e,"p",{value: 1}); }'
  project(t, src)('lint', 0)
  project(t, src.replace('issues: T[]', 'then(f: () => void): void'))('lint', 2)
  project(t, 'interface Error { then(f: () => void): void } ' + src)('lint', 2)
  project(t, src.replace('extends Error', 'extends Missing'))('lint', 2)
  project(t, src.replace('extends Error', 'extends Child<T>'))('lint', 2)
})
test('curried callbacks in later arguments inherit only their own context', t => {
  const src = 'interface Subject { work(): void } function apply(k: string, make: (x: Subject) => unknown): void {} apply("a", (x) => (y: any) => { x.work(); });'
  project(t, src)('lint', 0)
  project(t, src.replace('work(): void', 'work(): Promise<void>'))('lint', 1)
  project(t, src.replace('x: Subject', 'x: Missing'))('lint', 2)
  project(t, src.replace('(y: any)', '(x: Missing)'))('lint', 2)
})
test('recursive boolean schema alias cannot supply a callable then', t => {
  const src = 'type Child = boolean | Schema; type Schema = { [key:string]: unknown; kind?: "obj" | "array"; then?: Child; items?: Child[] }; declare function build(): Schema; build();'
  project(t, src)('lint', 0)
  for (const other of ['Missing', '((f: () => void) => void)'])
    project(t, src.replace('boolean', other))('lint', 2)
  project(t, src.replace('build(): Schema', 'build(): Promise<Schema>'))('lint', 1)
})
test('array guard after early return preserves the callable element', t => {
  const src = 'type Hook = () => void | Promise<void>; function f(hooks: Hook | Hook[]) { if (!Array.isArray(hooks)) { return; } for (const hook of hooks) { hook(); } }'
  project(t, src)('lint', 1)
  project(t, src.replace('void | Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('void | Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('hooks: Hook', 'Array: any, hooks: Hook'))('lint', 2)
})
test('loops retain a numeric index before later declarators', t => {
  const src = 'class R { #routes: [string, string][] = []; run() { for (let i=0, n=this.#routes.length;i<n;i++) { const [key,value] = this.#routes[i]; const parts = value.split("/"); parts.pop(); } } }'
  project(t, src)('lint', 0)
  project(t, src.replace('[string, string]', '[string, Promise<void>]').replace('const parts = value.split("/"); parts.pop();', 'value;'))('lint', 1)
  project(t, src.replace('[string, string]', '[string, Missing]'))('lint', 2)
})
test('computed fields use the same constant on both sides', t => {
  const src = 'const key = "value"; interface State { seen: WeakSet<object> | undefined } type Input = { [key]?: State }; function f(x: Input) { const s = x[key]; s.seen!.add({}); }'
  project(t, src)('lint', 0)
  project(t, src.replace('WeakSet<object>', '{ add(x:object): Promise<void> }'))('lint', 1)
  project(t, src.replace('f(x: Input)', 'f(x: Input, key: string)'))('lint', 2)
})
test('imported unique symbol fields require their originating declaration', t => {
  const lib = 'export const key: unique symbol = Symbol(); export const tag: unique symbol = Symbol(); export interface Item { [key]: Item[]\n[tag]: string }'
  const files = {'src/lib.ts':lib}
  const src = 'import { key, tag } from "./lib"; import type { Item as Data } from "./lib"; function f(x: Data) { x[key].forEach(({[tag]: s}) => { void s; }); }'
  project(t, src, files)('lint', 0)
  project(t, src.replace('void s;', 'Promise.resolve(s);'), files)('lint', 1)
  project(t, src.replace('void s;', 's();'), files)('lint', 2)
  project(t, src.replace('x: Data', 'x: Data, key: symbol'), files)('lint', 2)
  project(t, src.replace('key, tag', 'tag').replace('function f', 'import { key } from "./other"; function f'), {...files,'src/other.ts':'export const key: unique symbol = Symbol();'})('lint', 2)
  project(t, src.replace('x[key].forEach(({[tag]: s}) => { void s; })', 'x[key].pop()'), {'src/lib.ts':lib.replace('Item[]', 'Promise<void>[]')})('lint', 1)
})
test('direct import remains available alongside a re-export from the same module', t => {
  const src = 'import { run } from "./lib"; export { a } from "./lib"; run();'
  const lib = 'export function run(): void {} export const a = 1;'
  project(t, src, {'src/lib.ts':lib})('lint', 0)
  project(t, src, {'src/lib.ts':lib.replace('void', 'Promise<void>')})('lint', 1)
  project(t, src, {'src/lib.ts':lib.replace('void', 'Missing')})('lint', 2)
})
test('built-in string split with a regular expression', t => {
  const src = 'const re = /a/; const parts = "a,b".split(re); parts.pop();'
  project(t, src)('lint', 0)
  project(t, src.replace('/a/', 'missing'))('lint', 2)
  project(t, src.replace('"a,b".split(re)', '[Promise.resolve()]'))('lint', 1)
})
test('a fresh object field is available for the immediately guarded push', t => {
  const src = 'interface Input { items?: boolean | { list: number[] } } function f(x: Input, values: number[], flag: boolean) { x.items = { list: values }; if (flag) x.items.list!.push(1); }'
  project(t, src)('lint', 0)
  project(t, src.replace('if (flag)', 'x.items = other; if (flag)'))('lint', 2)
  project(t, src.replace('values: number[]', 'values: Missing'))('lint', 2)
  project(t, src.replace('push(1)', 'push(() => { Promise.resolve(); })'))('lint', 1)
})
test('closed aliases preserve plain fields in an exported intersection', t => {
  const lib = 'type Marker = { ok: true; callbacks?: Array<() => void> }; export type Result = string & Marker;'
  const src = 'import type { Result } from "./lib"; function f(r: Result) { Object.assign(r, {}); }'
  project(t, src, {'src/lib.ts':lib})('lint', 0)
  project(t, src, {'src/lib.ts':lib.replace('string &', 'Promise<void> &')})('lint', 1)
  for (const field of ['then', '"then"', '[key]'])
    project(t, src, {'src/lib.ts':lib.replace('ok: true', field + ': (cb: () => void) => void')})('lint', 2)
})
test('explicit promise subtype mapper preserves member and collection effects', t => {
  const files = {'src/api.ts':'export interface Subscription<T> extends Promise<T> { stop: () => void; }'}
  const src = 'import type { Subscription } from "./api"; function make<T>(value: T): Subscription<T> { return missing; } const jobs = [1].map(make); for (const job of jobs) { job.stop(); }'
  project(t, src, files)('lint', 0)
  project(t, src + ' jobs;', files)('lint', 1)
  project(t, src, {'src/api.ts':files['src/api.ts'].replace('=> void', '=> Promise<void>')})('lint', 1)
  project(t, src.replace('.map(make)', '.map(other)'), files)('lint', 2)
})
test('static mapper with a unique asserted result', t => {
  const src = 'interface Sub<T> extends Promise<T> { stop(): void; } class Pool { static make<T>(x: T) { return other as Sub<T>; } static run<T>(items: Iterable<T>) { const xs = Array.isArray(items) ? items : [...items]; const tasks = xs.map(Pool.make); tasks.forEach(({stop}) => { stop(); }); } }'
  project(t, src)('lint', 0)
  project(t, src.replace('stop(): void', 'stop(): Promise<void>'))('lint', 1)
  project(t, src.replace('return other', 'if (cond) return unknown; return other'))('lint', 2)
  project(t, src.replace('items: Iterable<T>', 'items: Iterable<T>, Pool: Missing'))('lint', 2)
})
test('node async storage returns the actual callback result', t => {
  const src = 'import { AsyncLocalStorage } from "node:async_hooks"; const storage = new AsyncLocalStorage<number>(); async function f(next: () => Promise<void>) { await storage.run(1, next); }'
  project(t, src)('lint', 0)
  project(t, src.replace('await ', ''))('lint', 1)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('node:async_hooks', './other'))('lint', 2)
  project(t, src.replace('f(next:', 'f(storage: Missing, next:'))('lint', 2)
  project(t, src.replace('1, next', '...values, next'))('lint', 2)
})
test('constrained factory gives its named returned function the handler type', t => {
  const src = 'interface Client { ready(): void } type Handler = (client: Client) => void; const make = <T extends object = {}>(x:T): Handler => function run(client) { client.ready(); };'
  project(t, src)('lint', 0)
  project(t, src.replace('ready(): void', 'ready(): Promise<void>'))('lint', 1)
  project(t, src.replace('client: Client', 'client: Missing'))('lint', 2)
})
test('instanceof a local class selects its declared instance method', t => {
  const src = 'class NodeView { render(): void {} } function f(x: unknown) { if (x instanceof NodeView) { x.render(); } }'
  project(t, src)('lint', 0)
  project(t, src.replace('render(): void', 'async render(): Promise<void>'))('lint', 1)
  project(t, src.replace('x: unknown', 'x: unknown, NodeView: Missing'))('lint', 2)
  project(t, src.replace('render(): void', 'render(): Missing'))('lint', 2)
})
test('indexed annotations in class fields do not introduce properties', t => {
  const src = 'class C<T> { data: T["x"]; part: List<T["y"]>; pair: Result<[X,Y]>; } declare function run(): Promise<C<any>>; async function f() { await run(); }'
  project(t, src)('lint', 0)
  project(t, src.replace('await ', ''))('lint', 1)
  project(t, src.replace('data: T["x"]', '["then"](f: () => void): void {}'))('lint', 2)
  project(t, src.replace('data: T["x"]', 'data: T\n[key]: unknown'))('lint', 2)
})
test('logical assignment into an array of arrays preserves the element type', t => {
  const src = 'const xs: number[][] = []; const i = 0; const row = (xs[i] ||= []); row.pop();'
  project(t, src)('lint', 0)
  project(t, src.replace('number[][]', 'Promise<void>[][]'))('lint', 1)
  project(t, src.replace('number[][]', 'Missing[][]'))('lint', 2)
  project(t, src.replace('||= []', '||= other'))('lint', 2)
})
test('a single picked property retains a nested function result', t => {
  const src = 'interface Store<T> { slots: Record<string, Job<T>>; extra: Job<T> } type Job<T> = { load: () => Promise<void> }; function f(x: Pick<Store<number>, "slots">, k:string) { const {slots} = x; const job = slots[k]!; job.load(); }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('"slots"', '"extra"'))('lint', 2)
  project(t, 'type Pick<A,B> = unknown; ' + src)('lint', 2)
})
test('returned named functions honor their annotated callback parameters', t => {
  const src = 'type Call<T> = (x:T, opts?: {onDone?: () => void}) => Missing; function factory() { return function inner<T extends object>(x:T): Call<T> { return function invoke(value, options) { options?.onDone?.(); return other; }; }; }'
  project(t, src)('lint', 0)
  project(t, src.replace('() => void', '() => Promise<void>'))('lint', 1)
  project(t, src.replace('() => void', '() => UnknownResult'))('lint', 2)
  project(t, src.replace('options)', 'options: Unknown)'))('lint', 2)
  project(t, src + ' declare const call: Call<number>; call(1);')('lint', 2)
})
test('instanceof does not erase a derived promise override', t => {
  const src = 'class Base { run(): void {} } class Child extends Base { async run(): Promise<void> {} } function f(x: Child) { if (x instanceof Base) { x.run(); } }'
  project(t, src)('lint', 1)
  project(t, src.replace('async run(): Promise<void>', 'run(): Missing'))('lint', 2)
})
test('a this parameter takes no callback argument position', t => {
  const src = 'function visit(this: void, a: (run: () => void) => void, b: (run: () => Promise<void>) => void) {} visit(() => {}, (run) => { run(); });'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
})
test('a fresh record does not erase a declared custom push', t => {
  const src = 'interface Input { items: { list: { push(n: number): Promise<void> } } } function f(x: Input, values: number[], flag: boolean) { x.items = { list: values }; if (flag) x.items.list!.push(1); }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
})
for (const row of readFileSync(join(import.meta.dirname, 'pick.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [order, key, result] = row.split('\t')
  test('projected Pick ' + row, t => {
    const ret = { sync: 'void', promise: 'Promise<void>', unknown: 'Missing' }[result]
    const keys = order === 'first' ? '"run" | "data"' : '"data" | "run"'
    const src = `interface Job<T> { run?: () => ${ret}; data: T; other(): void } function f(j: Pick<Job<number>, ${keys}>) { j.${key === 'included' ? 'run' : 'other'}?.(); }`
    project(t, src)('lint', key === 'excluded' || result === 'unknown' ? 2 : Number(result === 'promise'))
  })
}
test('stream transforms preserve cancellation and nested diagnostics', t => {
  const src = 'const s = new ReadableStream().pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string,string>({ transform() {} })); s.cancel().catch(() => {});'
  project(t, src)('lint', 0)
  project(t, src.replace('.catch(() => {})', ''))('lint', 1)
  project(t, src.replace('transform() {}', 'transform() { Promise.resolve(); }'))('lint', 1)
  project(t, 'class TransformStream {} ' + src)('lint', 2)
  project(t, src.replace('new TextDecoderStream()', 'other'))('lint', 2)
})
test('async delegation distinguishes completion and yielded values', t => {
  const src = 'async function* source(): AsyncIterable<number, void> { yield 1; } async function* sink() { yield* source(); }'
  project(t, src)('lint', 0)
  project(t, src.replace(', void', ', Promise<void>[]'))('lint', 1)
  project(t, src.replace(', void', ', Missing'))('lint', 2)
  project(t, src.replace('yield 1;', 'Promise.resolve(); yield 1;'))('lint', 1)
})
test('delegation uses the standard iterator completion default only when omitted', t => {
  const src = 'async function* source(): AsyncIterableIterator<number> { yield 1; } async function* sink() { yield* source(); }'
  project(t, src)('lint', 0)
  project(t, src.replace('number>', 'number, Missing>'))('lint', 2)
  project(t, src.replace('number>', 'number, Promise<void>[]>'))('lint', 1)
  project(t, src.replace('yield 1;', 'Promise.resolve(); yield 1;'))('lint', 1)
})
test('Map values preserve the lexical factory return', t => {
  const src = 'function f() { const m = new Map<number, ReturnType<typeof make>>(); function make() { const obj = { close: () => {}, visit: () => { obj.close(); } }; return obj; } for (const value of m.values()) { value.close(); } m.get(1)!.close(); }'
  project(t, src)('lint', 0)
  const { reports } = project(t, src.replace('close: ()', 'close: async ()'))('lint', 1, '--json')
  assert.equal(reports.length, 3)
  project(t, src.replace('close: () => {}', 'close: () => missing()'))('lint', 2)
  project(t, src.replace('function make', 'm.get(0)!.close(); function make'))('lint', 2)
  project(t, src.replace('value.close()', 'const make = () => ({}); value.close(); m.get(0)!.close()'))('lint', 2)
})
test('explicit type arguments preserve a stream factory result', t => {
  const src = 'function make<T>() { return new ReadableStream<T>(); } const s = make<number>(); s.cancel();'
  project(t, src)('lint', 1)
  project(t, src.replace('s.cancel()', 's.cancel().catch(() => {})'))('lint', 0)
  project(t, src.replace('new ReadableStream<T>()', 'unknown()'))('lint', 2)
})
test('imported generic callback wrapper returns its callback result', t => {
  const files = { 'src/lib.ts': 'export const run = <T>(fn: () => T): T => fn();' }
  const src = 'import {run} from "./lib"; run(async () => {});'
  project(t, src, files)('lint', 1)
  project(t, src.replace('async ', ''), files)('lint', 0)
  project(t, src.replace('async () => {}', '() => missing()'), files)('lint', 2)
  project(t, src.replace('async () => {}', '...args'), files)('lint', 2)
})
test('check validates star forwarding without suppressing either module', t => {
  const src = 'export * from "./lib";'
  const files = { 'src/lib.ts': 'export const n = 1;' }
  project(t, src, files)('check', 0)
  const error = 'export const bad: number = "wrong";'
  for (const root of [false, true]) {
    const { reports } = project(t, src + (root ? error : ''), { 'src/lib.ts': root ? files['src/lib.ts'] : error })('check', 1, '--json')
    assert.deepEqual(reports.map(r => [r.code, r.fileName.endsWith('/main.ts')]), [[2322, root]])
  }
  project(t, src, { 'src/lib.ts': 'const hidden = 1;' })('check', 2)
  project(t, src + 'export * from "./other";', { ...files, 'src/other.ts': files['src/lib.ts'] })('check', 2)
  project(t, 'export * from "./main";')('check', 2)
  project(t, src)('check', 2)
})
test('primitive const object assertions preserve readonly properties', t => {
  const src = 'export const v = { major: 1, patch: 3 as number } as const;'
  project(t, src)('check', 0)
  project(t, src + 'v.patch = 4;')('check', 2)
  project(t, src.replace('3 as number', '"bad" as number'))('check', 2)
  project(t, src.replace('3 as number', 'missing'))('check', 2)
  project(t, src + 'const invalid: string = v.patch;')('check', 1)
})
test('fixed tuple spreads retain promise alternatives through an annotated async map', t => {
  const src = 'type Pair<T> = [undefined,T] | [string,undefined]; async function f(xs: number[]) { interface Ok { task?: () => Promise<void> } type Row = [...Pair<Ok>, flag: boolean]; const rows = xs.map(async (x): Promise<Row> => { throw x; }); const [err, item] = await rows[0]!; item?.task?.(); }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('[string,undefined]', '[string]'))('lint', 2)
  project(t, src.replace('[string,undefined]', '[string,...number[]]'))('lint', 2)
  project(t, src.replace('throw x;', 'Promise.resolve(); throw x;').replace('Promise<void>', 'void'))('lint', 1)
})
test('curried implementations require a common overload callback', t => {
  const src = 'type Handler<T> = (x:T, done: () => Promise<void>) => unknown; interface Factory { <E extends object>(n:number): Handler<E>; <E extends object>(s:string): Handler<E>; } const factory: Factory = (arg) => async (x, next) => { next(); };'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('next();', 'await next();'))('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('Handler<E>', 'Other<E>'))('lint', 2)
  project(t, src.replace('x, next', 'x, next: Missing'))('lint', 2)
})
test('indexed constructor constraints resolve a namespace instance', t => {
  const src = 'import type {Api} from "./lib"; interface Config { ctor: Api.Ctor; } function f<T extends Config>(x: T) { const instance = x as InstanceType<T["ctor"]>; instance.close(); }'
  const lib = 'export namespace Api { type Maker<U> = new (arg:U) => Client; export interface Client { close: () => Promise<void>; } export type Ctor = Maker<any>; }'
  const run = (source, code, status) => project(t, source, { 'src/lib.ts': code })('lint', status)
  run(src, lib, 1)
  run(src, lib.replace('Promise<void>', 'void'), 0)
  run(src, lib.replace('Promise<void>', 'Missing'), 2)
  run(src, lib + ' export namespace Api { export interface Client { extra: string } }', 2)
  run(src.replace('"ctor"', '"other"'), lib, 2)
  run('type InstanceType<T> = unknown; ' + src, lib, 2)
})
test('await using keeps the identity component of a resource factory', t => {
  const config = { compilerOptions: { strict: true, lib: ['ES2023', 'ESNext.Disposable'] } }
  const lib = 'export function wrap<T>(value:T, dispose:()=>Promise<void>): T & AsyncDisposable { throw 0; }'
  const src = 'import {wrap} from "./lib"; const factory = () => { return wrap({ read() { return missing(); }, async refresh() {} }, async () => {}); }; async function f() { await using obj = factory(); await obj.refresh(); }'
  const run = (source, code, status) => project(t, source, { 'src/lib.ts': code }, config)('lint', status)
  run(src, lib, 0)
  run(src.replace('await obj', 'obj'), lib, 1)
  run(src.replace('obj.refresh', 'obj.read'), lib, 2)
  run(src.replace('refresh() {}', 'refresh() { Promise.resolve(); }'), lib, 1)
  run(src, lib.replace('T & AsyncDisposable', 'Other'), 2)
  project(t, src, { 'src/lib.ts': lib })('lint', 2)
})
test('explicit generic results can come from a factory parameter', t => {
  const src = 'function get<T>(key:string, make:()=>T): T { return make(); } get<number[]>("a", () => []).push(1);'
  project(t, src)('lint', 0)
  project(t, src.replace('number[]', 'Promise<void>[]').replace('push(1)', 'pop()'))('lint', 1)
  project(t, src.replace('number[]', 'Missing'))('lint', 2)
  project(t, src.replace('number[]', 'number[],string'))('lint', 2)
  project(t, src.replace('get<T>', 'get'))('lint', 2)
})
test('mapping a possibly empty tuple retains callback effects', t => {
  const src = 'interface A { items: string[] } interface B { items: [] } function f(x:A|B) { x.items.map((s) => s); }'
  project(t, src)('lint', 0)
  project(t, src.replace('(s) =>', 'async (s) =>'))('lint', 1)
  project(t, src.replace('=> s', '=> missing()'))('lint', 2)
  project(t, src.replace('items: []', 'items: Missing'))('lint', 2)
  project(t, src.replace('items: []', 'items: {map():Promise<void>}'))('lint', 2)
})
test('constrained parameter reads use declared fields before a dynamic index', t => {
  const src = 'type Base = { state: { id: number; [k:string]: any } }; function f<T extends Base, D = T["state"]>(x:T) { x.state.jobs.add(1); }'
  project(t, src)('lint', 0)
  project(t, src.replace('id: number', 'jobs: {add(n:number): Promise<void>}'))('lint', 1)
  project(t, src.replace('id: number', 'jobs: Missing'))('lint', 2)
  project(t, src.replace('[k:string]: any', ''))('lint', 2)
})
test('a guarded conjunction selects the collection only on truthy reads', t => {
  const src = 'function f(flag: Missing) { const s = flag && new WeakSet<object>(); function visit() { if (s) { s.add({}); } } }'
  project(t, src)('lint', 0)
  project(t, src.replace('if (s)', 'if (!s)'))('lint', 2)
  project(t, src.replace('const s', 'let s'))('lint', 2)
  project(t, src.replace('&&', '||'))('lint', 2)
  project(t, 'class WeakSet<T> { async add(x:T): Promise<void> {} } ' + src)('lint', 1)
})
test('dynamic iteration and constructor signatures retain declared effects', t => {
  const src = 'function f(list:any, ctor: new () => any) { for (const fn of list) { fn(); } Object.defineProperty(ctor, "name", {}); }'
  project(t, src)('lint', 0)
  project(t, src.replace('list:any', 'list:(() => Promise<void>)[]'))('lint', 1)
  project(t, src.replace('list:any', 'list:Missing'))('lint', 2)
  project(t, src.replace('new () => any', 'Promise<void>'))('lint', 1)
})
test('rest method unions contextualize a callback in a chain or assignment', t => {
  const lib = 'interface Info { run(): Promise<void> } interface Option { label: string } type Fn = (payload: Info) => void; export interface API { use(...items: (Fn | Option)[]): this; } export interface Derived extends API {} export function build(): Derived { throw 0; }'
  const src = 'import * as api from "./lib"; api.build().use((p) => { p.run(); });'
  const run = (source, code, status) => project(t, source, { 'src/lib.ts': code })('lint', status)
  run(src, lib, 1)
  run(src.replace('api.build().', 'let x: api.API; x = x.'), lib, 1)
  run(src, lib.replace('Promise<void>', 'void'), 0)
  run(src, lib.replace('Promise<void>', 'Missing'), 2)
  run(src, lib.replace('label: string', '(): string'), 2)
  run(src, lib.replace('use(...', 'use(x: unknown): this; use(...'), 2)
  run(src.replace('(p)', '(p: Missing)'), lib, 2)
})
test('captured optional builders agree on a web collection', t => {
  const lib = 'export const build = (input:string) => { const params = new URLSearchParams(); params.set("a", input); return params; };'
  const src = 'import {build} from "./lib"; interface Options { create?: (s:string) => URLSearchParams } const f = <T extends object, U extends string = string>(x:U, opts?:Options) => wrap(function inner() { const fn = opts?.create ?? build; const result = fn(x); result.forEach(() => {}); });'
  const run = (source, code, status) => project(t, source, { 'src/lib.ts': code })('lint', status)
  run(src, lib, 0)
  run(src.replace('() => {}', '() => { Promise.resolve(); }'), lib, 1)
  run(src.replace('=> URLSearchParams', '=> Missing'), lib, 2)
  run(src, lib.replace('return params', 'if (input) return missing(); return params'), 2)
  run(src, 'class URLSearchParams {} ' + lib, 2)
  run(src.replace('function inner()', 'function inner(opts: Missing)'), lib, 2)
})
test('a trailing disjunction can select a different truthy collection', t => {
  const src = 'class A { async run(): Promise<void> {} } class B { run(): void {} } function f(flag:boolean) { const s = flag && new A() || new B(); if (s) { s.run(); } }'
  project(t, src)('lint', 2)
})
test('a mutable copy preserves const object literal constraints', t => {
  project(t, 'const initial = {kind:1} as const; let copy = initial; copy={kind:2};')('check', 2)
})
test('const assertion literals cannot widen on reassignment', t => {
  project(t, 'let x = { k: 1 } as const; x = { k: 2 } as const;')('check', 2)
  project(t, 'let x = { k: "a" } as const; x = { k: "b" } as const;')('check', 2)
})
test('namespace method results cannot borrow a module alias', t => {
  const src = 'import type {Api} from "./lib"; interface Config { ctor: Api.Ctor; } function f<T extends Config>(x: T) { const instance = x as InstanceType<T["ctor"]>; instance.close(); }'
  const lib = 'type Result = void; export namespace Api { type Result = Promise<void>; type Maker<U> = new (arg:U) => Client; export interface Client { close: () => Result; } export type Ctor = Maker<any>; }'
  project(t, src, { 'src/lib.ts': lib })('lint', 2)
})
test('keyof unknown chooses the empty-key branch', t => {
  const src = 'type Options<T = unknown> = { id: number } & (keyof T extends never ? {run: () => Promise<void>} : {run: () => void}); function f(o:Options) { o.run(); }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('o:Options', 'o:Options<string>'))('lint', 2)
  project(t, src.replace('extends never', 'extends Missing'))('lint', 2)
})
test('synthetic bracket keys do not match computed declarations', t => {
  project(t, 'interface C { [x:string]: unknown } function f<T extends C>() { const x = y as InstanceType<T["["]>; x.run(); }')('lint', 2)
})
test('spread widths cannot shift or overflow the suffix', t => {
  const src = (prefix, index) => `type Row = [...${prefix}, Promise<void>]; declare const row: Row; row[${index}];`
  project(t, src('[]', 0))('lint', 1)
  project(t, src('[' + Array(63).fill('number').join(',') + ']', 63))('lint', 1)
  project(t, src('[' + Array(64).fill('number').join(',') + ']', 0))('lint', 2)
  project(t, src('Missing', 0))('lint', 2)
})
test('a compound guard does not require a truthy conjunction', t => {
  const src = 'function f(flag: Missing) { const s = flag && new WeakSet<object>(); if (s || flag) { s.add({}); } }'
  project(t, src)('lint', 2)
})
test('typeof conditional calls narrow the same property', t => {
  const src = 'type Job = (input:unknown) => Promise<void>; interface Options { run: "skip" | "ignore" | Job } function f(o:Options) { const result = typeof o.run === "function" ? o.run({}) : o.run; result; }'
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'void'))('lint', 0)
  project(t, src.replace('Promise<void>', 'Missing'))('lint', 2)
  project(t, src.replace('typeof o.run', 'typeof o.other'))('lint', 2)
})
test('a single unbraced loop call has a lexical element', t => {
  const src = 'const run = async () => {}; function f(tasks: (() => void)[]) { for (const run of tasks) run(); run(); }'
  const { reports } = project(t, src)('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.column), [src.lastIndexOf('run()') + 1])
  project(t, src.replace('() => void', '() => Missing'))('lint', 2)
  project(t, src.replace('async ', '').replace('() => void', '() => Promise<void>'))('lint', 1)
})

for (const row of readFileSync(join(import.meta.dirname, 'nesting.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  test('collection depth ' + row, t => {
    const [slot, item, union] = row.split('\t')
    const leaf = { number: 'number', promise: 'Promise<void>', missing: 'Missing' }[item]
    const type = (slot === 'nested' ? leaf + '[]' : leaf) + (union === 'mixed' ? ' | boolean' : '')
    const status = slot === 'nested' ? 0 : { number: 0, promise: 1, missing: 2 }[item]
    project(t, 'declare const rows: [' + type + '][]; rows.pop();')('lint', status)
  })
}

test('imported symbol fields cannot introduce a then method', t => {
  const src = 'import { tag } from "./key"; type Node = { value: number; [tag]: [string] | [number] }; declare const stack: [Node][]; stack.pop();'
  const files = { 'src/key.ts': 'export const tag = Symbol("tag");' }
  project(t, src, files)('lint', 0)
  project(t, src.replace('value: number', 'then(f: () => void): void'), files)('lint', 2)
  project(t, src, { 'src/key.ts': 'export const tag = "then";' })('lint', 2)
  project(t, src, { 'src/key.ts': 'declare function Symbol(x: string): "then"; ' + files['src/key.ts'] })('lint', 2)
})

test('typed array filter retains its element through optional mapping', t => {
  const src = 'declare const xs: (() => Promise<string> | undefined)[] | undefined; xs?.map((f) => f()).filter<Promise<string>>(Boolean as any).forEach(() => {});'
  project(t, src)('lint', 0)
  project(t, src.replace('.forEach(() => {})', ''))('lint', 1)
  project(t, src.replace('=> {}', '=> { Promise.resolve(); }'))('lint', 1)
  project(t, src.replace('xs?.', 'missing?.'))('lint', 2)
})

test('identity-mapped string tags narrow an intersection in the guarded branch', t => {
  const lib = 'export namespace tools { export const keys = <S extends string, A extends [S, ...S[]]>(items: A): { [K in A[number]]: K } => { throw 0; }; }'
  const src = 'import { tools } from "./lib"; const tags = tools.keys(["yes", "no"]); interface Yes { kind: typeof tags.yes; items: number[] } interface No { kind: typeof tags.no; } type Row = (Yes | No) & { note: string }; function visit(row: Row) { const cb = (n: number) => {}; if (row.kind === "yes") { row.items.map(cb); } }'
  const run = (source, status, api = lib) => project(t, source, { 'src/lib.ts': api })('lint', status)
  run(src, 0)
  run(src.replace('const cb = ', 'const cb = async '), 1)
  run(src.replace('"no"', '"other"'), 2)
  run(src, 2, lib.replace(']: K', ']: string'))
  run(src.replace('note: string', 'kind: string'), 2)
  run(src.replace('map(cb); }', 'map(cb); } row.items.map(cb);'), 2)
})

test('single any spread and primitive index assignments still check their operands', t => {
  const src = 'function f(defaults: any, k: string) { const obj = { ...defaults }; obj[k] = 1; const n: number = obj[k]; }'
  for (const key of ['string', 'number', 'symbol']) project(t, src.replace('string', key))('check', 0)
  for (const change of ['defaults: unknown', 'k: boolean', 'k: unknown']) {
    project(t, src.replace(change.startsWith('k') ? 'k: string' : 'defaults: any', change))('check', 2)
  }
  project(t, src.replace('= 1', '= missing'))('check', 2)
  project(t, src.replace('...defaults', '...defaults, x: missing'))('check', 2)
  project(t, src.replace('...defaults }', '...defaults } as const'))('check', 2)
  const { reports } = project(t, src + ' const wrong: number = "bad";')('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('a rest arrow asserted as a factory supplies the unique callback return', t => {
  const lib = 'export type Next = () => Promise<void>; export type Handler<T> = (x: T, next: Next) => Promise<void>;'
  const src = 'import type {Handler} from "./lib"; interface Factory<T> { (s: string): Handler<T>; (n: number): Promise<T> } function make<T>() { return ((...args: [string] | [number]) => { if (typeof args[0] === "string") { return async function go(x, next) { await next(); }; } return Promise.resolve(args[0]); }) as Factory<T>; }'
  const run = (source, status, api = lib) => project(t, source, { 'src/lib.ts': api })('lint', status)
  run(src, 0)
  run(src.replace('await next()', 'next()'), 1)
  run(src, 1, lib.replace('Promise<void>', 'Promise<Promise<void>[]>'))
  run(src.replace('x, next)', 'x, next: () => Promise<void>[])'), 1)
  run(src.replace('Promise<T>', 'Handler<number>'), 2)
  run(src.replace('Promise<T>', 'Missing<T>'), 2)
})

test('match length provides a numeric queue index after a string continue', t => {
  const src = `type Pattern = readonly [string, string, RegExp | true] | '*'
    function f(input: (Pattern | string)[], path: string, offsets: number[] | null, i: number) {
      const queue: Promise<void>[][] = []
      for (const pattern of input) {
        if (typeof pattern === 'string') { if (pattern.length) { void pattern; } continue; }
        const [, name, matcher] = pattern
        if (matcher !== true) {
          const m = matcher.exec(path.slice(offsets[i]))
          if (m) {
            const count = m[0].match(/a/g)?.length ?? 0
            const row = (queue[count] ||= [])
            row.pop()
          }
        }
      }
    }`
  project(t, src)('lint', 1)
  project(t, src.replace('Promise<void>', 'string'))('lint', 0)
  project(t, src.replace('continue;', 'void pattern;'))('lint', 2)
  project(t, src.replace('continue;', 'if (i) continue;'))('lint', 2)
  project(t, src.replace('RegExp | true', 'RegExp | boolean'))('lint', 2)
  project(t, src.replace('!== true', '!== false'))('lint', 2)
  project(t, src.replace('?? 0', '?? "bad"'))('lint', 2)
  project(t, src.replace('number[] | null', 'string[] | null'))('lint', 2)
})

test('descriptor operations retain target and constructor identity', t => {
  const src = 'function lazy<T, K extends keyof T>(obj: T, key: K) { Object.defineProperty(obj, key, {}); }'
  project(t, src)('lint', 0)
  project(t, src.replace('obj: T', 'obj: Promise<void>'))('lint', 1)
  project(t, src.replace('obj: T', 'obj: Missing'))('lint', 2)
  const descriptors = 'function f(x: Record<string, any>) { const d = Object.getOwnPropertyDescriptors(x); Object.assign({}, d); }'
  project(t, descriptors)('lint', 0)
  project(t, descriptors.replace('{}, d', 'Promise.resolve(), d'))('lint', 1)
  project(t, descriptors.replace('x);', 'missing);'))('lint', 2)
  project(t, 'const F = Function; new F("");')('lint', 0)
  project(t, 'export declare const Function: new () => Promise<void>; const F = Function; new F();')('lint', 1)
  project(t, 'const F = Function; new F(""); function Function() {}')('lint', 2)
})

test('only an unconstrained mapped parameter has no known then key', t => {
  const src = 'type Table<T> = { [K in keyof T]?: T[K] | undefined } & ThisType<T>; function own<V>(v: V): V { return v; } function f<T>(table: Table<T>, obj: T) { for (const key in obj) { Object.defineProperty(table, key, { set(this: T, value: T[typeof key]) { own(value); } }); } }'
  project(t, src)('lint', 0)
  project(t, src.replace('value: T[typeof key]', 'value: Promise<void>'))('lint', 1)
  project(t, src.replace('T[typeof key]', 'T[typeof other]'))('lint', 2)
  project(t, src.replace('keyof T]', 'keyof T as "then"]'))('lint', 2)
  project(t, src.replace('function f<T>', 'function f<T extends Promise<void>>'))('lint', 2)
  project(t, src.replace('function f<T>', 'function f<T extends Missing>'))('lint', 2)
})

test('array iteration and spreads validate each operand and keep the loop variable local', t => {
  const src = 'function merge<T>(base: T, defaults: any) { const out = { ...defaults }; for (const k of Object.keys(base as Record<string, any>)) { const v = (base as Record<string, any>)[k]; out[k] = [...v, ...out[k]]; } }'
  project(t, src)('check', 0)
  project(t, src.replace('...v', '...missing'))('check', 2)
  project(t, src.replace('...out[k]', '...true'))('check', 2)
  project(t, src.replace('merge<T>', 'merge<T extends number>'))('check', 2)
  project(t, src.replace('} }', '} const key = k; }'))('check', 2)
  project(t, src.replace('const v', 'const wrong: number = k; const v'))('check', 1)
  project(t, 'const xs = [1, 2]; const ys: number[] = [...xs, 3]; for (const x of ys) { const n: number = x; }')('check', 0)
  project(t, 'const xs = [1, 2]; const ys: number[] = [...xs, "bad"];')('check', 2)
  project(t, 'for (const x of 42) { const n = x; }')('check', 2)
  project(t, 'const xs = [1]; for (const xs of xs) {}')('check', 2)
})

test('mapped parameter evidence cannot escape its declaration context', t => {
  const alias = 'type Table<T> = { [K in keyof T]?: T[K] | undefined } & ThisType<T>; '
  project(t, alias + 'function id<T>(v: Table<T>) { return v; } id([Promise.resolve()]);')('lint', 2)
  project(t, alias + 'function id<T>(v: Table<T>) { return Object.defineProperty(v,"x",{}); } id([Promise.resolve()]);')('lint', 2)
  project(t, 'function f<T>(k: string, v: T[typeof k]) { v; }')('lint', 2)
})

test('a renamed namespace does not borrow an unrelated tag factory', t => {
  const lib = 'export namespace tools { export const keys = <S extends string, A extends [S, ...S[]]>(items: A): { [K in A[number]]: K } => { throw 0; }; } export namespace other { export const keys = (s: string[]): { yes: "yes", no: "yes" } => { throw 0; }; }'
  const src = 'import { other as tools } from "./lib"; const tags = tools.keys(["yes", "no"]); interface Yes { kind: typeof tags.yes; items: number[] } interface No { kind: typeof tags.no; items: Promise<void>[] } function visit(row: Yes | No) { if (row.kind === "yes") { row.items.pop(); } }'
  project(t, src, { 'src/lib.ts': lib })('lint', 1)
})

test('registry symbols keep distinct declaration identities in type queries', t => {
  const src = 'export const a: unique symbol = Symbol.for("a"); export const b = Symbol.for("a"); export type A = typeof a; export type B = typeof b; const x: A = a; const y: B = b;'
  project(t, src)('check', 0)
  project(t, src.replace('x: A = a', 'x: A = b'))('check', 2)
  project(t, src.replace('typeof b', 'typeof missing'))('check', 2)
  project(t, src.replace('const a', 'let a'))('check', 2)
  project(t, src.replace('Symbol.for("a")', 'Symbol.for(1)'))('check', 2)
  project(t, src.replace('Symbol.for("a")', 'Symbol.for("a", "b")'))('check', 2)
  project(t, src.replace('Symbol.for("a")', 'b'))('check', 2)
  project(t, src + ' const Symbol = { for: () => false };')('check', 2)
  project(t, src + ' const wrong: number = "bad";')('check', 1)
  const literal = 'export const name = "key"; export type Name = typeof name; const s: Name = "key";'
  project(t, literal)('check', 0)
  project(t, literal.replace('Name = "key"', 'Name = "other"'))('check', 2)
})

for (const [result, status] of [['void', 0], ['Promise<void>', 1], ['Missing', 2]]) {
  test('indexed callback and class field ' + result, t => {
    const source = `
      interface Context { report(): ${result} }
      type Effect<T> = { run: (value: T, ctx: Context) => void };
      class Base {
        apply(fn: Effect<string>["run"]): void {}
        test() { this.apply((arg, ctx) => { const emit = () => ctx.report(); emit(); }); }
      }
      class Actions { fire = () => { ${status === 1 ? 'return Promise.resolve(1);' : ''} }; }
      const actions = new Actions();
      actions.fire();
    `
    const {reports} = project(t, source)('lint', status, '--json')
    if (status !== 2) assert.equal(reports.length, status * 2)
  })
}
test('definite assignment preserves array elements', t => {
  const {reports} = project(t, 'let xs!: Promise<void>[]; xs.push(Promise.resolve()); xs.pop();')('lint', 1, '--json')
  assert.equal(reports.length, 1)
})
test('callback inference and mixed spreads preserve promises', t => {
  const {reports} = project(t, `
    const run = <T>(flag: boolean, fn: () => T): T => fn();
    run(true, () => Promise.resolve(1));
    const xs = [Promise.resolve(2)];
    const ys = [...xs, 1]; ys;
    const groups: Record<string, Promise<number>[]> = {};
    (groups["k"] ||= []).push(Promise.resolve(3));
    (groups["k"] ||= []).pop();
  `)('lint', 1, '--json')
  assert.equal(reports.length, 3)
})
test('generic arrays infer a promise element through a context', t => {
  const {reports} = project(t, `
    interface Box<T> { values: T[] }
    const read = <T>(box: Box<T>): T[] => box.values;
    declare const box: Box<Promise<void>>;
    read(box).pop();
  `)('lint', 1, '--json')
  assert.equal(reports.length, 1)
})
test('inherited class expression methods retain their effect', t => {
  const {reports} = project(t, `
    class Parent<T> { async work(x:T) {} }
    const Local = class<T> extends Parent<T> { other() {} };
    const instance = new Local<string>();
    instance.work("ok");
  `)('lint', 1, '--json')
  assert.equal(reports.length, 1)
})

test('tuple inference checks head and rest bounds before selecting a branch', t => {
  const types = `
    type First<T> = T extends [infer H extends string, ...infer R] ? H : never;
    type All<T> = T extends [infer H, ...infer R extends number[]] ? H : never;
  `
  project(t, types + 'const a: First<[number] | [string]> = "ok"; const b: All<[string, number]> = "ok";')('check', 0)
  project(t, types + 'const wrong: First<[number]> = 1;')('check', 1)
  project(t, types + 'const wrong: All<[string, boolean]> = "no";')('check', 1)
  project(t, types.replace('extends string', 'extends Missing'))('check', 2)
})
test('multiple direct star exports require distinct names', t => {
  const src = 'export * from "./one"; export * from "./two";'
  const files = {'src/one.ts': 'export const x = 1;', 'src/two.ts': 'export type Y = number;'}
  project(t, src, files)('check', 0)
  project(t, src + 'const bad: number = "x";', files)('check', 1)
  project(t, src, {...files, 'src/two.ts': 'export const x = 2;'})('check', 2)
  project(t, src, {...files, 'src/two.ts': 'export * from "./one";'})('check', 2)
})
test('error parameter property and nested catch assignment', t => {
  const src = 'export class Problem extends Error { constructor(public input: unknown) { let text; try { text = JSON.stringify(input); } catch (e) { try { text = String(input); } catch (e) { text = "fallback"; } } super(`problem ${text}`); } }'
  project(t, src)('check', 0)
  project(t, src + ' const bad: string = 1;')('check', 1)
  project(t, src.replace('text = "fallback";', ''))('check', 2)
  project(t, src.replace('super(`problem ${text}`)', 'super(1)'))('check', 2)
  project(t, 'const String = () => 1; ' + src)('check', 2)
})
test('callable object context never replaces the declared result', t => {
  const src = `import type { Component } from "./api";
    const view: Component<{ fire: () => Promise<void> }> = async ({fire}) => { fire(); };
    view({fire: async () => {}});
  `
  const files = {
    'src/api.ts': 'export type * from "./types";',
    'src/types.ts': 'export type { Component } from "./lib";',
    'src/lib.ts': 'export type Component<P> = { (props: P): Promise<void> };'
  }
  const {reports} = project(t, src, files)('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.line), [2, 3])
})
test('indexed getter follows a unique augmentation and rejects conflicts', t => {
  const src = 'import type {Read} from "./lib"; declare const read: Read; read("job").run();'
  const files = {
    'src/lib.ts': 'export interface Registry {} export interface Read { <K extends keyof Registry>(key: K): Registry[K] }',
    'src/extra.ts': 'import type {Jobs} from "./jobs"; declare module "./lib" { interface Registry extends Jobs {} }',
    'src/jobs.ts': 'export type Jobs = { job: { run(): Promise<void> } };'
  }
  project(t, src, files)('lint', 1, '--json')
  project(t, src.replace('job', 'missing'), files)('lint', 2)
  project(t, src, {...files, 'src/extra2.ts': files['src/extra.ts']})('lint', 2)
})
test('nullable generic wrappers keep async callbacks', t => {
  const src = `
    type Ref<T> = { current: T }
    function wrap<T>(x: T): Ref<T>
    function wrap<T>(x: T | null): Ref<T | null>
    function wrap<T>(x: T | null): Ref<T | null> { return { current: x } }
    const ref = wrap<() => Promise<void>>(null);
    ref.current?.();
  `
  project(t, src)('lint', 1, '--json')
  project(t, src.replace('Ref<T>\n', 'Other<T>\n'))('lint', 2)
})
test('quoted names and multiple bases cannot hide a thenable', t => {
  const src = 'interface A { "label": string } interface B { id: number } interface C extends A, B {} declare const value: C; value;'
  project(t, src)('lint', 0)
  project(t, src.replace('"label": string', '"then"(cb: () => void): void'))('lint', 2)
})

test('bounded aliases validate both branches and keep unresolved applications incomplete', t => {
  const defs = 'type Row = Record<string | number | symbol, any>; type Join<A extends Row,B extends Row> = A extends B ? A : { -readonly [K in keyof A & keyof B]: A[K] extends null ? B[K] : A[K] }; '
  project(t, defs)('check', 0)
  for (const bad of ['B[X]', 'Missing', 'Join<number,B>']) {
    const {reports} = project(t, defs.replace('B[K]', bad) + 'const bad: number = "x";')('check', 2, '--json')
    assert.equal(reports[0].code, 2322)
  }
  project(t, defs + 'declare const v: Join<{},{}>;')('check', 2)
})
test('dependent callable type checks the key and the index domain', t => {
  const src = 'type Row = Record<string | number | symbol, any>; type Visit = <T extends Row, K extends keyof T>(obj:T, key:keyof T, value:T[K], tag:string) => any;'
  project(t, src)('check', 0)
  project(t, src.replace('T[K]', 'T[Bad]'))('check', 2)
  project(t, src.replace('keyof T>', 'keyof Row>'))('check', 2)
})

test('contextual dependent writes require the right key and a callable guard', t => {
  const src = `type Row = Record<string | number | symbol, any>;
    type Visit = <T extends Row, K extends keyof T>(obj:T,key:keyof T,v:T[K],tag:string) => any;
    function use(fn?: Visit): void {}
    use((obj,key,v) => { if (obj[key] !== undefined && typeof v === "function") { obj[key] = v(obj[key]); return true; } });`
  project(t, src)('check', 0)
  for (const bad of [src.replace('obj[key] =', 'obj[missing] ='), src.replace('typeof v', 'typeof key'), src.replace('v(obj[key])', 'missing()')])
    project(t, bad)('check', 2)
})
test('recursive generic calls retain argument and return checks', t => {
  const src = 'function f<T>(a:T, label = ""):T { return f(a,label); }'
  project(t, src)('check', 0)
  project(t, src.replace('f(a,label)', 'f(a,42)'))('check', 2)
  project(t, src.replace('f(a,label)', 'f("bad",label)'))('check', 2)
})

test('tuple recursion requires a scoped tail and a valid accumulator', t => {
  const src = `type Row = Record<string | number | symbol, any>;
    type Skip = null | undefined | Record<never, any>;
    type Step<A extends Row,B extends Row> = A extends B ? A : Omit<A,keyof A & keyof B> & { -readonly [K in keyof A & keyof B]: B[K] };
    type Fold<A extends Row,D extends Array<Row | Skip>> = D extends [infer H, ...infer R] ? H extends Row ? R extends Array<Row | Skip> ? Fold<Step<A,H>,R> : A : A : A;
    type Fn = <A extends Row,D extends Array<Row | Skip>>(a:A,...d:D) => Fold<A,D>;
    function first<T>(a:T, b:any):T { return a; }
    function make():Fn { return (...xs) => xs.reduce((acc, item) => first(acc,item), {} as any); }`
  project(t, src)('check', 0)
  for (const bad of [src.replace('Step<A,H>,R', 'Step<A,H>,D'), src.replace('H extends Row', 'H extends Skip'),
    src.replace('A extends B ? A', 'A extends B ? Skip'), src.replace('first(acc,item)', 'first(acc,unknownName)'),
    src.replace('Fold<A,D>;', 'Fold<D,A>;'), src.replace(' : A;', ' : H;')])
    project(t, bad)('check', 2)
})
test('an else-if cannot prove a return on a falling-through first branch', t => {
  project(t, 'function f(x:boolean,y:boolean):number { if (x) {} else if (y) {return 1;} else {return 2;} }')('check', 2)
})
test('default value exports resolve once in module scope', t => {
  project(t, 'const a = 1; export default a;')('check', 0)
  project(t, 'export default missing;')('check', 2)
  project(t, 'const a = 1; export default a; export default a;')('check', 2)
})

test('typed default parameters verify the initializer and keep the body type', t => {
  const src = 'interface Options { trace: boolean } const defaults: Options = {trace:false}; function trace(opts: Options = defaults):boolean { return opts.trace; } trace();'
  project(t, src)('check', 0)
  project(t, src.replace('= defaults', '= 1'))('check', 2)
  project(t, src.replace('= defaults', '= opts'))('check', 2)
  project(t, src.replace('trace();', 'trace(42);'))('check', 2)
  project(t, 'declare function trace(x: string = "x"): string;')('check', 2)
})
test('unary type predicates narrow both members and check their own body', t => {
  const guard = 'function text(x:string|number):x is string { return typeof x === "string"; } '
  const use = 'function read(v:string|number):number { if (text(v)) { const s:string = v; return 0; } return v; }'
  project(t, guard + use)('check', 0)
  const {reports} = project(t, guard + use.replace('s:string', 's:number'))('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  project(t, guard.replace('x is string', 'y is string'))('check', 2)
  project(t, guard.replace('x is string', 'x is boolean'))('check', 2)
  project(t, guard.replace('typeof x === "string"', '42'))('check', 1)
})

test('namespace imports can be published under multiple names', t => {
  const files = {'src/lib.ts': 'export const x = 1;'}
  const src = 'import * as api from "./lib"; export {api, api as tools};'
  project(t, src, files)('check', 0)
  const result = project(t, src + ' export const bad: number = "x";', files)('check', 1, '--json')
  assert.deepEqual(result.reports.map(r => r.code), [2322])
  for (const bad of ['export {missing};', 'export {api as tools};', 'export const tools = 1;', 'api.missing();'])
    project(t, src + bad, files)('check', 2)
  project(t, src, {'src/lib.ts':'const x = 1;'})('check', 2)
  project(t, src)('check', 2)
})

test('open type aliases validate imported interface parameters before deferring instantiation', t => {
  const files = {'src/lib.ts':'export interface Box<A, B, K extends string = "x", D = A> { value: A }'}
  const src = 'import type {Box} from "./lib"; export type Wrapped<T> = Box<T, unknown, any>; export type Choice<U> = U | Wrapped<U>;'
  // The interface body must also be checked in its own module.
  const run = (source, status) => project(t, source, files)('check', status, '--json').stats
  assert.equal(run(src, 0).Independent, 2)
  for (const bad of ['Box<T>', 'Box<T, unknown, number>', 'Box<X, unknown>', 'Box<T, T, any, T, T>'])
    assert.equal(run(src.replace('Box<T, unknown, any>', bad), 2).Independent, 1)
  assert.equal(run(src + ' const x: Choice<number> = 1;', 0).Independent, 2)
})

test('tuple guards do not distribute but Exclude removes individual union members', t => {
  const src = 'type P = number | string; type Filter<A,B> = [B] extends [P] ? Exclude<A,B> : B; '
  project(t, src + 'const n: Filter<number | string,string> = 1; const b: Filter<number,string | boolean> = false;')('check', 0)
  const r = project(t, src + 'const n: Filter<number | string,string> = "bad";')('check', 1, '--json')
  assert.equal(r.reports[0].code, 2322)
  for (const bad of ['Missing', 'Exclude<A>', 'Exclude<A,Z>'])
    project(t, src.replace(': B;', ': ' + bad + ';'))('check', 2)
  project(t, 'type Exclude<A,B> = B; ' + src)('check', 2)
})

test('a conditional branch can refer to a binary type imported without the type modifier', t => {
  const files = {'src/lib.ts':'export type Apply<X,Y> = X | Y; export type Primitive = string | number;'}
  const src = 'import {Apply, Primitive} from "./lib"; type Diff<A,B> = [B] extends [Primitive] ? Exclude<A,B> : Exclude<Apply<A,B>,B>; '
  project(t, src + 'const n: Diff<number,string> = 1;', files)('check', 0)
  project(t, src.replace('Apply<A,B>', 'Apply<A>'), files)('check', 2)
  project(t, src + 'const x = Apply;', files)('check', 2)
  project(t, src, {'src/lib.ts': files['src/lib.ts'].replace('X,Y','X extends string,Y')})('check', 2)
})

test('generic classes carry a readonly constructor parameter into the instance record', t => {
  const src = 'class Ok<T,E> { constructor(readonly value:T) {} } class Err<T,E> { constructor(readonly error:E) {} } '
  const use = 'const a: Ok<number,string> = new Ok<number,string>(1); const b = new Err("x"); '
  project(t, src + use + 'const n: number = a.value; const e: string = b.error;')('check', 0)
  const r = project(t, src + use + 'const n: string = a.value; const e: number = b.error;')('check', 1, '--json')
  assert.deepEqual(r.reports.map(r => r.code), [2322, 2322])
  for (const bad of ['a.value = 2;', 'const x = new Ok<string,number>(1);', 'new Ok();', 'new Err(1,2);',
                     'new Ok<number>(1);', 'const x = Ok;', 'const x = b.value;'])
    project(t, src + use + bad)('check', 2)
  project(t, src.replace('{}', '{ missing(); }'))('check', 2)
  project(t, src.replace('value:T', 'value:Missing'))('check', 2)
})

test('classic JSX settings preserve checks outside JSX and decline untyped elements', t => {
  const compilerOptions = {strict:true, jsx:'react', jsxFactory:'h', jsxFragmentFactory:'Fragment'}
  const run = (source, status, options = compilerOptions) => project(t, '', {'src/view.tsx': source}, {
    compilerOptions: options, include:['src/**/*.tsx']
  })('check', status, '--json')
  run('export const n: number = 1;', 0)
  assert.equal(run('export const n: number = "bad";', 1).reports[0].code, 2322)
  run('const child = <div>{missing}</div>;', 2)
  for (const overrides of [{jsxFactory:'bad-name'}, {jsxFactory:undefined}, {jsx:'react-jsx'}, {jsxFragmentFactory:42}])
    run('const x = 1;', 2, {...compilerOptions, ...overrides})
})

test('skipLibCheck still parses declarations and checks their uses', t => {
  const config = {compilerOptions:{strict:true, skipLibCheck:true}}
  const files = {'src/lib.d.ts':'export type Other = Missing; export type Count = number;'}
  const src = 'import type {Count} from "./lib"; const x: Count = '
  project(t, src + '1;', files, config)('check', 0)
  project(t, src + '"x";', files, config)('check', 1)
  project(t, src + '1;', files)('check', 2)
  project(t, src + '1;', {'src/lib.d.ts': 'export type Count = number; interface Bad {'}, config)('check', 2)
  project(t, src + '1;', {'src/lib.ts': files['src/lib.d.ts']}, config)('check', 2)
  project(t, 'const x = 1;', {'src/lib.d.ts': 'import "./absent";'}, config)('check', 2)
})

test('ambient namespace exports still require well-formed declarations', t => {
  const run = (lib, status) => project(t, 'export const n: number = 1;', {'src/lib.d.ts': lib}, {
    compilerOptions:{strict:true, skipLibCheck:true, lib:['ES2022','DOM']}
  })('check', status)
  const src = 'export as namespace Lib; export interface Value { x: number }'
  run(src, 0)
  run(src.replace('Lib;', ';'), 2)
  run(src + ' export type Invalid = ;', 2)
  run('/// <reference lib="dom" />\nexport type T = HTMLElement;', 0)
  run('/// <reference path="absent" />\nexport type T = HTMLElement;', 2)
})

test('ambient function and namespace merging requires valid syntax in both parts', t => {
  const lib = 'export function f(x:number): string; export function f(x:string): number; export namespace f { export import Types = Other; }'
  const run = (source, decl, status) => project(t, source, {'src/lib.d.ts':decl}, {
    compilerOptions:{strict:true, skipLibCheck:true}
  })('check', status)
  run('export const n = 1;', lib, 0)
  run('export const n = 1;', lib.replace('= Other', '='), 2)
  run('import {f} from "./lib"; const x = f(1);', lib, 2)
})

test('open aliases reject impossible bounds and uninstantiated tuple guards', t => {
  const files = {'src/lib.d.ts':'type Empty = never; export interface Box<T, K extends Empty> { x: T }'}
  const options = {compilerOptions:{strict:true, skipLibCheck:true}}
  project(t, 'import type {Box} from "./lib"; type W<T> = Box<T,any>;', files, options)('check', 2)
  project(t, 'import type {Box} from "./lib"; type W<A,B> = [A] extends [Box] ? A : B;', files, options)('check', 2)
})

test('an imported binary alias cannot hide an unguarded cycle', t => {
  const files = {'src/lib.ts':'import {A} from "./main"; export type B<X,Y> = A<X,Y>;'}
  project(t, 'import {B} from "./lib"; export type A<X,Y> = B<X,Y>;', files)('check', 2)
})

const waveOptions = options => ({compilerOptions: {strict: true, target: 'ES2022', module: 'ESNext', ...options}})
test('inherited verbatim imports distinguish source names and type modifiers', t => {
  const files = {'base.json': JSON.stringify(waveOptions({verbatimModuleSyntax: true})),
    'src/lib.ts': 'export interface Foo { a: number } export type Bar = number; export const n = 1;'}
  const config = {extends: './base', compilerOptions: {}}
  const source = 'import { Foo as X, Bar, n } from "./lib"; const a: Bar = n;'
  const {reports} = project(t, source, files, config)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code, r.column, r.message]), ['Foo', 'Bar'].map((name, i) =>
    [1484, [10, 20][i], `'${name}' is a type and must be imported using a type-only import when 'verbatimModuleSyntax' is enabled.`]))
  project(t, source.replace('Foo as X, Bar', 'type Foo as X, type Bar'), files, config)('check', 0)
  project(t, source, files, {extends: './base', compilerOptions: {verbatimModuleSyntax: false}})('check', 0)
  project(t, source, files, config)('lint', 0)
})
for (const option of ['verbatimModuleSyntax', 'isolatedModules']) {
  test(option + ' requires type-only re-exports', t => {
    const files = {'src/lib.ts': 'export type A = number; export const n = 1;'}
    const config = waveOptions({[option]: true})
    const {reports} = project(t, 'export { A as B, n } from "./lib";', files, config)('check', 1, '--json')
    assert.deepEqual(reports.map(r => [r.code, r.column, r.message]), [[1205, 10, `Re-exporting a type when '${option}' is enabled requires using 'export type'.`]])
    project(t, 'export { type A as B, n } from "./lib";', files, config)('check', 0)
    project(t, 'export type { A } from "./lib";', files, config)('check', 0)
    project(t, 'type A = number; export { A };', {}, config)('check', 1)
  })
}
test('unrepresentable compiler options and module formats stay gated', t => {
  for (const options of [{verbatimModuleSyntax:true,module:'CommonJS'}, {verbatimModuleSyntax:1},
    {isolatedModules:'true'}, {noImplicitReturns:1}, {noImplicitOverride:1}, {exactOptionalPropertyTypes:1},
    {noUncheckedIndexedAccess:1}, {noPropertyAccessFromIndexSignature:true}])
    project(t, 'export const n = 1;', {}, waveOptions(options))('check', 2)
})
test('noImplicitReturns distinguishes strict missing returns from partial returns', t => {
  const config = waveOptions({noImplicitReturns:true})
  const source = [
    'function a(x:boolean): number { if(x) return 1; }',
    'function b(x:boolean): number | undefined { if(x) return 1; }',
    'function c(x:boolean) { if(x) return 1; }',
    'function d(): number {}',
    'const g=(x:boolean)=>{if(x)return 1}'
  ].join('\n')
  const {reports} = project(t, source, {}, config)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code,r.column]), [[2366,24],[7030,24],[7030,10],[2355,15],[7030,9]])
  assert.equal(reports[1].message, 'Not all code paths return a value.')
  project(t, 'function a(x:boolean): number { if(x) return 1; else return 2; } function b(): void {}', {}, config)('check', 0)
})
test('noImplicitOverride checks methods and properties against the base', t => {
  const config = waveOptions({noImplicitOverride:true})
  const source = 'class A { f():number{return 1} x:number=1 }\nclass B extends A { f():number{return 2} x:number=2 }'
  const {reports} = project(t, source, {}, config)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code,r.column]), [[4114,21],[4114,42]])
  assert.equal(reports[0].message, "This member must have an 'override' modifier because it overrides a member in the base class 'A'.")
  project(t, source.replace('f():number{return 2} x', 'override f():number{return 2} override x'), {}, config)('check', 0)
  project(t, 'class A {} class B extends A { f():void{} }', {}, config)('check', 0)
  project(t, 'class A {} class B extends A { override f():void{} }', {}, config)('check', 2)
})

test('recursive conditional mapped aliases preserve nested field types across modules', t => {
  const alias = 'export type Draft<T> = T extends object ? { -readonly [K in keyof T]: Draft<T[K]> } : T;'
  const source = 'import type { Draft } from "./types"; declare const d: Draft<{readonly x: {readonly n: number}, readonly s:string}>; '
  const files = {'src/types.ts':alias}
  project(t, source + 'd.s = "ok"; const n:number = d.x.n;', files)('check', 0)
  assert.equal(project(t, source + 'const n:string = d.x.n;', files)('check', 1, '--json').reports[0].code, 2322)
  for (const bad of ['Draft<T[L]>', 'Missing<T[K]>', 'Draft<T>'])
    project(t, alias.replace('Draft<T[K]>', bad))('check', 2)
  project(t, source + 'd.s = "ok";', {'src/types.ts':alias.replace('-readonly','readonly')})('check', 2)
})
test('proxy constructors preserve target types and validate handlers', t => {
  const source = 'const target = {n:1}; const p = new Proxy(target, {}); const r = Proxy.revocable(target, {}); '
  project(t, source + 'const n:number = p.n; const m:number = r.proxy.n; r.revoke();')('check', 0)
  assert.deepEqual(project(t, source + 'const s:string = p.n; const m:string = r.proxy.n;')('check', 1, '--json').reports.map(r => r.code), [2322,2322])
  for (const bad of ['new Proxy(1, {})', 'new Proxy({}, {get: 1})', 'Proxy.revocable({}, {}, 2)', 'new Proxy(missing,{})'])
    project(t, 'const p = ' + bad)('check', 2)
})
test('namespace functions share a name with a type alias and check their bodies', t => {
  const source = 'export namespace Result { export function wrap<T>(value:T): T { return value; } } export type Result<T,E> = T | E; '
  project(t, source + 'const a: Result<number,string> = Result.wrap(1);')('check', 0)
  assert.equal(project(t, source + 'const a:string = Result.wrap(1);')('check', 1, '--json').reports[0].code, 2322)
  project(t, source.replace('return value', 'return missing'))('check', 2)
  project(t, source.replace('export function', 'function') + 'Result.wrap(1);')('check', 2)
})
test('generic payload methods check the declared payload and self predicate', t => {
  const source = 'class Ok<T,E> { constructor(readonly value:T) {} isOk(): this is Ok<T,E> { return true; } unwrap():T { return this.value; } id<U>(v:U):U { return v; } } const ok = new Ok<number,string>(1); '
  project(t, source + 'const a:number = ok.unwrap(); const b:boolean = ok.isOk(); const c:string = ok.id("x");')('check', 0)
  assert.deepEqual(project(t, source + 'const a:string = ok.unwrap(); const b:string = ok.isOk();')('check', 1, '--json').reports.map(r => r.code), [2322,2322])
  const invalid = project(t, source.replace('true', '1'))('check', 1, '--json')
  assert.deepEqual(invalid.reports, [{fileName:invalid.file, line:1, column:76, code:2322, category:'error', message:"Type 'number' is not assignable to type 'boolean'."}])
  for (const bad of [source.replace('this.value', 'this.error'), source.replace('return v;', 'return 1;'), source.replace('this is Ok', 'this is Missing')])
    project(t, bad)('check', 2)
})
test('generic identity overload is inferred only when the concrete signature misses', t => {
  const source = 'function pick(x:number):string; function pick<T>(x:T):T; function pick(x:any):any {return x;} '
  project(t, source + 'const a:string=pick(1); const b:boolean=pick(true);')('check', 0)
  assert.deepEqual(project(t, source + 'const a:number=pick(1); const b:string=pick(true);')('check', 1, '--json').reports.map(r => r.code), [2322,2322])
})

test('Node ESM requires relative extensions without verbatimModuleSyntax', t => {
  const source = 'import { n } from "./lib"; export const value = n;'
  const files = {'package.json':'{"type":"module"}', 'src/lib.ts':'export const n = 1;'}
  for (const module of ['NodeNext', 'Node16']) {
    const config = waveOptions({module, moduleResolution: module})
    cliProject(t, source, files, config)('check', 2, '--v2')
    cliProject(t, source.replace('./lib', './lib.js'), files, config)('check', 0, '--v2')
    const allSources = {...config, include: ['src']}
    cliProject(t, '', {...files, 'src/main.cts': source}, allSources)('check', 0, '--v2')
    cliProject(t, '', {...files, 'src/package.json': '{}', 'src/main.mts': source}, allSources)('check', 2, '--v2')
    for (const pkg of ['{"type":"commonjs"}', '{}']) {
      cliProject(t, source, {...files, 'src/package.json': pkg}, config)('check', 0, '--v2')
    }
  }
})

test('NodeNext verifies package format and checks type-only re-exports under a source root', t => {
  const config = waveOptions({module:'NodeNext', moduleResolution:'NodeNext', verbatimModuleSyntax:true, rootDir:'src'})
  const files = {'package.json':'{"type":"module"}','src/lib.ts':'export type X = number;'}
  const source = 'export { X } from "./lib.js";'
  assert.equal(project(t, source, files, config)('check', 1, '--json').reports[0].code, 1205)
  project(t, source.replace('export', 'export type'), files, config)('check', 0)
  project(t, source.replace('.js',''), files, config)('check', 2)
  project(t, source, {...files, 'package.json':'{}'}, config)('check', 2)
  const out = project(t, 'export { n } from "../lib";', {'lib.ts':'export const n = 1;'}, waveOptions({rootDir:'src'}))('check', 1, '--json')
  assert.deepEqual(out.reports.map(r => [r.code,r.column]), [[6059,19]])
})
test('restricted syntax and control flow options reject violations', t => {
  const config = waveOptions({erasableSyntaxOnly:true, allowUnusedLabels:false, allowUnreachableCode:false})
  const source = ['export class Ok<T> { constructor(readonly value:T) {} }',
    'export function f():number {return 1; return 2;}', 'unused: { const x=1; }'].join('\n')
  const {reports} = project(t, source, {}, config)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code,r.column,r.message]), [
    [1294,34,"This syntax is not allowed when 'erasableSyntaxOnly' is enabled."],
    [7027,39,'Unreachable code detected.'],[7028,1,'Unused label.']])
  project(t, 'export function f():number { return 1; }', {}, config)('check', 0)
})
test('namespace re-exports count as reads under noUnusedLocals', t => {
  const files = {'src/lib.ts':'export const n = 1;'}
  const config = waveOptions({noUnusedLocals:true,verbatimModuleSyntax:true})
  const source = 'import * as lib from "./lib";'
  project(t, source + 'export { lib };', files, config)('check', 0)
  assert.equal(project(t, source, files, config)('check', 1, '--json').reports[0].code, 6133)
})
test('a shared this predicate splits both arms of a payload union', t => {
  const source = [
    'class Ok<T,E> { constructor(readonly value:T) {} isOk(): this is Ok<T,E> { return true; } }',
    'class Err<T,E> { constructor(readonly error:E) {} isOk(): this is Ok<T,E> { return false; } }',
    'type Result<T,E> = Ok<T,E> | Err<T,E>;',
    'function read(r:Result<number,string>):void {if(r.isOk()){const n:number=r.value;}else{const s:string=r.error;}}'
  ].join('\n')
  project(t, source)('check', 0)
  const bad = source.replace('n:number','n:string').replace('s:string','s:number')
  assert.deepEqual(project(t, bad)('check', 1, '--json').reports.map(r => r.code), [2322,2322])
  for (const invalid of [source.replace('Err<T,E>;', 'Err<E,T>;'), source.replace('r.value','r.error'),
    source.replace('is Ok<T,E> { return false', 'is Err<T,E> { return false')])
    project(t, invalid)('check', 2)
})
test('case-only imports conflict with a default root on case-insensitive volumes', t => {
  const run = project(t, 'import { n } from "./Lib";', {'src/lib.ts':'export const n=1;'},
    {...waveOptions({forceConsistentCasingInFileNames:true}), include:undefined})
  if (!existsSync(join(root, '..', 'TEST', 'run.mts'))) {
    run('check', 2)
    return
  }
  const {reports, file} = run('check', 1, '--json')
  const dir = dirname(file)
  assert.deepEqual(reports.map(r => [r.code, r.column, r.message]), [[1149, 19,
    `File name '${dir}/Lib.ts' differs from already included file name '${dir}/lib.ts' only in casing.\n  The file is in the program because:\n    Matched by default include pattern '**/*'\n    Imported via "./Lib" from file '${file}'`]])
})
test('void unions allow fallthrough and type-only class aliases require related diagnostics', t => {
  project(t, 'function f(x:boolean):void|number { if(x)return 1; }', {}, waveOptions({noImplicitReturns:true}))('check', 0)
  project(t, 'import type { C } from "./lib"; export { C };', {'src/lib.ts':'export class C {}'},
    waveOptions({verbatimModuleSyntax:true}))('check', 2)
})
test('constant guards only contribute reachable exits', t => {
  const config = waveOptions({noImplicitReturns:true})
  project(t, 'function f():number {if(true)return 1;} function g():number {if(false){}else{return 2;}}', {}, config)('check', 0)
  project(t, 'function f(x:boolean):number {if(x)return 1;}', {}, config)('check', 1)
})
test('namespace value visibility stays separate from local types and duplicate modifiers fail', t => {
  project(t, 'export namespace Result { export function f():number{return 1;} } type Result = number;')('check', 0)
  project(t, 'import type { type A } from "./lib";', {'src/lib.ts':'export type A = number;'}, waveOptions({verbatimModuleSyntax:true}))('check', 2)
})

test('readonly array reads and copies preserve element types', t => {
  const copy = 'function copy<T>(xs: readonly T[], n: number): T[] { return xs.slice(0, n); } '
  project(t, copy + 'const xs: number[] = copy([1,2], 1);')('check', 0)
  for (const result of ['xs', 'xs.slice("1")', 'xs.slice(0, 1, 2)', 'xs.reverse()', 'xs.slice(missing)'])
    project(t, copy.replace('xs.slice(0, n)', result))('check', 2)
  project(t, copy + 'const xs: string[] = copy([1], 1);')('check', 2)
  project(t, copy + 'copy([1], "x");')('check', 2)
  project(t, 'function first<T>(xs:readonly T[]):T { return xs[0]; } const x:string = first([1]);')('check', 1)
})

test('string transformations check arguments and chained results', t => {
  const prefix = 'const text = "abc"; '
  for (const call of ['substring(0,1).toUpperCase()', 'replace(/a/g,"b")', 'charAt(0)']) {
    const { reports } = project(t, prefix + 'const bad:number = text.' + call + ';')('check', 1, '--json')
    assert.deepEqual(reports.map(r => r.code), [2322])
  }
  for (const call of ['substring()', 'substring("x")', 'charAt(1,2)', 'replace(/x/,1)', 'replace(missing,"")'])
    project(t, prefix + 'text.' + call + ';')('check', 2)
})

test('nullish and builtin predicates check their subject, target and body', t => {
  const guard = 'function date(x:unknown):x is Date { return x instanceof Date; }'
  project(t, guard + 'function nil(x:unknown):x is null | undefined { return x == null; }')('check', 0)
  project(t, guard.replace('unknown', 'string'))('check', 2)
  project(t, guard.replace('x instanceof Date', '42'))('check', 1)
  project(t, 'const Date = 1; ' + guard)('check', 2)
  project(t, guard.replace('x instanceof', 'missing instanceof'))('check', 2)
})

test('imported array generics infer one element across arguments', t => {
  const files = {'src/lib.ts': 'export function merge<T>(a: readonly T[], b: readonly T[]): T[] { return a.concat(b); }'}
  const prefix = 'import {merge} from "./lib"; '
  project(t, prefix + 'const n:number[] = merge([1],[2]);', files)('check', 0)
  project(t, prefix + 'merge([1],["a"]);', files)('check', 2)
  project(t, prefix + 'merge([1]);', files)('check', 2)
  project(t, prefix + 'merge([1], [2]);', {'src/lib.ts': 'export function merge<T>(a:T[]):T[]; ' + files['src/lib.ts']})('check', 2)
})

test('Set construction, membership and array callbacks retain their element type', t => {
  const src = 'function diff<T>(a:readonly T[], b:readonly T[]):T[] { const set = new Set(b); return a.filter(x => !set.has(x)); }'
  project(t, src)('check', 0)
  project(t, src.replace('set.has(x)', 'set.has(1)'))('check', 2)
  project(t, src.replace('set.has(x)', 'missing(x)'))('check', 2)
  project(t, src.replace('a.filter(x => !set.has(x))', '[...set]'))('check', 0)
  project(t, 'const Set = 1; ' + src)('check', 2)
  project(t, 'const bad:string[] = [...new Set([1])];')('check', 2)
  project(t, 'const xs:readonly number[] = [1]; xs.push(2);')('check', 2)
  project(t, 'const xs:number[] = []; xs.push("wrong");')('check', 2)
  project(t, 'const xs:number[] = []; xs.push(2);')('check', 0)
})

test('numeric accumulation and array writes check both operands', t => {
  const sum = 'function sum(xs:readonly number[]):number { let n=0; for(let i=0;i<xs.length;i++){ n += xs[i] ** 2; } n -= 1; return n % 3; }'
  project(t, sum)('check', 0)
  for (const change of ['n += "x"', 'n -= missing', 'n *= "x"', 'n += xs["x"]', 'n += -2 ** 2'])
    project(t, sum.replace('n -= 1', change))('check', 2)
  project(t, 'const xs:number[] = []; xs[0] = 2;')('check', 0)
  project(t, 'const xs:number[] = []; xs[0] = "x";')('check', 1)
  project(t, 'const xs:readonly number[] = []; xs[0] = 2;')('check', 2)
  project(t, 'const xs:number[] = []; xs["x"] = 2;')('check', 2)
  project(t, 'const xs:(string|number)[] = [1]; xs.filter(x => typeof x === "string").push(2);')('check', 2)
})

test('collection arguments and captured type parameters cannot erase errors', t => {
  project(t, 'const xs:{x:number}[]=[]; xs.push({x:1,y:2});')('check', 2)
  project(t, 'function bad<T>(xs:readonly T[], f:(t:T)=>void):void { f(1); }')('check', 2)
  project(t, 'function ok<T>(xs:readonly T[], f:(t:T)=>void):void { f(xs[0]); }')('check', 0)
  project(t, 'function bad<T>(xs:readonly T[], f:(t:T)=>T):void { f<number>(1); }')('check', 2)
})

test('Array length construction respects annotated writes and shadowing', t => {
  for (const ctor of ['Array', 'new Array']) {
    const src = 'const xs:number[] = ' + ctor + '(3); '
    project(t, src + 'xs[0] = 1;')('check', 0)
    project(t, src + 'xs[0] = "wrong";')('check', 1)
    project(t, 'const Array = 42; ' + src)('check', 2)
    project(t, src.replace('(3)', '(missing)'))('check', 2)
    project(t, src.replace('(3)', '("a")'))('check', 2)
  }
})

test('check resolves named imports across nested barrels and rejects ambiguous owners', t => {
  const files = { 'src/api.ts': 'export * from "./middle";', 'src/middle.ts': 'export { n } from "./leaf";', 'src/leaf.ts': 'export const n: number = 1;' }
  const src = 'import { n as x } from "./api"; const y: string = x;'
  assert.deepEqual(project(t, src, files)('check', 1, '--json').reports.map(r => r.code), [2322])
  project(t, src, { ...files, 'src/api.ts': 'export * from "./middle"; export * from "./other";', 'src/other.ts': 'export const n = "x";' })('check', 2)
})
test('qualified imports separate type and value namespaces', t => {
  const files = { 'src/lib.d.ts': 'export type Size = number; export declare const size: number;' }
  const src = 'import type * as types from "./lib"; import * as api from "./lib"; '
  assert.deepEqual(project(t, src + 'const x: types.Size = api.size; const y: string = api.size;', files)('check', 1, '--json').reports.map(r => r.code), [2322])
  for (const bad of ['const x = types.size;', 'const x: types.Missing = 1;', 'const x = api.Size;'])
    project(t, src + bad, files)('check', 2)
})
test('independent generic function parameters survive local and imported calls', t => {
  const fn = 'export function second<A, B>(a: A, b: B): B { return b; }'
  for (const imported of [true, false]) {
    const files = imported ? { 'src/lib.ts': fn } : {}
    const src = imported ? 'import {second} from "./lib";' : fn
    project(t, src + 'const x: string = second(1, "x");', files)('check', 0)
    assert.deepEqual(project(t, src + 'const x: number = second(1, "x");', files)('check', 1, '--json').reports.map(r => r.code), [2322])
    project(t, src + 'second(1);', files)('check', 2)
  }
  project(t, fn.replace('return b', 'return a'))('check', 2)
  project(t, fn.replace('<A, B>', '<A, A>'))('check', 2)
  project(t, 'function f<A,B>(x:A,y:B,z:A):B{return y;} f(1,2,"x");')('check', 2)
})
test('disjoint nested stars publish distinct declarations', t => {
  const files = { 'src/api.ts': 'export * from "./a"; export * from "./b";', 'src/a.ts': 'export * from "./leaf";', 'src/leaf.ts': 'export const x = 1;', 'src/b.ts': 'export const y = 2;' }
  const src = 'import {x,y} from "./api"; const n: number = x; const m: number = y;'
  project(t, src, files)('check', 0)
  project(t, src, { ...files, 'src/b.ts': 'export const x = 2; export const y = 2;' })('check', 2)
})
test('generic interfaces substitute each field and validate inherited records', t => {
  const lib = 'export interface Pair<A,B> { readonly first: A; second: B }'
  const body = 'interface Child extends Pair<number,string> { flag: boolean } function get(x: Child): string { const n: number = x.first; return x.second; }'
  for (const imported of [true, false]) {
    const src = (imported ? 'import type {Pair} from "./lib";' : lib) + body
    const files = imported ? { 'src/lib.ts': lib } : {}
    project(t, src, files)('check', 0)
    assert.deepEqual(project(t, src.replace('n: number', 'n: boolean'), files)('check', 1, '--json').reports.map(r => r.code), [2322])
    for (const bad of ['Pair<number>', 'Pair<string,number,string>', 'Pair<number,Missing>'])
      project(t, src.replace('Pair<number,string>', bad), files)('check', 2)
    project(t, src.replace('flag: boolean', 'first: string'), files)('check', 2)
  }
  project(t, lib.replace('second: B', 'second: Missing'))('check', 2)
  project(t, lib + 'interface Tagged<T> extends Pair<T,string> { tag: T } function read(x:Tagged<number>):number{return x.first;}')('check', 0)
})
test('explicit barrel aliases outrank stars and preserve type-only visibility', t => {
  const files = {
    'src/leaf.ts': 'export const n: number = 1; export type Count = number;',
    'src/api.ts': 'export { n as value } from "./leaf"; export type { Count as Size } from "./leaf"; export * from "./other";',
    'src/other.ts': 'export const value: string = ""; export type Size = string;'
  }
  const src = 'import {value, type Size} from "./api"; const n: Size = value; const bad: string = value;'
  assert.deepEqual(project(t, src, files)('check', 1, '--json').reports.map(r => r.code), [2322])
  project(t, src, {...files, 'src/api.ts': 'export type {n as value, Count as Size} from "./leaf";'})('check', 2)
  project(t, 'import {value} from "./api";', {...files, 'src/api.ts': 'export { value } from "./loop";', 'src/loop.ts': 'export { value } from "./api";'})('check', 2)
})
test('block directive positions follow the final comment line', t => {
  const src = [
    '/**', '  * @ts-expect-error */', 'const x = 1;',
    '/* @ts-ignore */ const y = 1;', 'const z: number = "z";',
    '/* @ts-expect-error */ // @ts-ignore', 'const a: number = "a";',
    '// @ts-expect-error', '/* barrier */', 'const b: number = "b";'
  ].join('\n')
  assert.deepEqual(project(t, src)('check', 1, '--json').reports.map(r => [r.code, r.line, r.column]),
    [[2578, 2, 1], [2578, 8, 1], [2322, 10, 7]])
})
test('transparent aliases preserve type arguments and lexical bindings', t => {
  const src = 'type Name = string; type Entry<T> = { name: Name; item: T }; type List<T> = Entry<T>[]; function f(x: Entry<number>):string{const y:number=x.item;return x.name;}'
  project(t, src)('check', 0)
  project(t, src.replace('y:number', 'y:string'))('check', 1)
  project(t, src.replace('item: T', 'item: Missing'))('check', 2)
  const files = {'src/lib.ts': 'export type Box<T> = {item:T};'}
  project(t, 'import type {Box} from "./lib"; function f(x:Box<string>):string{return x.item;}', files)('check', 0)
  project(t, 'import type {Box} from "./lib"; type Bad = Box<string,number>;', files)('check', 2)
})
test('imported unique symbol identity follows declarations across barrels', t => {
  const files = {'src/lib.ts': 'export const a: unique symbol = Symbol.for("a"); export const b: unique symbol = Symbol.for("a");', 'src/api.ts': 'export {a as key} from "./lib";'}
  const src = 'import {key} from "./api"; import {a,b} from "./lib"; const x: typeof key = a;'
  project(t, src, files)('check', 0)
  project(t, src.replace('key = a', 'key = b'), files)('check', 2)
})
test('primitive bounds constrain independent parameters without collapsing their identities', t => {
  const fn = 'export function choose<A extends string,B extends number>(x:A,y:B):B { const s:string=x; return y; }'
  const files = {'src/lib.ts': fn}
  for (const imported of [false, true]) {
    const src = imported ? 'import {choose} from "./lib"; ' : fn
    project(t, src + 'const n:number=choose("a",1);', imported ? files : {})('check', 0)
    project(t, src + 'choose(1,1);', imported ? files : {})('check', 2)
  }
  project(t, fn.replace('return y', 'return 1'))('check', 2)
  project(t, fn.replace('B extends number', 'B extends string').replace('return y', 'return x'))('check', 2)
})
test('namespace generic member checks its argument in the importing scope', t => {
  const files = {'src/lib.d.ts':'export interface Box<T extends string> { readonly value: T }'}
  const src = 'import type * as api from "./lib"; type Text=string; function read(x:api.Box<Text>):string{return x.value;}'
  project(t, src, files)('check', 0)
  project(t, src.replace('Text=string', 'Text=number'), files)('check', 2)
  project(t, src.replace('Box<Text>', 'Box<Text,Text>'), files)('check', 2)
})

test('owner-local defaults and nested generic bases survive re-exports', t => {
  const files = {
    'src/base.ts': 'export interface Base<A,B> { left:A; right:B }',
    'src/lib.ts': 'import type {Base as Parent} from "./base"; type Label=string; interface Middle<T,U> extends Parent<T,U> { label:Label } export interface Box<T,U extends T,V=U> extends Middle<T,U> { item:V }',
    'src/api.ts': 'export type {Box as Entry} from "./lib";'
  }
  const src = 'import type * as api from "./api"; type Label=number; function read(x:api.Entry<number,number>, y:api.Entry<number,number,string>):string { const n:number=x.item; const a:string=x.label; return y.item; }'
  project(t, src, files)('check', 0)
  assert.deepEqual(project(t, src.replace('n:number', 'n:string'), files)('check', 1, '--json').reports.map(r => r.code), [2322])
  project(t, src.replace('number,number', 'string,number'), files)('check', 2)
})
test('guarded declarations preserve fields and reject direct cycles', t => {
  const src = 'type NodeItem<A,B,C=A> = { value:C; next?: NodeItem<A,B,C> }; function read(x:NodeItem<number,string>):number{return x.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('):number', '):string'))('check', 1)
  for (const body of ['Loop | string', 'Array<Loop>[number]', 'Loop[] [number]', '{ x:Missing }'])
    project(t, 'type Loop = ' + body + ';')('check', 2)
})
test('concrete utilities retain projected types', t => {
  const src = 'type Fn = (a:number,b:string)=>Promise<string>; type Out = Awaited<ReturnType<Fn>>; type Args = Parameters<Fn>; type K = keyof {a:string;b:number}; const k:K="a"; const n:Args[0]=1; const x:Out="ok";'
  project(t, src)('check', 0)
  project(t, src.replace('x:Out="ok"', 'x:Out=1'))('check', 1)
})
test('generic calls substitute composite results in the declaring scope', t => {
  const files = {'src/lib.ts':'type Wrap<A,B,C> = {first:A; second:B; third:C}; export function make<A,B,C>(a:A,b:B,c:C):Wrap<A,B,C>{throw 0;}'}
  const src = 'import {make} from "./lib"; const x=make(1,"a",2); const y:string=x.second;'
  project(t, src, files)('check', 0)
  project(t, src.replace('y:string', 'y:number'), files)('check', 1)
})
test('inferred callbacks and explicit slots check the complete signature', t => {
  const files = {'src/lib.ts':'export function map<A,B,C>(a:A,b:B,f:(x:A,y:B)=>C):C{return f(a,b);}'}
  const src = 'import {map} from "./lib"; const s:string=map(1,"ok",(x,y)=>y);'
  project(t, src, files)('check', 0)
  project(t, src.replace('=>y', '=>x'), files)('check', 1)
  project(t, src.replace('=>y', '=>missing'), files)('check', 2)
  project(t, src.replace('map(1', 'map<number,string,string>(1').replace('(x,y)=>y', '(x:number,y:string)=>y'), files)('check', 0)
})
test('naked conditionals distribute and validate both branches', t => {
  const src = 'type Select<T,U,Yes,No=never> = T extends U ? Yes : No; type A = Select<string|number,string,boolean,number>; const b:A=true; const n:A=1;'
  project(t, src)('check', 0)
  project(t, src.replace('n:A=1', 'n:A="bad"'))('check', 2)
  project(t, src + ' const v:Select<number,string,boolean,number> = "bad";')('check', 1)
  project(t, src.replace(': No;', ': Missing;'))('check', 2)
})
test('mapped keys and indexed defaults respect source constraints', t => {
  const src = 'type Upper<T> = { [K in keyof T as Uppercase<K & string>]-?: T[K] }; type Item<T,K extends keyof T,V=T[K]> = V; type R = Upper<{x?:number}>; const n:Item<R,"X"> = 1;'
  project(t, src)('check', 0)
  project(t, src.replace('> = 1', '> = "bad"'))('check', 1)
  project(t, src.replace('"X"', '"x"'))('check', 2)
})
test('imported overloads choose the public signature by arity', t => {
  const files = {'src/lib.ts':'export function pick<A,B>(x:A,y:B):B; export function pick<A,B,C>(x:A,y:B,z:C):C; export function pick(x:any,y:any,z?:any):any {return z;}'}
  const src = 'import {pick} from "./lib"; const x:string=pick(1,"ok"); const y:number=pick(1,"ok",2);'
  project(t, src, files)('check', 0)
  project(t, src.replace('y:number', 'y:string'), files)('check', 1)
  project(t, src + 'pick(1);', files)('check', 2)
})
test('generic methods and calls have separate lexical parameter lists', t => {
  const src = 'interface API<T> { choose<A,B>(x:T,a:A,b:B):B } interface F { <A,B>(a:A,b:B):A } function run(api:API<boolean>,f:F):number { const b:string=api.choose(true,1,"a"); return f(1,false); }'
  project(t, src)('check', 0)
  project(t, src.replace('b:string', 'b:number'))('check', 1)
  project(t, src.replace('choose(true', 'choose(1'))('check', 2)
})
test('generic classes validate method bodies before instantiation', t => {
  const src = 'class C<A,B,D=B> { pick(x:A,y:B,z:D):D{return z;} } const obj=new C<number,string>(); const v:string=obj.pick(1,"a","b");'
  project(t, src)('check', 0)
  project(t, src.replace('v:string', 'v:number'))('check', 1)
  project(t, src.replace('return z', 'return x'))('check', 2)
})
test('repeated applications reuse record properties within one file', t => {
  const fields = Array.from({length:64}, (_,i) => 'p'+i+':C').join(';')
  const aliases = Array.from({length:160}, (_,i) => 'type A'+i+'=Row<boolean,string,number>;').join('')
  const src = 'interface Row<A,B,C>{'+fields+'}'+aliases+'function read(x:A159):number{return x.p63;}'
  project(t, src)('check', 0)
  project(t, src.replace('):number', '):string'))('check', 1)
})
test('finite utilities and constructor signatures retain member and argument types', t => {
  const src = 'type Keys="a"|"b"; type R=Record<Keys,number>; type P=Pick<R,Keys>; type C=new (p:P)=>string; type Arg=ConstructorParameters<C>[0]; type Out=InstanceType<C>; function f(x:Arg):number{return x.b;} const s:Out="a";'
  project(t, src)('check', 0)
  project(t, src.replace('s:Out="a"', 's:Out=1'))('check', 1)
  project(t, src.replace('Pick<R,Keys>', 'Pick<R,Keys|"c">'))('check', 2)
})
test('foreign classes and tuple tails preserve actual arguments', t => {
  const files = {'src/lib.ts':'export class Task<A,B,C=B> { get(a:A,b:B,c:C):C{return c;} }'}
  const src = 'import {Task} from "./lib"; type Args=readonly [first:number,...others:string[]]; const t=new Task<number,Args[2]>(); const s:string=t.get(1,"a","b");'
  project(t, src, files)('check', 0)
  project(t, src.replace('const s:string', 'const s:number'), files)('check', 1)
  project(t, src.replace('get(1', 'get(false'), files)('check', 2)
})
test('constraints see later parameters but defaults cannot capture them', t => {
  const src = 'interface Box<T>{v:T} type First<T extends Box<U>,U> = T; function read(x:First<Box<number>,number>):number{return x.v;}'
  project(t, src)('check', 0)
  project(t, src.replace('Box<number>,number', 'Box<string>,number'))('check', 2)
  project(t, 'type Invalid<T=U,U=number> = T;')('check', 2)
  project(t, 'type Cycle<T extends U,U extends T> = T;')('check', 2)
})
test('unary imports lower composite results and suppress NoInfer candidates', t => {
  const files = {'src/lib.ts':'export function nest<T>(x:T):T[][] {throw 0;} export function withDefault<T=string>(x:NoInfer<T>):T { return x; }'}
  const src = 'import {nest,withDefault} from "./lib"; const xs:number[][]=nest(1); const s:string=withDefault("a");'
  project(t, src, files)('check', 0)
  project(t, src.replace('withDefault("a")', 'withDefault(1)'), files)('check', 2)
  project(t, src.replace('s:string', 's:number'), files)('check', 1)
})
test('projection and union edges cannot guard recursive declarations', t => {
  for (const src of [
    'type Loop = ReturnType<() => Loop> | string;',
    'type Direct<T extends T | number> = T;',
    'type Indirect<A extends B,B extends A | number> = A;'
  ]) project(t, src)('check', 2)
  project(t, 'type Valid<T extends U,U> = T; const n:Valid<number,number> = 1;')('check', 0)
})

test('variance checks parameter positions and modifier placement', t => {
  const src = 'interface Channel<in A,out B,in out C>{ send:(a:A,c:C)=>B; current:C } function get(x:Channel<number,string,number>):number{return x.current;}'
  project(t, src)('check', 0)
  for (const bad of ['out A', 'out in A', 'const A', 'in in A'])
    project(t, src.replace('in A', bad))('check', 2)
  project(t, src.replace('out B', 'in B'))('check', 2)
  project(t, 'function bad<out T>(x:T):T{return x;}')('check', 2)
})
test('const slots preserve inferred string literals and validate bounds', t => {
  const src = 'function keep<const T extends string>(x:T):T{return x;} const s:"ok"=keep("ok");'
  project(t, src)('check', 0)
  project(t, src.replace('keep("ok")', 'keep(1)'))('check', 2)
  project(t, src.replace(':"ok"', ':"other"'))('check', 2)
})
test('structurally guarded mutual constraints and transparent cycles', t => {
  project(t, 'interface NodePair<A extends {b:B},B extends {a:A}>{left:A;right:B}')('check', 0)
  project(t, 'interface Bad<A extends B,B extends A>{a:A}')('check', 2)
})
test('forward generic and async signatures keep the body check', t => {
  const src = 'const n:number=pick(1,"x"); function pick<A,B>(a:A,b:B):A{return a;} const p:Promise<number> = later(); async function later():Promise<number>{return 1;}'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('return a', 'return b'))('check', 2)
  project(t, 'const n=hidden(); const f=function hidden():number{return 1;}')('check', 2)
})
test('open utilities specialize in the declaring module', t => {
  const files = {'src/lib.ts':'export type Row<T,K extends keyof T> = Readonly<Required<Pick<Partial<T>,K>>>; export type Dict<K extends PropertyKey,V> = Record<K,V>; export type Rest<T,K extends keyof T> = Omit<T,K>;'}
  const src = 'import type {Row,Dict,Rest} from "./lib"; type D=Dict<"a"|"b",number>; function get(x:Row<D,"a">,y:Rest<D,"a">):number{const n:number=y.b;return x.a;}'
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number', 'n:string'), files)('check', 1)
  project(t, src.replace('Row<D,"a">', 'Row<D,"z">'), files)('check', 2)
  project(t, 'type Bad<T,K> = Pick<T,K>;')('check', 2)
  project(t, 'type Bad<K> = Record<K,number>;')('check', 2)
})
test('indexed union reads require a key on every arm', t => {
  const src = 'type U={x:number}|{x:number;y:string}; const n:U["x"]=1;'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="a";'))('check', 1)
  project(t, src.replace('["x"]', '["y"]'))('check', 2)
})
test('long literal unions preserve every arm and reject unknown names', t => {
  const members = Array.from({length:160}, (_,i) => '"k'+i+'"').join('|')
  const src = 'type Key=|'+members+'; const k:Key="k159";'
  project(t, src)('check', 0)
  project(t, src.replace('="k159"', '="missing"'))('check', 2)
  project(t, src.replace('"k81"', 'Missing'))('check', 2)
})
test('typed anonymous functions check the body against the declared return', t => {
  const src = 'function make(): (a:number)=>number {return function(a:number):number{return a;};}'
  project(t, src)('check', 0)
  project(t, src.replace('return a;', 'return "bad";'))('check', 1)
})
test('overriding fields must refine the inherited contract', t => {
  const src = 'interface Base{readonly kind:"a"|"b";value:number} interface Item extends Base{readonly kind:"a"}'
  project(t, src)('check', 0)
  project(t, src.replace('kind:"a"}', 'kind:"c"}'))('check', 2)
  project(t, src.replace('kind:"a"}', 'value?:number}'))('check', 2)
})
test('recursive interface bounds are checked after the record is complete', t => {
  const src = 'interface Parent<T extends {value:string}>{next?:T} interface Child extends Parent<Child>{value:string}'
  project(t, src)('check', 0)
  project(t, src.replace('Child>{value:string}', 'Child>{value:number}'))('check', 2)
  project(t, 'interface A extends A {x:number}')('check', 2)
})
test('finite string templates preserve prefix, suffix and union members', t => {
  const src = 'type Key<T extends string> = `get-${T}!`; const k:Key<"a"|"b"> = "get-b!";'
  project(t, src)('check', 0)
  project(t, src.replace('get-b!', 'get-c!'))('check', 2)
  project(t, src.replace('extends string', 'extends symbol'))('check', 2)
})
test('typed value queries and forward signatures keep their precise results', t => {
  const src = 'type R=ReturnType<typeof get>; function get():number{return 1;} const v:{a:R}={a:1}; const x:(typeof v)["a"]=1;'
  project(t, src)('check', 0)
  project(t, src.replace('["a"]=1', '["a"]="bad"'))('check', 1)
})
test('readonly mappings preserve array and intersection members', t => {
  const src = 'type R=Readonly<{a:number}&{b:string}>; function read(x:R,v:Readonly<number[]>):number{const s:string=x.b;return v[0];}'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src.replace('return v[0]', 'v[0]=2;return v[0]'))('check', 2)
})
test('renamed re-exports retain both declaration spaces', t => {
  const files = {'src/lib.ts':'export interface Item {x:number} export const Item:string="ok";', 'src/api.ts':'export {Item as Pair} from "./lib";'}
  const src = 'import {Pair} from "./api"; const x:Pair={x:1}; const s:string=Pair;'
  project(t, src, files)('check', 0)
  project(t, src.replace('s:string', 's:number'), files)('check', 1)
})
test('boolean and numeric literal types stay distinct from quoted keys', t => {
  const src = 'interface Props {readonly "~version":1; enabled:true} const n:Props["~version"]=1; const b:Props["enabled"]=true;'
  project(t, src)('check', 0)
  project(t, src.replace(']=1;', ']=2;'))('check', 2)
  project(t, src.replace(']=true;', ']=false;'))('check', 2)
  project(t, src.replace(']=true;', ']="true";'))('check', 2)
  project(t, 'type Bad = Record<true,string>;')('check', 2)
})
test('explicit generic object arguments check contextual method implementations', t => {
  const files = {'src/lib.ts':'export function wrap<T>(value:T):Readonly<T>{throw 0;}'}
  const src = 'import {wrap} from "./lib"; type API=Readonly<{read(n:number):string}>; const api:API=wrap<API>({read(n){const x:number=n;return "ok";}});'
  project(t, src, files)('check', 0)
  project(t, src.replace('return "ok"', 'return missing'), files)('check', 2)
  project(t, src.replace('return "ok"', 'return 1'), files)('check', 1)
  project(t, src.replace('read(n){', 'read(n,b){'), files)('check', 2)
  project(t, src.replace('read(n){', 'typo(n){'), files)('check', 2)
})
test('multiline arrow result is not a generic method', t => {
  const src = 'interface Box<T>{v:T} interface Factory { readonly make: () =>\n Box<number>; }'
  project(t, src)('check', 0)
  project(t, src.replace('Box<number>', 'Box<Missing>'))('check', 2)
})
test('contextual readonly results preserve discriminants through generic calls', t => {
  const files = {'src/lib.ts':'export function wrap<T>(value:T):Readonly<T>{throw 0;}'}
  const src = 'import {wrap} from "./lib"; interface Item{kind:"item"; value:number} type API={make(value:number):Readonly<Item>}; const api=wrap<API>({make(value){return wrap({kind:"item",value});}});'
  project(t, src, files)('check', 0)
  project(t, src.replace('kind:"item",value', 'kind:"other",value'), files)('check', 2)
  project(t, src.replace('kind:"item",value', 'kind:"item",value:"bad"'), files)('check', 2)
})
test('projections may consume an independently recursive declaration', t => {
  const src = 'interface Link<T>{value:T;next?:Link<T>} type Field=Link<number>["value"]; const n:Field=1;'
  project(t, src)('check', 0)
  project(t, src.replace('Field=1', 'Field="bad"'))('check', 1)
  project(t, 'type Loop = ReturnType<F>; type F = () => Loop;')('check', 2)
})
test('generic overload compatibility uses public slots and rejects mismatched results', t => {
  const src = 'function first<A,B>(a:A,b:B):A; function first<X,Y>(x:X,y:Y):X{return x;} const n:number=first(1,"a");'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('):X{return x;', '):Y{return y;'))('check', 2)
  project(t, src.replace('X,Y>', 'X extends string,Y>'))('check', 2)
})
test('constrained indexed access re-evaluates the concrete property', t => {
  const src = 'type ExtractValue<T extends {meta?:{value:unknown}}> = NonNullable<T["meta"]>["value"]; const s:ExtractValue<{meta:{value:string}}> = "ok";'
  project(t, src)('check', 0)
  project(t, src.replace('= "ok"', '= 42'))('check', 1)
  project(t, src.replace('["value"]', '["missing"]'))('check', 2)
})
test('readonly record spreads validate each source and preserve field types', t => {
  const files = {'src/lib.ts':'export function wrap<T>(value:T):Readonly<T>{throw 0;}'}
  const src = 'import {wrap} from "./lib"; interface Item{kind:"item"; value:number} function copy(x:Item,y:{value:number}):Readonly<Item>{return wrap({...x,...y});}'
  project(t, src, files)('check', 0)
  project(t, src.replace('y:{value:number}', 'y:{value:string}'), files)('check', 2)
  project(t, src.replace('...y', '...missing'), files)('check', 2)
})
test('constraints on indexed types use the projected upper bound', t => {
  const src = 'interface Text<T extends string>{value:T} type View<T extends {x:string}> = Text<T["x"]>;'
  project(t, src)('check', 0)
  project(t, src.replace('x:string', 'x:number'))('check', 2)
})
test('optional contextual method parameters retain undefined', t => {
  const files = {'src/lib.ts':'export function wrap<T>(value:T):Readonly<T>{throw 0;}'}
  const src = 'import {wrap} from "./lib"; type API={read(n?:number):number|undefined}; const api=wrap<API>({read(n?){return n;}});'
  project(t, src, files)('check', 0)
  project(t, src.replace('number|undefined', 'number'), files)('check', 2)
})
test('readonly array inference resolves value queries across module boundaries', t => {
  const files = {'src/lib.ts':'export type ElementOf<T> = T extends ReadonlyArray<infer I> ? I : never; const items=["a","b"]; export type Item=ElementOf<typeof items>;'}
  const src = 'import type {Item} from "./lib"; const s:Item="ok";'
  project(t, src, files)('check', 0)
  project(t, src.replace('="ok"', '=1'), files)('check', 1)
  project(t, src, {'src/lib.ts':files['src/lib.ts'].replace('typeof items', 'typeof missing')})('check', 2)
})
test('forward overloads expose public arities only', t => {
  const src = 'const n:number=pick(1,"a"); function pick<A,B>(a:A,b:B):A; function pick(a:any,b?:any):any{return a;}'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('pick(1,"a")', 'pick(1)'))('check', 2)
})
test('generic implementation constraints are checked across imports', t => {
  const files = {'src/lib.ts':'export function first<A,B>(a:A,b:B):A; export function first<X,Y>(x:X,y:Y):X{return x;}'}
  const src = 'import {first} from "./lib"; const v:number=first(1,"s");'
  project(t, src, files)('check', 0)
  project(t, src.replace('v:number', 'v:string'), files)('check', 1)
  project(t, src, {'src/lib.ts':files['src/lib.ts'].replace('X,Y>', 'X extends string,Y>')})('check', 2)
})
test('mapped types cache by operation and source slot', t => {
  const src = 'function same<A,B>(x:Partial<A>,y:B):Partial<A>{return x;}'
  project(t, src)('check', 0)
  project(t, src.replace('):Partial<A>', '):Partial<B>'))('check', 2)
  project(t, src.replace('):Partial<A>', '):Required<A>'))('check', 2)
})
test('unary const slots keep numeric literal constraints', t => {
  const src = 'function keep<const T>(n:T):T{return n;} const two:2=keep(2);'
  project(t, src)('check', 0)
  project(t, src.replace('keep(2)', 'keep(3)'))('check', 2)
})

test('string dictionaries preserve element types and reject mixed signatures', t => {
  const src = 'interface Dict { [key:string]: number } declare const d: Dict; for (const key in d) { const n:number = d[key]; }'
  project(t, src)('check', 0)
  assert.equal(project(t, src.replace('n:number', 'n:string'))('check', 1, '--json').reports[0].code, 2322)
  for (const bad of ['interface D { [k:string]:number; s:string }', 'type D = { [k:string]:Missing }', src + 'd[false];'])
    project(t, bad)('check', 2)
})

test('getter reads and mapped keys preserve readonly fields', t => {
  const src = 'interface View { get size(): number; } type Copy<T> = { [P in keyof T]: T[P] }; declare const v:Copy<View>;'
  project(t, src + 'const n:number=v.size;')('check', 0)
  project(t, src + 'v.size=2;')('check', 2)
  project(t, src.replace('T[P]', 'T[Missing]'))('check', 2)
})

test('finally visits each exit and tuple bindings retain their slots', t => {
  const src = 'declare const pair: readonly [string, number]; const [s,n]=pair; function f():number { try { return n; } finally { const text:string=s; } }'
  project(t, src)('check', 0)
  project(t, src.replace('text:string','text:number'))('check', 1)
  project(t, src.replace('[s,n]', '[s,n,x]'))('check', 2)
  project(t, src.replace('finally', 'catch { missing(); } finally'))('check', 2)
})

test('nullable coalescing checks fallback types', t => {
  const src = 'declare const n:number|null; const v:number=n ?? 0;'
  project(t, src)('check', 0)
  project(t, src.replace('?? 0', '?? missing'))('check', 2)
  project(t, src.replace('?? 0', '?? "bad"'))('check', 2)
})

test('local value exports and unique symbol factories', t => {
  project(t, 'const n=1; export {n as value};')('check', 0)
  project(t, 'const n=1; export {n as value, n as value};')('check', 2)
  const src = 'export const a:unique symbol=Symbol(); export const b=Symbol("b");'
  project(t, src)('check', 0)
  project(t, src + 'const v:typeof a=b;')('check', 2)
  project(t, src.replace('Symbol()', 'Symbol(42)'))('check', 2)
})

test('Array.from produces a mutable copy with checked elements', t => {
  const src = 'declare const xs:readonly number[]; const copy:number[]=Array.from(xs).reverse(); const text:string=Array.from("abc").reverse().join("");'
  project(t, src)('check', 0)
  for (const bad of ['xs.reverse();','Array.from(1);','Array.from(xs).push("bad");','Array.from(xs).reverse(1);'])
    project(t, src + bad)('check', 2)
})

test('iteration checks map keys and set values independently', t => {
  const src = 'declare const m:Map<string,number>; const s=new Set<number>(); for(const [k,v] of m){ s.add(v); m.set(k,v); } for(const n of s){ const x:number=n; }'
  project(t, src)('check', 0)
  for (const bad of ['s.add(k)', 'm.set(v,k)', 'm.get(v)', 'missing()'])
    project(t, src.replace('s.add(v)',bad))('check', 2)
})

test('primitive parameters accept checked writes', t => {
  const src = 'function drop(n:number):number { n = Math.max(n,0); return n; }'
  project(t, src)('check', 0)
  project(t, src.replace('Math.max(n,0)', '"bad"'))('check', 1)
})

test('default function signatures are checked at the use and declaration sites', t => {
  const lib = 'export default function make(x:number):{value:number} { return {value:x}; }'
  const src = 'import build from "./lib"; const n:number=build(1).value;'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('build(1)', 'build("bad")'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('value:x','value:missing')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('default ', '')})('check', 2)
})

test('iterable and array-like inputs expose different operations', t => {
  const src = 'declare const a:ArrayLike<number>; declare const it:Iterable<number>; for(const n of it){ const x:number=n; } const n:number=a[0]+a.length;'
  project(t, src)('check', 0)
  for (const bad of ['a.push(1);','a[0]=1;', 'it[0];', 'for(const x of a){ void x; }'])
    project(t, src + bad)('check', 2)
})

test('nullable error reads preserve the fallback', t => {
  const src = 'declare const err:Error|null; const msg:string=err?.message ?? "fallback";'
  project(t, src)('check', 0)
  project(t, src.replace('message','unknownField'))('check', 2)
  project(t, src.replace('string=', 'number='))('check', 1)
})

test('generic arrow slots retain bounds in local and imported calls', t => {
  const lib = 'export const id = <T extends number>(n:T):T => n;'
  const src = 'import {id} from "./lib"; const n:number=id(1);'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('id(1)', 'id("wrong")'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('=> n', '=> missing')})('check', 2)
  project(t, lib + 'id<string>("a");')('check', 2)
})

test('signed integer types keep magnitude and sign', t => {
  const src = 'type Code=-1; const x:Code=-1;'
  project(t, src)('check', 0)
  project(t, src.replace('x:Code=-1','x:Code=1'))('check', 2)
  project(t, 'const x:-0=0;')('check', 0)
})

test('dictionary entries and replacement callback values are checked', t => {
  const src = 'const table:Record<string,string> = {"&":"amp"}; for(const [k,v] of Object.entries(table)){ const s:string=k+v; } const text:string="&".replace(/&/g, m=>table[m]);'
  project(t, src)('check', 0)
  for (const bad of ['m=>1','m=>missing','m=>table[false]'])
    project(t, src.replace('m=>table[m]',bad))('check', 2)
  project(t, src.replace('Object.entries(table)', 'Object.entries(null)'))('check', 2)
})

test('hoisted function after automatic semicolon insertion resolves its typed signature', t => {
  const src = 'const n:number=read(1)\nfunction read(x:number):number { return x; }'
  project(t, src)('check', 0)
  project(t, src.replace('read(1)', 'read("bad")'))('check', 2)
})

test('standard constructors reject shadowed and invalid operands', t => {
  project(t, 'function guard(x:unknown):x is Error { return x instanceof Error; }')('check', 0)
  project(t, 'const Error=1; function guard(x:unknown){ return x instanceof Error; }')('check', 2)
  project(t, 'function guard(x:unknown):x is ArrayBuffer { return x instanceof ArrayBuffer; }')('check', 0)
})

test('local export lists resolve only published values through aliases', t => {
  const lib = 'function read(x:number):number { return x; } const n=1; export {read as get,n as value};'
  const files = {'src/lib.ts':lib, 'src/barrel.ts':'export {get as fn, value} from "./lib";'}
  const src = 'import {fn,value} from "./barrel"; const x:number=fn(value);'
  project(t, src, files)('check', 0)
  project(t, src.replace('fn(value)', 'fn("bad")'), files)('check', 2)
  project(t, 'import {read} from "./lib";', files)('check', 2)
  project(t, src, {...files, 'src/lib.ts':lib.replace('read as get','missing as get')})('check', 2)
})

test('declaration markers validate arguments and iterator protocols stay separate', t => {
  const src = 'type Spec<T> = { value:T } & ThisType<T>; declare const it: Iterator<string>; const same:Iterator<string> = it;'
  project(t, src)('check', 0)
  for (const bad of ['it.next();','const n:Iterator<number> = it;', 'const a:AsyncIterator<string> = it;', 'type X = ThisType<Missing>;'])
    project(t, src + bad)('check', 2)
})

test('mapped modifiers and distribution retain required property checks', t => {
  const src = 'type Soft<T> = T extends unknown ? { [K in keyof T]?: T[K] } : never; type Solid<T> = { [K in keyof T]-?: T[K] }; const a:Soft<{n:number}> = {}; const b:Solid<{n?:number}> = {n:1};'
  project(t, src)('check', 0)
  project(t, src.replace('{n:1}', '{}'))('check', 2)
  project(t, src.replace('T[K]', 'T[missing]'))('check', 2)
})

test('unknown dictionary entries narrow inside each typeof branch only', t => {
  const src = 'declare const d:Record<string,unknown>; for(const [k,v] of Object.entries(d)){ if(typeof v==="number"){ const n:number=v; } else if(typeof v==="string"){ const s:string=v; } }'
  project(t, src)('check', 0)
  const bad = project(t, src.replace('s:string', 's:number'))('check', 1, '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
  project(t, 'function read(x:unknown):string { if(typeof x!=="string") return ""; return x; }')('check', 0)
  project(t, 'function outer(x:unknown) { if(typeof x==="string"){ const s:string=x; } const n:number=x; }')('check', 1)
})

test('deep aliases preserve owner bindings and public overloads', t => {
  const files = {
    'src/base.ts': 'export const n:number=1;',
    'src/lib.ts': 'import {n as input} from "./base"; export const value=input; export function read():number; export function read(x:string):string; export function read(x?:string):any{return x;}'
  }
  for (let i = 0; i < 45; i++)
    files['src/b' + i + '.ts'] = 'export {read,value} from "./' + (i ? 'b' + (i - 1) : 'lib') + '";'
  const src = 'import {read,value} from "./b44"; const input="shadow"; const a:number=read(); const b:string=read("x"); const c:number=value;'
  project(t, src, files)('check', 0)
  assert.deepEqual(project(t, src.replace('c:number','c:string'), files)('check', 1, '--json').reports.map(r => r.code), [2322])
  project(t, src + 'read(1);', files)('check', 2)
  project(t, src, {...files, 'src/b1.ts':'export {read,value} from "./b41";'})('check', 2)
})

test('re-exported local imports keep their source identity', t => {
  const files = {
    'src/base.ts':'export const f=(n:number):number=>n;',
    'src/api.ts':'import {f as local} from "./base"; export {local as first,local as second};'
  }
  const src = 'import {first,second} from "./api"; const x:number=first(second(1));'
  project(t, src, files)('check', 0)
  project(t, src.replace('x:number','x:string'), files)('check', 1)
  project(t, 'import {local} from "./api";', files)('check', 2)
  project(t, src, {...files, 'src/base.ts':'import {first} from "./api"; export const f=first;'})('check', 2)
})

test('returned function expressions check captured inputs and results', t => {
  const src = 'function make(n:number):(x:number)=>number {return function add(x:number):number{return x+n;};} const x:number=make(1)(2);'
  project(t, src)('check', 0)
  project(t, src.replace('x+n','"bad"'))('check', 1)
  project(t, src.replace('x+n','missing'))('check', 2)
})

test('iterator helpers respect the library, callback and item types', t => {
  const config = {compilerOptions:{strict:true,target:'ESNext',lib:['ESNext'],types:[]}}
  const src = 'function take<T>(it:Iterator<T>,n:number):IteratorObject<T,undefined>{return Iterator.from(it).take(n);}'
  const pred = 'function some(it:Iterator<string>,f:(v:string,i:number)=>boolean):boolean{return Iterator.from(it).some(f);}'
  project(t, src + pred, {}, config)('check', 0)
  project(t, src)('check', 2)
  for (const bad of [src.replace('n:number','n:string'),src.replace('Object<T','Object<string'),pred.replace('v:string','v:number'),'const Iterator=1;'+src])
    project(t, bad, {}, config)('check', 2)
})

test('null filters distribute over record unions', t => {
  const src = 'type Present<T> = T extends null|undefined ? never : T; type Row={n:number}; const row:Present<Row|null|undefined> = {n:1};'
  project(t, src)('check', 0)
  project(t, src.replace('n:1','n:"bad"'))('check', 2)
})

test('returned record methods consume contextual arguments and check bodies', t => {
  const src = 'interface A {kind:"ok"; "run"(n:number):number} function make():A{return {kind:"ok","run"(n){return n;}};}'
  project(t, src)('check', 0)
  project(t, src.replace('return n;', 'return "bad";'))('check', 2)
  project(t, src.replace('return n;', 'return missing;'))('check', 2)
  project(t, src.replace('kind:"ok",','kind:"other",'))('check', 2)
})

test('recursive typeof crosses a record boundary only', t => {
  const src = 'interface A {ref:typeof make; n:number} function make():A{return {ref:make,n:1};} const x:number=make().ref().n;'
  project(t, src)('check', 0)
  project(t, src.replace('x:number','x:string'))('check', 1)
  project(t, src.replace('ref:make','ref:1'))('check', 2)
  project(t, 'function make():typeof make {return make;}')('check', 2)
})

test('iterator inference preserves the element at generic calls', t => {
  const src = 'declare const it:Iterator<string>; function copy<T>(x:Iterator<T>):Iterator<T>{return x;} const out:Iterator<string> = copy(it);'
  project(t, src)('check', 0)
  project(t, src.replace('out:Iterator<string>', 'out:Iterator<number>'))('check', 2)
})

test('generic factory identity checks the recursive base return contract', t => {
  const src = 'interface Base {readonly ref:(...args:any[])=>Base; readonly kind:string} interface Action<T> extends Base {readonly ref:typeof make;readonly kind:"ok";value:T} function make<T>(value:T):Action<T>{return {ref:make,kind:"ok",value};}'
  project(t, src)('check', 0)
  project(t, src.replace('=>Base','=>number'))('check', 2)
  project(t, src.replace('ref:make','ref:1'))('check', 2)
  project(t, src.replace('kind:"ok",','kind:"bad",'))('check', 2)
})

test('a contextual method can omit trailing parameters without losing its body', t => {
  const src = 'interface Action {async:false;run:(n:number,flag:boolean)=>number} function make():Action{return {async:false,run(n){return n;}};}'
  project(t, src)('check', 0)
  project(t, src.replace('async:false,','async:true,'))('check', 2)
  project(t, src.replace('return n;', 'return "bad";'))('check', 2)
})

test('named expressions preserve type argument commas in their result', t => {
  const src = 'type Pair<A,B> = {left:A;right:B}; function make():(x:number)=>Pair<number,string>{return function pair(x:number):Pair<number,string>{return {left:x,right:"s"};};}'
  project(t, src)('check', 0)
  project(t, src.replace('right:"s"', 'right:1'))('check', 2)
})

test('boolean discriminants narrow record reads only within the guarded path', t => {
  const src = 'type Data={typed:true;value:string}|{typed:false;value:number}; function run(d:Data){if(d.typed){const s:string=d.value;}else{const n:number=d.value;}}'
  project(t, src)('check', 0)
  project(t, src.replace('s:string','s:number'))('check', 1)
  project(t, src.replace('typed:true','typed:boolean'))('check', 2)
  project(t, src.slice(0,-1)+'const s:string=d.value;}')('check', 2)
  project(t, src.replace('if(d.typed)', 'if(d.missing)'))('check', 2)
})

test('returned methods check receiver properties and short circuit operands', t => {
  const src = 'type D={typed:true;value:string}|{typed:false;value:unknown}; interface A {re:RegExp;run(d:D):boolean} function make():A{return {re:/a/,run(d){if(d.typed && this.re.test(d.value)){return true;}return false;}};}'
  project(t, src)('check', 0)
  project(t, src.replace('this.re','this.other'))('check', 2)
  project(t, src.replace('d.typed && ',''))('check', 2)
})

test('inferred intersections keep both the bound and extra fields', t => {
  const fn = 'export function visit<const T extends {id:number}>(x:T & {name:string;active?:boolean}):void {}'
  const src = 'import {visit} from "./lib"; function run(x:{id:number;name:string;active:boolean}){visit(x);}'
  const files = {'src/lib.ts':fn}
  project(t, src, files)('check', 0)
  for (const bad of [src.replace('id:number','id:string'), src.replace('name:string;',''), src.replace('active:boolean','active:string')])
    project(t, bad, files)('check', 2)
})

test('bounded overload implementation checks do not change the public calls', t => {
  const src = 'interface Box<T>{get:(input:T)=>T} function build<T extends string>():Box<T>; function build():Box<string>{return {get(input){return input;}};}'
  project(t, src)('check', 0)
  project(t, src.replace('Box<string>', 'Box<number>'))('check', 2)
  project(t, src.replace('return input;', 'return 1;'))('check', 2)
  project(t, src+'build(1);')('check', 2)
})

test('numeric predicate values and string trimming retain call signatures', t => {
  const src = 'const f=Number.isFinite; const ok:boolean=f(1); const s:string=" x ".trimStart().trimEnd();'
  project(t, src)('check', 0)
  project(t, src.replace('f(1)', 'f(1,2)'))('check', 2)
  project(t, src.replace('trimEnd()', 'trimEnd(1)'))('check', 2)
  project(t, 'const Number={isFinite:1};'+src)('check', 2)
})

test('iterator reduce checks the initial accumulator and callback inputs', t => {
  const config = {compilerOptions:{strict:true,target:'ESNext',lib:['ESNext'],types:[]}}
  const src = 'function fold(it:Iterator<string>,f:(n:number,x:string,i:number)=>number):number{return Iterator.from(it).reduce(f,0);}'
  project(t, src, {}, config)('check', 0)
  project(t, src.replace('f,0','f,"0"'), {}, config)('check', 2)
  project(t, src.replace('x:string','x:number'), {}, config)('check', 2)
})

test('an empty record default requires optional destructured fields', t => {
  const lib = 'interface Options {enabled?:boolean} export function configure<T>(value:T,{enabled}:Options={}):T{const flag:boolean|undefined=enabled;return value;}'
  const src = 'import {configure} from "./lib"; const n:number=configure(1); configure(1,{enabled:true});'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('enabled:true','enabled:"yes"'), {'src/lib.ts':lib})('check', 2)
  for (const bad of [lib.replace('enabled?', 'enabled'),lib.replace('{enabled}', '{unknownKey}'),lib.replace('Options={}', 'Options={enabled:1}')])
    project(t, src, {'src/lib.ts':bad})('check', 2)
})

test('explicit generic block callbacks use concrete parameter and result types', t => {
  const files = {'src/lib.ts':'export function use<A,B>(f:(x:A,emit:(v:B)=>void)=>boolean|void):void {}'}
  const src = 'import {use} from "./lib"; use<string,number>((x,emit)=>{if(x){emit(1);}});'
  project(t, src, files)('check', 0)
  for (const bad of [src.replace('emit(1)','emit(x)'),src.replace('x,emit','x,emit,extra'),src.replace('emit(1)','missing()')])
    project(t, bad, files)('check', 2)
  project(t, src, {'src/lib.ts':files['src/lib.ts'].replace('boolean|void','boolean')})('check', 2)
})

test('deep star chains expose only the published class', t => {
  const files = {'src/lib.ts':'class Box { value:number=1; } export {Box as Public};'}
  for (let i = 0; i < 1025; i++)
    files['src/b'+i+'.ts'] = 'export * from "./' + (i ? 'b'+(i-1) : 'lib') + '";'
  const src = 'import {Public as Box} from "./b1024"; const box:Box=new Box(); const n:string=box.value;'
  assert.deepEqual(project(t, src, files)('check', 1, '--json').reports.map(r=>r.code), [2322])
  project(t, 'import {Box} from "./lib";', {'src/lib.ts':files['src/lib.ts']})('check', 2)
})

test('explicit default aliases can cross another named barrel', t => {
  const files = {'src/lib.ts':'export default function make():number{return 1;}',
    'src/a.ts':'export {default as create} from "./lib";', 'src/b.ts':'export {create as default} from "./a";'}
  const src = 'import get from "./b"; const n:number=get();'
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src, {...files, 'src/b.ts':'export * from "./a";'})('check', 2)
  project(t, src, {...files, 'src/lib.ts':'export const make=():number=>1;', 'src/a.ts':'export {make as create} from "./lib";'})('check', 0)
})

test('fresh options reject unknown properties at every call boundary', t => {
  for (const fn of ['function use({flag}:Opt={}){}','function use<T>(v:T,{flag}:Opt={}){}','function use(o:Opt):void; function use(o:Opt):void{}']) {
    const prefix = 'interface Opt {flag?:boolean} '+fn
    const call = fn.includes('<T>') ? 'use(1,' : 'use('
    project(t, prefix+call+'{flag:true,extra:1});')('check', 2)
    project(t, prefix+'const opts={flag:true,extra:1};'+call+'opts);')('check', 0)
  }
})
test('numeric template slots retain integer literals and their affixes', t => {
  const src = 'type Label<N extends number> = `#${N}!`; const x:Label<2|-3> = "#-3!";'
  project(t, src)('check', 0)
  project(t, src.replace('#-3!', '#4!'))('check', 2)
  project(t, src.replace('2|-3', 'symbol'))('check', 2)
})
test('unknown takes the false branch of a strict nullish test', t => {
  const src = 'type F<T> = T extends null | undefined ? number : string; const x:F<unknown> = "ok";'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
})
test('predicates on optional inputs retain their parameter type', t => {
  const src = 'function isArray(value?:any):value is any[]{return Array.isArray(value);}'
  project(t, src)('check', 0)
  project(t, src.replace('value?:any', 'value?:number'))('check', 2)
  project(t, src.replace('Array.isArray(value)', 'missing(value)'))('check', 2)
})
test('contextual numeric templates require matching affixes and a numeric expression', t => {
  const src = 'function f(n:number):{label:`<=${number}px`}{return {label:`<=${n}px`};}'
  project(t, src)('check', 0)
  for (const bad of ['>=${n}px', '<=${n}pt', '<=${missing}px', '<=${"bad"}px'])
    project(t, src.replace('<=${n}px', bad))('check', 2)
})
test('annotated anonymous functions parse commas inside the result type', t => {
  const src = 'const f = function(n:number):Record<string,number>{return {a:n};};'
  project(t, src)('check', 0)
  project(t, src.replace('a:n', 'a:missing'))('check', 2)
  project(t, src.replace('a:n', 'a:"bad"'))('check', 2)
})
test('nested numeric patterns share identity only for the same text', t => {
  const src = 'function f(x:{label:`>=${number}ms`}):{label:`>=${number}ms`}{return x;}'
  project(t, src)('check', 0)
  project(t, src.replace('>=', '<='))('check', 2)
  project(t, src.replace('ms', 's'))('check', 2)
})
test('typed callbacks infer a result slot while checking input types', t => {
  const src = 'function apply<A,B>(a:A,f:(v:A)=>B):B{return f(a);} function cb(n:number):string{return "ok";} const s:string=apply(1,cb);'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src.replace('n:number', 'n:string'))('check', 2)
})
test('open records distinguish both key and value identities', t => {
  const src = 'function f<K extends PropertyKey,J extends PropertyKey>(x:Record<K,number>):Record<K,number>{return x;}'
  project(t, src)('check', 0)
  project(t, src.replace('Record<K,number>', 'Record<J,number>'))('check', 2)
  project(t, src.replace('Record<K,number>', 'Record<K,string>'))('check', 2)
})
test('union length requires every alternative to have a length', t => {
  const src = 'function size(v:string|ArrayLike<unknown>|readonly number[]):number{return v.length;}'
  project(t, src)('check', 0)
  project(t, src.replace('readonly number[]', 'boolean'))('check', 2)
  project(t, src.replace('v.length', 'v.missing'))('check', 2)
})
test('indexed string elements and array-like values preserve distinct types', t => {
  const src = 'type Item=string[number]; const s:Item="ok"; type N=ArrayLike<number>[number]; const n:N=1;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
  project(t, src.replace('n:N=1', 'n:N="bad"'))('check', 1)
})
test('unknown fails a guard composed of array and dictionary types', t => {
  const src = 'type F<T> = T extends Record<string,unknown>|readonly unknown[] ? number : string; const s:F<unknown> = "ok";'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '42'))('check', 1)
  project(t, src.replace('readonly unknown[]', 'Missing'))('check', 2)
})
test('a leading boolean discriminant holds in the true branch of a conjunction', t => {
  const src = 'type D={ok:true;value:string}|{ok:false;value:unknown}; function f(d:D){if(d.ok && d.value.length>0){const n:number=d.value.length;}}'
  project(t, src)('check', 0)
  project(t, src.replace('&&', '&& true ||'))('check', 2)
  project(t, src.replace('){const n', '){}else{const n'))('check', 2)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
})
test('bigint arithmetic checks both operands and the literal target', t => {
  const src = 'function f(n:bigint):bigint{let x=0n; if(n>0n){x+=n*2n;}return x-1n;}'
  project(t, src)('check', 0)
  project(t, src.replace('2n', '2'))('check', 2)
  project(t, src.replace('x+=n*2n', 'x+=1'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2019',types:[]}})('check', 2)
})
test('string and numeric dictionary indices preserve their value type', t => {
  const src = 'function f(v:Record<string|number,boolean>):boolean{return v[1];}'
  project(t, src)('check', 0)
  project(t, src.replace('v[1]', 'v[true]'))('check', 2)
  project(t, src.replace('|number', '|Missing'))('check', 2)
  project(t, src.replace('):boolean', '):number'))('check', 1)
})
test('iterator result reads account for both yield and completion', t => {
  const src = 'function read(v:IteratorResult<number,string>):number|string{return v.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('number|string', 'number'))('check', 2)
  project(t, src.replace('v.value', 'v.other'))('check', 2)
  project(t, src.replace('number,string', 'number,Missing'))('check', 2)
})
test('the integer intersection test for any keeps both boolean literals distinct', t => {
  const src = 'type A<T> = 0 extends 1 & T ? true : false; const a:A<any> = true; const b:A<unknown> = false; const c:A<never> = false;'
  project(t, src)('check', 0)
  project(t, src.replace('= true;', '= false;'))('check', 2)
  project(t, src.replace('& T', '& Missing'))('check', 2)
  project(t, src.replace('1 &', '0 &'))('check', 2)
})
test('size on a Blob and collection union requires the DOM library', t => {
  const src = 'function size(x:Blob|Map<unknown,unknown>|Set<unknown>):number{return x.size;}'
  project(t, src)('check', 0)
  project(t, src.replace('Set<unknown>', 'string'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2022',lib:['ES2022'],types:[]}})('check', 2)
})
test('iterator completion leaves the yield type after an early return', t => {
  const config = {compilerOptions:{strict:true,target:'ESNext',lib:['ESNext'],types:[]}}
  const src = 'function head(it:Iterator<string>):string|undefined{const r=it.next();if(r.done){return undefined;}it.return?.();return r.value;}'
  project(t, src, {}, config)('check', 0)
  for (const bad of [src.replace('string|undefined','number|undefined'),src.replace('next()', 'next(missing)'),src.replace('return?.()', 'return?.(missing)')])
    project(t, bad, {}, config)('check', 2)
})
test('optional direct calls check the arguments and retain undefined', t => {
  const src = 'function call(f?: (n:number)=>string):string|undefined{return f?.(1);}'
  project(t, src)('check', 0)
  project(t, src.replace('?.(1)', '?.("bad")'))('check', 2)
  project(t, src.replace('string|undefined', 'string'))('check', 2)
})
test('open record writes and reads use the same key slot and value type', t => {
  const src = 'function f<K extends PropertyKey,J extends PropertyKey>(key:K,other:J):Record<K,number>{const out={} as Record<K,number>;out[key]=(out[key]??0)+1;return out;}'
  project(t, src)('check', 0)
  const {reports} = project(t, src.replace('(out[key]??0)+1','"bad"'))('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code,r.column]), [[2322,122]])
  for (const bad of [src.replace('out[key]=','out[other]='),src.replace('out[key]??','out[other]??'),src.replace('??0','??"oops"'),src.replace('{} as','{x:missing} as')])
    project(t, bad)('check', 2)
})
test('array-valued records preserve their element and readonly flags', t => {
  const config = {compilerOptions:{strict:true,target:'ESNext',lib:['ESNext'],types:[]}}
  const src = 'function group<K extends PropertyKey,T>(k:K,v:T):Record<K,T[]>{const out={} as Record<K,T[]>;if(!Object.hasOwn(out,k)){out[k]=[];}out[k].push(v);return out;}'
  project(t, src, {}, config)('check', 0)
  for (const bad of [src.replace('out,k','out,missing'),src.replace('push(v)','push(42)'),src.replace('as Record<K,T[]>','as Record<K,readonly T[]>')])
    project(t, bad, {}, config)('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2020',lib:['ES2020'],types:[]}})('check', 2)
})
test('numeric interpolations widen when stored without a contextual type', t => {
  const src = 'function f(n:number):{label:`${number}`}{const x=`${n}`;return {label:x};}'
  project(t, src)('check', 2)
  project(t, src.replace('const x=', 'const x:`${number}`='))('check', 0)
  project(t, src.replace('label:x','label:`${n}`'))('check', 0)
})
test('contextual numeric templates retain union alternatives', t => {
  const src = 'type Out=`${number}ms`|`${number} s`; function f(n:number):Out{return `${n}ms`;}'
  project(t, src)('check', 0)
  project(t, src.replace('${n}ms','${n}s'))('check', 2)
})

test('Omit and ThisType use the full return slot only as the method receiver', t => {
  const files = {'src/lib.ts':'export function wrap<T extends {id:number}>(arg:Omit<T,"id"> & ThisType<T>):T {throw 0;}'}
  const src = 'import {wrap} from "./lib"; interface Api {id:number; label:string; run(x:number):number} function make():Api{return wrap({label:"ok",run(x){return this.id+x;}});}'
  project(t, src, files)('check', 0)
  project(t, src.replace('wrap({','wrap<Api>({'), files)('check', 0)
  for (const bad of [src.replace('this.id','this.missing'), src.replace('this.id+x','this.label'), src.replace('label:"ok",',''), src.replace('label:"ok"', 'id:1,label:"ok"'), src.replace('id:number','id:string')])
    project(t, bad, files)('check', 2)
  project(t, src, {'src/lib.ts':files['src/lib.ts'].replace('ThisType<T>', 'ThisType<{other:string}>')})('check', 2)
})

test('boolean field writes preserve literal values and prove incompatible assertion arms', t => {
  const defs = 'interface A {typed?:false; issues?:undefined; value:unknown} interface B {typed:true; issues?:undefined; value:string} interface C {typed:false; issues:[string,...string[]]; value:unknown} '
  const src = defs + 'function x(a:A):B|C {\n// @ts-expect-error\na.typed=true;\n// @ts-expect-error\nreturn a as B|C;}'
  project(t, src)('check', 0)
  const bad = project(t, src.replace('// @ts-expect-error\n',''))('check', 1, '--json')
  assert.deepEqual(bad.reports.map(r => [r.code,r.message]), [[2322,"Type 'true' is not assignable to type 'false'."]])
  assert.equal(project(t, src.replace('typed=true','typed=false'))('check', 1, '--json').reports[0].code, 2578)
  for (const bad of [src.replace('issues:[','issues?:['), src.replace('B|C;}','B|Missing;}'), src.replace('// @ts-expect-error\nreturn','return')])
    project(t, bad)('check', 2)
})

test('imported factory identity belongs to the declaring module', t => {
  const lib = 'interface Base {readonly ref:(...args:any[])=>Base; readonly kind:string} export interface Action<T> extends Base {readonly ref:typeof make;readonly kind:"ok";value:T} export function make<T>(value:T):Action<T>{return {ref:make,kind:"ok",value};}'
  const src = 'import type {Action} from "./lib"; function make():string{return "";} declare const a:Action<number>; const n:number=a.value;'
  const files = {'src/lib.ts':lib}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src, {'src/lib.ts':lib.replace('=>Base','=>number')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('typeof make','typeof absent')})('check', 2)
})

test('mixed generic overloads retain the concrete public arity', t => {
  const src = 'function pick():number; function pick<T,U>(x:T,y:U):T; function pick(x?:any,y?:any):any{throw 0;} const n:number=pick(); const s:string=pick("ok",1);'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('pick();','pick(1);'))('check', 2)
})

test('weak collections keep distinct key domains and constructors', t => {
  const src = 'function isMap(x:unknown):x is WeakMap<WeakKey,any>{return x instanceof WeakMap;} function isSet(x:unknown):x is WeakSet<WeakKey>{return x instanceof WeakSet;}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('WeakKey','number'), 'const WeakMap=1; '+src, 'declare const a:WeakSet<WeakKey>; const b:WeakMap<WeakKey,any> =a;'])
    project(t, bad)('check', 2)
})

test('ambient function groups require distinct public arities', t => {
  const lib = 'export declare function choose():number; export declare function choose(s:string):string;'
  const files = {'src/lib.d.ts':lib}
  const src = 'import {choose} from "./lib"; const n:number=choose(); const s:string=choose("x");'
  const config = {compilerOptions:{strict:true,skipLibCheck:true,types:[]}}
  project(t, src, files, config)('check', 0)
  project(t, src.replace('n:number','n:string'), files, config)('check', 1)
  project(t, src.replace('"x"','42'), files, config)('check', 2)
  for (const bad of [lib.replace('s:string','s?:string'), lib.replace('s:string','s:Missing'), lib+' export declare const choose:number;'])
    project(t, src, {'src/lib.d.ts':bad}, config)('check', 2)
})

test('array expression callbacks check the item in a nested scope', t => {
  const src = 'function f(xs:readonly string[],eq:(a:string,b:string)=>boolean):string{const word=1; const ok=xs.every(x=>!eq(x,"")); const found=xs.some(x=>eq(x,"a")); return xs.map(word=>word.toUpperCase()).join("-");}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('eq(x,"")','eq(1,"")'),src.replace('word.toUpperCase()', 'word.missing()'),src.replace('eq(x,"a")','eq(x,"a"),missing'),src.replace('word.toUpperCase()', '{return missing;}')])
    project(t, bad)('check', 2)
})

test('array conditionals select the negative branch for primitive inputs', t => {
  const src = 'type Keep<T> =T extends readonly unknown[] ? number : T; const s:Keep<string> ="ok"; const u:Keep<undefined> =undefined;'
  project(t, src)('check', 0)
  project(t, src.replace('="ok"','=1'))('check', 1)
  project(t, src.replace('unknown[]','Missing[]'))('check', 2)
})

test('consecutive defaults retain prior bindings and validate field fallbacks', t => {
  const src = 'interface Opt {flag?:boolean} function f(xs:string[],start=0,end=xs.length,{flag=false}:Opt={}):number{return flag?start:end;}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('flag=false','flag=1'),src.replace('flag=false','missing=false'),src.replace('end=xs.length','end:number'),src.replace('xs.length','xs.missing'), 'declare function g(x=1):number;'])
    project(t, bad)('check', 2)
})

test('typed array views and global type queries retain distinct identities', t => {
  const src = 'type Builtin = WeakMap<any,any> | WeakSet<any> | typeof globalThis; function bytes(x:unknown):x is Int8Array|Uint8ClampedArray|BigUint64Array{return ArrayBuffer.isView(x) && !(x instanceof DataView);}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('isView(x)','isView(missing)'), src.replace('isView(x)','isView(x,x)'), 'const ArrayBuffer=1; '+src, 'declare const a:Int32Array; const b:Float32Array=a;'])
    project(t, bad)('check', 2)
})

test('newline separated imported overloads preserve public arities', t => {
  const lib = 'export function f(x:number):number\nexport function f(x:string,y:string):string\nexport function f(x:any,y?:any):any{throw 0;}'
  const src = 'import {f} from "./lib"; const n:number=f(1); const s:string=f("a","b");'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('f(1)','f("x")'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.split('\n').slice(0,2).join('\n')})('check', 2)
})

test('recursive mappings propagate readonly through every array level', t => {
  const lib = 'export type Freeze<T> = T extends | Record<string,unknown> | readonly unknown[] ? {readonly [K in keyof T]:Freeze<T[K]>} : T;'
  const src = 'import type {Freeze} from "./lib"; declare const rows:Freeze<number[][]>; const n:number=rows[0][0];'
  const files = {'src/lib.ts':lib}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src+'rows[0].push(1);', files)('check', 2)
  project(t, src+'rows[0].push(1);', {'src/lib.ts':lib.replace('readonly [K','-readonly [K')})('check', 0)
  project(t, src, {'src/lib.ts':lib.replace('T[K]', 'T[Missing]')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('T]:','T]?:')})('check', 2)
  project(t, 'import type {Freeze} from "./lib"; interface A{x:string} declare const v:Freeze<A>;', files)('check', 2)
})

test('recursive array mappings replay through an imported generic interface', t => {
  const lib = 'type Freeze<T> = T extends Record<string,unknown> | readonly unknown[] ? {readonly [K in keyof T]:Freeze<T[K]>} : T; export interface Box<T>{values:Freeze<T[]>}'
  const src = 'import type {Box} from "./lib"; declare const box:Box<number>; const n:number=box.values[0];'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('n:number','n:string'), {'src/lib.ts':lib})('check', 1)
  project(t, src+'box.values.push(1);', {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('T[K]', 'T[X]')})('check', 2)
})

test('nullish checks against type arguments do not distribute over the bound', t => {
  const alias = 'type Select<T> = undefined extends T ? number : string; type Nullable<T> = null extends T ? number : string; '
  const src = alias + 'const a:Select<string|undefined> = 1; const b:Select<null> = "s"; const c:Nullable<undefined> = "s"; const d:Nullable<null> = 2;'
  project(t, src)('check', 0)
  const bad = project(t, alias + 'const x:Select<undefined|string> = "bad";')('check', 1, '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
  project(t, alias.replace(': string', ': Missing'))('check', 2)
})

test('predicate calls check the trailing arguments and the subject', t => {
  const guard = 'function text(x:string|number,i:number):x is string {return typeof x==="string";} '
  const use = 'function read(v:string|number):number {if(text(v,0)){const s:string=v;return 0;}return v;}'
  project(t, guard + use)('check', 0)
  project(t, guard + use.replace('v,0', 'v,"0"'))('check', 2)
  project(t, guard.replace('x is string', 'i is string'))('check', 2)
  project(t, guard.replace('x is string', 'x is boolean'))('check', 2)
  project(t, guard + use.replace('s:string', 's:number'))('check', 1)
})

test('PropertyKey records retain their value for symbol and text keys', t => {
  const src = 'declare const dict:Record<PropertyKey,number>; declare const key:symbol; const n:number=dict[key]; const x:number=dict["x"];'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('key:symbol', 'key:boolean'))('check', 2)
  project(t, 'type PropertyKey="x"; '+src)('check', 2)
})

test('optional field copies with explicit undefined retain the indexed type', t => {
  const src = 'type Copy<T> = {[K in keyof T]?:T[K]|undefined}; declare const a:Copy<{readonly x:number}>; const x:number|undefined=a.x;'
  project(t, src)('check', 0)
  project(t, src.replace('T[K]', 'T[J]'))('check', 2)
  project(t, src+'a.x=1;')('check', 2)
})

test('imported const records keep their readonly fields', t => {
  const files = {'src/lib.ts':'export const info={enabled:true, count:4 as number} as const;'}
  const src = 'import {info} from "./lib"; const count:number=info.count;'
  project(t, src, files)('check', 0)
  project(t, src.replace('count:number', 'count:string'), files)('check', 1)
  project(t, src+'info.count=1;', files)('check', 2)
})

test('array methods check each named callback parameter and preserve map results', t => {
  const src = 'declare const xs:readonly number[]; declare function pred(x:number,i:number,a:readonly number[]):boolean; const ys:boolean[]=xs.map(pred); xs.some(pred); xs.every(pred); xs.filter(pred);'
  project(t, src)('check', 0)
  for (const bad of ['i:string', 'a:number[]', 'a:readonly number[],extra:string', 'x:string'])
    project(t, src.replace(bad.startsWith('i') ? 'i:number' : bad.startsWith('x') ? 'x:number' : 'a:readonly number[]', bad))('check', 2)
  project(t, src.replace('ys:boolean[]', 'ys:number[]'))('check', 2)
})

test('nullish parameter initialization requires a definite assignment of the right type', t => {
  const src = 'function span(start:number,end?:number):number {if(end==null){end=start;start=0;}return end-start;}'
  project(t, src)('check', 0)
  project(t, src.replace('end=start;', 'if(start){end=start;}'))('check', 2)
  project(t, src.replace('end=start;', 'end="bad";'))('check', 2)
  project(t, src.replace('end=start;', 'end=end;'))('check', 2)
})

test('library names respect shadowing and method argument types', t => {
  const src = 'function normalize(s:string,form?:"NFC"|"NFD"):string{return s.normalize(form);} function pass(x:Intl.LocalesArgument):Intl.LocalesArgument{return x;}'
  project(t, src)('check', 0)
  project(t, src.replace('normalize(form)', 'normalize(1)'))('check', 2)
  const proto = 'function proto(x:unknown):typeof Object.prototype|null{return Object.getPrototypeOf(x) as typeof Object.prototype|null;}'
  project(t, proto)('check', 0)
  project(t, 'const Object=1;'+proto)('check', 2)
})

test('nested callable inference checks the alias slots and the guarded utility', t => {
  const src = 'type Choice<A extends string,B extends number> = A|B|(()=>A); type Resolve<T> = T extends Choice<infer A extends string,infer B> ? T extends (x:B)=>A ? Awaited<ReturnType<T>> : T : never;'
  project(t, src)('check', 0)
  for (const bad of [src.replace('x:B', 'x:Missing'), src.replace('infer A extends string','infer A extends number'), src.replace('ReturnType<T>', 'ReturnType<B>'), src+'type Result=Resolve<string>;', src.replace(': never;', ': A;')])
    project(t, bad)('check', 2)
})

test('projected inherited fields must satisfy the parent field', t => {
  const src = 'interface Base {readonly text:string} interface Child<T extends Base> extends Base {readonly text:T["text"]}'
  project(t, src)('check', 0)
  project(t, src.replace('T extends Base', 'T extends {text:number}'))('check', 2)
})

test('typed length construction and array assertions preserve the element', t => {
  const src = 'function copy<T>(xs:readonly T[]):T[]{const ys=new Array<T>(xs.length); ys[0]=xs[0]; return ys;}'
  project(t, src)('check', 0)
  project(t, src.replace('xs.length','"a"'))('check', 2)
  project(t, src.replace('xs[0]','"a"'))('check', 2)
  project(t, 'function writable<T>(xs:readonly T[]):T[]{return xs as T[];}')('check', 0)
  project(t, 'function writable(xs:readonly string[]):number[]{return xs as number[];}')('check', 2)
})

test('quoted record calls preserve arguments and results', t => {
  const src = 'interface Handler {readonly "~run":(x:number)=>string} function run(h:Handler):string{return h["~run"](1);}'
  project(t, src)('check', 0)
  project(t, src.replace('](1)', ']("bad")'))('check', 2)
  project(t, src.replace('["~run"]','["missing"]'))('check', 2)
  project(t, src.replace('):string{return', '):number{return'))('check', 1)
})

test('array callback blocks check nested returns without eliding statements', t => {
  const src = 'function f(a:number[],b:string[],eq:(x:number,y:string)=>boolean):number[]{return a.filter(x=>{return b.some(y=>{return eq(x,y);});});}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('eq(x,y)','eq(y,x)'),src.replace('eq(x,y);','eq(x,y);missing();'),src.replace('return eq','return\neq')])
    project(t, bad)('check', 2)
})

test('rest tuple overload checks each item and array mutability', t => {
  const src = 'function head<T>(xs:readonly [T,...T[]]):T; function head<T>(xs:readonly T[]):T|undefined; function head<T>(xs:readonly T[]):T|undefined{return xs[0];}'
  project(t, src)('check', 0)
  project(t, src.replace('...T[]','...string[]'))('check', 2)
  project(t, src.replaceAll('readonly T[]','T[]'))('check', 2)
})

test('readonly literal lists preserve a finite element union through typeof', t => {
  const lib = 'export const modes=["read","write"] as const; type Item<T> = T extends ReadonlyArray<infer I> ? I : never; export type Mode=Item<typeof modes>;'
  const src = 'import type {Mode} from "./lib"; const mode:Mode="read";'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('"read"', '"other"'), {'src/lib.ts':lib})('check', 2)
  project(t, lib+'modes[0]="write";')('check', 2)
  project(t, lib.replace('"write"', 'missing'))('check', 2)
})

test('a deferred extraction cannot be treated as never', t => {
  const src = 'type Select<T> = undefined extends T ? number : string; type PickNumber<T> = Extract<Select<T>,number>;'
  project(t, src+'const n:PickNumber<undefined> = 1;')('check', 0)
  project(t, src+'function unsafe<const T>(x:PickNumber<T>):never{return x;}')('check', 2)
})

test('each member of a factory union must return the inherited base', t => {
  const base = 'export interface Base {readonly ref:(...args:any[])=>Base; readonly kind:string} '
  const lib = base+'export interface Box<T> extends Base {readonly ref:typeof make; value:T} export function make<T>(value:T):Box<T>{return {ref:make,kind:"ok",value};}'
  const src = 'import type {Base,make} from "./lib"; interface Pair<T> extends Base {readonly ref:typeof make|typeof pair; value:T} function pair<T>(value:T):Pair<T>{return {ref:pair,kind:"pair",value};}'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('typeof make','typeof missing'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':base+'export function make<T>(x:T):number{return 1;}'})('check', 2)
})

test('non-generic callback implementations must accept the public upper bound', t => {
  const src = 'interface Use<T>{fn:(x:T)=>boolean} function use<T>(fn:(x:T)=>boolean):Use<T>; function use(fn:(x:unknown)=>boolean):Use<unknown>{return {fn};}'
  project(t, src)('check', 0)
  project(t, src.replaceAll('unknown','number'))('check', 2)
})

test('nullish initialization must not borrow a shadowed outer value', t => {
  project(t, 'function f(x?:number):number{const a=1;if(x==null){x=a;const a="bad";}return x;}')('check', 2)
})

test('a plain boolean result cannot replace a required type predicate', t => {
  project(t, 'function f(x:number):boolean{return true;} const guard:(x:number)=>x is 1=f;')('check', 2)
})

test('type-only factory imports do not expose a callable binding or type alias', t => {
  const files = {'src/lib.ts':'export function make<T>(x:T):T{return x;}'}
  for (const use of ['make(1);', 'type T=make;'])
    project(t, 'import type {make} from "./lib";'+use, files)('check', 2)
})

test('mutable mapped arrays replay the member transform for each tuple index', t => {
  const lib = 'type ReadValue<X extends {value:unknown}> = X["value"]; export type Values<T extends readonly {value:unknown}[]> = {-readonly [K in keyof T]:ReadValue<T[K]>};'
  const files = {'src/lib.ts':lib}
  const src = 'import type {Values} from "./lib"; declare const a:Values<readonly {value:number}[]>; a.push(1); type Pair=Values<readonly [{value:number},{value:string}]>; const n:Pair[0]=1; const s:Pair[1]="x";'
  project(t, src, files)('check', 0)
  project(t, src.replace('a.push(1)', 'a.push("bad")'), files)('check', 2)
  project(t, src.replace('Pair[1]', 'Pair[0]'), files)('check', 1)
  project(t, src, {'src/lib.ts':lib.replace('T[K]', 'T[J]')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('value:unknown','value:number')})('check', 2)
})

test('generic interface this retains the instantiated payload through a wrapper', t => {
  const src = 'type Box<X> = {item:X}; interface Link<T>{value:T; next:Box<this>} declare const a:Link<string>; const s:string=a.next.item.value;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, 'type Outside=this;')('check', 2)
})

test('generic implements checks the full instance and the method body', t => {
  const src = 'interface Id<T>{id(x:T):T} interface Flag{flag():boolean} class C<T> implements Id<T>, Flag { id(x:T):T{return x;} flag():boolean{return true;} }'
  project(t, src)('check', 0)
  project(t, src+' const c=new C<number>(); const x:string=c.id(1);')('check', 1)
  project(t, 'interface Id<T>{id(x:T):T} class C<T,U> implements Id<T>{id(x:U):U{return x;}}')('check', 2)
  for (const bad of [src.replace('flag():boolean{', 'missing():boolean{'), src.replace('flag():boolean}', 'flag():string}'), src.replace('return x;', 'return 1;')])
    project(t, bad)('check', 2)
})

test('template string argument preserves raw strings and readonly access', t => {
  const src = 'declare const parts:TemplateStringsArray; const raw:readonly string[]=parts.raw; const n:number=parts.length;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src + 'const str:string=parts[0];')('check', 0)
  project(t, src + 'parts[0]="wrong";')('check', 2)
  project(t, src + 'parts.raw=[];')('check', 2)
  project(t, 'export type TemplateStringsArray={raw:number}; declare const a:TemplateStringsArray; const n:string=a.raw;')('check', 1)
})

test('closed tuple spreads preserve trailing positions', t => {
  const src = 'type Pair=readonly [string,number]; type Row=[boolean,...Pair,string]; const a:Row[2]=1;'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
  project(t, 'type Row=[...number[],string]; const n:Row[0]=1;')('check', 2)
})

test('nested callable guard validates the projected key and ReturnType binding', t => {
  const src = "type PickValue<T> = T extends {value:unknown} ? T['value'] extends (...args:any)=>any ? ReturnType<T['value']> : T['value'] : undefined;"
  project(t, src)('check', 0)
  project(t, src.replace("ReturnType<T['value']>", "ReturnType<T['bad']>"))('check', 2)
  project(t, 'type ReturnType<X> = X; '+src)('check', 2)
})

test('adjacent interface getters without semicolons remain separate', t => {
  const src = 'interface Props { get a(): string\n get b(): number } declare const p:Props; const x:number=p.b;'
  project(t, src)('check', 0)
  project(t, src.replace('x:number','x:string'))('check', 1)
})

test('middle rest tuple checks every item against an array target', t => {
  const src = 'declare const xs:readonly [...number[],string]; const ys:readonly (number|string)[]=xs;'
  project(t, src)('check', 0)
  project(t, src.replace('(number|string)', 'number'))('check', 2)
  project(t, src.replace('ys:readonly', 'ys:'))('check', 2)
  project(t, 'type Bad=[...string[],...number[]];')('check', 2)
})

test('recursive readonly array inference descends through nested arrays', t => {
  const src = 'type Leaf<T> = T extends ReadonlyArray<infer U> ? Leaf<U> : T; const v:Leaf<readonly string[][]> ="x";'
  project(t, src)('check', 0)
  project(t, src.replace('="x"', '=1'))('check', 1)
  project(t, src.replace('Leaf<U>', 'Leaf<T>'))('check', 2)
})

test('generic rest signatures require an array bound and preserve arity uncertainty', t => {
  const src = 'type Fn<A extends unknown[]> = (...args:A)=>string;'
  project(t, src)('check', 0)
  project(t, src.replace('unknown[]','number'))('check', 2)
  project(t, 'function invoke<A extends unknown[]>(f:(...args:A)=>string):string{return f();}')('check', 2)
})

test('string defaults in optional object parameters retain their field type', t => {
  const src = 'interface Options { text?:string } function f({text="x"}:Options={}):string{return text;}'
  project(t, src)('check', 0)
  project(t, src.replace('text="x"', 'text=1'))('check', 2)
})

test('tuple wrapped never guard does not distribute', t => {
  const src = 'type Empty<T> = [T] extends [never] ? true : false; const a:Empty<never> =true; const b:Empty<any> =false; const c:Empty<number|string> =false;'
  project(t, src)('check', 0)
  project(t, src.replace('=true;', '=false;'))('check', 2)
  project(t, src.replace('[T]', '[Missing]'))('check', 2)
})

test('optional unknown accepts a required unknown overload argument', t => {
  const src = 'function f(x:unknown):number; function f(x?:unknown):number{return 1;}'
  project(t, src)('check', 0)
  project(t, src.replace('x?:unknown', 'x?:number'))('check', 2)
})

test('projected nullish conditions replay against the concrete property', t => {
  const src = 'type Present<X> = X extends undefined ? never : X; type Item<T extends {x:unknown}> = Present<T["x"]>; const n:Item<{x:number}> = 1;'
  project(t, src)('check', 0)
  project(t, src.replace('= 1;', '= "bad";'))('check', 1)
})

test('projected factory results respect declared covariance', t => {
  const src = 'interface Base<out X>{readonly ref:(...args:any[])=>Base<number>; value:X} interface Wrap<T extends {n:number}> extends Base<T["n"]>{readonly ref:typeof make} function make<const T extends {n:number}>(x:Wrap<T>):Wrap<T>{return x;}'
  project(t, src)('check', 0)
  project(t, src.replaceAll('n:number','n:string'))('check', 2)
  project(t, src.replace('out X','in X'))('check', 2)
})

test('a derived interface cannot reuse the base receiver as polymorphic this', t => {
  project(t, 'interface Base<T>{self:this} interface Derived extends Base<string>{n:number}')('check', 2)
})

test('foreign private classes carry identity without certifying their bodies', t => {
  const files = {'src/lib.ts':'export class Resource<T extends string>{readonly #id:T; constructor(id:T){this.#id=id;}} export class Other<T>{readonly #id:T; constructor(id:T){this.#id=id;}}'}
  const src = 'import type {Resource,Other} from "./lib"; declare const a:Resource<"a">; '
  const check = (suffix, status = 2) => project(t, src+suffix, files)('check', status).stats.Independent
  assert.equal(check('const b:Resource<"a"> = a;', 0), 2)
  const invalid = {'src/lib.ts':files['src/lib.ts'].replace('this.#id=id', 'this.#id=false')}
  assert.equal(project(t, src+'const b:Resource<"a"> = a;', invalid)('check', 2).stats.Independent, 1)
  for (const bad of ['const b:Other<"a"> = a;', 'const b:Resource<"b"> = a;', 'type Bad=Resource<number>;', 'const b=a.missing;', 'new Resource("a");'])
    assert.equal(check(bad), 1)
})

test('a nonempty rest tuple refines the defined arm of an optional parent', t => {
  const src = 'interface Base{items?:[number,...number[]]|undefined} interface Sub<T extends number> extends Base{items?:[T,...T[]]}'
  project(t, src)('check', 0)
  project(t, src.replace('...T[]','...string[]'))('check', 2)
  project(t, src.replace('[T,...T[]]', '[...T[]]'))('check', 2)
})

test('function predicates accept any subjects without inventing callable signatures', t => {
  const src = 'function isFn(x:any):x is Function{return typeof x==="function";}'
  project(t, src)('check', 0)
  project(t, src.replace('is Function','is (...args:any[])=>any'))('check', 0)
  project(t, src.replace('x:any','x:number'))('check', 2)
  project(t, 'export type Function=string; const f:Function=1;')('check', 1)
})

test('closed guarded ReturnType preserves callable and primitive results', t => {
  const src = "type Resolve<T> = T extends {value:unknown} ? T['value'] extends (...args:any)=>any ? ReturnType<T['value']> : T['value'] : undefined; "
  const body = 'const n:Resolve<{value:()=>number}> = 1; const s:Resolve<{value:string}> = "text";'
  project(t, src+body)('check', 0)
  project(t, src+body.replace('= 1;', '= "bad";'))('check', 1)
  project(t, src+'const n:Resolve<{value:(()=>number)|string}> = 1;')('check', 2)
})

test('global aliases cannot overwrite library declarations', t => {
  for (const name of ['Function', 'TemplateStringsArray'])
    project(t, 'type '+name+'=number;')('check', 2)
})

test('mapped uniform fields preserve a finite key set through a tuple identity guard', t => {
  const src = 'type Keep<T> = [T] extends [unknown] ? T : never; type Dict<K extends keyof any,V> = Keep<{[P in K]:V}>; declare const d:Dict<"a"|"b",number>; const a:number=d.a;'
  project(t, src)('check', 0)
  project(t, src.replace('a:number', 'a:string'))('check', 1)
  project(t, src.replace('d.a', 'd.c'))('check', 2)
  project(t, src.replace('keyof any', 'unknown'))('check', 2)
})

test('indexed keyof maps distribute across exactly the selected rows', t => {
  const src = 'type Columns<D,K extends keyof D> = {[P in K]:keyof D[P]}[K] & string; type DB={one:{x:string};two:{y:number}}; const k:Columns<DB,"one"|"two"> = "y";'
  project(t, src)('check', 0)
  project(t, src.replace('"one"|"two"', '"one"'))('check', 2)
  project(t, src.replace('"one"|"two"', '"bad"'))('check', 2)
  project(t, src.replace('D[P]', 'D[Q]'))('check', 2)
})

test('qualified row keys do not mix prefixes from other rows', t => {
  const src = 'type Names<D,K extends keyof D> = {[P in K]:`${P & string}.${keyof D[P] & string}`}[K]; type DB={a:{x:number};b:{y:string}}; const s:Names<DB,"a"|"b"> = "a.x";'
  project(t, src)('check', 0)
  project(t, src.replace('a.x', 'a.y'))('check', 2)
  project(t, src.replace('D[P]', 'D[Missing]'))('check', 2)
})

test('plain interfaces bind this only in the member scope', t => {
  const src = 'interface NodeLike {value:number; next:this} declare const x:NodeLike; const n:number=x.next.value;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, 'interface Invalid<T>{child:{owner:this}}')('check', 2)
})

test('generic method overload declarations retain every signature', t => {
  const src = 'interface Select<T>{as<A extends string>(a:A):T; as<A extends string>(a:number):A}'
  project(t, src)('check', 0)
  project(t, src.replace('a:number','a:Missing'))('check', 2)
  project(t, src.replace('as<A extends string>(a:number):A','as:number'))('check', 2)
  project(t, src+' declare const s:Select<string>; s.as(false);')('check', 2)
})

test('persistent cache-dir reuses verified results, invalidates edits, ignores tampering, and never caches unsupported', t => {
  const cacheDir = mkdtempSync(join(root, 'cache-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))
  const run = cliProject(t, 'export const n: number = 42;')
  const cold = run('check', 0, '--json', '--cache-dir', cacheDir)
  assert.equal(cold.stats.Reused, 0)
  assert.equal(cold.stats.Independent, 1)
  const warm = run('check', 0, '--json', '--cache-dir', cacheDir)
  assert.equal(warm.stats.Reused, 1)
  assert.equal(warm.stats.Independent, 0)
  assert.equal(warm.output, cold.output)

  // Tampering with the cache file must safely fall back to a fresh miss.
  const entries = readdirSync(cacheDir).filter(f => f.endsWith('.cache'))
  assert.equal(entries.length, 1)
  const cpath = join(cacheDir, entries[0])
  const bytes = Buffer.from(readFileSync(cpath))
  bytes[bytes.length - 1] ^= 0xff
  writeFileSync(cpath, bytes)
  const afterTamper = run('check', 0, '--json', '--cache-dir', cacheDir)
  assert.equal(afterTamper.stats.Reused, 0)
  assert.equal(afterTamper.stats.Independent, 1)

  // Editing the source file must invalidate the cache and report the new diagnostic, then cache it.
  writeFileSync(cold.file, 'export const n: number = "bad";')
  const errCold = run('check', 1, '--json', '--cache-dir', cacheDir)
  assert.equal(errCold.stats.Reused, 0)
  assert.equal(errCold.reports.length, 1)
  assert.equal(errCold.reports[0].code, 2322)
  const errWarm = run('check', 1, '--json', '--cache-dir', cacheDir)
  assert.equal(errWarm.stats.Reused, 1)
  assert.equal(errWarm.output, errCold.output)

  // Unsupported results must never be cached.
  const unsup = cliProject(t, 'const x = "unfinished')
  const u1 = unsup('check', 2, '--json', '--cache-dir', cacheDir)
  assert.equal(u1.stats.Reused, 0)
  const u2 = unsup('check', 2, '--json', '--cache-dir', cacheDir)
  assert.equal(u2.stats.Reused, 0)
})

test('v2 cache key invalidates when tsconfig strict or lib changes', t => {
  const dir = mkdtempSync(join(root, 'cache-cfg-'))
  const cacheDir = mkdtempSync(join(root, 'cache-cfg-dir-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(cacheDir, { recursive: true, force: true }) })
  writeFileSync(join(dir, 'index.ts'), 'export const n: number = 1;\n')
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, lib: ['ES2022'] }, files: ['index.ts'] }))
  const r1 = spawnSync(bin, ['check', '-p', dir, '--json', '--cache-dir', cacheDir], { encoding: 'utf8' })
  assert.equal(r1.status, 0)
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, lib: ['ES2022'] }, files: ['index.ts'] }))
  const r2 = spawnSync(bin, ['check', '-p', dir, '--json', '--cache-dir', cacheDir], { encoding: 'utf8' })
  assert.equal(r2.status, 2)
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, lib: ['ES2022', 'NoSuchLib'] }, files: ['index.ts'] }))
  const r3 = spawnSync(bin, ['check', '-p', dir, '--json', '--cache-dir', cacheDir], { encoding: 'utf8' })
  assert.equal(r3.status, 2)
})

test('key extraction preserves finite keys through a non-distributive conditional', t => {
  const src = 'type Keys<T> = [T] extends [unknown] ? Extract<keyof T,string> | `${Extract<keyof T,number>}` : never; type K=Keys<{a:number;b:string}>; '
  project(t, src+'const k:K="a";')('check', 0)
  project(t, src+'const k:K="c";')('check', 2)
})
test('a conditional constraint only narrows the true arm', t => {
  const src = 'type Text<S extends string> = {value:S}; type Maybe<T> = T extends string ? Text<T> : never; '
  project(t, src+'declare const s:Maybe<"a">; const a:"a"=s.value;')('check', 0)
  project(t, src.replace(': never', ': Text<T>'))('check', 2)
})
test('mapped columns accept the whole symbolic key set', t => {
  const src = 'type Cols<D,K extends keyof D> = {[P in K]:keyof D[P]}[K] & string; type All<D> = Cols<D,keyof D>; '
  project(t, src+'const x:All<{r:{id:number}}> = "id";')('check', 0)
  project(t, src+'type Bad<D,E> = Cols<D,keyof E>;')('check', 2)
})
test('ambient namespace members resolve sibling declarations in their own scope', t => {
  const files = {'src/lib.ts':'export interface API<T> { spec:API.Props<T> } export declare namespace API { export interface Props<T> { item:Item<T> } export type Item<T> = { value:T }; }'}
  const src = 'import type {API} from "./lib"; type Item<T> =number; declare const p:API.Props<number>; '
  project(t, src+'const n:number=p.item.value;', files)('check', 0)
  assert.equal(project(t, src+'const n:string=p.item.value;', files)('check', 1, '--json').reports[0].code, 2322)
  project(t, src+'type Bad = API.Missing;', files)('check', 2)
})
test('readonly constructor fields require one checked argument', t => {
  const src = 'class Box { constructor(readonly item:number) {} } '
  project(t, src+'const b=new Box(1); const n:number=b.item;')('check', 0)
  for (const use of ['new Box();','new Box("bad");','new Box(1,2);','const b=new Box(1); b.item=2;'])
    project(t, src+use)('check', 2)
  project(t, src.replace('{}','{ const n:number="bad"; }'))('check', 2)
})
test('symbolic conditional projections validate the path against the guard', t => {
  const src = 'type Read<T> = T extends {data:{id:any}} ? T["data"]["id"] : unknown; interface Ref { value:Read<this> }'
  project(t, src)('check', 0)
  project(t, src.replace('["id"]','["missing"]'))('check', 2)
})
test('dynamic mapped column names are strings', t => {
  const src = 'type Cols<D,K extends keyof D> = {[P in K]:keyof D[P]}[K] & string; declare const s:Cols<any,any>; '
  project(t, src+'const n:string=s;')('check', 0)
  assert.equal(project(t, src+'const n:number=s;')('check', 1, '--json').reports[0].code, 2322)
})
test('default literal assertions respect the type parameter bound', t => {
  const src = 'function depth<D extends number = 1>(d = 1 as D):D{return d;}'
  project(t, src)('check', 0)
  project(t, src.replace('1 as D','"wrong" as D'))('check', 2)
})
test('ambient namespace inheritance distinguishes same-named interfaces', t => {
  const src = 'export interface A<T>{a:A.Props<T>} export declare namespace A { export interface Props<T>{x:T} } export interface B<T>{b:B.Props<T>} export declare namespace B { export interface Props<T> extends A.Props<T>{y:string} } declare const b:B.Props<number>; '
  project(t, src+'const n:number=b.x;')('check', 0)
  project(t, src+'const n:string=b.x;')('check', 1)
})
test('foreign private fields preserve identity and do not expose construction or access', t => {
  const files = {'src/lib.ts':'export class Box<T>{private value:T; constructor(v:T){this.value=v;} bad(){const n:number="bad";}}'}
  const src = 'import {Box} from "./lib"; declare const x:Box<string>; '
  const count = use => project(t, src+use, files)('check', 2).stats.Independent
  assert.equal(count('const y:Box<string> = x;'), 1)
  for (const use of ['const y:Box<number> = x;', 'const y=x.value;', 'new Box<string>();'])
    assert.equal(count(use), 0)
})
test('projected template operands must have a stringifiable bound', t => {
  const src = 'interface Label<T extends {name:string}> { text:`(${T["name"]})` }'
  project(t, src)('check', 0)
  project(t, src.replace('name:string','name:symbol'))('check', 2)
})
test('explicit members take precedence over an unknown string index', t => {
  const src = 'type Entry = {[k:string]:unknown; id:number; next?:Entry}; declare const e:Entry; '
  project(t, src+'const id:number=e.id;')('check', 0)
  project(t, src+'const id:string=e.id;')('check', 1)
  project(t, src+'const id:number=e.other;')('check', 1)
  project(t, src.replace('unknown','string'))('check', 2)
})
test('FlatArray distributes over nested array elements up to the requested depth', t => {
  const src = 'type At<D extends number> = FlatArray<number[][][],D>; declare const n:At<2>; '
  project(t, src+'const x:number=n;')('check', 0)
  project(t, src+'const x:string=n;')('check', 1)
  project(t, src.replace('At<2>', 'At<"2">'))('check', 2)
  project(t, src.replace('At<2>', 'At<1>')+'const x:number=n;')('check', 2)
})
test('conditional constraints refine existing unions only in the true branch', t => {
  const src = 'type Text<S extends string> = {value:S}; type Maybe<T extends string|number> = T extends string ? Text<T> : never;'
  project(t, src)('check', 0)
  project(t, src.replace(': never', ': Text<T>'))('check', 2)
})
test('a bound must hold for every union arm including projections', t => {
  const src = 'interface Item {id:number} interface Box<T extends Item>{item:T} type Pair<T extends {item:Item}> = Box<Item|T["item"]>;'
  project(t, src)('check', 0)
  project(t, src.replace('item:Item','item:string'))('check', 2)
})
test('unused namespace aliases are still checked in their declaring scope', t => {
  project(t, 'export declare namespace N { export type A<T> = Missing<T>; }')('check', 2)
})

for (const row of readFileSync(join(import.meta.dirname, 'private.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  test('private constructor ' + row, t => {
    const [modifier, separator, body] = row.split('\t')
    const init = { valid: 'this.item=v', wrongField: 'this.other=v', wrongValue: 'this.item=missing', extra: 'this.item=v; missing()' }[body]
    const src = 'class Box<T>{private '+(modifier === 'readonly' ? 'readonly ' : '')+'item:T'+(separator === 'newline' ? '\n' : ';')+'constructor(v:T){'+init+'}} '
    project(t, src+'const b:Box<number> = new Box<number>(1);')('check', body === 'valid' ? 0 : 2)
  })
}

test('private field identity and constructor arguments', t => {
  const src = 'class Box<T>{private item:T; constructor(v:T){this.item=v;}} '
  for (const use of ['new Box<number>();', 'new Box<number>(1,2);',
    'const x:Box<string> = new Box<number>(1);'])
    project(t, src+use)('check', 2)
  project(t, src.replace('v:T', 'v:string'))('check', 2)
  project(t, src.replace('item:T', 'item:Missing'))('check', 2)
})

test('receiver predicates can negate a checked zero-argument predicate', t => {
  const src = 'class A<T>{constructor(readonly x:T){} a():this is A<T>{return true}} class B<T>{constructor(readonly y:T){} a():this is A<T>{return false} b():this is B<T>{return !this.a()}} const b:boolean=new B<number>(1).b();'
  project(t, src)('check', 0)
  for (const call of ['this.a(1)', 'this.missing()', 'this.y()'])
    project(t, src.replace('this.a()', call))('check', 2)
})

test('DOM element references retain their own identity and respect the selected library', t => {
  const src = 'declare const input:HTMLInputElement; const same:HTMLInputElement=input;'
  project(t, src)('check', 0)
  project(t, src.replace('same:HTMLInputElement', 'same:HTMLDivElement'))('check', 2)
  project(t, src, {}, waveOptions({lib:['ES2022']}))('check', 2)
  project(t, 'export type HTMLInputElement=string; '+src+'const n:number=same;')('check', 1)
})

test('ordinary imports resolve generic type aliases with bounds and defaults', t => {
  const files = {'src/lib.ts':'export type Label<T extends string=string> = {text:T};'}
  const src = 'import {Label as L} from "./lib"; declare const a:L; const s:string=a.text;'
  project(t, src, files)('check', 0)
  project(t, src.replace('s:string','s:number'), files)('check', 1)
  for (const use of ['type Bad=L<number>;', 'const b=L;']) project(t, src+use, files)('check', 2)
})

test('ambient unique symbols have per-declaration identity', t => {
  const src = 'declare const x:unique symbol; declare const y:unique symbol; const a:typeof x=x;'
  project(t, src)('check', 0)
  project(t, src.replace('typeof x=x','typeof x=y'))('check', 2)
  project(t, src.replace('const x','let x'))('check', 2)
})

test('open filters re-evaluate each concrete union member', t => {
  const src = 'type Keep<T> =Extract<T,string>; type Drop<T> =Exclude<T,string>; declare const a:Keep<number|string>; declare const b:Drop<number|string>; '
  project(t, src+'const s:string=a; const n:number=b;')('check', 0)
  for (const use of ['const n:number=a;', 'const s:string=b;']) project(t, src+use)('check', 1)
  project(t, src.replace('T,string','T,Missing'))('check', 2)
})

test('generic class predicates retain their target when checking implements', t => {
  const src = 'interface Has<T>{value:T} interface Test<T>{valid():this is Has<T>} class A<T> implements Test<T>{valid():this is Has<T>{return true}} '
  project(t, src+'const x:boolean=new A<number>().valid();')('check', 0)
  project(t, src+'const x:string=new A<number>().valid();')('check', 1)
  for (const bad of ['boolean', 'this is Missing<T>', 'this is Has<string>'])
    project(t, src.replace('valid():this is Has<T>{', 'valid():'+bad+'{'))('check', 2)
  project(t, src.replace('return true', 'return 123'))('check', 1)
})

test('DOM element type arguments satisfy only their own ancestor bounds', t => {
  project(t, 'declare const target:EventTarget; const same:EventTarget=target;')('check', 0)
  const src = 'type Ref<T extends EventTarget> = {target:T}; declare const r:Ref<HTMLInputElement>; const e:Element=r.target;'
  project(t, src)('check', 0)
  project(t, src.replace('extends EventTarget', 'extends HTMLDivElement'))('check', 2)
  project(t, src.replace('Ref<HTMLInputElement>', 'Ref<Element>').replace('e:Element', 'e:HTMLElement'))('check', 2)
})

test('guarded array indexes and keys of the same record are checked again on application', t => {
  const src = 'type Values<T> = T extends readonly any[] ? T[number] : T[keyof T]; declare const a:Values<readonly string[]>; declare const b:Values<{x:number}>; '
  project(t, src+'const s:string=a; const n:number=b;')('check', 0)
  for (const use of ['const n:number=a;', 'const s:string=b;']) project(t, src+use)('check', 1)
  project(t, src.replace('T[number]', 'T["bad"]'))('check', 2)
  project(t, src.replace('keyof T', 'keyof Missing'))('check', 2)
})

test('default generator payload is unknown', t => {
  const src = 'declare const g:Generator; const a:Generator<unknown> = g;'
  project(t, src)('check', 0)
  project(t, src.replace('unknown','number'))('check', 2)
  project(t, 'export type Generator=number; declare const g:Generator; const s:string=g;')('check', 1)
})

test('private field reads and constructor errors match the reference locations', t => {
  const src = 'class Box<T>{private item:T; constructor(v:T){this.item=v;}} const x=new Box<number>("s"); const y=x.item;'
  const {reports} = project(t, src)('check', 1, '--json')
  assert.deepEqual(reports.map(r => [r.code, r.column, r.message]), [
    [2345, 86, "Argument of type 'string' is not assignable to parameter of type 'number'."],
    [2341, 102, "Property 'item' is private and only accessible within class 'Box<T>'."]
  ])
  project(t, src.replace('"s"', '1').replace('x.item', 'x.other'))('check', 2)
})

test('imported mutable arrows expose only checked signatures', t => {
  const files = {'src/lib.ts':'export let f=(x:number):number=>x;'}
  const src = 'import {f} from "./lib"; const n:number=f(1);'
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src.replace('f(1)','f("bad")'), files)('check', 2)
  project(t, src, {'src/lib.ts':'export let f=(x:number):number=>missing;'})('check', 2)
})

test('Event is distinct from EventTarget', t => {
  const src = 'declare const e:Event; const x:Event=e;'
  project(t, src)('check', 0)
  project(t, src.replace('x:Event','x:EventTarget'))('check', 2)
  project(t, src, {}, waveOptions({lib:['ES2022']}))('check', 2)
})

test('generic instance methods retain both class and method bindings', t => {
  const src = 'class Pair<T>{second<U>(first:T,last:U):U{return last;}} const p=new Pair<number>(); '
  project(t, src+'const s:string=p.second(1,"s");')('check', 0)
  project(t, src+'const n:number=p.second(1,"s");')('check', 1)
  project(t, src+'p.second("bad",1);')('check', 2)
  for (const bad of ['{return first;}', '{return missing;}', ';'])
    project(t, src.replace('{return last;}', bad))('check', 2)
})

test('lint review F1: regex and JSX after prefix keywords and if/while headers', t => {
  project(t, "void /'/; Promise.reject(1); const ok = /'/;")('lint', 1, '--rule', 'no-floating-promises')
  project(t, "void /'/; debugger; const ok = /'/;")('lint', 1, '--rule', 'no-debugger')
  project(t, "if (true) /'/; debugger; const ok = /'/;")('lint', 1, '--rule', 'no-debugger')
  project(t, 'const of = 8; const half = of / 2; debugger;')('lint', 1, '--rule', 'no-debugger')
  project(t, '', {'src/a.tsx': 'async function f() { await <div>x</div>; debugger; const b = 1 / 2; return b; }'}, {compilerOptions: {strict: true, target: 'ES2022', types: [], jsx: 'react'}, include: ['src/**/*.tsx']})('lint', 1, '--rule', 'no-debugger')
})

test('lint review F2: Unicode line terminators do not merge adjacent identifiers', t => {
  project(t, 'let x = 1; void x\u2028debugger;')('lint', 1, '--rule', 'no-debugger')
  project(t, 'let x = 1; void x\u2028Promise.reject(1);')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'let x = 1; void x\u2029debugger;')('lint', 1, '--rule', 'no-debugger')
})

test('lint review F3: switch case ternary colon does not swallow the arm statement', t => {
  project(t, 'declare const c: boolean; switch (0) { case c ? 1 : void 0: Promise.reject(1); }')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'declare const c: boolean; switch (0) { case c ? 1 : void 0: debugger; }')('lint', 1, '--rule', 'no-debugger')
})

test('lint review F4: structural thenable with nullable callback matches reference', t => {
  project(t, 'function getLike(): { then(cb: ((v: number) => void) | null): void } { return { then: () => {} }; } getLike();')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'function getAnyLike(): { then(cb: any): void } { return { then: () => {} }; } getAnyLike();')('lint', 0, '--rule', 'no-floating-promises')
})

test('lint review F5: optional-chained .catch/.then handles floating promises', t => {
  project(t, 'declare const p: Promise<void> | undefined;\np?.catch(() => {});')('lint', 0, '--rule', 'no-floating-promises')
  project(t, 'declare const p: Promise<void> | undefined;\np?.then(() => {}, () => {});')('lint', 0, '--rule', 'no-floating-promises')
  project(t, 'declare const p: Promise<void> | undefined;\np?.then(() => {});')('lint', 1, '--rule', 'no-floating-promises')
})

test('lint review F6: union-typed rejection handlers satisfy .catch/.then while any matches reference', t => {
  project(t, 'const onErr: (() => void) | ((e: unknown) => void) = () => {};\nPromise.reject(1).catch(onErr);')('lint', 0, '--rule', 'no-floating-promises')
  project(t, 'declare const onErr: any;\nPromise.reject(1).catch(onErr);')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'const maybeErr: (() => void) | undefined = undefined;\nPromise.reject(1).catch(maybeErr);')('lint', 1, '--rule', 'no-floating-promises')
})

test('lint review F7: shadowed Promise and fetch declared later in file do not false-positive', t => {
  project(t, 'function syncWrap(): Promise<number> { return { value: 1 }; } syncWrap(); interface Promise<T> { value: T }')('lint', 0, '--rule', 'no-floating-promises')
  project(t, 'export {}; type Promise<T> = { value: T }; new Promise(() => {});')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'function run() { return fetch(); } const fetch = () => 1; run();')('lint', 2, '--rule', 'no-floating-promises')
})

test('lint review F8: function parameter defaults and destructured defaults are walked', t => {
  project(t, 'export function f(_x = setTimeout(() => { debugger; })) {}')('lint', 1, '--rule', 'no-debugger')
  project(t, 'export function g(_x = setTimeout(() => { Promise.reject(1); })) {}')('lint', 1, '--rule', 'no-floating-promises')
  project(t, 'export function h({ a = (() => { debugger; })() } = {}) { return a; }')('lint', 1, '--rule', 'no-debugger')
})

test('lint review F9: comma expression after assignment still flags trailing floating promise', t => {
  project(t, 'let x = 0; x = 1, Promise.reject(1);')('lint', 1, '--rule', 'no-floating-promises')
  const { reports } = project(t, 'let x: boolean = false; x = 1 < 2, Promise.reject(1);')('lint', 2, '--rule', 'no-floating-promises', '--json')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].ruleId, 'no-floating-promises')
})

test('lint review F10: labeled do and while loops are walked under no-debugger', t => {
  project(t, 'outer: do { debugger; } while (false);')('lint', 1, '--rule', 'no-debugger')
  project(t, 'outer: while (false) { debugger; }')('lint', 1, '--rule', 'no-debugger')
})

test('lint review F11: leading UTF-8 BOM is stripped with accurate column numbers', t => {
  const {reports: r1} = project(t, '\uFEFFdebugger;')('lint', 1, '--rule', 'no-debugger', '--json')
  assert.equal(r1[0].line, 1)
  assert.equal(r1[0].column, 1)
  const {reports: r2} = project(t, '\uFEFF debugger;')('lint', 1, '--rule', 'no-debugger', '--json')
  assert.equal(r2[0].line, 1)
  assert.equal(r2[0].column, 2)
})

test('DOM event Omit and re-specification preserve readable member types', t => {
  const src = "type Replace<T extends EventTarget, E extends Event=Event> = Omit<E,'currentTarget'> & {readonly currentTarget:T}; declare const e:Replace<HTMLDivElement>; "
  project(t, src+'const d:HTMLDivElement=e.currentTarget; const s:string=e.type;')('check', 0)
  project(t, src+'const n:number=e.type;')('check', 1)
  for (const use of ['const x=e.missing;', 'const x:HTMLInputElement=e.currentTarget;', 'e.currentTarget=e.currentTarget;'])
    project(t, src+use)('check', 2)
  project(t, "declare const e:Omit<Event,'currentTarget'>; const x=e.currentTarget;")('check', 2)
  project(t, src, {}, waveOptions({lib:['ES2022']}))('check', 2)
})

test('DOM event intersection must satisfy re-specified target constraints', t => {
  const src = "type Ev<T extends EventTarget=EventTarget> = Omit<Event,'currentTarget'> & {readonly currentTarget:T}; type Handler<E extends Ev> = {handle(event:E):void}['handle']; declare const h:Handler<Ev<HTMLInputElement>>; declare const e:Ev<HTMLInputElement>; h(e);"
  project(t, src)('check', 0)
  project(t, src.replace('extends Ev>', 'extends Ev<HTMLDivElement>>'))('check', 2)
  project(t, src.replace('Handler<Ev<HTMLInputElement>>', 'Handler<{currentTarget:HTMLInputElement}>'))('check', 2)
})

test('derived DOM event types preserve additional fields', t => {
  const src = "interface Changed extends Event {readonly active:boolean} type Ev<E extends Event> = Omit<E,'currentTarget'> & {readonly currentTarget:HTMLDivElement}; declare const e:Ev<Changed>; declare const m:Ev<MouseEvent>; "
  project(t, src+'const a:boolean=e.active; const s:string=m.type;')('check', 0)
  project(t, src+'const a:string=e.active;')('check', 1)
  for (const extra of ['const a:Ev<Changed> = m;', 'const a:Ev<InputEvent> = m;', 'const a=m.active;'])
    project(t, src+extra)('check', 2)
  project(t, src.replace('active:boolean','type:number'))('check', 2)
})

test('private fields referenced by multiple methods remain private', t => {
  const src = 'class Cell<T>{private value:T; constructor(x:T){this.value=x;} read():T{return this.value;} other(x:T):T{return x;}} const c=new Cell<number>(1); '
  project(t, src+'const n:number=c.read(); const k:number=c.other(2);')('check', 0)
  project(t, src+'const s:string=c.read();')('check', 1)
  project(t, src+'const k=c.value;')('check', 1)
  for (const bad of ['this.missing', '"wrong"'])
    project(t, src.replace('return this.value', 'return '+bad))('check', 2)
  project(t, src.replace('other(x:T)', 'value(x:T)'))('check', 2)
  project(t, src.replace('read():T', 'read()'))('check', 2)
  project(t, src.replace('return x;', 'return missing;'))('check', 2)
})

test('recursive class methods preserve parameter and return types', t => {
  const src = 'class Chain<T>{next(x:Chain<T>):Chain<T>{return x;} value(x:T):T{return x;}} const c=new Chain<number>(); '
  project(t, src+'const n:number=c.next(c).value(1);')('check', 0)
  project(t, src+'const s:string=c.next(c).value(1);')('check', 1)
  project(t, src.replace('return x;', 'return missing;'))('check', 2)
})

test('PromiseLike records and unions are checked after await', t => {
  const src = 'type Item<T> = {value:T}; declare const p:PromiseLike<Item<number>>; async function read(){const x=await p; const n:number=x.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src+'const q:PromiseLike<Item<string>> = p;')('check', 2)
  project(t, src+'p.catch(()=>{});')('check', 2)
  const union = 'declare const p:PromiseLike<number|string>; async function read(){const n:number|string=await p;}'
  project(t, union)('check', 0)
  project(t, union.replace('n:number|string', 'n:number'))('check', 2)
  project(t, 'declare const p:PromiseLike<{then():number}>; async function f(){const v=await p;}')('check', 2)
})

test('class implements with private fields matches public methods', t => {
  const src = 'interface Reader<T>{read():T} class Box<T> implements Reader<T>{private v:T; constructor(x:T){this.v=x;} read():T{return this.v;}} const n:number=new Box<number>(1).read();'
  project(t, src)('check', 0)
  project(t, src.replace('Reader<T>{private', 'Reader<string>{private'))('check', 2)
  project(t, src.replace('read():T}', 'v:T}'))('check', 2)
})

test('merge review L1-L5: property division, forward class Promise, ternary parens, comma comparisons, labeled blocks', t => {
  project(t, 'declare const mod: { default: number }; const n = mod.default / 2; debugger;')('lint', 1, '--rule', 'no-debugger')
  project(t, 'function f(x: unknown) { if (x instanceof Promise) { x; } } class Promise { x = 1; }')('lint', 0, '--rule', 'no-floating-promises')
  project(t, 'declare const c: boolean; declare const flag: boolean; const r = c ? (flag ? (() => { debugger; })() : 0) : 1;')('lint', 1, '--rule', 'no-debugger')
  const { reports } = project(t, 'declare const a: number; a < 1, Promise.reject(1), a > -1;')('lint', 2, '--rule', 'no-floating-promises', '--json')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].ruleId, 'no-floating-promises')
  const { reports: rDbg } = project(t, 'outer: { debugger; }')('lint', 2, '--rule', 'no-debugger', '--json')
  assert.equal(rDbg.length, 1)
  assert.equal(rDbg[0].ruleId, 'no-debugger')
  const { reports: rFp } = project(t, 'outer: { Promise.reject(1); break outer; }')('lint', 2, '--rule', 'no-floating-promises', '--json')
  assert.equal(rFp.length, 1)
  assert.equal(rFp[0].ruleId, 'no-floating-promises')
})

test('merged interfaces share generic slots across renamed imports', t => {
  const lib = 'export interface Pair<T>{left:T} export interface Pair<T>{right:string}'
  const src = 'import type {Pair as P} from "./lib"; function get(p:P<number>):string {const n:number=p.left; return p.right;}'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('n:number', 'n:string'), {'src/lib.ts':lib})('check', 1)
  project(t, lib.replace('right:string', 'left:string'))('check', 2)
  project(t, lib.replace('Pair<T>{right', 'Pair<U>{right'))('check', 2)
})

test('class and interface contribute to one instance in either order', t => {
  const a = 'interface Item<T>{label:string} '
  const b = 'class Item<T>{get(x:T):T{return x;}} '
  const use = 'const x=new Item<number>(); const n:number=x.get(1); const s:string=x.label;'
  for (const src of [a+b, b+a]) {
    project(t, src+use)('check', 0)
    project(t, src+use.replace('s:string','s:number'))('check', 1)
  }
})

test('namespace members preserve the callable or constructor', t => {
  for (const [decl, use] of [['function Api(x:number):number{return x;}', 'const x:number=Api(1);'], ['class Api {x=1;}', 'const x=new Api();']]) {
    const src = decl+' namespace Api {export function label():string{return "ok";}} '+use+' const s:string=Api.label();'
    project(t, src)('check', 0)
    project(t, src.replace('s:string','s:number'))('check', 1)
    project(t, src.replace('return "ok"', 'return missing'))('check', 2)
  }
})

test('enum members retain owner and value type across imports', t => {
  for (const prefix of ['', 'const ']) {
    const files = {'src/lib.ts':'export '+prefix+'enum Kind { A, B = 4, C }'}
    const src = 'import {Kind as K} from "./lib"; const a:K.A=K.A; const b:K=K.C; const n:number=K.B;'
    project(t, src, files)('check', 0)
    project(t, src.replace('a:K.A','a:K.B'), files)('check', 1)
    project(t, src.replace('K.C','K.Missing'), files)('check', 2)
  }
})

test('changing recursive arguments are forced only along selected paths', t => {
  const src = 'interface Tree<T>{value:T; next:Tree<T[]>} function read(x:Tree<number>):number[][] {return x.next.next.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('number[][]','string[][]'))('check', 2)
  project(t, 'type Bad<T> = Bad<T[]>;')('check', 2)
})

test('recursive method applications preserve both receiver and method slots', t => {
  const src = 'class Box<T,E>{map<A>(f:(x:T)=>A):Box<A,E>{return new Box<A,E>();} error(e:E):E{return e;}} const b=new Box<number,string>(); function text(n:number):string{return "s";} const v:string=b.map<string>(text).error("x");'
  project(t, src)('check', 0)
  project(t, src.replace('v:string','v:number'))('check', 1)
  project(t, src.replace('error("x")','error(1)'))('check', 2)
})

test('PromiseLike implementation validates callback input and both result slots', t => {
  const src = 'interface Result<T,E>{value:T;error:E} class Job<T,E> implements PromiseLike<Result<T,E>> { then<A,B>(ok?:(r:Result<T,E>)=>A|PromiseLike<A>, bad?:(e:unknown)=>B|PromiseLike<B>):PromiseLike<A|B>{throw 1;} } const job=new Job<number,string>(); async function read(){const r=await job; const n:number=r.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('r:Result<T,E>', 'r:Result<E,T>'))('check', 2)
  project(t, src.replace('PromiseLike<A|B>', 'PromiseLike<B>'))('check', 2)
  project(t, src.replace('throw 1', 'return 1'))('check', 2)
})

test('merged namespace and alias survive a renamed module edge', t => {
  const files = {'src/lib.ts':'export namespace Result {export function wrap<T>(value:T):T{return value;}} export type Result<T,E> = T|E;'}
  const src = 'import {Result as R} from "./lib"; const n:R<number,boolean> = R.wrap(1);'
  project(t, src, files)('check', 0)
  project(t, src.replace('number,boolean','string,boolean'), files)('check', 2)
})

test('polymorphic recursion checks the mapped constructor payload', t => {
  const src = 'class Ok<T,E>{constructor(readonly value:T){} map<A>(f:(x:T)=>A):Ok<A,E>{return new Ok<A,E>(f(this.value));}} const first=new Ok<number,string>(1); const s:string=first.map(x=>"ok").value;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string','s:number'))('check', 1)
  project(t, src.replace('f(this.value)','this.value'))('check', 2)
  project(t, src.replace('f(this.value)','f(true)'))('check', 2)
})

test('mutual recursive declarations keep the changed element type', t => {
  const src = 'interface Left<T>{next:Right<T[]>;value:T} interface Right<T>{next:Left<T>;value:T} function f(l:Left<number>):number[]{return l.next.next.value;}'
  project(t, src)('check', 0)
  project(t, src.replace('):number[]', '):string[]'))('check', 2)
})

test('enum initializers and const enum access stay checked', t => {
  const src = 'const enum Tag {Good="ok", Bad="bad"} const s:string=Tag.Good;'
  project(t, src)('check', 0)
  project(t, src+'const invalid=Tag;')('check', 2)
  project(t, src.replace('"bad"', 'missing'))('check', 2)
  project(t, 'enum A{X} enum B{X} const wrong:A=B.X;')('check', 2)
})

test('star exports expose the declared const enum name', t => {
  const files = {'src/lib.ts':'export const enum Tag{A,B}', 'src/bar.ts':'export * from "./lib";export * from "./other";', 'src/other.ts':'export const count=1;'}
  const src = 'import {Tag} from "./bar"; const x:Tag=Tag.B;'
  project(t, src, files)('check', 0)
  project(t, src.replace('Tag.B','Tag.C'), files)('check', 2)
})

test('enum values include implicit successors and equal aliases', t => {
  const src = 'enum Step {Start=3, Next, Alias=4} const a:Step.Next=Step.Alias; const n:Step=4;'
  project(t, src)('check', 0)
  project(t, src.replace('Step=4', 'Step=5'))('check', 2)
})

test('generic class namespaces retain constructor arguments across imports', t => {
  const files = {'src/lib.ts':'export class Cell<T>{get(v:T):T{return v;}} export namespace Cell {export function label():string{return "s";}}'}
  const src = 'import {Cell} from "./lib"; const c=new Cell<number>(); const n:number=c.get(1); const s:string=Cell.label();'
  project(t, src, files)('check', 0)
  project(t, src.replace('s:string','s:number'), files)('check', 1)
  project(t, src.replace('get(1)','get("s")'), files)('check', 2)
})

test('Extract cannot discard a deferred instance as a disjoint nominal type', t => {
  const src = 'type W={n:number}; class C<T>{x:number=1; next():C<W>{throw 1;}} declare const v:Extract<C<W>,{x:number}>; '
  project(t, src+'const n:number=v.x;')('check', 0)
  project(t, src+'const n:number=v;')('check', 2)
})

test('recursive union aliases substitute method and class parameters together', t => {
  const src = [
    'type Result<T,E> = Ok<T,E> | Err<T,E>;',
    'class Ok<T,E>{constructor(readonly value:T){} map<A>(f:(x:T)=>A):Result<A,E>{return new Ok<A,E>(f(this.value));}}',
    'class Err<T,E>{constructor(readonly error:E){} map<A>(f:(x:T)=>A):Result<A,E>{return new Err<A,E>(this.error);}}',
    'const first=new Ok<number,string>(1); const s:Result<string,string> = first.map(x=>"ok");'
  ].join('\n')
  project(t, src)('check', 0)
  project(t, src.replace('s:Result<string,string>', 's:Result<string,number>'))('check', 2)
  project(t, src.replace('f(this.value)', 'f(false)'))('check', 2)
})

test('declaration file merges reject conflicting exports and incompatible fields', t => {
  const src = 'import type {Row} from "./lib"; function f(r:Row):number{return r.id;}'
  const lib = 'export interface Row {id:number} export interface Row {name:string}'
  project(t, src, {'src/lib.d.ts':lib})('check', 0)
  project(t, src, {'src/lib.d.ts':lib.replace('name:string','id:string')})('check', 2)
  project(t, lib.replace('export interface Row {name', 'interface Row {name'))('check', 2)
})

test('nested deferred fields cannot prove disjointness in Extract', t => {
  const src = 'interface Tree<T>{x:T;next:Tree<T[]>} type Q=Extract<Tree<number>,{next:{x:number[]}}>; declare const v:Q; const y:string=v;'
  project(t, src)('check', 2)
  project(t, src.replace('{next:{x:number[]}}', '{x:number}').replace('y:string=v','y:number=v.x'))('check', 0)
})

test('private class implementations cannot hide invalid interface declarations', t => {
  const src = 'class C<T>{private v:T;constructor(x:T){this.v=x;}}'
  project(t, src)('check', 0)
  project(t, 'interface C<T>{bad:Missing} '+src)('check', 2)
})

test('PromiseLike forwarding checks private storage and both callback arguments', t => {
  const src = [
    'interface Pair<T,E>{value:T;error:E}',
    'class AsyncPair<T,E> implements PromiseLike<Pair<T,E>> {',
    'private promise:Promise<Pair<T,E>>; constructor(p:Promise<Pair<T,E>>){this.promise=p;}',
    'then<A,B>(ok?:(r:Pair<T,E>)=>A|PromiseLike<A>,bad?:(e:unknown)=>B|PromiseLike<B>):PromiseLike<A|B>{return this.promise.then(ok,bad);}}',
    'declare const p:AsyncPair<number,string>; async function f(){const r=await p; const n:number=r.value;}'
  ].join('\n')
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('then(ok,bad)', 'then(bad,ok)'))('check', 2)
  project(t, src.replace('then(ok,bad)', 'then(ok,missing)'))('check', 2)
})

test('nested parameter constraints and callback results specialize the same call', t => {
  const src = 'declare function transform<T extends number,U,V=U>(box:{items:T[]}, f:(x:T)=>U):V; const s:string=transform({items:[1]}, x=>"ok");'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src.replace('[1]', '["bad"]'))('check', 2)
  project(t, src.replace('x=>"ok"', 'x=>x.missing'))('check', 2)
})
test('generic rest tuples retain argument positions and enforce their bound', t => {
  const src = 'declare function pack<T extends unknown[]>(...args:[...T]):T; const row=pack(1,"x"); const s:string=row[1];'
  project(t, src)('check', 0)
  project(t, src.replace('row[1]', 'row[0]'))('check', 1)
  project(t, src.replace('unknown[]', 'number[]'))('check', 2)
})
test('same arity generic overloads check public inputs and implementation bodies', t => {
  const src = 'function choose<T,U>(x:number,y:T,z:U):T; function choose<T,U>(x:string,y:T,z:U):U; function choose<T,U>(x:number|string,y:T,z:U):T|U{return y;} const n:number=choose("x","a",1);'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('choose("x"', 'choose(true'))('check', 2)
  project(t, src.replace('return y', 'return missing'))('check', 2)
})
test('nested infer bindings distribute over records and stay in the true branch', t => {
  const src = 'type Read<T> = T extends {data:infer A} ? A extends {item:infer B} ? B : never : never; const n:Read<{data:{item:number}}|{other:string}> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
  project(t, src.replace(': never : never', ': B : never'))('check', 2)
})
test('contravariant infer candidates require every union member', t => {
  const src = 'type Both<T> = (T extends unknown ? (x:T)=>void : never) extends (x:infer R)=>void ? R : never; declare const row:Both<{a:number}|{b:string}>; const n:number=row.a; const s:string=row.b;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
})
test('mapped key templates preserve value types and remove optionality', t => {
  const src = 'type Fields<T> = {+readonly [K in keyof T as `get_${K & string}`]-?:T[K]}; declare const row:Fields<{id?:number}>; const n:number=row.get_id;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('row.get_id', 'row.id'))('check', 2)
})
test('mapped key filtering preserves only the selected fields', t => {
  const src = 'type Keep<T> = {-readonly [K in keyof T as K extends "drop" ? never : K]+?:T[K]}; const row:Keep<{readonly n:number;drop:string}> ={n:1};'
  project(t, src)('check', 0)
  project(t, src.replace('{n:1}', '{}'))('check', 0)
  project(t, src.replace('{n:1}', '{drop:"bad"}'))('check', 2)
})
test('constrained captures validate every nested pattern and fallback', t => {
  const src = 'type PickItem<T> = T extends {box:{item:infer I extends string}} ? I : number; const a:PickItem<{box:{item:string}}> ="ok"; const b:PickItem<{box:{item:boolean}}> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('="ok"', '=1'))('check', 1)
  project(t, src.replace('> =1;', '> ="bad";'))('check', 1)
})
test('generic overload constraints distinguish typed variables', t => {
  const src = 'function get<T extends number,U>(x:T,y:U):T; function get<T extends string,U>(x:T,y:U):U; function get<T,U>(x:T,y:U):T|U{throw 0;} declare const key:string; const n:number=get(key,1);'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('key:string', 'key:boolean'))('check', 2)
})
test('contextual callbacks use later arguments and nested parameter types', t => {
  const src = 'declare function apply<T,U>(f:(box:{item:T})=>U,x:T):U; const n:number=apply(box=>box.item,1);'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('box.item', 'box.missing'))('check', 2)
})
test('a single generic slot is inferred through record and array edges', t => {
  const src = 'declare function read<T>(box:{items:T[]}):T; const s:string=read({items:["ok"]});'
  project(t, src)('check', 0)
  project(t, src.replace('s:string', 's:number'))('check', 1)
})
test('overloaded record parameters select the public result with explicit or inferred slots', t => {
  const src = 'function select<T,U>(box:{n:number},a:T,b:U):T; function select<T,U>(box:{s:string},a:T,b:U):U; function select<T,U>(box:unknown,a:T,b:U):T|U{throw 0;} declare const box:{s:string}; const n:number=select(box,"a",1);'
  project(t, src)('check', 0)
  project(t, src.replace('select(box', 'select<string,number>(box'))('check', 0)
  project(t, src.replace('n:number=select', 'n:string=select'))('check', 1)
  project(t, src.replace('select(box', 'select<number,string>(box'))('check', 2)
})
test('nested promise and tuple captures bind distinct result slots', t => {
  const src = 'type PickSecond<T> = T extends Promise<[infer A,infer B]> ? B : never; const s:PickSecond<Promise<[number,string]>> ="ok";'
  project(t, src)('check', 0)
  project(t, src.replace('="ok"', '=1'))('check', 1)
  project(t, src.replace('? B', '? Missing'))('check', 2)
})
test('tuple wrappers suppress distribution over a union', t => {
  const src = 'type All<T> = [T] extends [string] ? string : number; const n:All<string|number> =1; const s:All<string> ="ok";'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
  project(t, src.replace('="ok";', '=1;'))('check', 1)
})
test('mapped conditional values use the concrete member in each application', t => {
  const src = 'type Unwrap<T> = {readonly [K in keyof T]:T[K] extends {item:infer I} ? I : T[K]}; declare const a:Unwrap<{x:{item:number};y:string}>; declare const b:Unwrap<{x:{item:string}}> ; const n:number=a.x; const s:string=b.x; const y:string=a.y;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number', 'n:string'))('check', 1)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src+'a.x=1;')('check', 2)
})
test('intersections inferred from three function domains retain each member', t => {
  const src = 'type Merge<T> = (T extends any ? (x:T)=>void : never) extends (x:infer R)=>void ? R : never; declare const m:Merge<{x:number}|{y:string}|{z:boolean}>; const x:number=m.x; const z:boolean=m.z;'
  project(t, src)('check', 0)
  project(t, src.replace('z:boolean=m.z', 'z:number=m.z'))('check', 1)
  project(t, src.replace('m.x', 'm.missing'))('check', 2)
})
test('array literals in variadic tuple parameters keep their positions', t => {
  const src = 'declare function tuple<T extends unknown[]>(xs:[...T]):T; const row=tuple(["a",1]); const n:number=row[1];'
  project(t, src)('check', 0)
  project(t, src.replace('row[1]', 'row[0]'))('check', 1)
  project(t, src.replace('["a",1]', '["a",missing]'))('check', 2)
  project(t, src.replace('unknown[]', 'string[]'))('check', 2)
})
test('map value inference retains independent key and value types', t => {
  const src = 'type Value<T> = T extends Map<infer K,infer V> ? V : never; const s:Value<Map<number,string>> ="ok";'
  project(t, src)('check', 0)
  project(t, src.replace('="ok"', '=1'))('check', 1)
  project(t, src.replace('? V', '? K'))('check', 1)
})
test('explicit rest tuples enforce empty and nonempty arities', t => {
  const src = 'declare function pack<T extends unknown[]>(...args:T):T; const row=pack<[number,string]>(1,"a"); const n:number=row[0];'
  project(t, src)('check', 0)
  project(t, src.replace('(1,"a")', '()'))('check', 2)
  project(t, src.replace('(1,"a")', '(1)'))('check', 2)
  project(t, src.replace('(1,"a")', '(1,2)'))('check', 2)
})
test('callback inputs may retain resolved type variables owned by the caller', t => {
  const files = {'src/lib.ts':'export function visit<T>(items:readonly T[],fn:(x:T)=>number):number{throw 0;}'}
  const src = 'import {visit} from "./lib"; function outer<T>(items:readonly T[],f:(x:T)=>number):number{return visit(items,item=>f(item));}'
  project(t, src, files)('check', 0)
  project(t, src.replace('f(item)', 'f(missing)'), files)('check', 2)
  project(t, 'declare function use<T,U>(fn:(x:T)=>U):U; const result=use(x=>x);')('check', 2)
})
test('function rest inference captures the parameter tuple separately from the result', t => {
  const src = 'type Parts<T> = T extends (...args:infer A)=>infer R ? [A,R] : never; type F=Parts<(a:string,b:number)=>boolean>; const s:F[0][0]="ok"; const b:F[1]=true;'
  project(t, src)('check', 0)
  project(t, src.replace('F[0][0]', 'F[0][1]'))('check', 1)
  project(t, src.replace('=true', '=1'))('check', 1)
  project(t, src.replace('[A,R]', '[A,Missing]'))('check', 2)
})
test('mixed variance candidates cannot silently replace one another', t => {
  const src = 'type Both<T> = T extends (x:infer R)=>infer R ? R : never; declare const value:Both<(x:number)=>string>;'
  project(t, src)('check', 2)
})

test('class fields preserve annotations, modifiers and optional reads', t => {
  const src = 'class Box { declare readonly label: string; public data!: { n: number }; note?: string; items: number[] = [1]; } const box = new Box(); '
  project(t, src + 'const n: number = box.data.n; const s: string | undefined = box.note;')('check', 0)
  project(t, src + 'const n: number = box.label;')('check', 1)
  project(t, src + 'box.label = "x";')('check', 2)
  project(t, src + 'const s: string = box.note;')('check', 2)
  project(t, 'class Box { items: number[] = ["x"]; }')('check', 2)
  project(t, 'class Box { declare x: number = 1; }')('check', 2)
  project(t, 'class Box { x!: number = 1; }')('check', 2)
})
test('strict property initialization respects overrides and declaration-only fields', t => {
  const src = 'class Box { x: number; y: string | undefined; z!: string; declare a: boolean; }'
  assert.deepEqual(project(t, src)('check', 1, '--json').reports.map(r => [r.code, r.column]), [[2564, 13]])
  project(t, src, {}, {compilerOptions: {strict: true, strictPropertyInitialization: false}})('check', 0)
  project(t, 'class Box<T> { value!: T; } const n: number = new Box<number>().value;')('check', 0)
  project(t, 'class Box<T> { value!: T; } const n: number = new Box<string>().value;')('check', 1)
})
test('a const assertion ends before a type declaration on a new line', t => {
  const src = 'const phases = {start: 1} as const\ntype Count = number; '
  project(t, src + 'const n: Count = 1;')('check', 0)
  project(t, src + 'const n: Count = "x";')('check', 1)
})
test('conditional template captures use the first separator and retain the suffix', t => {
  const src = 'type Tail<T extends string> = T extends `${infer Head}.${infer Rest}` ? Rest : never; '
  project(t, src + 'const s: Tail<"a.b.c"> = "b.c";')('check', 0)
  project(t, src + 'const s: Tail<"a.b.c"> = "c";')('check', 2)
  project(t, src + 'const s: Tail<"abc"> = "c";')('check', 1)
  project(t, src.replace('? Rest', '? Missing'))('check', 2)
})
test('default classes and local default references keep their declared signatures', t => {
  for (const lib of ['export default class Item { value!: number; }', 'class Item { value!: number; } export default Item;']) {
    const src = 'import Item from "./lib"; const n: number = new Item().value;'
    project(t, src, {'src/lib.ts': lib})('check', 0)
    project(t, src.replace('n: number', 'n: string'), {'src/lib.ts': lib})('check', 1)
  }
  const files = {'src/lib.ts': 'const id = (n: number): number => n; export default id;'}
  project(t, 'import id from "./lib"; const n: number = id(1);', files)('check', 0)
  project(t, 'import id from "./lib"; const n: string = id(1);', files)('check', 1)
})
test('anonymous default functions check the owner body and imported calls', t => {
  const lib = 'export default function (n: number): number { return n; }'
  const src = 'import f from "./lib"; const n: number = f(1);'
  project(t, src, {'src/lib.ts': lib})('check', 0)
  project(t, src.replace('n: number', 'n: string'), {'src/lib.ts': lib})('check', 1)
  project(t, src, {'src/lib.ts': lib.replace('return n', 'return "x"')})('check', 1)
})
test('forward annotated constants resolve in function bodies without bypassing local shadows', t => {
  const src = 'function read(): number { return later; } const later: number = 1;'
  project(t, src)('check', 0)
  project(t, src.replace('later: number = 1', 'later: string = "x"'))('check', 1)
  project(t, src.replace('return later;', 'return later; const later: string = "bad";'))('check', 2)
  project(t, 'const early = later; const later: number = 1;')('check', 2)
})
test('numeric globals check arity, argument types and shadowing', t => {
  project(t, 'const n: number = Number.POSITIVE_INFINITY; const b: boolean = isNaN(Number.NaN); const x: bigint = BigInt(1);')('check', 0)
  project(t, 'const n: number = isNaN(1);')('check', 1)
  for (const src of ['isNaN("x");', 'isNaN(1, 2);', 'BigInt({});', 'BigInt(missing);', 'const Number = {}; Number.NaN;'])
    project(t, src)('check', 2)
})
test('empty constructors and ambient generic constructors validate signatures', t => {
  project(t, 'class Box { constructor() {} n!: number; } const n: number = new Box().n;')('check', 0)
  project(t, 'class Box { constructor() { missing(); } }')('check', 2)
  const src = 'import type * as lib from "./lib"; declare const box: lib.Box<string>; const s: string = box.value;'
  const lib = 'export class Box<T> { constructor(value?: T); value: T; }'
  project(t, src, {'src/lib.d.ts': lib})('check', 0)
  project(t, src.replace('s: string', 's: number'), {'src/lib.d.ts': lib})('check', 1)
  project(t, src, {'src/lib.d.ts': lib.replace('value?: T', 'value?: Missing')})('check', 2)
})
test('callable type parameter utilities defer until a concrete application', t => {
  const src = 'type Wrap<F extends (...args: any[]) => any> = (...args: Parameters<F>) => ReturnType<F>; declare const f: Wrap<(n: number) => string>; '
  project(t, src + 'const s: string = f(1);')('check', 0)
  project(t, src + 'f("x");')('check', 2)
  project(t, 'type Invalid<F extends string> = Parameters<F>;')('check', 2)
  project(t, 'type Invalid<F extends number> = ReturnType<F>;')('check', 2)
})
test('guarded record indices are available only on the matching conditional branch', t => {
  const src = 'type Read<T> = T extends {options: string[]} ? T["options"][number] : never;'
  project(t, src)('check', 0)
  project(t, src.replace('["options"]', '["missing"]'))('check', 2)
  project(t, src.replace(': never', ': T["options"]'))('check', 2)
})
test('single assignment constructors prove initialization and validate both sides', t => {
  const src = 'class Box { readonly value: number; constructor(n: number) { this.value = n; } } const n: number = new Box(1).value;'
  project(t, src)('check', 0)
  for (const bad of [src.replace('n: number)', 'n: string)'), src.replace('= n;', '= missing;'), src.replace('= n;', '= n; missing();'), src.replace('Box(1)', 'Box("x")')])
    project(t, bad)('check', 2)
  project(t, 'class C { items: number[] = []; } const a: number[] = new C().items;')('check', 0)
  project(t, 'class C { items: number[] = [missing]; }')('check', 2)
})
test('imported subclasses preserve local base fields and inherited modifiers', t => {
  const files = {'src/lib.ts': 'class Base { readonly n!: number; } export class Child extends Base { s!: string; }'}
  const src = 'import {Child} from "./lib"; const x = new Child(); '
  project(t, src + 'const n: number = x.n;', files)('check', 0)
  project(t, src + 'const n: string = x.n;', files)('check', 1)
  project(t, src + 'x.n = 1;', files)('check', 2)
})
test('callable bounds retain result restrictions and tuple arity', t => {
  const src = 'type Args<F extends (...args: any[]) => string> = Parameters<F>; type A = Args<(n: number) => string>;'
  project(t, src)('check', 0)
  project(t, src.replace('number) => string', 'number) => number'))('check', 2)
  project(t, 'declare const f: (...args: [number, string]) => number; const x: number = f(1,"s");')('check', 0)
  project(t, 'declare const f: (...args: [number, string]) => number; f(1);')('check', 2)
})
test('conditional index checks require every record arm to expose the key', t => {
  const src = 'type Item<T> = T extends {a: number[]} | {a: string[]} ? T["a"][number] : never;'
  project(t, src)('check', 0)
  project(t, src.replace('a: string', 'b: string'))('check', 2)
})
test('constructor assignments preserve argument order and optional field reads', t => {
  const lib = 'export class Pair { readonly n: number; s?: string; constructor(n: number, s: string | undefined) { this.n = n; this.s = s; } }'
  const src = 'import {Pair} from "./lib"; const pair = new Pair(1, "x"); const s: string | undefined = pair.s;'
  project(t, src, {'src/lib.ts': lib})('check', 0)
  for (const args of ['"x", 1', '1', '1, "s", 2'])
    project(t, src.replace('1, "x"', args), {'src/lib.ts': lib})('check', 2)
  for (const bad of [lib.replace('this.s = s;', ''), lib.replace('this.s = s;', 'this.n = n;'), lib.replace('this.n = n;', 'this.n = s;')])
    project(t, bad)('check', 2)
})
test('local export aliases retain the public generic overload list', t => {
  const files = {'src/lib.ts': 'function pick<A,B>(x:A,y:B):B; function pick<A,B,C>(x:A,y:B,z:C):C; function pick(x:any,y:any,z?:any):any {return z;} export {pick as choose};'}
  const src = 'import {choose} from "./lib"; const s: string = choose(1,"s"); const n: number = choose(1,"s",2);'
  project(t, src, files)('check', 0)
  project(t, src.replace('n: number', 'n: string'), files)('check', 1)
  project(t, src + 'choose(1);', files)('check', 2)
})
test('readonly primitive field initializers keep literal types across imports', t => {
  const files = {'src/lib.ts': 'export class Box { readonly kind = "box"; n = 1; }'}
  const src = 'import {Box} from "./lib"; const b = new Box(); const k: "box" = b.kind; const n: number = b.n;'
  project(t, src, files)('check', 0)
  project(t, src + 'b.kind = "box";', files)('check', 2)
  project(t, src.replace('n: number', 'n: string'), files)('check', 1)
})
test('typed weak maps retain key and payload identity and check constructors', t => {
  const src = 'class Cache { data: WeakMap<object, string> = new WeakMap(); } const cache = new Cache(); '
  project(t, src + 'const m: WeakMap<object, string> = cache.data;')('check', 0)
  project(t, src + 'const m: WeakMap<object, number> = cache.data;')('check', 2)
  project(t, 'const m: WeakMap<object, number> = new WeakMap<object, number>();')('check', 0)
  for (const bad of [src.replace('object', 'number'), src.replace('string', 'Missing'), src.replace('WeakMap()', 'WeakMap(missing)'), 'const WeakMap = 0; ' + src])
    project(t, bad)('check', 2)
})
test('an empty constructor does not initialize required fields', t => {
  const src = 'class Box { x: number; y?: string = undefined; constructor() {} }'
  assert.deepEqual(project(t, src)('check', 1, '--json').reports.map(r => r.code), [2564])
  project(t, src.replace('x: number', 'x!: number'))('check', 0)
  project(t, src.replace('= undefined', '= 42'))('check', 2)
  project(t, 'class Box { constructor() {} constructor() {} }')('check', 2)
})
test('named record guards compare required fields structurally', t => {
  const src = 'type Shape={id:number}; type Decide<T> =T extends Shape ? string : number; const a:Decide<{id:number;extra:string}> ="ok"; const b:Decide<{id:string}> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
  project(t, src.replace('> =1;', '> ="bad";'))('check', 1)
})
test('unique symbol guards distinguish records and other declarations', t => {
  const src = 'declare const x:unique symbol; declare const y:unique symbol; type Key=typeof x; type Decide<T> =T extends Key ? string : number; const a:Decide<Key> ="ok"; const b:Decide<typeof y> =1; const c:Decide<{id:number}> =2;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
  project(t, src.replace('> =2;', '> ="bad";'))('check', 1)
})
test('non-callable records and unknown fail array and function captures', t => {
  const src = 'type Picked<T> = T extends (infer M)[] ? M : T extends (...args:infer P)=>infer R ? R : T extends object ? string : number; const a:Picked<Record<string,unknown>> ="ok"; const b:Picked<unknown> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
})
test('mapped string dictionaries transform the value for every key', t => {
  const src = 'type Wrap<V> ={item:V}; type Rows<T> = {[K in keyof T]:Wrap<T[K]>}; type Item=Rows<Record<string,number>>["key"]["item"]; const a:Item=1;'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
  project(t, src.replace('Wrap<T[K]>', 'Wrap<K>'))('check', 2)
})
test('fluent generic classes return their own receiver', t => {
  const src = 'class Box<T>{constructor(readonly item:T){} self():this{return this;}} const n:number=new Box<number>(1).self().item;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('return this','return missing'))('check', 2)
})
test('two interpolated keys form a non-distributive conditional subject', t => {
  const src = 'type Select<A extends string,B extends string> = `${A}.${B}` extends "a.b" ? string : number; const hit:Select<"a","b"> ="ok"; const miss:Select<"a","x"> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '2'))('check', 1)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
  project(t, src.replace('${B}', '${Missing}'))('check', 2)
})
test('self indexed interfaces read only completed fields including optionality', t => {
  const src = 'interface Row {id:number; copy:Row["id"]; tag?:string; label:Row["tag"]} declare const r:Row; const n:number=r.copy; const s:string|undefined=r.label;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('Row["id"]','Row["copy"]'))('check', 2)
  project(t, src.replace('Row["id"]','Row["missing"]'))('check', 2)
})
test('forward self indices preserve the referenced type and reject cycles', t => {
  const src = 'interface Row {copy:Row["id"]; id:number} declare const r:Row; const n:number=r.copy;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('id:number','id:Row["copy"]'))('check', 2)
})
test('exported classes inherit from direct value imports across modules', t => {
  const src = 'import {Leaf} from "./leaf"; const n:number=new Leaf().id;'
  const files = {'src/base.ts':'export class Base {id=1;}', 'src/leaf.ts':'import {Base} from "./base"; export class Mid extends Base {} export class Leaf extends Mid {}'}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src, {...files,'src/leaf.ts':files['src/leaf.ts'].replace('import ', 'import type ')})('check', 2)
})
test('unshadowed Error subclasses expose inherited fields and validate construction', t => {
  const src = 'import {Failure} from "./lib"; const s:string=new Failure().message;'
  const files = {'src/lib.ts':'export class Failure extends Error {}'}
  project(t, src, files)('check', 0)
  project(t, src.replace('s:string','s:number'), files)('check', 1)
  project(t, src.replace('Failure()', 'Failure(1)'), files)('check', 2)
  project(t, src, {'src/lib.ts':'class Error {message=1;} export class Failure extends Error {}'})('check', 1)
})
test('weak sets preserve key identity separately from weak maps', t => {
  const src = 'interface Key {id:number} declare const a:WeakSet<Key>; const b:WeakSet<Key> =a;'
  project(t, src)('check', 0)
  project(t, src.replace('b:WeakSet<Key>', 'b:WeakMap<Key,number>'))('check', 2)
  project(t, 'type Invalid=WeakSet<string>;')('check', 2)
  project(t, 'type Invalid=WeakSet<object,number>;')('check', 2)
})
test('transitive callable constraints preserve return bounds', t => {
  const src = 'interface Slot<F extends (...xs:any[])=>string>{fn:F} type Outer<G extends (n:number)=>string,H extends G> = Slot<H>;'
  project(t, src)('check', 0)
  project(t, src.replace('number)=>string','number)=>number'))('check', 2)
  project(t, src.replace('H extends G','H'))('check', 2)
})
test('ambient generic statics are checked outside the instance type', t => {
  const src = 'import type * as lib from "./lib"; declare const b:lib.Box<number>; const n:number=b.get();'
  const lib = 'export class Box<T>{constructor(value:T); static title?:string; static parse?(s:string):number; get():T;}'
  const run = (text, source = src) => project(t, source, {'src/lib.d.ts':text})
  run(lib)('check', 0)
  run(lib, src.replace('n:number','n:string'))('check', 1)
  run(lib, src.replace('b.get()', 'b.title'))('check', 2)
  run(lib.replace('title?:string','title?:T'))('check', 2)
  run(lib.replace('s:string','s:Missing'))('check', 2)
  run(lib.replace('title?:string','title:string=missing'))('check', 2)
})
test('newline method overloads retain nested results and check their implementation', t => {
  const src = 'type Pair<T,E> = {value:T;error:E}; class Box<T>{constructor(readonly item:T){} map<R>(x:R):Pair<Pair<R,T>,T>\nmap<R,E>(x:R,y:E):Pair<R,E>\nmap(x:any,y?:any):any{return x;}} const b=new Box<number>(1); const n:number=b.item;'
  project(t, src)('check', 0)
  project(t, src.replace('return x','return missing'))('check', 2)
  project(t, src.replace('Pair<R,T>', 'Missing<R,T>'))('check', 2)
  project(t, src.replace('x:any','x:string'))('check', 2)
})
test('generic boolean tests distinguish unknown, any and primitive subjects', t => {
  const src = 'type IsAny<T> = 0 extends 1 & T ? true : false; type IsUnknown<T> = IsAny<T> extends true ? false : unknown extends T ? true : false; const a:IsUnknown<unknown> =true; const b:IsUnknown<any> =false; const c:IsUnknown<string> =false;'
  project(t, src)('check', 0)
  project(t, src.replace('=true;', '=false;'))('check', 2)
  project(t, src.replace('=false;', '=true;'))('check', 2)
  project(t, src.replace('unknown extends T','unknown extends Missing'))('check', 2)
})
test('explicit generator completion and input types remain distinct', t => {
  const src = 'declare const source:Generator<string,number,boolean>; const dest:Generator<string,number,boolean> =source;'
  project(t, src)('check', 0)
  for (const bad of ['Generator<number,number,boolean>', 'Generator<string,string,boolean>', 'Generator<string,number,string>', 'AsyncGenerator<string,number,boolean>', 'Generator<string,number>', 'Generator<string,Missing>'])
    project(t, src.replace('dest:Generator<string,number,boolean>', 'dest:'+bad))('check', 2)
})
test('ambient namespace exports retain the module type arguments', t => {
  const src = 'import type * as lib from "./lib"; declare const x:lib.Box<number>; const n:number=x.child.value;'
  const lib = 'export as namespace kit; export interface Item<T>{value:T} export interface Box<T>{child:kit.Item<T>}'
  project(t, src, {'src/lib.d.ts':lib})('check', 0)
  project(t, src.replace('n:number','n:string'), {'src/lib.d.ts':lib})('check', 1)
  project(t, src, {'src/lib.d.ts':lib.replace('kit.Item', 'kit.Missing')})('check', 2)
})
test('imported enum member types follow the declaration through a barrel', t => {
  const files = {'src/kind.ts':'export const enum Kind {A,B}', 'src/api.ts':'export * from "./kind";', 'src/lib.ts':'import {Kind} from "./api"; export interface Row {kind:Kind.A}'}
  const src = 'import {Kind} from "./api"; import type {Row} from "./lib"; declare const row:Row; const k:Kind.A=row.kind;'
  project(t, src, files)('check', 0)
  project(t, src.replace('Kind.A','Kind.B'), files)('check', 1)
  project(t, src, {...files,'src/lib.ts':files['src/lib.ts'].replace('Kind.A','Kind.Missing')})('check', 2)
})
test('callable interfaces preserve named fields through inheritance', t => {
  const src = 'interface Fn<T>{(v:T):number; label:string;} interface Child extends Fn<number>{id:number} declare const c:Child; const s:string=c.label; const n:number=c.id;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string','s:number'))('check', 1)
  project(t, src.replace('(v:T)', '(v:Missing)'))('check', 2)
  project(t, src.replace('id:number','label:number'))('check', 2)
})
test('copy mappings keep nested record intersections and unknown indices', t => {
  const src = 'type Copy<T> = {[K in keyof T]:T[K]}; type A=Copy<{a:number}&{b:string}&{c:boolean}&Record<string,unknown>>; declare const x:A; const b:string=x.b; const a:number=x.a;'
  project(t, src)('check', 0)
  project(t, src.replace('b:string=x','b:number=x'))('check', 1)
  project(t, src.replace('string,unknown','string,number'))('check', 2)
  project(t, src.replace('c:boolean','a:boolean'))('check', 2)
})
test('newline callable members keep the signature and named methods separate', t => {
  const src = 'interface Api {<T>(x:T):T\nvalue<V>(v:V):V\nlabel:string} declare const api:Api; const s:string=api.label;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string','s:number'))('check', 1)
  project(t, src.replace('(v:V)', '(v:Missing)'))('check', 2)
})
test('readonly labeled tuples preserve every optional suffix length', t => {
  const src = 'type Args=readonly [id:number, label?:string, active?:boolean]; declare const a:readonly [number]; declare const b:readonly [number,string,boolean]; const x:Args=a; const y:Args=b;'
  project(t, src)('check', 0)
  project(t, src.replace('number,string,boolean','number,number,boolean'))('check', 2)
  project(t, src.replace('active?:', 'active:'))('check', 2)
  project(t, src.replace('label?:string','label?:Missing'))('check', 2)
})
test('readonly object keeps its nonprimitive constraint', t => {
  const src = 'declare const obj:object; const ok:Readonly<object> =obj;'
  project(t, src)('check', 0)
  project(t, src.replace('=obj', '="oops"'))('check', 1)
})
test('required unknown intersects an optional field without dropping undefined', t => {
  const src = 'type Copy<T> = {[K in keyof T]:T[K]}; type Row=Copy<{readonly a?:string}&{readonly a:unknown}>; declare const x:Row; const s:string|undefined=x.a;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string|undefined','s:string'))('check', 2)
  project(t, src.replace('a:unknown', 'a:number'))('check', 2)
})
test('ambient methods retain generic slots and abstract results', t => {
  const src = 'import type * as lib from "./lib"; declare const b:lib.Box<number>; const s:string=b.convert<string>("s"); const n:number=b.get();'
  const lib = 'export abstract class Box<T>{convert<U>(v:U):U; abstract get():T;}'
  project(t, src, {'src/lib.d.ts':lib})('check', 0)
  project(t, src.replace('n:number','n:string'), {'src/lib.d.ts':lib})('check', 1)
  project(t, src.replace('("s")','(1)'), {'src/lib.d.ts':lib})('check', 2)
  project(t, src, {'src/lib.d.ts':lib.replace('get():T','get():Missing')})('check', 2)
})
test('coalescing a typed record index checks the fallback and keeps the declared result', t => {
  const src = 'declare const d:Record<string,{a:number}>; declare const k:string; const r=d[k]??null; const n:number=r.a;'
  project(t, src)('check', 0)
  project(t, src.replace('n:number','n:string'))('check', 1)
  project(t, src.replace('??null','??missing'))('check', 2)
})
test('optional string mappings preserve absent values and validate the key domain', t => {
  const src = 'type Key="red"|"blue"; type Dict={[K in Key | (string & {})]?:string}; const d:Dict={red:"r"}; declare const key:string; const v:string|undefined=d[key];'
  project(t, src)('check', 0)
  project(t, src.replace('red:"r"', 'red:1'))('check', 2)
  project(t, src.replace('v:string|undefined', 'v:string'))('check', 2)
  project(t, src.replace('Key |', 'Missing |'))('check', 2)
  project(t, src.replace('string & {}', 'string & {brand:number}'))('check', 2)
})
test('readonly dynamic mappings retain identity without granting arbitrary member reads', t => {
  const src = 'declare const x:Readonly<any>; const y:Readonly<any> =x;'
  project(t, src)('check', 0)
  project(t, src + 'const n:number=x;')('check', 2)
  project(t, src + 'x.missing();')('check', 2)
})
test('dynamic picks require a property key and preserve an opaque result', t => {
  const src = 'interface Test<S>{select<K extends keyof S>(key:K): Pick<S,K>|Partial<S>} declare const t:Test<any>;'
  project(t, src)('check', 0)
  project(t, src.replace('keyof S','boolean'))('check', 2)
  project(t, src + 'const n:number=t.select("x").x;')('check', 2)
})
test('a key constrained to never cannot select any property', t => {
  const src = 'interface Test<S>{select<K extends keyof S>(key:K): Pick<S,K>} declare const t:Test<{}>;'
  project(t, src)('check', 0)
  project(t, src + 't.select("missing");')('check', 2)
  project(t, src.replace('keyof S','string'))('check', 2)
})
test('ambient interfaces can add empty defaults to explicit class slots', t => {
  const src = 'import type * as lib from "./lib"; declare const b:lib.Box<number,string>; const s:string=b.label; const n:number=b.get();'
  const lib = 'export interface Box<T={},U={}>{label:U;} export class Box<T,U>{get():T;}'
  const run = (text, source = src) => project(t, source, {'src/lib.d.ts':text})
  run(lib)('check', 0)
  run(lib, src.replace('s:string','s:number'))('check', 1)
  run(lib.replace('T={}', 'V={}'))('check', 2)
  run(lib.replace('Box<T,U>', 'Box<T,U=number>'))('check', 2)
})
test('indexed DOM parser parameters preserve the media type set', t => {
  const src = 'type Args=Parameters<DOMParser["parseFromString"]>; const s:Args[0]="text"; const m:Args[1]="text/html";'
  project(t, src)('check', 0)
  project(t, src.replace('"text"', '42'))('check', 1)
  project(t, src.replace('text/html', 'text/plain'))('check', 2)
  project(t, src.replace('parseFromString', 'missing'))('check', 2)
})
test('matching source constraints do not make unrelated type parameters interchangeable', t => {
  const src = 'interface Pair<T extends string,U extends T>{a:T;b:U} type Test<A extends string,B extends A> = Pair<A,B>;'
  project(t, src)('check', 0)
  project(t, src.replace('B extends A', 'B extends string'))('check', 2)
})
test('imported arrow return errors belong only to the defining module', t => {
  const src = 'import {f} from "./lib"; const s:Promise<string> =f();'
  const run = body => project(t, src, {'src/lib.ts':'export const f=async ():Promise<string> =>{return '+body+';};'})
  run('"ok"')('check', 0)
  run('missing')('check', 2)
  const {reports} = run('1')('check', 1, '--json')
  assert.equal(reports.length, 1)
  assert.match(reports[0].fileName, /lib\.ts$/)
  assert.equal(reports[0].code, 2322)
})

test('check binds arrow inputs at the exact contextual expression', t => {
  project(t, [
    'type Convert = (s: string) => number;',
    'const direct: Convert = s => s.length;',
    'const block: () => Convert = () => { return (s) => s.length; };',
    'function factory(): Convert { return (s) => s.length; }',
    'const nested: () => Convert = () => (s) => s.length;',
    'function use(n: number, f: Convert): number { return f("x"); }',
    'const result: number = use(1, (v) => v.length);'
  ].join('\n'))('check', 0, '--json')
})
for (const source of [
  'const f: (x: string) => number = x => x;',
  'const f: (x: string) => number = (x, y) => y;',
  'const f: () => (x: string) => number = () => { return (x) => x.missing; };',
  'const f: (x: string) => number = (x) => { const g = (y) => y.length; return x.length; };',
  'function use(f: (x: number) => number) {} use((x) => x.length);',
  'const f: (x: number) => number = (x) => { missing(); return x; };'
]) test('check rejects unsafe callback context ' + source, t => project(t, source)('check', 2, '--json'))

const taggedInput = 'type Input = {kind: "a"; size: number} | {kind: "b"; text: string};'
test('check narrows tagged callback cases and equality guards', t => {
  project(t, taggedInput + `
    const f: (v: Input) => string = (v) => {
      switch (v.kind) {
        case "a": return v.size.toString();
        default: return "";
      }
    };
    function read(v: Input): string { if (v.kind === "b") return v.text; return ""; }
  `)('check', 0, '--json')
})
for (const body of [
  'switch (v.kind) { case "a": return v.text; default: return ""; }',
  'switch (v.kind) { case "a": case "b": return v.text; default: return ""; }',
  'if (v.kind === "a") return v.text; return "";',
  'if (v.kind === "a") return v.size.toString(false); return "";'
]) test('check preserves tag boundaries ' + body, t => {
  project(t, taggedInput + 'function read(v: Input): string {' + body + '}')('check', 2, '--json')
})

test('indexed records allow compatible tagged assertions and string key unions', t => {
  project(t, 'function read(v: {[k: string]: unknown; tag: "x"; key: string}, d: Record<string, string>) { const r = v as {tag: "x"; key: "a"} | {tag: "x"; key: "b"}; return d[r.key] ?? "fallback"; }')('check', 0, '--json')
})
for (const target of ['{tag: "x"; key: number}', '{tag: "y"; key: string}']) {
  test('indexed assertions reject ' + target, t => {
    project(t, 'function read(v: {[k: string]: unknown; tag: "x"; key: string}) { return v as ' + target + '; }')('check', 2, '--json')
  })
}

test('guarded array fields retain unknown elements in parenthesized callbacks', t => {
  const src = 'function show(x: {items: unknown}): string { if (x.items && Array.isArray(x.items) && x.items.length > 0) { return x.items.map((v) => `[${v}]`).join(","); } return ""; }'
  project(t, src)('check', 0)
  for (const bad of [src.replace('v}', 'v.missing}'), src.replace('&& x.items.length', '|| x.items.length'), src.replace('isArray(x.items)', 'isArray(missing)'), src.replace('(v)', '(v, w)')])
    project(t, bad)('check', 2)
})
test('array includes and nullable record reads validate their inputs', t => {
  const src = 'function test(x: {key: string} | null, xs: string[]): boolean { if (x) return xs.includes(x.key ?? ""); return false; }'
  project(t, src)('check', 0)
  for (const bad of [src.replace('if (x)', ''), src.replace('x.key ?? ""', '42'), src.replace('?? ""', '?? missing')])
    project(t, bad)('check', 2)
})
test('literal indices select fixed tuple elements', t => {
  const src = 'type Item = [number, string]["1"]; const x: Item = "ok";'
  project(t, src)('check', 0)
  for (const index of ['2', '01', '-1']) project(t, src.replace('"1"', '"' + index + '"'))('check', 2)
})
test('DOM constructor checks respect shadowing and library selection', t => {
  const src = 'function test(x: unknown): x is File { if (typeof File === "undefined") return false; return x instanceof File; }'
  project(t, src)('check', 0)
  project(t, src.replaceAll('File', 'Blob'))('check', 0)
  project(t, 'const File = 1; ' + src)('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['es2022'],types:[]}})('check', 2)
})
test('string const assertions preserve identity in type queries', t => {
  const src = 'const key = "read" as const; const v: typeof key = "read";'
  project(t, src)('check', 0)
  project(t, src.replace('= "read";', '= "other";'))('check', 2)
})
test('qualified typeof reads declared record members', t => {
  const src = 'declare const row: {name: string}; const value: typeof row.name = "ok";'
  project(t, src)('check', 0)
  project(t, src.replace('row.name', 'row.missing'))('check', 2)
  project(t, src.replace('"ok"', '42'))('check', 1)
})

test('ambient overloads verify array rest arguments and reject overlapping arities', t => {
  const lib = 'export function f(): string; export function f(head: number, ...rest: string[]): number;'
  const src = 'import {f} from "./lib"; const s: string = f(); const n: number = f(1, "x", "y");'
  const config = {compilerOptions:{strict:true,skipLibCheck:true,types:[]}}
  const check = (code, decl, status) => project(t, code, {'src/lib.d.ts':decl}, config)('check', status)
  check(src, lib, 0)
  check(src.replace('"y"', '2'), lib, 2)
  check(src, lib.replace('head: number, ', ''), 2)
  check(src, lib.replace('string[]', 'Missing[]'), 2)
})
test('static methods of private generic classes are checked outside the instance scope', t => {
  const src = 'class Cell<T> { private v:T; constructor(x:T){this.v=x;} static id<U>(v:U):U{return v;} read():T{return this.v;} } const n:number=new Cell<number>(1).read();'
  project(t, src)('check', 0)
  for (const bad of [src.replace('return v;', 'return missing;'), src.replace('id<U>(v:U):U', 'id<U>(v:T):T'), src.replace('.read()', '.id(1)')])
    project(t, bad)('check', 2)
})
test('method overload callbacks may return a parameter bounded by the implementation result', t => {
  const src = 'class C { run<R extends string>(f: () => R): string; run(f: () => string): string { return f(); } }'
  project(t, src)('check', 0)
  project(t, src.replace('extends string', 'extends number'))('check', 2)
})
test('optional boolean tags only compare against possible values', t => {
  const src = 'function f(x: {flag?: true} | {flag: false}) { return x.flag === false; }'
  project(t, src)('check', 0)
  project(t, src.replace('flag: false', 'flag: true'))('check', 2)
})

test('grouped cases return through the shared body', t => {
  const src = 'function f(k:string): number { switch(k) {case "a": case "b": return 1; default: return 2;} }'
  project(t, src)('check', 0)
  project(t, src.replace('return 1;', 'return missing;'))('check', 2)
})
test('trailing unknown index signatures preserve named fields across newlines', t => {
  const src = 'interface Row { id: number\n tags?: string[]\n [key: string]: unknown } function read(row: Row): number { return row.id; }'
  project(t, src)('check', 0)
  assert.equal(project(t, src.replace('row.id', 'row.absent'))('check', 1, '--json').reports[0].code, 2322)
  project(t, src.replace(': unknown', ': string'))('check', 2)
})
test('finite mapped keys require all entries and bound indexed reads', t => {
  const src = 'const d: {[K in "a" | "b"]: string} = {a:"x",b:"y"}; function read(k:"a"|"b"):string{return d[k];}'
  project(t, src)('check', 0)
  project(t, src.replace(',b:"y"', ''))('check', 2)
  project(t, src.replace('k:"a"|"b"', 'k:"a"|"z"'))('check', 2)
})
test('ArrayBuffer-backed byte arrays keep their backing store identity', t => {
  const src = 'type Bytes = Uint8Array<ArrayBuffer>; function size(b: Bytes): number { return b.length; }'
  project(t, src)('check', 0)
  project(t, src.replace('ArrayBuffer', 'number'))('check', 2)
  project(t, src + 'declare const plain: Uint8Array; size(plain);')('check', 2)
})
test('tuple prefix lookup through an array rest bound checks the key', t => {
  const src = 'type First<T extends readonly [string, ...number[]]> = T[0];'
  project(t, src)('check', 0)
  project(t, src.replace('T[0]', 'T["other"]'))('check', 2)
})

test('template key evidence stays in the matching conditional arm', t => {
  const src = 'type Read<D, K extends keyof D, A extends string, B extends string, C extends string> = `${A}.${B}` extends K ? C extends keyof D[`${A}.${B}`] ? D[`${A}.${B}`][C] : never : never;'
  project(t, src)('check', 0)
  for (const bad of [src.replace('D[`${A}.', 'D[`${B}.'), src.replace(': never;', ': D[`${A}.${B}`];'), src.replace('[C]', '[A]')])
    project(t, bad)('check', 2)
})
test('literal call arguments must belong to their finite domain', t => {
  const src = 'function choose(k: "a" | "b"): string { return k; } choose("a");'
  project(t, src)('check', 0)
  project(t, src.replace('choose("a")', 'choose("c")'))('check', 2)
})

test('ambient generic overloads select by verified disjoint arity', t => {
  const lib = 'export function pick(): number; export function pick<T extends string>(value:T): T;'
  const src = 'import {pick} from "./lib"; const n: number = pick(); const s: string = pick("ok");'
  const config = {compilerOptions:{strict:true,skipLibCheck:true,types:[]}}
  const files = {'src/lib.d.ts':lib}
  project(t, src, files, config)('check', 0)
  project(t, src.replace('"ok"', 'false'), files, config)('check', 2)
  project(t, src, {'src/lib.d.ts':lib.replace('extends string', 'extends Missing')}, config)('check', 2)
})
test('closed implementation returns can be narrower than method overloads', t => {
  const src = 'class C { run<T>(value:T): string | number; run(value:unknown): string { return "ok"; } }'
  project(t, src)('check', 0)
  project(t, src.replace('string | number', 'number | boolean'))('check', 2)
  project(t, src.replace('return "ok"', 'return missing'))('check', 2)
})
test('key constraints transfer through a conditional parameter only in the true arm', t => {
  const src = 'type Read<D,K extends keyof D,T extends string> = T extends K ? D[T] : never;'
  project(t, src)('check', 0)
  project(t, src.replace(': never', ': D[T]'))('check', 2)
})

test('object keys use verified object bounds and reject unknown arguments', t => {
  const src = 'function keys<T extends object>(v:T):string[]{ return Object.keys(v); }'
  project(t, src)('check', 0)
  for (const bad of [src.replace('extends object', 'extends unknown'), src.replace('keys(v)', 'keys(v,1)'), 'const Object=1; ' + src])
    project(t, bad)('check', 2)
})
test('Number parsers validate strings and optional radix', t => {
  const src = 'const n:number = Number.parseInt("1",10) + Number.parseFloat("1");'
  project(t, src)('check', 0)
  for (const bad of [src.replace('10', 'false'), src.replace('parseFloat("1")', 'parseFloat(1)'), 'const Number=1; ' + src])
    project(t, bad)('check', 2)
})
test('indexed search method signatures preserve element and map key types', t => {
  const src = 'declare const a: string["includes"]; declare const b: Array<number>["includes"]; declare const c: Map<string,number>["has"]; a("x",1); b(2); c("key");'
  project(t, src)('check', 0)
  for (const bad of [src.replace('a("x",1)', 'a(1)'), src.replace('b(2)', 'b("x")'), src.replace('c("key")', 'c(1)')])
    project(t, bad)('check', 2)
})

test('forward constraints check the later slot before applying the earlier bound', t => {
  const src = 'interface Attr<R extends EventTarget>{ref:R} declare function view<P extends Attr<T>,T extends HTMLElement>(p:P):T;'
  project(t, src)('check', 0)
  project(t, src.replace('HTMLElement', 'string'))('check', 2)
  project(t, src.replace('HTMLElement', 'T'))('check', 2)
})
test('generic PromiseLike forwarding preserves the payload slot', t => {
  const src = 'function pass<T>(p:PromiseLike<T>):PromiseLike<T>{return p;}'
  project(t, src)('check', 0)
  project(t, src.replace('):PromiseLike<T>', '):PromiseLike<number>'))('check', 2)
  project(t, 'async function read<T>(p:PromiseLike<T>):Promise<T>{return await p;}')('check', 2)
})
test('weak collection has signatures require the declared key', t => {
  const src = 'declare const has:WeakMap<object,string>["has"]; declare const key:object; const b:boolean=has(key);'
  project(t, src)('check', 0)
  project(t, src.replace('has(key)', 'has(1)'))('check', 2)
  project(t, src.replace('"has"', '"missing"'))('check', 2)
})
test('imported async generic functions specialize explicit Promise results', t => {
  const src = 'import {load} from "./lib"; const p:Promise<number> = load<number>(1);'
  const lib = 'export async function load<T>(value:T):Promise<T>{return value;}'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('(1)', '("bad")'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('Promise<T>', 'T')})('check', 2)
})
test('contextual record updates replace spread fields exactly once', t => {
  const files = {'src/lib.ts':'export function wrap<T>(value:T):Readonly<T>{throw 0;}'}
  const src = 'import {wrap} from "./lib"; interface Item{kind:"item"; value:number} function copy(x:Item):Readonly<Item>{return wrap({...x,value:1});}'
  project(t, src, files)('check', 0)
  for (const bad of ['value:"bad"', 'value:1,value:2', 'value:missing'])
    project(t, src.replace('value:1', bad), files)('check', 2)
})
test('derived Error constructors validate the optional message and default', t => {
  const lib = 'export class Failure extends Error {name="Failure"; constructor(message?:string){super(message ?? "failed");}}'
  const src = 'import {Failure} from "./lib"; const s:string=new Failure().message; new Failure("x");'
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('"x"', '1'), {'src/lib.ts':lib})('check', 2)
  for (const bad of ['missing', '1', '"x");missing('])
    project(t, src, {'src/lib.ts':lib.replace('"failed"', bad)})('check', 2)
})
test('symbol registry calls retain forward declaration identity', t => {
  const src = 'function key(){return marker;} const marker:unique symbol=Symbol("key"); const other:unique symbol=Symbol("key"); const k:typeof marker=key();'
  project(t, src)('check', 0)
  project(t, src.replace('typeof marker','typeof other'))('check', 2)
  project(t, src.replace('Symbol("key")','Symbol(missing)'))('check', 2)
})
test('qualified typeof preserves inferred constant record fields', t => {
  const src = 'const row={name:"ok"}; const value:typeof row.name="yes";'
  project(t, src)('check', 0)
  project(t, src.replace('"yes"', '1'))('check', 1)
  project(t, src.replace('row.name', 'row.missing'))('check', 2)
})
test('inherited string dictionaries check named fields and retain index values', t => {
  const src = 'interface Dict{[key:string]:string|number} interface Row extends Dict{name:string} type Item=Row["other"]; const v:Item=1;'
  project(t, src)('check', 0)
  project(t, src.replace('name:string', 'name:boolean'))('check', 2)
  project(t, src.replace('v:Item=1', 'v:Item=false'))('check', 2)
})
test('callback overload bounds compare private storage only within one declaration', t => {
  const src = 'class Box<T>{private v:T;constructor(v:T){this.v=v;}} class Other<T>{private v:T;constructor(v:T){this.v=v;}} class Api {read<T>(f:(x:number)=>Box<T>):number; read(f:(x:number)=>Box<unknown>):number{return 1;}}'
  project(t, src)('check', 0)
  for (const bad of ['Other<unknown>', 'Box<string>'])
    project(t, src.replace('Box<unknown>', bad))('check', 2)
  project(t, src.replace('read(f:(x:number)', 'read(f:(x:string)'))('check', 2)
})
test('finite key bounds project all selected record properties', t => {
  const src = 'interface Text<T extends string>{text:T} interface Row{a:string;b:string} type View<K extends keyof Row> = Text<Row[K]>;'
  project(t, src)('check', 0)
  project(t, src.replace('b:string', 'b:number'))('check', 2)
  project(t, src.replace('keyof Row', '"a"|"missing"'))('check', 2)
})
test('static generic overloads align public slots and verify the implementation', t => {
  const src = 'class Cell<T>{private v:T;constructor(v:T){this.v=v;} static id<A>(x:A):A\nstatic id<B>(x:B):B{return x;}}'
  project(t, src)('check', 0)
  project(t, src.replace('(x:B)', '(x:number)'))('check', 2)
  project(t, src.replace('return x', 'return missing'))('check', 2)
})
test('contextual record returns validate defined arms of optional fields', t => {
  const src = 'interface Row{kind:"row";n?:number} function make(n?:number):Readonly<Row>{return {kind:"row",n};}'
  project(t, src)('check', 0)
  for (const bad of [src.replace('make(n?:number)', 'make(n?:string)'), src.replace('n?:number', 'n:number'), src.replace('",n}', '",n,extra:1}')])
    project(t, bad)('check', 2)
})
test('optional uniform mappings select the concrete utility key set', t => {
  const src = 'interface Style{color:string;reset():void} type Options={[K in keyof Omit<Style,"reset">]?:string|number}; const o:Options={color:1};'
  project(t, src)('check', 0)
  for (const bad of [src.replace('color:1', 'reset:1'), src.replace('color:1', 'color:false'), src.replace('Omit<Style', 'Omit<Missing'), src.replace('string|number', 'Missing')])
    project(t, bad)('check', 2)
})
test('readonly collection queries preserve keys without enabling writes', t => {
  const src = 'declare const m:ReadonlyMap<string,number>; declare const s:ReadonlySet<number>; const size:number=m.size+s.size; declare const has:ReadonlyMap<string,number>["has"]; has("x");'
  project(t, src)('check', 0)
  for (const bad of ['m.set("x",1);', 's.add(1);', 'has(1);', 'const other:ReadonlySet<string> =s;', 'type Bad=ReadonlyMap<number>;'])
    project(t, src+bad)('check', 2)
})
test('nested row projections require a key of the exact row', t => {
  const src = 'type Cell<D,T extends keyof D,C> = D[T][C & keyof D[T]];'
  project(t, src)('check', 0)
  project(t, src.replace('keyof D[T]', 'keyof D'))('check', 2)
})
test('DOM key usages retain their finite literal domain', t => {
  project(t, 'type Usage = KeyUsage; const usage:Usage="sign";')('check', 0)
  project(t, 'type Usage = KeyUsage;', {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
  project(t, 'type Usage = KeyUsage; const usage:Usage="bogus";')('check', 2)
})
test('optional CSS keys must agree with the inherited index signature', t => {
  const src = "type Styles = {[K in keyof Omit<CSSStyleDeclaration,'item'|'setProperty'>]?:string|undefined}; interface All {[k:string]:string|undefined} interface Props extends All, Styles {cssText?:string}"
  project(t, src)('check', 0)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
  project(t, 'type CSSStyleDeclaration=number;'+src)('check', 2)
  project(t, src.replace('?:string', '?:number'))('check', 2)
  project(t, src.replace('?:string', '?:Missing'))('check', 2)
})
test('qualified type queries resolve later constant records', t => {
  const src = "type Kind=typeof codes.ok; const codes={ok:'yes'} as const;"
  project(t, src)('check', 0)
  project(t, src.replace('codes.ok', 'codes.missing'))('check', 2)
})
test('forward arrow signatures keep their parameter and body checks', t => {
  const src = 'function run():number{return later(1);} const later=(x:number):number=>x;'
  project(t, src)('check', 0)
  project(t, src.replace('later(1)', 'later(true)'))('check', 2)
  project(t, src.replace('=>x', '=>false'))('check', 2)
})
test('exported concrete classes check their implemented interface', t => {
  const files = {'src/lib.ts':'interface Shape {read():number} export class Box implements Shape {read():number{return 1;}}'}
  const src = "import {Box} from './lib'; const x:number=new Box().read();"
  project(t, src, files)('check', 0)
  project(t, src, {'src/lib.ts':files['src/lib.ts'].replace('read():number', 'read():string')})('check', 2)
})
test('imported private callback results require matching producers', t => {
  const lib = 'export class Box<T>{private v:T;constructor(v:T){this.v=v;} get():T{return this.v;}}'
  const src = "import {Box} from './lib'; class Api {read<T>(f:(x:number)=>Box<T>):number; read(f:(x:number)=>Box<unknown>):number{return 1;}}"
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('{Box}', '{Box,Other}').replace('Box<unknown>', 'Other<unknown>'), {'src/lib.ts':lib+lib.replace('Box','Other')})('check', 2)
  project(t, src.replace('Box<unknown>', 'Box<string>'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('get():T', 'get(f: (x:T)=>T):T')})('check', 2)
})
test('iterator method checks each yield and the completion type', t => {
  const src = 'class Items { *[Symbol.iterator]():Generator<number,string>{yield 1;return "done";} }'
  project(t, src)('check', 0)
  project(t, src.replace('yield 1', 'yield false'))('check', 2)
  project(t, src.replace('"done"', '1'))('check', 2)
  project(t, src.replace('return ', 'return\n'))('check', 2)
  project(t, src.replace('yield ', 'yield\n'))('check', 2)
  project(t, 'const Symbol=1;'+src)('check', 2)
})
test('namespace interface keys include inherited names in declarations', t => {
  const files = {'src/api.d.ts':'export declare namespace Tags { export interface Base {a:number;} export interface All extends Base {b:string;} }'}
  const src = "import type {Tags} from './api'; type Tag=keyof Tags.All; const k:Tag='a';"
  project(t, src, files)('check', 0)
  project(t, src.replace('Tags.All', 'Tags.Missing'), files)('check', 2)
  project(t, src.replace("'a'", "'c'"), files)('check', 2)
})
test('open template substitutions require string operands', t => {
  const src = 'type Label<T extends string> = `${T} as ${string}`;'
  project(t, src)('check', 0)
  project(t, src.replace('extends string', 'extends object'))('check', 2)
})
test('contextual async methods check the awaited result', t => {
  const src = "interface API {run:(x:number)=>Promise<number>} function make():API{return {async 'run'(x){return x;}};}"
  project(t, src)('check', 0)
  project(t, src.replace('return x', 'return missing'))('check', 2)
  project(t, src.replace('Promise<number>', 'number'))('check', 2)
})
test('record alias parameters shadow module aliases', t => {
  const src = 'type Item<T> = T; type Row<Item,Other=Item> = {v:Item;w:Other}; const row:Row<number> = {v:1,w:2};'
  project(t, src)('check', 0)
  project(t, src.replace('w:2', 'w:false'))('check', 2)
})
test('nested constant conditionals keep each false arm', t => {
  const src = 'type Test<X,Y> = null extends X ? null extends Y ? number : string : boolean; const v:Test<null,string> = "ok";'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '1'))('check', 1)
  project(t, src.replace('number', 'Missing'))('check', 2)
})
test('constrained tuple overrides preserve the required and rest slots', t => {
  const src = 'interface Base {items?:[string,...string[]]|undefined} interface Child<T extends string> extends Base {items?:[T,...T[]]}'
  project(t, src)('check', 0)
  project(t, src.replace('extends string','extends number'))('check', 2)
  project(t, src.replace('...T[]','...number[]'))('check', 2)
})
test('await distributes over known promises and primitive alternatives', t => {
  const src = 'async function read(v:number|Promise<number>):Promise<number>{return await v;}'
  project(t, src)('check', 0)
  project(t, src.replace('v:number','v:string'))('check', 2)
})
test('readonly intersections retain open arguments until instantiation', t => {
  const src = 'type View<T> = Readonly<{name:string}&T>; const row:View<{v:number}> = {name:"ok",v:1};'
  project(t, src)('check', 0)
  project(t, src.replace('v:1','v:false'))('check', 2)
  project(t, src.replace('&T','&Missing'))('check', 2)
})
test('mapped column names can appear in open templates', t => {
  const src = 'type Keys<D,T extends keyof D> = {[K in T]:keyof D[K]}[T]&string; type Label<D,T extends keyof D> = `${Keys<D,T>} as ${string}`;'
  project(t, src)('check', 0)
  project(t, src.replace('Keys<D,T>','Keys<D,boolean>'))('check', 2)
})
test('multiline conditional members retain both arms and the following field', t => {
  const src = 'interface API<T> {run():null extends T\n ? string\n : number\n next:boolean}'
  project(t, src)('check', 0)
  project(t, src.replace('string', 'Missing'))('check', 2)
  project(t, src.replace('boolean', 'Missing'))('check', 2)
})
test('array inference after excluding a nullable alternative', t => {
  const src = 'type Item<T> = Exclude<T,null> extends ReadonlyArray<infer I> ? I : never; const n:Item<number[]|null> = 1;'
  project(t, src)('check', 0)
  project(t, src.replace('= 1;', '= "bad";'))('check', 1)
  project(t, src.replace('? I', '? Missing'))('check', 2)
})
test('global Boolean checks all arguments and respects shadowing', t => {
  project(t, 'const v:boolean=Boolean(1);')('check', 0)
  for (const src of ['Boolean(1,2);','Boolean(missing);','const Boolean=1; Boolean(true);'])
    project(t, src)('check', 2)
})
test('static string conversions require numeric arguments', t => {
  for (const method of ['fromCharCode', 'fromCodePoint']) {
    const src = 'const text:string=String.'+method+'(65,66);'
    project(t, src)('check', 0)
    project(t, src.replace('66','false'))('check', 2)
    project(t, 'const String=1;'+src)('check', 2)
  }
})
test('discarded JSON parsing validates the input without exposing a result', t => {
  project(t, 'function parse(s:string):void{JSON.parse(s);}')('check', 0)
  project(t, 'JSON.parse(1);')('check', 2)
  project(t, 'const JSON=0; JSON.parse("x");')('check', 2)
  project(t, 'const n:number=JSON.parse("1");')('check', 2)
})
test('URL parsing validates the URL and optional base', t => {
  const src = 'function parse(s:string):boolean{if(URL.canParse){return URL.canParse(s);} new URL(s,"https://example.com");return true;}'
  project(t, src)('check', 0)
  project(t, src.replace('canParse(s)', 'canParse(1)'))('check', 2)
  project(t, src.replace('"https://example.com"', 'true'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
})
test('ambient variable declarations require a checked type and no initializer', t => {
  const src = 'declare var runtime:{env:Record<string,string|undefined>};'
  project(t, src)('check', 0)
  project(t, src.replace('Record', 'Missing'))('check', 2)
  project(t, 'declare var runtime:number=1;')('check', 2)
})
test('assertion declarations validate the subject, predicate and body', t => {
  const src = 'function ensure(x:unknown):asserts x is string {if(typeof x!=="string"){throw new Error("bad");}}'
  project(t, src)('check', 0)
  project(t, src.replace('asserts x is string','asserts x'))('check', 0)
  project(t, src.replace('ensure(', 'ensure<T>(')+' ensure<number>(1);')('check', 2)
  project(t, src.replace('asserts x', 'asserts other'))('check', 2)
  project(t, src.replace('x:unknown', 'x:number'))('check', 2)
  project(t, src.replace('new Error("bad")','missing'))('check', 2)
})
test('tuple overrides check projected elements individually', t => {
  const src = 'interface Base {items?:[string,...string[]]|undefined} interface Child<T extends {v:string}> extends Base {items?:[T["v"],...T["v"][]]}'
  project(t, src)('check', 0)
  project(t, src.replace('v:string','v:number'))('check', 2)
  project(t, src.replace('...T["v"][]','...number[]'))('check', 2)
})
test('ambient generic rest overloads require a unique compatible signature', t => {
  const lib = 'export function choose<T>(tag:number,value:T,...args:string[]):T; export function choose<T>(tag:string,value:T,...args:number[]):T;'
  const src = "import {choose} from './lib'; const n:number=choose(1,2,'a','b');"
  const check = (code, decl, status) => project(t, code, {'src/lib.d.ts':decl}, {compilerOptions:{strict:true,skipLibCheck:true,types:[]}})('check', status)
  check(src, lib, 0)
  check(src.replace("'b'", '3'), lib, 2)
  check(src.replace("'b'", 'missing'), lib, 2)
  check(src.replace(",'a','b'", ''), lib.replace('tag:string','tag:number'), 2)
  check(src, lib.replace('args:number[]', 'args:Missing[]'), 2)
})
test('typeof distinguishes Error from a string message', t => {
  const src = 'function fail(message:string|Error):never{if(typeof message==="string"){throw new Error(message);} throw message;}'
  project(t, src)('check', 0)
  project(t, src.replace('===','!=='))('check', 2)
  project(t, src.replace('throw message','throw new Error(message)'))('check', 2)
})
test('SVG elements share Element ancestry without inheriting from HTMLElement', t => {
  const src = 'interface Target<T extends Element>{node:T} type Item=Target<SVGElement>;'
  project(t, src)('check', 0)
  project(t, src.replace('extends Element','extends HTMLElement'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
})
test('ambient self projections resolve independent fields on the default instance', t => {
  const src = "import type {Row} from './lib'; const row:Row<number> = {copy:'x',value:'x'};"
  const lib = "export interface Row<T=string> {copy:Row['value'];value:string;}"
  const check = (code, decl, status) => project(t, code, {'src/lib.d.ts':decl}, {compilerOptions:{strict:true,skipLibCheck:true,types:[]}})('check', status)
  check(src, lib, 0)
  check(src.replace("copy:'x'", 'copy:false'), lib, 2)
  check(src, lib.replace("'value'", "'copy'"), 2)
  check(src, lib.replace("'value'", "'missing'"), 2)
})

test('large record projections check fields beyond the original arena limit', t => {
  const fields = Array.from({length: 8300}, (_, i) => `k${i}: number | string;`).join('')
  const src = `interface Wide {${fields} tail: boolean;} const x: Wide['tail'] = true;`
  project(t, src)('check', 0)
  project(t, src.replace('= true', '= 1'))('check', 1)
})
test('readonly intersections preserve both optional member constraints', t => {
  const src = 'type Both = Readonly<{x?: number|string} & {x?: number|boolean}>; const a:Both={x:1};'
  project(t, src)('check', 0)
  project(t, src.replace('x:1', 'x:true'))('check', 2)
})
test('array literal type indexes preserve element types', t => {
  const src = "type List = readonly string[]; const x:List['12']='ok';"
  project(t, src)('check', 0)
  project(t, src.replace("'ok'", '42'))('check', 1)
  project(t, src.replace("'12'", "'012'"))('check', 2)
})
test('forward property queries check every constant member', t => {
  const src = "type Key=typeof codes.ok; const codes={bad:0,ok:'yes'} as const;"
  project(t, src)('check', 0)
  project(t, src.replace('codes.ok', 'codes.no'))('check', 2)
  project(t, src.replace('bad:0', 'bad:missing'))('check', 2)
})
test('generic hash fields remain private and validate the constructor assignment', t => {
  const src = 'class Cell<T>{readonly #value:T;constructor(x:T){this.#value=x;} read():T{return this.#value;}} const n:number=new Cell<number>(1).read();'
  project(t, src)('check', 0)
  project(t, src.replace('.read()', '.#value'))('check', 2)
  project(t, src.replace('#value=x', '#value=false'))('check', 2)
})
test('async class methods check their promised payload', t => {
  const src = 'class C {async read(x:number):Promise<number>{return x;}} const p:Promise<number> = new C().read(1);'
  project(t, src)('check', 0)
  project(t, src.replace('Promise<number>{', 'number{'))('check', 2)
  project(t, src.replace('return x', 'return false'))('check', 1)
})
test('array sort comparators consume both elements and return numbers', t => {
  const src = 'function order(xs:readonly number[]):number[]{return xs.slice().sort((a,b)=>a-b);}'
  project(t, src)('check', 0)
  project(t, src.replace('a-b', 'false'))('check', 2)
  project(t, src.replace('(a,b)=>a-b', '(a:string,b:string)=>1'))('check', 2)
  project(t, src.replace('a-b', 'a-missing'))('check', 2)
  project(t, src.replace('.slice()', ''))('check', 2)
})
test('interface generic methods compare independent names under the same bound', t => {
  const src = 'interface Id<T>{run<U>(x:U):U} class Impl<T> implements Id<T>{run<V>(x:V):V{return x;}}'
  project(t, src)('check', 0)
  project(t, src.replace('x:V):V{return x', 'x:V):number{return 1'))('check', 2)
  project(t, src.replace('run<V>', 'run<V extends number>'))('check', 2)
  project(t, src.replace('run<U>', 'missing:number;run<U>'))('check', 2)
})
test('ambient function namespace aliases require a resolved namespace', t => {
  const api = "import {Types} from './types'; export function f(x:number):string; export function f():number; export namespace f {export import Data = Types;}"
  const files = {'src/api.d.ts':api, 'src/types.d.ts':'export namespace Types { export interface Item {x:number} }'}
  const src = "import {f} from './api'; const x:string=f(1);"
  const config = {compilerOptions:{strict:true,skipLibCheck:true,types:[]}}
  project(t, src, files, config)('check', 0)
  project(t, src, {...files, 'src/api.d.ts':api.replace('= Types', '= Missing')}, config)('check', 2)
  project(t, src.replace('f(1)', 'f(true)'), files, config)('check', 2)
})
test('recursive private producers preserve storage and receiver identity', t => {
  const lib = 'export class Box<T>{private v:T;constructor(v:T){this.v=v;} get():T{return this.v;} again():this{return this;}}'
  const src = "import {Box} from './lib'; class Api {read<T>(f:(x:number)=>Box<T>):number; read(f:(x:number)=>Box<unknown>):number{return 1;}}"
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('Box<unknown>', 'Box<number>'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('again()', 'again(x:T)')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('return this;', 'return false;')})('check', 2)
})
test('array search callbacks receive the index and readonly source', t => {
  const src = 'function pos(xs:readonly number[]):number{return xs.findIndex((x,i,arr)=>x+i>arr.length);}'
  project(t, src)('check', 0)
  project(t, src.replace('x+i', 'x+missing'))('check', 2)
  project(t, src.replace('arr.length', 'arr.push(1)'))('check', 2)
})
test('unseeded reductions keep the element type across calls', t => {
  const src = 'function sum(xs:readonly number[]):number{return xs.reduce((a,b)=>a+b);}'
  project(t, src)('check', 0)
  project(t, src.replace('a+b', 'true'))('check', 2)
  project(t, src.replace('a+b', 'a+missing'))('check', 2)
})
test('forward indexed constraints read later record bounds', t => {
  const src = "interface Pair<K extends T['kind'], T extends {kind:string}> { key:K; value:T } type P=Pair<'ok',{kind:'ok'}>;"
  project(t, src)('check', 0)
  project(t, src.replace("T['kind']", "T['missing']"))('check', 2)
  project(t, src.replace("Pair<'ok'", "Pair<'no'"))('check', 2)
})
test('concrete hash field receivers validate private reads and storage', t => {
  const src = 'class Cell { readonly #value:number; constructor(x:number){this.#value=x;} read():number{return this.#value;} } const n:number=new Cell(1).read();'
  project(t, src)('check', 0)
  project(t, src.replace('.read()', '.#value'))('check', 2)
  project(t, src.replace('x:number', 'x:string'))('check', 2)
  project(t, src.replace('this.#value;', 'this.#other;'))('check', 2)
})
test('quoted fields after line breaks keep their optional types', t => {
  const src = "interface HeadersLike { x?:string\n 'x#id'?:number } const h:HeadersLike={'x#id':1};"
  project(t, src)('check', 0)
  project(t, src.replace("'x#id'?:number", "'x#id'?:Missing"))('check', 2)
  project(t, src.replace("'x#id':1", "'x#id':false"))('check', 2)
})
test('newline call signatures require one applicable overload', t => {
  const src = 'interface Read { (x:number):string\n(x:string):number\n():boolean } declare const read:Read; const s:string=read(1); const n:number=read("ok"); const b:boolean=read();'
  project(t, src)('check', 0)
  project(t, src.replace('read(1)', 'read(false)'))('check', 2)
  project(t, src.replace('read(1)', 'read(missing)'))('check', 2)
  project(t, src.replace('x:string', 'x:number'))('check', 2)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src.replace('():boolean', '():Missing'))('check', 2)
})
test('event type queries preserve inherited and replaced members', t => {
  const src = "interface Changed extends Event {readonly active:boolean} type Ev<E extends Event> = Omit<E,'currentTarget'> & {readonly currentTarget:HTMLDivElement}; declare const e:Ev<Changed>; const flag:typeof e.active=true; const el:typeof e.currentTarget=e.currentTarget;"
  project(t, src)('check', 0)
  project(t, src.replace('e.active', 'e.missing'))('check', 2)
  project(t, src.replace('=true', '=42'))('check', 1)
})

test('computed symbol fields preserve declaration identity through imports', t => {
  const files = {'src/keys.ts': 'export const key:unique symbol=Symbol.for("id"); export const other:unique symbol=Symbol.for("id");'}
  const src = 'import {key,other} from "./keys"; type Row = {[key]: number}; type Value = Row[typeof key]; const x:Value=1;'
  project(t, src, files)('check', 0)
  project(t, src.replace('typeof key', 'typeof other'), files)('check', 2)
  project(t, src.replace(':Value=1', ':Value="bad"'), files)('check', 1)
  project(t, 'const key="id"; type Row = {[key]: Missing};')('check', 2)
})

test('finite mapped values bind each key separately', t => {
  const src = 'type Keys="a"|"b"; type Row = {[K in Keys]: K}; const a:Row["a"]="a"; const b:Row["b"]="b";'
  project(t, src)('check', 0)
  project(t, src.replace('["a"]="a"', '["a"]="b"'))('check', 2)
  project(t, src.replace('["b"]', '["c"]'))('check', 2)
  project(t, src.replace(': K}', ': Missing}'))('check', 2)
})

test('function length is numeric in indexed types and reads', t => {
  const src = 'type Fn=(n:string)=>boolean; function size(f:Fn):Fn["length"] {return f.length;}'
  project(t, src)('check', 0)
  project(t, src.replace('Fn["length"]', 'string'))('check', 1)
  project(t, src.replace('"length"', '"missing"'))('check', 2)
})

test('DOM streams preserve direction and library availability', t => {
  const src = 'function stream(s:WritableStream):WritableStream{return s;}'
  project(t, src)('check', 0)
  project(t, src.replace('):WritableStream', '):ReadableStream'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022']}})('check', 2)
})

test('static field initializers are checked separately from instance fields', t => {
  const src = 'class Status { static code:string="ok"; code:number=1; } const s:string=Status.code;'
  project(t, src)('check', 0)
  project(t, src.replace('string="ok"', 'string=1'))('check', 2)
  project(t, src.replace('s:string', 's:number'))('check', 1)
  project(t, src.replace('code:number=1', 'static code:number=1'))('check', 2)
})

test('disposal methods require a checked body and the disposable library', t => {
  const config = {compilerOptions:{strict:true,lib:['ESNext']}}
  const src = 'function defer(f:()=>void):Disposable{return {[Symbol.dispose]:()=>{f();},};}'
  project(t, src, {}, config)('check', 0)
  project(t, src.replace('f();', 'missing();'), {}, config)('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022']}})('check', 2)
})

test('async disposal awaits both arms of a void or thenable callback', t => {
  const config = {compilerOptions:{strict:true,lib:['ESNext']}}
  const src = 'function defer(f:()=>void|PromiseLike<void>):AsyncDisposable{return {[Symbol.asyncDispose]:async ()=>{await f();},};}'
  project(t, src, {}, config)('check', 0)
  project(t, src.replace('await f()', 'await f(1)'), {}, config)('check', 2)
  project(t, src.replace('asyncDispose', 'dispose'), {}, config)('check', 2)
})

test('named ambient class imports include merged instance fields', t => {
  const lib = 'export interface Box<T>{label:T;} export abstract class Box<T>{get():T;}'
  const src = 'import {Box} from "./lib"; declare const b:Box<number>; const n:number=b.label; const m:number=b.get();'
  const files = {'src/lib.d.ts':lib}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src+'new Box<number>();', files)('check', 2)
  project(t, src, {'src/lib.d.ts':lib.replace('label:T','get:number')})('check', 2)
})

test('global namespace type queries require an exported declaration', t => {
  const lib = 'export as namespace kit; export interface Item<T>{value:T} export type Marker=number;'
  const src = 'import type {Marker} from "./lib"; declare const x:kit.Item<Marker>; const n:number=x.value;'
  const files = {'src/lib.d.ts':lib}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number','n:string'), files)('check', 1)
  project(t, src, {'src/lib.d.ts':lib.replace('export interface','interface')})('check', 2)
  project(t, src.replace('kit.Item','other.Item'), files)('check', 2)
})

test('readonly event extension writes report the property and still check the value', t => {
  const src = "interface Changed extends Event {readonly active:boolean} type Ev<E extends Event> = Omit<E,'currentTarget'> & {readonly currentTarget:HTMLDivElement}; declare const e:Ev<Changed>; "
  project(t, src+'const flag:boolean=e.active;')('check', 0)
  assert.equal(project(t, src+'e.active=true;')('check', 1, '--json').reports[0].code, 2540)
  project(t, src+'e.active=missing();')('check', 2)
})

test('open record reads require the matching key parameter', t => {
  const src = 'function read<K extends string,V>(row:Record<K,V>,key:K):Record<K,V>[K]{return row[key];}'
  project(t, src)('check', 0)
  project(t, src.replace('[K]', '[string]'))('check', 2)
  project(t, src.replace('return row[key]', 'return key'))('check', 2)
})

test('homomorphic projections accept only keys of their own source', t => {
  const src = 'type Values<T,U> = Required<T>[keyof T]; type Item=Values<{a:number},{}>; const n:Item=1;'
  project(t, src)('check', 0)
  project(t, src.replace('keyof T', 'keyof U'))('check', 2)
  project(t, src.replace('Item=1', 'Item="bad"'))('check', 1)
})

test('private producers may pass their slot to a callback and return the receiver', t => {
  const lib = 'export class Box<T>{private v:T;constructor(v:T){this.v=v;} tap(f:(x:T)=>void):this{f(this.v);return this;}}'
  const src = "import {Box} from './lib'; class Api {read<T>(f:(x:number)=>Box<T>):number; read(f:(x:number)=>Box<unknown>):number{return 1;}}"
  project(t, src, {'src/lib.ts':lib})('check', 0)
  project(t, src.replace('Box<unknown>', 'Box<number>'), {'src/lib.ts':lib})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('=>void', '=>T')})('check', 2)
  project(t, src, {'src/lib.ts':lib.replace('this.v);', 'missing);')})('check', 2)
})

test('generic implementations must satisfy every interface overload', t => {
  const src = 'interface Id<T>{run<U>(x:U,y:number):U;run<V>(x:V,y:string):V} class Impl<T> implements Id<T>{run<W>(x:W,y:number|string):W{return x;}}'
  project(t, src)('check', 0)
  project(t, src.replace('number|string', 'number'))('check', 2)
  project(t, src.replace('string):V', 'string):number'))('check', 2)
  project(t, src.replace('run<U>', 'other:T;run<U>'))('check', 2)
})

test('array union mapping checks both inputs and the callback result', t => {
  const src = 'function sizes(xs:string[]|readonly string[]):number[]{return xs.map(x=>x.length);}'
  project(t, src)('check', 0)
  project(t, src.replace('readonly string', 'readonly number'))('check', 2)
  project(t, src.replace('number[]', 'string[]'))('check', 2)
  project(t, src.replace('x.length', 'missing(x)'))('check', 2)
})

test('symbol registry calls allow a single trailing comma', t => {
  const src = 'const id:unique symbol=Symbol.for("id",); type Data={readonly [id]?:number}; declare const d:Data; const v:number|undefined=d[id];'
  project(t, src)('check', 0)
  project(t, src.replace('"id",', '"id",missing()'))('check', 2)
  project(t, src.replace('number|undefined', 'number'))('check', 2)
  project(t, src.replace('d[id]', 'd["id"]'))('check', 2)
})

test('static fields do not erase constructor arguments', t => {
  const src = 'class Status {constructor(readonly name:string){} static code:number=1;} const v:Status=new Status("ok");'
  project(t, src)('check', 0)
  project(t, src.replace('new Status("ok")', 'new Status()'))('check', 2)
  project(t, src.replace('new Status("ok")', 'new Status(1)'))('check', 2)
})

test('weak collection predicates preserve a defaulted WeakKey bound', t => {
  const src = 'function test<K extends WeakKey=WeakKey,V=unknown>(x:unknown):x is WeakMap<K,V>{return x instanceof WeakMap;}'
  project(t, src)('check', 0)
  project(t, src.replace('WeakMap<K,V>', 'WeakSet<K>').replace('instanceof WeakMap', 'instanceof WeakSet'))('check', 0)
  project(t, src.replace('=WeakKey', '=string'))('check', 2)
  project(t, 'type WeakKey=number;'+src)('check', 2)
})

test('well-known iterator keys remain distinct from text properties', t => {
  const src = 'function test(v:unknown):boolean{return typeof (v as {[Symbol.iterator]?:unknown})[Symbol.iterator]==="function";}'
  project(t, src)('check', 0)
  project(t, src.replace(')[Symbol.iterator]', ')["iterator"]'))('check', 2)
  project(t, src.replace('(v as', '(missing as'))('check', 2)
  project(t, 'const Symbol=1;'+src)('check', 2)
})

test('bounded mapped domains retain key identity on specialization', t => {
  const src = 'type Tags<T extends PropertyKey> = {[K in T]: K}; type X=Tags<"red"|"blue">; const x:X["red"]="red";'
  project(t, src)('check', 0)
  project(t, src.replace('extends PropertyKey', 'extends unknown'))('check', 2)
  project(t, src.replace('="red";', '="blue";'))('check', 2)
  project(t, src.replace(']: K', ']: Missing'))('check', 2)
})

test('optional finite keys retain missing values and reject unknown keys', t => {
  const src = 'type Row={[K in "x"|"y"]?:number}; declare const r:Row; const n:number|undefined=r.x;'
  project(t, src)('check', 0)
  project(t, src.replace('number|undefined', 'number'))('check', 2)
  project(t, src.replace('r.x', 'r.z'))('check', 2)
})

test('ambient exported symbol fields use the declaring module identity', t => {
  const lib = 'export declare const id:unique symbol; export interface Entry {[id]:number}'
  const src = 'import {id,Entry} from "./lib"; declare const e:Entry; const n:number=e[id];'
  const files = {'src/lib.ts':lib}
  project(t, src, files)('check', 0)
  project(t, src.replace('n:number', 'n:string'), files)('check', 1)
  project(t, src, {'src/lib.ts':lib.replace('unique symbol', 'symbol')})('check', 2)
})

test('named record mappings retain optional keys under value transformations', t => {
  const src = 'interface Row {name:string; id?:number} type View={[K in keyof Row]:{value:Row[K]}}; declare const v:View; const s:string=v.name.value;'
  project(t, src)('check', 0)
  project(t, src.replace('s:string','s:number'))('check', 1)
  project(t, src.replace('v.name.value','v.id.value'))('check', 2)
  project(t, src.replace('Row[K]', 'Row["other"]'))('check', 2)
})

test('mapped brands refine payloads without losing the source contract', t => {
  const src = 'declare const id:unique symbol; type Mark<K extends string> = {[id]:{[P in K]:P}}; interface Box<T>{value:T;ok:boolean} function mark<T,K extends string>(x:Box<T>):Box<T & Mark<K>>{return x as Box<T & Mark<K>>;}'
  project(t, src)('check', 0)
  project(t, src.replace('x:Box<T>', 'x:Box<number>'))('check', 2)
  project(t, src.replace('x:Box<T>', 'x:{value:T;ok:boolean;extra:string}'))('check', 2)
  project(t, src.replace('return x as', 'return missing as'))('check', 2)
})

test('global DOM constructor queries verify the binding and forwarded argument', t => {
  const files = {'src/lib.ts':'export declare const Failure:typeof globalThis.DOMException;'}
  const src = 'import {Failure} from "./lib"; class Timeout extends Failure {constructor(message="timeout"){super(message);}}'
  project(t, src, files)('check', 0)
  project(t, src.replace('super(message)', 'super(1)'), files)('check', 2)
  project(t, src.replace('super(message);', 'super(message);missing();'), files)('check', 2)
  project(t, src, files, {compilerOptions:{strict:true,lib:['ES2022']}})('check', 2)
  project(t, src, {'src/lib.ts':'const globalThis=1; '+files['src/lib.ts']})('check', 2)
})

test('global constructor alternatives validate both branches', t => {
  const src = 'declare const host:typeof globalThis; const ctor:typeof host.DOMException=typeof host.DOMException!=="undefined"?host.DOMException:(Error as unknown as typeof host.DOMException);'
  project(t, src)('check', 0)
  project(t, src.replace('Error as', 'missing as'))('check', 2)
  project(t, src.replace('?host.DOMException', '?host.missing'))('check', 2)
  project(t, 'const Error=1;'+src)('check', 2)
})

test('Error subclasses expose checked required and zero argument constructors', t => {
  for (const [params, message, args] of [['message:string','message','"ok"'],['','"failed"','']]) {
    const src = `class Failure extends Error { constructor(${params}) { super(${message}); } } const s:string=new Failure(${args}).message;`
    project(t, src)('check', 0)
    project(t, src.replace('new Failure('+args+')','new Failure(1)'))('check', 2)
    project(t, src.replace('super('+message+')','super(42)'))('check', 2)
    project(t, src.replace('); }','); missing(); }'))('check', 2)
  }
})
test('Error options preserve the optional message, cause and library boundary', t => {
  const src = 'class Failure extends Error { constructor(message?:string, options?:ErrorOptions){super(message, options);} } new Failure(); new Failure("bad",{cause:42});'
  project(t, src)('check', 0)
  project(t, src.replace('cause:42','other:42'))('check', 2)
  project(t, src.replace('message, options','options, message'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2021',types:[]}})('check', 2)
})
test('Error interfaces check inherited fields and optional stack', t => {
  const src = 'interface Failure extends Error {code:number} declare const err:Failure; const s:string=err.message; const trace:string|undefined=err.stack;'
  project(t, src)('check', 0)
  project(t, src.replace('code:number','message:number'))('check', 2)
  project(t, src.replace('code:number','name?:string'))('check', 2)
})
test('recursive record bounds apply to every tuple override slot', t => {
  const src = 'interface Issue {id:number; children?:[Issue,...Issue[]]|undefined} interface Group<T extends Issue> extends Issue {children?:[T,...T[]]}'
  project(t, src)('check', 0)
  project(t, src.replace('extends Issue>', 'extends {id:string}>'))('check', 2)
  project(t, src.replace('...T[]','...string[]'))('check', 2)
})
test('dictionary numeric keys and disjoint intersection lookups preserve types', t => {
  const src = 'type D = {[key:string]:number}; type R = {x:string}&{y:number}; const n:D[number]=1; const v:R["y"]=2;'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '="x";'))('check', 1)
  project(t, src.replace('["y"]','["missing"]'))('check', 2)
  project(t, src.replace('x:string','y:string'))('check', 2)
})
test('forward property queries on declared constants preserve optionality', t => {
  const src = 'type Value=typeof settings.count; declare const settings:{count:number}; const n:Value=1;'
  project(t, src)('check', 0)
  project(t, src.replace('count:number','other:number'))('check', 2)
  project(t, src.replace('=1;', '="bad";'))('check', 1)
})
test('literal returns retain signed and string union members', t => {
  const src = 'function cmp():-1|0|1{return -1;} function label():"x"|"y"{return "x";}'
  project(t, src)('check', 0)
  project(t, src.replace('return -1','return -2'))('check', 2)
  project(t, src.replace('return "x"','return "z"'))('check', 2)
})
test('tuple return expressions match one complete branch', t => {
  const src = 'function read(n:number):[number,null]|[null,string]{return [n,null];}'
  project(t, src)('check', 0)
  for (const bad of ['n,"x"', 'null,null', 'n', 'n,missing', 'n,null,1'])
    project(t, src.replace('[n,null]', '['+bad+']'))('check', 2)
})
test('Error name writes check the expression and remaining statements', t => {
  const src = 'class Failure extends Error {constructor(a:string,b:string){super(a);this.name=b;}} new Failure("a","b");'
  project(t, src)('check', 0)
  for (const bad of ['42', 'missing', 'b;missing()'])
    project(t, src.replace('name=b','name='+bad))('check', 2)
  project(t, src.replace('name=b','other=b'))('check', 2)
})
test('typed catch assertions retain a rigid result tuple', t => {
  const src = 'function attempt<T,E=unknown>(f:()=>T):[null,T]|[E,null]{try{return [null,f()];}catch(err){return [err as E,null];}}'
  project(t, src)('check', 0)
  project(t, src.replace('err as E','missing as E'))('check', 2)
  project(t, src.replace('err as E','err as T'))('check', 2)
})
test('string predicates narrow only successful branches', t => {
  const src = 'declare function valid(s:unknown):s is "a"|"b"; function parse(s:string):"a"|"b"{if(valid(s)){return s;}throw new Error("bad");}'
  project(t, src)('check', 0)
  project(t, src.replace('if(valid(s))','if(!valid(s))'))('check', 2)
  project(t, src.replace('is "a"','is "c"'))('check', 2)
})
test('ordinary function arguments length retains its numeric type', t => {
  const src = 'function count():number{return arguments.length;}'
  project(t, src)('check', 0)
  project(t, src.replace('number','string'))('check', 1)
  project(t, 'const n=arguments.length;')('check', 2)
  project(t, src.replace('length','missing'))('check', 2)
})
test('comparisons of explicitly dynamic operands still check both expressions', t => {
  const src = 'function compare(a:any,b:any):-1|0|1{if(a<b){return -1;}return 0;}'
  project(t, src)('check', 0)
  project(t, src.replace('a<b','a<missing'))('check', 2)
  project(t, src.replace('a:any,b:any','a:unknown,b:unknown'))('check', 2)
})
test('optional dynamic parameters allow explicit numeric assertions', t => {
  const src = 'function positive(n?:any):boolean{return (n as number)>0;}'
  project(t, src)('check', 0)
  project(t, src.replace('any','string'))('check', 2)
  project(t, src.replace('n as','missing as'))('check', 2)
})
test('async typed catch tuples validate both Promise branches', t => {
  const src = 'async function attempt<T extends string,E=unknown>(f:()=>Promise<T>):Promise<[null,T]|[E,null]>{try{const x=await f();return [null,x];}catch(err){return [err as E,null];}}'
  project(t, src)('check', 0)
  project(t, src.replace('T extends string', 'T'))('check', 2)
  project(t, src.replace('await f()', 'f()'))('check', 2)
  project(t, src.replace('err as E','missing as E'))('check', 2)
})
test('array guards in conditional expressions preserve the element type', t => {
  const src = 'function format(v:string|string[]|RegExp):string{return `x${Array.isArray(v)?v.join(","):v}`;}'
  project(t, src)('check', 0)
  project(t, src.replace('join(",")','join(1)'))('check', 2)
  project(t, src.replace('join(",")','missing()'))('check', 2)
})
test('contextual empty sets retain the annotated element for writes', t => {
  const src = 'const seen:Set<string> = new Set(); function log(s:string):void{seen.add(s);console.warn(s);}'
  project(t, src)('check', 0)
  project(t, src.replace('add(s)','add(1)'))('check', 2)
  project(t, src.replace('warn(s)','warn(missing)'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
})
test('fixed tuple length queries retain literal width', t => {
  const src = 'type Size=[string,number]["length"]; const size:Size=2;'
  project(t, src)('check', 0)
  project(t, src.replace('=2;', '=3;'))('check', 2)
})
test('inherited intersections retain both disjoint record surfaces', t => {
  const src = 'type Parent={x:string}&{y:number}; interface Child extends Parent {z:boolean} declare const v:Child; const n:number=v.y;'
  project(t, src)('check', 0)
  project(t, src.replace('x:string','y:string'))('check', 2)
  project(t, src.replace('z:boolean','x:number'))('check', 2)
})
test('newline-delimited dictionary fields keep named obligations', t => {
  const src = 'type Payload={[k:string]:unknown\nexp?:number\nname:string}; declare const p:Payload; const s:string=p.name;'
  project(t, src)('check', 0)
  project(t, src.replace('unknown', 'number'))('check', 2)
  project(t, src.replace('p.name','p.exp'))('check', 2)
})
test('recursive inherited tuples require a verified bound for every element', t => {
  const src = 'interface Base {id:number; children?:[Base,...Base[]]} interface Group<T extends Base> extends Base {children:[T,...T[]]} type NodeGroup = Group<NodeGroup>;'
  project(t, src)('check', 0)
  project(t, src.replace('...T[]','...string[]'))('check', 2)
  project(t, src.replace('extends Base {children','extends Base {id:string; children'))('check', 2)
})
test('Error constructors validate defaults and every direct field assignment', t => {
  const src = 'class Failure extends Error {readonly detail?:string;readonly status:400|500;constructor(status:400|500=500, opts?:{message?:string;cause?:unknown}){super(opts?.message,{cause:opts?.cause});this.detail=opts?.message;this.status=status;}} const n:number=new Failure().status;'
  project(t, src)('check', 0)
  for (const bad of ['this.status="bad";', '', 'this.status=status;this.status=400;', 'this.other=status;'])
    project(t, src.replace('this.status=status;',bad))('check', 2)
  project(t, src.replace('=500,','=403,'))('check', 2)
  project(t, src.replace('cause:opts?.cause','cause:missing'))('check', 2)
  project(t, src.replace('cause:opts?.cause','cause:1,other:2'))('check', 2)
  project(t, src.replace('new Failure()', 'new Failure(403)'))('check', 2)
  project(t, src.replace('new Failure()', 'new Failure(400)'))('check', 0)
})
test('DOM performance call signatures check arity and shadowing', t => {
  const src = 'function current():number{if(typeof performance!=="undefined"){return performance.now();}return Date.now();}'
  project(t, src)('check', 0)
  project(t, src.replace('performance.now()', 'performance.now(1)'))('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,lib:['ES2022'],types:[]}})('check', 2)
  project(t, 'const performance={now:1};'+src)('check', 2)
})
test('forward computed keys preserve imported symbol identity', t => {
  const files = {'src/keys.ts':'export const key:unique symbol=Symbol.for("k");export const other:unique symbol=Symbol.for("k");','src/barrel.ts':'export * from "./keys";'}
  const src = 'type Box<T> = {[key]:T}; import {key,other} from "./barrel"; declare const b:Box<number>; const n:number=b[key];'
  project(t, src, files)('check', 0)
  project(t, src.replace('b[key]', 'b[other]'), files)('check', 2)
  project(t, src.replace('import {key','import {missing as key'), files)('check', 2)
})
test('tuple returns reject excess fields in fresh objects', t => {
  project(t, 'function f():[{x:number}]{return [{x:1,y:2}];}')('check', 2)
})
test('conditional queries use the declared value type', t => {
  const src = 'declare const settings:{count:number}; type Choice=typeof settings extends {count:number}?string:number; const x:Choice="ok";'
  project(t, src)('check', 0)
  project(t, src.replace('count:number}?','count:string}?'))('check', 1)
  project(t, src.replace('typeof settings','typeof missing'))('check', 2)
})
test('optional Error stack hooks require a compatible signature and complete arguments', t => {
  const src = 'class Failure extends Error {constructor(message?:string, options?:{cause?:unknown}) {super(message,options);this.name=this.constructor.name;(Error as {captureStackTrace?:(target:object,ctor?:Function)=>void}).captureStackTrace?.(this,this.constructor);}} new Failure();'
  project(t, src)('check', 0)
  for (const bad of ['(missing,this.constructor)', '(this,42)', '(this,this.constructor);missing()'])
    project(t, src.replace('(this,this.constructor)',bad))('check', 2)
  project(t, src.replace('target:object','target:string'))('check', 2)
  project(t, src.replace('constructor.name','constructor.missing'))('check', 2)
  project(t, src.replace('Trace?.(', 'Trace('))('check', 2)
})
test('symbol keyed aliases retain their declaring module inside functions', t => {
  const files = {'src/keys.ts':'export const key:unique symbol=Symbol.for("key");'}
  const src = 'type Box<T> = {[key]:T}; import {key} from "./keys"; function get(v:Box<number>):number{return v[key];}'
  project(t, src, files)('check', 0)
  project(t, src.replace('Box<number>', 'Box<string>'), files)('check', 1)
})
test('Error constructor arguments respect explicit libraries and unused parameters', t => {
  const src = 'export class Failure extends Error {constructor(opts?:ErrorOptions){super("x",opts);}}'
  project(t, src, {}, {compilerOptions:{target:'ES2022',strict:true,lib:['ES2021'],types:[]}})('check', 2)
  project(t, src, {}, {compilerOptions:{target:'ES2021',strict:true,lib:['ES2022'],types:[]}})('check', 0)
  const {reports} = project(t, src.replace('"x",opts','"x"'), {}, {compilerOptions:{strict:true,target:'ES2022',noUnusedParameters:true,types:[]}})('check', 1, '--json')
  assert.equal(reports[0].code, 6133)
})
test('closed type query conditionals validate the unselected arm', t => {
  const src = 'declare const settings:{count:number}; type Choice=typeof settings extends {count:number}?string:Missing;'
  project(t, src)('check', 2)
  project(t, src.replace('count:number}?string:Missing','count:string}?Missing:number'))('check', 2)
})
test('optional Error options require a common property on nonempty variables', t => {
  const src = 'class Failure extends Error {constructor(opts?:ErrorOptions){super("x",opts);}} const o={cause:1}; new Failure(o);'
  project(t, src)('check', 0)
  project(t, src.replace('cause:1','other:1'))('check', 2)
  project(t, src.replace('cause:1',''))('check', 0)
  project(t, src.replace('Failure(o);','Failure(1);'))('check', 2)
})
test('numeric intersection detects explicit any and defers open inputs', t => {
  const src = 'type Check<T> =0 extends T & 1 ? true : false; const a:Check<any> =true; const b:Check<number> =false;'
  project(t, src)('check', 0)
  project(t, src.replace('Check<any>', 'Check<string>'))('check', 2)
  project(t, src.replace('T & 1','Missing & 1'))('check', 2)
})
test('explicit any indexed types still require a valid key', t => {
  project(t, 'type Read<T> =T["id"];')('check', 2)
  project(t, 'type Read=any["id"]; type Path=any[`key-${string}`];')('check', 0)
  project(t, 'type Read=any[boolean];')('check', 2)
  project(t, 'type Read=any[Missing];')('check', 2)
})
test('explicit any distributes over both outcomes of a primitive guard', t => {
  const src = 'type PickArm<T> =T extends string ? number : string; const a:PickArm<any> =1; const b:PickArm<any> ="s";'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '=true;'))('check', 2)
  project(t, src.replace(': string;', ': Missing;'))('check', 2)
})
test('tuple constraints validate each element against the rest slot', t => {
  const src = 'type Head<T extends readonly [string,...number[]]> =T[0]; const a:Head<readonly [string,number,number]> ="s";'
  project(t, src)('check', 0)
  project(t, src.replace('number,number', 'number,string'))('check', 2)
  project(t, src.replace('readonly [string,number,number]', '[]'))('check', 2)
  project(t, src.replace('extends readonly', 'extends'))('check', 2)
})
test('global parseInt checks radix, operands and lexical shadowing', t => {
  const src = 'const n:number=parseInt("ff",16);'
  project(t, src)('check', 0)
  for (const args of ['1', '"s","x"', '"s",missing', '"s",2,3'])
    project(t, src.replace('"ff",16', args))('check', 2)
  project(t, 'function f(parseInt:(x:string)=>string):number{return parseInt("1");}')('check', 1)
})
test('string union defaults must be members of the declared domain', t => {
  const src = 'function f(v:"a"|"b"="a"):string{return v;} f();'
  project(t, src)('check', 0)
  project(t, src.replace('="a"', '="c"'))('check', 2)
})
test('non-null optional numeric arguments retain their type', t => {
  const src = 'function f(n?:number):number{return Math.floor(n!);}'
  project(t, src)('check', 0)
  project(t, src.replace('?:number','?:string'))('check', 2)
  project(t, src.replace('n!', 'missing!'))('check', 2)
})
test('numeric complement validates its complete operand', t => {
  const src = 'function f(n:number):number{return ~~(n * 2);}'
  project(t, src)('check', 0)
  project(t, src.replace('n * 2','missing'))('check', 2)
  project(t, src.replace('n * 2','"x"'))('check', 2)
})
test('numeric XOR assignment checks mutability and the right operand', t => {
  const src = 'let n=1; n ^= 2;'
  project(t, src)('check', 0)
  for (const bad of ['"x"', 'missing', '2n'])
    project(t, src.replace('2',bad))('check', 2)
  project(t, src.replace('let','const'))('check', 2)
})
test('forward reads of module constants preserve scalar literals', t => {
  const src = 'function f():number{return limit;} const limit=42;'
  project(t, src)('check', 0)
  project(t, src.replace('42','missing'))('check', 2)
  project(t, src.replace('return limit;', 'return limit; const limit="s";'))('check', 2)
  project(t, src.replace('42','"x"'))('check', 2)
})
test('conditional guards with explicit any validate named primitive unions', t => {
  const src = 'type U=number|string; type A<T> = T extends U ? string : boolean; const a:A<any> =false;'
  project(t, src)('check', 0)
  project(t, src.replace('=false;', '=1;'))('check', 2)
  project(t, src.replace('extends U','extends Missing'))('check', 2)
})
test('explicit any projections accept constrained keys only', t => {
  const src = 'type Read<K extends string> = any[K];'
  project(t, src)('check', 0)
  project(t, src.replace('string','unknown'))('check', 2)
  project(t, src.replace('any','unknown'))('check', 2)
})
test('explicit any tests against structural unions and key domains keep both arms', t => {
  const src = 'type U={x:string}|number[]|string; type A<T> = T extends U ? number : string; const a:A<any> =1; const b:A<any> ="s";'
  project(t, src)('check', 0)
  project(t, src.replace('=1;', '=true;'))('check', 2)
  project(t, src.replace('number[]', 'Missing[]'))('check', 2)
  const keys = 'type A<D,T> = T extends keyof D ? number : string; const x:A<any,any> ="s";'
  project(t, keys)('check', 0)
  project(t, keys.replace('="s"', '=true'))('check', 2)
})
test('typed numeric default assertions must reference the declared slot', t => {
  const src = 'function depth<D extends number = 1>(d:D = 1 as D):D{return d;}'
  project(t, src)('check', 0)
  project(t, src.replace('1 as D', '"bad" as D'))('check', 2)
  project(t, src.replace('as D', 'as Missing'))('check', 2)
  project(t, src.replace('d:D', 'd:string'))('check', 2)
})
test('dynamic type keys require an explicit dynamic receiver', t => {
  project(t, 'type Read=any[any];')('check', 0)
  project(t, 'type Read=unknown[any];')('check', 2)
  project(t, 'type Read=any[unknown];')('check', 2)
})
test('dictionary projections validate string and numeric key constraints', t => {
  const src = 'type Value<K extends string> = Record<string,number>[K]; const a:Value<"x"> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('extends string','extends number').replace('"x"','1'))('check', 0)
  project(t, src.replace('extends string','extends symbol'))('check', 2)
  project(t, src.replace('=1;', '="s";'))('check', 1)
})
test('numeric literal string indices select string characters', t => {
  const src = 'type Char=string[0]; const c:Char="x";'
  project(t, src)('check', 0)
  project(t, src.replace('"x"', '42'))('check', 1)
  project(t, src.replace('[0]', '[false]'))('check', 2)
})
test('map callbacks receive the numeric index with the element type', t => {
  const src = 'function f(xs:readonly string[]):number[]{return xs.map((x,i)=>x.length+i);}'
  project(t, src)('check', 0)
  project(t, src.replace('x.length+i', 'i.length'))('check', 2)
  project(t, src.replace('x.length+i', 'missing(i)'))('check', 2)
  project(t, src.replace('(x,i)', '(x,x)'))('check', 2)
})
test('generic construct signatures check explicit and inferred type arguments', t => {
  const decl = 'type Factory=new <T extends number>(n:T)=>{value:T}; declare const C:Factory; '
  project(t, decl+'const n:number=new C<number>(1).value;')('check', 0)
  project(t, decl+'const n:number=new C(1).value;')('check', 0)
  project(t, decl+'const n:string=new C(1).value;')('check', 1)
  for (const expr of ['C(1)', 'new C<string>("bad")', 'new C<number>("bad")', 'new C(missing)', 'new C()', 'new C(1,2)'])
    project(t, decl+expr+';')('check', 2)
  project(t, decl.replace('value:T','value:Missing'))('check', 2)
})
test('generic constructors cannot be substituted by ordinary call signatures', t => {
  const src = 'type Factory=new <T>(v:T)=>{v:T}; declare const C:Factory; const copy:Factory=C;'
  project(t, src)('check', 0)
  project(t, src.replace('C:Factory', 'C:<T>(v:T)=>{v:T}'))('check', 2)
})
test('async iterator signatures require the library and a unique symbol key', t => {
  const src = 'interface Stream<T>{[Symbol.asyncIterator]():AsyncIterableIterator<T>} declare const s:Stream<string>; const i:AsyncIterableIterator<string> =s[Symbol.asyncIterator]();'
  project(t, src)('check', 0)
  project(t, src.replace('Iterator<string>', 'Iterator<number>'))('check', 2)
  project(t, src.replace('Iterator<T>', 'Iterator<Missing>'))('check', 2)
  project(t, src.replace('s[Symbol.asyncIterator]', 's[Symbol.iterator]'))('check', 2)
  project(t, 'const Symbol={asyncIterator:"fake"};'+src)('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2022',lib:['ES2017'],types:[]}})('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2017',lib:['ES2023'],types:[]}})('check', 0)
})
test('open FlatArray projections retain both slot identities', t => {
  const src = 'function f<T,U,D extends number,E extends number>(x:FlatArray<T[],D>):FlatArray<T[],D>{return x;}'
  project(t, src)('check', 0)
  project(t, src.replace('x:FlatArray<T[],D>', 'x:FlatArray<U[],D>'))('check', 2)
  project(t, src.replace('x:FlatArray<T[],D>', 'x:FlatArray<T[],E>'))('check', 2)
})
test('generic tuple spreads preserve fixed positions on both sides', t => {
  const src = 'type Add<T extends readonly unknown[]> = [string,...T,boolean]; type Row=Add<readonly [number]>; const s:Row[0]="ok"; const n:Row[1]=1; const b:Row[2]=true;'
  project(t, src)('check', 0)
  project(t, src.replace('Row[1]=1', 'Row[1]="bad"'))('check', 1)
  project(t, src.replace('readonly [number]', 'number'))('check', 2)
  project(t, src.replace(' extends readonly unknown[]', ''))('check', 2)
  project(t, src.replace('boolean]', 'Missing]'))('check', 2)
  project(t, 'type A<T extends string[]> = [...T,number]; type B<T extends string[]> = [number,...T];')('check', 0)
})
test('conditional rest captures retain the exact slice of a fixed tuple', t => {
  const src = 'type Mid<T> = T extends readonly [infer A,...infer R,infer Z] ? R : never; type M=Mid<readonly [string,number,boolean,string]>; const n:M[0]=1; const b:M[1]=true;'
  project(t, src)('check', 0)
  project(t, src.replace('M[0]=1', 'M[0]="bad"'))('check', 1)
  project(t, src.replace('? R', '? Missing'))('check', 2)
  project(t, src.replace(': never', ': Missing'))('check', 2)
  const tail = 'type Tail<T> = T extends [unknown,...infer R] ? R : string; '
  project(t, tail+'const n:Tail<[number]>["length"]=0; const s:Tail<[]> ="empty";')('check', 0)
  project(t, tail+'const s:Tail<[]> =1;')('check', 1)
  project(t, 'type Init<T> = T extends [...infer R,unknown] ? R : never; const n:Init<[number,string]>[0]=1;')('check', 0)
})
test('an explicit dynamic index accepts intersections only with a proven key domain', t => {
  project(t, 'type Read<K> = any[K & keyof any];')('check', 0)
  project(t, 'type Read<K> = any[string & K];')('check', 0)
  project(t, 'type Read<K> = any[K & boolean];')('check', 2)
  project(t, 'type Read<K> = any[Missing & string];')('check', 2)
  project(t, 'type Read<K> = unknown[K & string];')('check', 2)
})
test('keyof slots satisfy the complete property key constraint', t => {
  const src = 'type Keys<K extends PropertyKey> = K; type Fields<T> = Keys<keyof T>; const k:Fields<{name:string}> ="name";'
  project(t, src)('check', 0)
  project(t, src.replace('PropertyKey', 'string | number'))('check', 2)
  project(t, src.replace('"name"', '"bad"'))('check', 2)
})
test('nested type queries require a declared path through each record', t => {
  const src = 'declare const config:{db:{port:number}}; const n:typeof config.db.port=1;'
  project(t, src)('check', 0)
  project(t, src.replace('port=1', 'port="bad"'))('check', 1)
  project(t, src.replace('db.port', 'missing.port'))('check', 2)
  project(t, src.replace('db.port', 'db.missing'))('check', 2)
  project(t, src.replace('db:', 'db?:'))('check', 2)
})
test('forward generic arrow signatures retain constraints and body checking', t => {
  const src = 'function run():number{return id(1);} const id=<T extends number>(x:T):T=>x;'
  project(t, src)('check', 0)
  project(t, src.replace('id(1)', 'id("bad")'))('check', 2)
  project(t, src.replace('=>x', '=>missing'))('check', 2)
})
test('array constrained parameters expose a read-only numeric length proof', t => {
  const src = 'function size<T extends readonly unknown[]>(a:T):number{return a.length;}'
  project(t, src)('check', 0)
  project(t, src.replace(' extends readonly unknown[]', ''))('check', 2)
  project(t, src.replace('return', 'a.length=0; return'))('check', 2)
  project(t, src.replace('a.length', 'a.missing'))('check', 2)
})
test('a checked record predicate refines only its unknown argument on the true path', t => {
  const guard = 'function row(x:unknown):x is {id:number}{return false;} '
  const src = guard+'function ok(x:unknown,y:unknown):boolean{return row(x) && x.id>0;}'
  project(t, src)('check', 0)
  project(t, src.replace('x.id', 'y.id'))('check', 2)
  project(t, src.replace('x.id', 'x.bad'))('check', 2)
  project(t, src.replace('&&', '||'))('check', 2)
  project(t, src.replace('x is {id:number}', 'boolean'))('check', 2)
  const choose = guard+'function read(x:unknown):number{return row(x)?x.id:0;}'
  project(t, choose)('check', 0)
  project(t, choose.replace('?x.id:0','?0:x.id'))('check', 2)
})
test('global object values require unshadowed bindings and known members', t => {
  const src = 'const ctor:typeof globalThis.DOMException=globalThis.DOMException;'
  project(t, src)('check', 0)
  project(t, src.replace('=globalThis.DOMException', '=globalThis.missing'))('check', 2)
  project(t, src+'const globalThis={};')('check', 2)
})
test('segmenter reads check library selection, method arguments and iteration', t => {
  const src = 'const s:Intl.Segmenter=new Intl.Segmenter(); const parts=s.segment("hi"); for(const part of parts){const text:string=part.segment; const i:number=part.index;}'
  project(t, src)('check', 0)
  project(t, src.replace('part.index', 'part.missing'))('check', 2)
  project(t, src.replace('part.index', 'part.segment'))('check', 1)
  for (const arg of ['missing', '123', '"ok",missing', ''])
    project(t, src.replace('"hi"', arg))('check', 2)
  project(t, src.replace('Segmenter()', 'Segmenter(missing)'))('check', 2)
  project(t, 'const Intl={};'+src)('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2021',types:[]}})('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ESNext',lib:['ES2021'],types:[]}})('check', 2)
  project(t, src, {}, {compilerOptions:{strict:true,target:'ES2021',lib:['ES2022'],types:[]}})('check', 0)
})
test('module services require a checked initializer before use in every reader', t => {
  const src = 'let s:Intl.Segmenter; export function size(x:string):number{if(!s){s=new Intl.Segmenter();} let n=0; for(const part of s.segment(x)){n++;} return n;}'
  project(t, src)('check', 0)
  for (const bad of ['s;', 'function read(){return s;}', 'const leaked=s;'])
    project(t, src+bad)('check', 2)
  for (const bad of ['if(s)', 'if(!x)', 'if(false)'])
    project(t, src.replace('if(!s)',bad))('check', 2)
  project(t, src.replace('s=new', 's.segment(x); s=new'))('check', 2)
  project(t, src.replace('new Intl.Segmenter()', 's'))('check', 2)
  project(t, src.replace('new Intl.Segmenter()', 'new Intl.Segmenter(missing)'))('check', 2)
  const bytes = 'let enc:TextEncoder; export function size(x:string):number{if(!enc){enc=new TextEncoder();} return enc.encode(x).length;}'
  project(t, bytes)('check', 0)
  project(t, bytes.replace('encode(x)', 'encode(1)'))('check', 2)
  project(t, bytes.replace('x:string', 'x:string,TextEncoder:number'))('check', 2)
})
test('deferred conditional arguments must satisfy the constraint in both branches', t => {
  const src = 'type Check<X extends string> = X; type Cond<T> = T extends number ? "a" : "b"; type P<T> = Check<Cond<T>>; const a:P<number> ="a";'
  project(t, src)('check', 0)
  project(t, src.replace('"b"', 'number'))('check', 2)
  project(t, src.replace('"a" :', 'number :'))('check', 2)
  project(t, src.replace('="a"', '="b"'))('check', 2)
})
test('mapped tuple spreads replay the element transform before appending', t => {
  const src = 'type ReadValue<X extends {value:unknown}> = X["value"]; type Values<T extends readonly {value:unknown}[]> = {-readonly [K in keyof T]:ReadValue<T[K]>}; type Add<T extends readonly {value:unknown}[]> = [...Values<T>,boolean]; type A=Add<[{value:number}]>; const x:A[0]=1; const b:A[1]=true;'
  project(t, src)('check', 0)
  project(t, src.replace('x:A[0]=1', 'x:A[0]="bad"'))('check', 1)
  project(t, src.replace('ReadValue<T[K]>', 'Missing<T[K]>'))('check', 2)
  project(t, src.replace('[{value:number}]', '[{other:number}]'))('check', 2)
})
test('intersected keys must belong to the exact receiver and survive substitution', t => {
  const src = 'type Read<T,K> = T[K & keyof T]; type D={id:number;name:string}; const a:Read<D,"id"> =1;'
  project(t, src)('check', 0)
  project(t, src.replace('K & keyof T', 'keyof T & K'))('check', 0)
  project(t, src.replace(' =1;', ' ="bad";'))('check', 1)
  project(t, src.replace('"id"', '"other"'))('check', 2)
  project(t, 'type Read<T,K,U> = T[K & keyof U];')('check', 2)
})
test('rest inference checks fixed elements, mutability and width limits', t => {
  const head = 'type Tail<T> = T extends [number,...infer R] ? R : string; '
  project(t, head+'const a:Tail<[string]> ="no"; const b:Tail<readonly [number]> ="no";')('check', 0)
  project(t, head+'const a:Tail<[string]> =1;')('check', 1)
  const add = 'type Add<T extends readonly unknown[]> = [...T,boolean]; '
  project(t, add+'const b:Add<[]>[0]=true;')('check', 0)
  const tuple = n => '['+Array(n).fill('number').join(',')+']'
  project(t, add+'const b:Add<'+tuple(63)+'>[63]=true;')('check', 0)
  project(t, add+'type TooWide=Add<'+tuple(64)+'>;')('check', 2)
})
test('constrained rest inference keeps failed bounds on the false branch', t => {
  const src = 'type Tail<T> = T extends [number,...infer R extends string[]] ? R : false; const s:Tail<[number,string]>[0]="ok"; const b:Tail<[number,number]> =false;'
  project(t, src)('check', 0)
  project(t, src.replace('"ok"', '123'))('check', 1)
  for (const items of ['infer R,...infer R', '...infer R,infer R'])
    project(t, 'type Mixed<T> = T extends ['+items+'] ? R : string;')('check', 2)
})

}

const modes = readFileSync(join(import.meta.dirname, 'modes.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
for (const row of modes) {
  test('execution contract ' + row, t => {
    const [mode, input, cache] = row.split('\t')
    const dir = projectDirectory(t, {
      clean: 'const n = 1;', error: 'const n: number = "bad";', unsupported: 'const n = "'
    }[input], { 'src/second.ts': 'export const other = 1;' })
    const path = join(dir, 'cache')
    const cacheArgs = cache === 'off' ? [] : ['--cache-dir', path]
    function invoke(engine, args, stats = true) {
      const flags = { legacy: [], env: [], v2: ['--v2'], shadow: ['--v2-shadow'] }[engine]
      const result = spawnSync(bin, ['check', ...flags, '-p', dir, '--json', ...args], {
        env: { ...process.env, PULSEC_C_V2: engine === 'env' ? '1' : '0', PULSEC_NATIVE_STATS: stats ? '1' : '0' },
        encoding: 'utf8'
      })
      assert.equal(result.signal, null)
      assert.doesNotMatch(result.stderr, /Sanitizer|runtime error:/)
      return { ...result, stats: stats && JSON.parse(result.stderr) }
    }
    const baseline = invoke('legacy', cache === 'warm' ? cacheArgs : [])
    assert.equal(baseline.status, { clean: 0, error: 1, unsupported: 2 }[input])
    if (cache === 'warm' && input !== 'unsupported')
      assert.equal(invoke('legacy', cacheArgs).stats.Reused, 2)
    const actual = invoke(mode, cacheArgs)
    const unsupported = Number(input === 'unsupported')
    assert.equal(actual.status, baseline.status)
    assert.equal(actual.stdout, baseline.stdout)
    if (mode === 'shadow') {
      assert.equal(actual.stats.Reused, 0)
      if (cache === 'cold') assert.ok(!existsSync(path))
    }
    if (mode !== 'shadow') {
      const reused = cache === 'warm' && !unsupported ? 2 : 0
      assert.equal(actual.stats.Reused, reused)
      assert.equal(actual.stats.Unsupported, unsupported)
      assert.equal(actual.stats.Independent, 2 - unsupported - reused)
      assert.equal(actual.stats.Diagnostics, Number(input === 'error'))
    }
    if (mode === 'shadow') {
      assert.deepEqual(actual.stats, { ...baseline.stats, Shadow: {
        V1Status: baseline.status, V2Status: baseline.status, V2Independent: 2 - unsupported, V2Unsupported: unsupported, V2Diagnostics: Number(input === 'error')
      } })
      const quiet = invoke(mode, cacheArgs, false)
      assert.equal(quiet.stdout, baseline.stdout)
      assert.equal(quiet.status, baseline.status)
      assert.equal(quiet.stderr, invoke('legacy', [], false).stderr)
    }
  })
}

test('lint-only build preserves both lint rules and rejects v2', t => {
  const dir = projectDirectory(t, 'debugger; Promise.resolve(1);')
  const lint = join(dir, 'lint-only')
  const build = spawnSync(process.execPath, [join(import.meta.dirname, '../build.mts'), '--lint-only'],
    { env: { ...process.env, PULSEC_C_OUT: lint }, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const args = ['lint', '-p', dir, '--json']
  const actual = spawnSync(lint, args, { encoding: 'utf8' })
  assert.equal(actual.status, 1)
  assert.equal(actual.stdout, spawnSync(bin, args, { encoding: 'utf8' }).stdout)
  assert.deepEqual(JSON.parse(actual.stdout).map(r => r.ruleId), ['no-debugger', 'no-floating-promises'])
  assert.equal(spawnSync(lint, [...args, '--v2']).status, 2)
  assert.equal(spawnSync(lint, args, { env: { ...process.env, PULSEC_C_V2: '1' } }).status, 2)
  assert.equal(spawnSync(lint, ['check', '-p', dir]).status, 2)
})

test('shadow compares incomplete project loads without producing stdout', t => {
  const dir = projectDirectory(t, '', {}, { include: [], files: [] })
  const result = spawnSync(bin, ['check', '--v2-shadow', '-p', dir, '--json'], {
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' }, encoding: 'utf8'
  })
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  const { Shadow } = JSON.parse(result.stderr.trim().split('\n').at(-1))
  assert.equal(Shadow.V1Status, 2)
  assert.equal(Shadow.V2Status, 2)
})

function ast(t, source, file = 'main.ts', status = 0) {
  const dir = projectDirectory(t, '', { ['src/' + file]: source }, { files: ['src/' + file], include: undefined })
  const result = spawnSync(bin, ['check', '--v2-dump-ast', '-p', dir], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, status, result.stderr)
  assert.doesNotMatch(result.stderr, /Sanitizer|runtime error:/)
  const files = JSON.parse(result.stdout)
  assert.equal(files.length, 1)
  const nodes = files[0].nodes
  if (!status) {
    assert.equal(nodes[0].k, 'KindSourceFile')
    assert.equal(nodes[0].end, Buffer.byteLength(source.replace(/^\uFEFF/, '')))
    assert.equal(nodes.at(-1).k, 'KindEndOfFile')
    for (const [index, node] of nodes.entries()) {
      assert.equal(node.i, index)
      assert.ok(index ? node.p >= 0 && node.p < index : node.p === -1)
      assert.ok(node.pos <= node.end)
      if (index) assert.ok(nodes[node.p].pos <= node.pos && nodes[node.p].end >= node.end)
    }
  }
  return nodes
}

test('AST rolls back failed generic calls and arrow parameters', t => {
  const nodes = ast(t, 'a < b > c; (a + b) / c; fn<A<B<C>>, D>(x); new C<T>(); a >>> b;')
  const kinds = nodes.map(n => n.k.slice(4))
  assert.deepEqual(kinds.slice(1, 9), ['ExpressionStatement', 'BinaryExpression', 'BinaryExpression', 'Identifier', 'LessThanToken', 'Identifier', 'GreaterThanToken', 'Identifier'])
  assert.equal(kinds.filter(k => k === 'TypeReference').length, 5)
  for (const k of ['SlashToken', 'NewExpression', 'CallExpression', 'GreaterThanGreaterThanGreaterThanToken']) assert.ok(kinds.includes(k))
  assert.ok(!kinds.includes('Parameter'))
})

test('AST switches between TSX attributes, text, expressions and generic arrows', t => {
  const nodes = ast(t, 'const view = <T,>(v: T) => <><x-a a=">">hi {v}<B /></x-a></>', 'main.tsx')
  for (const kind of ['ArrowFunction', 'JsxFragment', 'JsxText', 'JsxSelfClosingElement', 'JsxExpression', 'JsxAttribute'])
    assert.ok(nodes.some(n => n.k === 'Kind' + kind), kind)
})

test('AST preserves byte offsets after BOM and handles Unicode ASI', t => {
  const source = '\uFEFFfunction 日本語(){return\u2028π\u2029++x}'
  const nodes = ast(t, source)
  const ret = nodes.find(n => n.k === 'KindReturnStatement')
  assert.equal(ret.end, Buffer.byteLength('function 日本語(){return'))
  assert.equal(nodes[ret.i + 1].k, 'KindExpressionStatement')
  assert.ok(nodes.some(n => n.k === 'KindPrefixUnaryExpression'))
})

test('AST rescans regex and nested templates without consuming division', t => {
  const nodes = ast(t, 'const s = `a ${`b ${/[/]/g.test(x)}`} c ${a / b}`;')
  assert.equal(nodes.filter(n => n.k === 'KindTemplateSpan').length, 3)
  for (const k of ['RegularExpressionLiteral', 'SlashToken', 'TemplateMiddle']) assert.ok(nodes.some(n => n.k === 'Kind' + k))
})

test('AST retains ambient flags and mapped conditional tuple types', t => {
  const nodes = ast(t, 'declare module "m" { type F<T> = { [K in keyof T]?: T[K] extends infer U ? [...U[]] : never }; }', 'lib.d.ts')
  for (const k of ['ModuleDeclaration', 'MappedType', 'InferType', 'RestType', 'ConditionalType'])
    assert.ok(nodes.find(n => n.k === 'Kind' + k).f & (1 << 23))
})

test('AST rejects malformed declarations and unfinished lexical modes', t => {
  for (const input of ['const x = ;', 'type T = A<B;', 'const r = /unterminated', 'const x = `a ${1}'])
    assert.deepEqual(ast(t, input, 'main.ts', 2), [])
})

test('AST grows past one MiB and 32K nodes', t => {
  const nodes = ast(t, '/*' + 'x'.repeat(1024 * 1024) + '*/\n' + 'declare const x: number;\n'.repeat(7000), 'large.d.ts')
  assert.ok(nodes.length > 32768)
})

test('AST splits angle tokens only inside type arguments', t => {
  const nodes = ast(t, 'const r = a < b >= c; const t = f<<T>(v:T)=>T>(id); const y = a << b;')
  for (const kind of ['GreaterThanEqualsToken', 'FunctionType', 'CallExpression', 'LessThanLessThanToken'])
    assert.equal(nodes.filter(n => n.k === 'Kind' + kind).length, 1)
})

test('AST preserves decorators, private members and optional chains', t => {
  const nodes = ast(t, '@sealed() export class Box<T> { #value!: T; read() { return this.#value?.toString()! } }')
  for (const kind of ['Decorator', 'PrivateIdentifier', 'NonNullExpression', 'QuestionDotToken'])
    assert.ok(nodes.some(n => n.k === 'Kind' + kind))
  assert.ok(nodes.some(n => n.k === 'KindCallExpression' && n.f === 32))
})

test('AST validates identifier starts and JSX closing names', t => {
  ast(t, 'const 𐐀π = 1; const \\u{10400}x = 2;')
  ast(t, 'const 😀 = 1;', 'main.ts', 2)
  ast(t, 'const view = <div><br/></span>', 'main.tsx', 2)
})

test('v2 infers a constrained identity and checks the result', t => {
  const run = project(t, 'function id<T extends string>(x: T): T { return x; } const n: number = id("s");')
  const { reports, stats } = run('check', 1, '--v2', '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 narrows both arms of a typeof guard', t => {
  const run = project(t, 'function f(x: number | string): number { if (typeof x === "string") return x.length; return x; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 refuses an unhandled operator in a nested initializer', t => {
  const source = 'export const x = 1 + (2 ^ 3);'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('2 ^', '2n ^'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks finite numeric template suffixes and overloads', t => {
  const run = project(t, [
    "type Unit = 's' | 'ms';",
    'type Duration = `\${number}\${Unit}`;',
    'function format(v: number): Duration;',
    'function format(v: number): Duration { return `\${v}ms`; }',
  ].join('\n'))
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects a missing switch case at satisfies never', t => {
  const run = project(t, "type U = 'a' | 'b'; function f(x: U): number { switch(x) { case 'a': return 1; default: x satisfies never; throw 0; } }")
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks indexed records, optional callbacks and loop exits', t => {
  const run = project(t, [
    'interface Options { encode?: (s: string) => string }',
    'function fallback(s: string): string { return s; }',
    'function join(map: Record<string, string | undefined>, options?: Options): string {',
    '  const encode = options?.encode ?? fallback;',
    '  const keys = Object.keys(map);',
    '  let result = "";',
    '  for (let i = 0; i < keys.length; i++) {',
    '    const value = map[keys[i]];',
    '    if (value === undefined) continue;',
    '    result += encode(value);',
    '  }',
    '  return result;',
    '}'
  ].join('\n'))
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 resolves named values and type-only aliases across modules', t => {
  const run = project(t, 'import type { N as Value } from "./lib"; import { f } from "./lib"; export const result: Value = f(3);',
    { 'src/lib.ts': 'export type N = number; export function f(n: number): N { return n; }' })
  assert.equal(run('check', 0, '--v2', '--json').stats.Independent, 2)
})

test('v2 refuses value access through a type-only import', t => {
  const run = project(t, 'import type { f } from "./lib"; f(1);', { 'src/lib.ts': 'export function f(n: number): number { return n; }' })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 refuses collisions in a shared script scope', t => {
  const run = project(t, 'const x = 1;', { 'src/b.ts': 'const x = 2;' })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 2)
})

test('v2 preserves declarations across merged symbol spaces', t => {
  const dir = projectDirectory(t, 'interface A { x: string } interface A { y: number } class A {} namespace A { export const k = 1 } const enum E { X }')
  const result = spawnSync(bin, ['check', '--v2-dump-symbols', '-p', dir], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const list = JSON.parse(result.stdout)
  assert.deepEqual(list.map(s => [s.name, s.flags, s.decls.length]), [['A', 32 | 64 | 512, 4], ['E', 128, 1]])
})

test('v2 refuses an inactive library member', t => {
  const run = project(t, 'const finite = Number.isFinite(2);', {}, {
    compilerOptions: { strict: true, target: 'ES2022', lib: ['ES5'], types: [] }
  })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks both sides of an interface merge', t => {
  const run = project(t, 'interface A { first: string } interface A { second: number } function f(a: A): number { return a.first.length + a.second; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks callbacks even when the return type is explicit any', t => {
  const run = project(t, 'type Callback = (x: string) => any; function use(f: Callback): void {} use(x => { return x << 3; });')
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks awaited values and preserves Promise results', t => {
  const run = project(t, 'async function f(): Promise<number> { return await Promise.resolve(1); } const p: Promise<string> = f();')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks readonly, excess and nested properties', t => {
  const run = project(t, 'interface A { readonly x?: number } const a: A = { y: 1 }; a.x = 2; const b: { x: { n: number } } = { x: { n: "bad" } };')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2353, 2540, 2322])
})

test('v2 keeps poison inside async and contextual initializers', t => {
  for (const source of ['async function f(): Promise<number> { return await (1 ** 2); }',
    'const a: { x: number } = { x: 1 ** 2 };', 'const b: number[] = [1 ** 2];']) {
    assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
    assert.equal(project(t, source.replace('**', '^'))('check', 0, '--v2', '--json').stats.Unsupported, 0)
    assert.equal(project(t, source.replace('1 **', '1n ^'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 follows a recursive generic interface and a conditional alias', t => {
  const run = project(t, 'interface Link<T> { value: T; next?: Link<T> } type Select<T> = T extends string ? number : boolean; const x: Link<Select<string>> = { value: 1 }; const n: number = x.value;')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks class parameter properties, this and private access', t => {
  const run = project(t, 'class Box<T> { constructor(private readonly value: T) {} getValue(): T { return this.value; } self(): this { return this; } } const b = new Box<number>(1); const n: number = b.self().getValue(); const bad = b.value;')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2341])
})

test('v2 narrows both records of a tagged union', t => {
  const run = project(t, 'type U = { tag: "x"; data: number } | { tag: "y"; data: string }; function f(u: U): number { return u.tag === "x" ? u.data : u.data.length; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks tuple bounds and readonly array mutation', t => {
  const run = project(t, 'const a: [number] = [1]; const x = a[1]; const b: readonly number[] = [1]; b.push(2);')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2493, 2339])
})

test('v2 resolves symbol keys and enum members', t => {
  const run = project(t, 'const k: unique symbol = Symbol.for("key"); const enum Tag { A, B } interface Item { [k]: Tag } function read(x: Item): Tag { return x[k]; } const t: Tag = Tag.A;')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks Web API types against active libraries', t => {
  const run = project(t, 'const bytes: Uint8Array = new TextEncoder().encode("s"); const text: string = new TextDecoder().decode(bytes); const size: number = bytes.byteLength;')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 applies recursive readonly and writable mappings', t => {
  const run = project(t, [
    'type Freeze<T> = T extends object ? { readonly [K in keyof T]: Freeze<T[K]> } : T;',
    'type Thaw<T> = T extends object ? { -readonly [K in keyof T]: Thaw<T[K]> } : T;',
    'type Model = { nested: { count: number } };',
    'function f(x: Freeze<Model>, y: Thaw<Freeze<Model>>): number { x.nested.count = 2; y.nested.count = 3; return y.nested.count; }'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2540])
})

test('v2 narrows an unknown value to an Error subclass', t => {
  const run = project(t, 'interface Coded { code: string } class Failure extends Error implements Coded { readonly code = "E" } function f(x: unknown): string { if (x instanceof Failure) return x.message; return "ok"; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects structural implements clauses and incompatible callbacks', t => {
  const run = project(t, 'class A implements { value: number } {} function f(g: (v: string) => number) { return g("a"); } f((v: number) => v);')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2500, 2345])
})

test('v2 infers a constrained property key and its indexed result', t => {
  const run = project(t, 'function get<T, K extends keyof T>(x: T, k: K) { return x[k]; } const v: number = get({ id: 1 }, "id"); get({ id: 1 }, "missing");')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 resolves typed ambient constants before module bodies', t => {
  const run = project(t, 'export const n: number = DEBUG;', { 'src/z.d.ts': 'declare const DEBUG: boolean;' })
  const { stats, reports } = run('check', 1, '--v2', '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => r.code), [2322])
})

for (const cycle of [false, true]) {
  for (const namespace of [false, true]) {
    for (const invalid of [false, true]) {
      test(`v2 links signatures before bodies (cycle=${cycle}, namespace=${namespace}, invalid=${invalid})`, t => {
        const source = `import ${namespace ? '* as lib' : '{ convert }'} from "./lib.js";
          export function identity(x: number): number { return x; }
          export function use(x: number): number { return ${namespace ? 'lib.' : ''}convert(x); }`
        const lib = `${cycle ? 'import { identity } from "./main.js";' : ''}
          export function convert(x: number): number { return ${invalid ? '"bad"' : cycle ? 'identity(x)' : 'x'}; }`
        const run = project(t, source, { 'src/lib.ts': lib })
        const { stats, reports } = run('check', invalid ? 1 : 0, '--v2', '--json')
        assert.equal(stats.Unsupported, 0)
        assert.deepEqual(reports.map(r => r.code), invalid ? [2322] : [])
      })
    }
  }
}

test('v2 checks namespace calls through a local re-export and an ambient module', t => {
  const run = project(t, 'import { api } from "./barrel.js"; const bad: string = api.read(1);', {
    'src/barrel.ts': 'import * as api from "./api.js"; export { api };',
    'src/api.d.ts': 'export function read(x: number): number;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 substitutes both parameters of a recursive interface', t => {
  const run = project(t, 'interface Chain<T,E> { value: T; error: E; next?: Chain<T,E> } function error(c: Chain<number,string>): number { return c.error; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 selects method overloads on a generic class and preserves this', t => {
  const run = project(t, 'class Pair<T,E> { constructor(readonly value:T) {} self():this {return this;} read(x:number):number; read(x:string):string; read(x:number|string):number|string {return x;} } const p = new Pair<number,string>(1); const bad:number = p.self().read("x");')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves qualified types without exposing type-only imports as values', t => {
  const files = { 'src/types.d.ts': 'export interface Box<T> { value: T }' }
  const run = project(t, 'import type * as types from "./types.js"; export function f(b: types.Box<string>): number { return b.value; }', files)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  project(t, 'import type * as types from "./types.js"; types.Box;', files)('check', 2, '--v2')
})

test('v2 reports unused declarations and applies directives to the following line', t => {
  const run = project(t, [
    'export function foo(a:number,b:string):number { const k = 1; return a; }',
    'const hidden = 3;',
    'type Name = number;',
    'function unused(): void {}',
    '// @ts-expect-error',
    'export const good: number = 5;',
    '// @ts-ignore',
    'export const ignored: number = "bad";',
    '// @ts-expect-error',
    'export const expected: string = 1;',
    'export const bad: number = "bad";'
  ].join('\n'), {}, { compilerOptions: { strict: true, target: 'ES2022', types: [], noUnusedLocals: true, noUnusedParameters: true } })
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.column, r.code]), [
    [1, 30, 6133], [1, 55, 6133], [2, 7, 6133], [3, 6, 6196], [4, 10, 6133], [5, 1, 2578], [11, 14, 2322]
  ])
})

test('v2 extracts collection elements in conditional types', t => {
  const run = project(t, [
    'type Item<T> = T extends readonly (infer U)[] ? U : never;',
    'type Value<T> = T extends ReadonlyMap<infer K, infer V> ? V : never;',
    'type ElementOf<T> = T extends ReadonlySet<infer V> ? V : never;',
    'const a: Item<readonly number[]> = "bad";',
    'const b: Value<Map<string, number>> = "bad";',
    'const c: ElementOf<Set<boolean>> = "bad";'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.message), [
    "Type 'string' is not assignable to type 'number'.",
    "Type 'string' is not assignable to type 'number'.",
    "Type 'string' is not assignable to type 'boolean'."
  ])
})

test('v2 maps a readonly named tuple without widening its entries', t => {
  const run = project(t, 'type Writable<T> = {-readonly [K in keyof T]: T[K]}; type Pair = readonly [left: string, right: number]; function read(p: Writable<Pair>): string { return p[1]; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 reads WebCrypto keys and typed array elements', t => {
  const run = project(t, 'function read(key: CryptoKey, data: Uint16Array): string { const name: string = key.algorithm.name; return data[0]; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 binds mutually recursive interfaces and forwards signatures through export stars', t => {
  const run = project(t, 'import { read } from "./barrel"; import type { Right } from "./right"; export interface Left { r: Right; value: string } export function use(l: Left): number { return read(l.r); }', {
    'src/barrel.ts': 'export * from "./right";',
    'src/right.ts': 'import type { Left } from "./main"; export interface Right { l: Left } export function read(r: Right): string { return r.l.value; }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 keeps an unresolved cycle unsupported', t => {
  const run = project(t, 'import { missing } from "./lib"; export function f(): number { return missing(); }', {
    'src/lib.ts': 'import { f } from "./main"; export function g(): number { return f(); }'
  })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 2)
})

test('v2 reports return, erasability, reachability, label and override diagnostics in source order', t => {
  const config = { compilerOptions: { strict: true, target: 'ES2022', types: [], noImplicitReturns: true,
    noImplicitOverride: true, erasableSyntaxOnly: true, allowUnusedLabels: false, allowUnreachableCode: false } }
  const run = project(t, [
    'export function a(x:boolean): number { if(x) return 1; }',
    'export function b(x:boolean): number | undefined { if(x) return 1; }',
    'export function c(x:boolean) { if(x) return 1; }',
    'export class Ok<T> { constructor(readonly value:T) {} }',
    'export function f():number {return 1; return 2;}',
    'unused: { const x=1; }',
    'export enum X {A}',
    'export class A { f():number{return 1} x:number=1 }',
    'export class B extends A { f():number{return 2} x:number=2 }'
  ].join('\n'), {}, config)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.column, r.code]), [
    [1,31,2366], [2,31,7030], [3,17,7030], [4,34,1294], [5,39,7027], [6,1,7028], [7,13,1294], [9,28,4114], [9,49,4114]
  ])
  project(t, 'class A { f():number{return 1} } class B extends A { override f():number{return 2} }', {}, config)('check', 0, '--v2')
})

test('v2 checks constrained dictionary spreads and inherited string keys', t => {
  const run = project(t, [
    'interface Base { "label": string }',
    'interface Row extends Base { id: string }',
    'function table<T extends Row>(rows: Record<string, Omit<T, "id">>): Record<string,T> {',
    '  const result: Record<string,T> = {} as unknown as Record<string,T>;',
    '  for (const id in rows) { result[id] = { ...rows[id], id } as T; }',
    '  return result;',
    '}',
    'function read(r: Row): number { return r.label; }'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[8, 2322]])
})

test('v2 narrows both sides of a two-parameter union using a this predicate', t => {
  const source = [
    'class Ok<T,E> { constructor(readonly value:T) {} isOk(): this is Ok<T,E> { return true; } }',
    'class Err<T,E> { constructor(readonly error:E) {} isOk(): this is Ok<T,E> { return false; } }',
    'type Result<T,E> = Ok<T,E> | Err<T,E>;',
    'function read(result:Result<number,string>):number {',
    '  if (result.isOk()) return result.value;',
    '  return result.error;',
    '}'
  ].join('\n')
  assert.deepEqual(project(t, source)('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[6, 2322]])
  project(t, source.replace('result.error;', 'result.error.length;'))('check', 0, '--v2')
})

test('v2 validates forward implements and constrained inference before accepting a program', t => {
  for (const source of [
    'class C implements I {} interface I { x: number }',
    'type X<T> = T extends Array<infer U extends string> ? U : never; const bad: X<number[]> = 1;'
  ]) project(t, source)('check', 2, '--v2')
})

test('v2 reports verbatim type-only re-exports', t => {
  const run = project(t, 'export { I as J } from "./lib";', { 'src/lib.ts': 'export interface I { a: number }' },
    { compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', types: [], verbatimModuleSyntax: true } })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.column, r.code]), [[10, 1205]])
})

test('v2 publishes exported constants before checking cyclic bodies in either file order', t => {
  for (const name of ['a', 'z']) {
    const run = project(t, `import {x} from "./${name}"; export function f(): number {return x}`,
      { [`src/${name}.ts`]: 'import "./main"; export const x = 1;' })
    assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
  }
})

test('v2 prioritizes specialized string overloads over broad signatures', t => {
  const run = project(t, 'function f(x:string):number; function f(x:"a"):string; function f(x:string):number|string{return x} const bad:number=f("a");')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 preserves defaults, index signatures and narrowed intersections in declaration modules', t => {
  const run = project(t, 'import type { Row, Box } from "./api"; export function get(r: Row, b: Box): number { const id: string = r.id; return b.value; }', {
    'src/api.d.ts': [
      'interface Base { id: string; value: boolean }',
      'interface Fields extends Partial<Pick<Base, "id">> { [key:string]: unknown }',
      'export type Row = Fields & { id: string };',
      'export interface Box<T extends string = string> { value: T }'
    ].join('\n')
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 infers the WebCrypto Promise payload from the active library', t => {
  const run = project(t, 'import type { SigningKey } from "./types"; function read(key:SigningKey):number { return key.extractable; }', {
    'src/types.d.ts': 'export type SigningKey = typeof globalThis extends { crypto: { subtle: { generateKey(...args:any[]):Promise<infer R> } } } ? Extract<R,{type:string}> : never;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.message), ["Type 'boolean' is not assignable to type 'number'."])
})

test('v2 binds mapped indices and conditional rest parameters in overloaded interfaces', t => {
  const source = [
    'type Copy<T> = { readonly [K in keyof T]: T[K] extends object ? Copy<T[K]> : T[K] };',
    'type Curry<F> = F extends (x: infer S, ...rest: infer A) => any ? ReturnType<F> extends S ? (x:Copy<S>, ...rest:A) => S : never : never;',
    'interface Produce { <F>(f:Curry<F>):F; <T>(v:T):T }'
  ].join('\n')
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('T[K] extends', 'T[Missing] extends'))('check', 2, '--v2')
})

test('v2 checks typed array accumulation and numeric byte writes', t => {
  const run = project(t, [
    'const max = 2 ** 32;',
    'export function join(...parts:Uint8Array[]): Uint8Array {',
    '  const size = parts.reduce((sum, {length}) => sum + length, 0);',
    '  const out = new Uint8Array(size); let i = 0;',
    '  for (const part of parts) { out.set(part,i); i += part.length; }',
    '  if (size >= max) throw new RangeError("too large");',
    '  out.set([size >>> 8, size & 255], 0); return out;',
    '}',
    'const decoder = new TextDecoder("utf-8", {fatal:true});',
    'const bad: number = decoder.decode(join());'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[10, 2322]])
})

test('v2 instantiates interface predicates and retains earlier method overloads', t => {
  const source = [
    'interface Ok<T,E> { value:T; isOk(): this is Ok<T,E> }',
    'interface Err<T,E> { error:E; isOk(): this is Ok<T,E> }',
    'function read(x:Ok<number,string>|Err<number,string>):number {',
    '  if (x.isOk()) return x.value;',
    '  return x.error;',
    '}'
  ].join('\n')
  assert.deepEqual(project(t, source)('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[5, 2322]])
  const run = project(t, 'interface F { get(x:string):string; get(x:number):number } function read(f:F):number { return f.get("s") }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 traces the first unsupported annotation only when requested', t => {
  const dir = projectDirectory(t, '\nconst x: Missing = 1; const y: Missing = 2;')
  for (const flag of ['0', '1']) {
    const result = spawnSync(bin, ['check', '-p', dir, '--v2', '--json'], {
      encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '0', PULSEC_C_V2_TRACE_DECLINE: flag }
    })
    assert.equal(result.status, 2)
    const lines = result.stderr.split('\n').filter(line => line.startsWith('[v2-decline]'))
    assert.equal(lines.length, Number(flag))
    if (lines.length) assert.match(lines[0], /main\.ts:2:10 KindTypeReference unsupported annotation$/)
  }
})

test('v2 resolves mutually recursive forward class predicates with both type arguments', t => {
  const source = [
    'class Left<T,E> { constructor(readonly value:T) {} right(): this is Right<T,E> { return false; } }',
    'class Right<T,E> { constructor(readonly error:E) {} right(): this is Right<T,E> { return true; } }',
    'function read(x:Left<number,string>|Right<number,string>):number {',
    '  if (x.right()) return x.error;',
    '  return x.value;',
    '}'
  ].join('\n')
  assert.deepEqual(project(t, source)('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[4, 2322]])
})

test('v2 checks defaults and delayed class initializers against their declared types', t => {
  const run = project(t, [
    'class Config {',
    '  constructor(options?: { enabled?: boolean }) { this.set(true); }',
    '  set(flag: boolean = false): boolean { return flag; }',
    '}',
    'const bad: string = new Config().set();'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 checks generic arrows published through a cycle', t => {
  const run = project(t, 'import { read } from "./other"; export const id = <T,E>(value:T, ignored:E):T => value; const bad:string = read();', {
    'src/other.ts': 'import { id } from "./main"; export function read():number { return id(1, true); }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks generator yields and return types independently', t => {
  const run = project(t, 'class Stream { *items():Generator<number,string> { yield "oops"; return 1; } }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322, 2322])
})

test('v2 reports each declined file once and leaves supported files silent', t => {
  const dir = projectDirectory(t, 'export const x: Missing = 1; const a: Missing = 0;', {
    'src/other.ts': 'export const y: Missing = 2; const b: Missing = 0;',
    'src/good.ts': 'export const z = 3;'
  })
  const result = spawnSync(bin, ['check', '-p', dir, '--v2', '--json'], {
    encoding: 'utf8', env: { ...process.env, PULSEC_NATIVE_STATS: '0', PULSEC_C_V2_TRACE_DECLINE: '1' }
  })
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '[]\n')
  const files = result.stderr.trim().split('\n').filter(line => line.startsWith('[v2-decline]')).map(line => line.match(/^\[v2-decline\] .*\/([^/]+\.ts):1:\d+ KindTypeReference unsupported annotation$/)?.[1])
  assert.deepEqual(files.sort(), ['main.ts', 'other.ts'])
})

test('v2 follows inferred local callees and checks the resulting type', t => {
  const run = project(t, 'function outer() { return inner(); } function inner() { return 42; } const bad: string = outer();')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks map entries and contextual set construction', t => {
  const run = project(t, 'function read(m: Map<string,number>) { const seen: Set<string> = new Set(); for (const [k,v] of m) { seen.add(k); const bad: string = v; } }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 retains interface and enum identities through bare aliases', t => {
  const run = project(t, [
    'type A = I;',
    'interface I { x: number }',
    'enum E { A, B }',
    'type Alias = E;',
    'export function identity(x: E): Alias { return x; }',
    'export function invalid(v: {}): A { return v; }'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.line), [6])
})

test('v2 declines recursive promise unwrapping', t => {
  for (const type of ['Promise<P>', 'string | Promise<P>']) {
    const dir = projectDirectory(t, `type P = ${type}; async function f(p: P) { return await p; }`)
    const result = spawnSync(bin, ['check', '-p', dir, '--v2', '--json'], { timeout: 5000 })
    assert.equal(result.status, 2)
  }
})

test('v2 permits string methods on literal unions and checks nested returns', t => {
  const run = project(t, [
    'function outer(x: "a" | "b"): string {',
    '  function inner(s: string): number { return s; }',
    '  inner(x);',
    '  return x.toLowerCase();',
    '}'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[2, 2322]])
})

test('v2 reports the constraint when a generic return is incompatible', t => {
  const run = project(t, 'function reject<T extends number>(x:T):string { return x; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.code, r.message]), [
    [2322, "Type 'T' is not assignable to type 'string'.\n  Type 'number' is not assignable to type 'string'."]
  ])
})

test('v2 preserves reduced primitive aliases across interface inheritance', t => {
  for (const [before, optional, valid] of [[true, true, true], [false, true, false], [true, false, false], [false, false, true]]) {
    const alias = 'type AlgorithmName = "A" | (string & {});'
    const base = `interface Base { alg${optional ? '?' : ''}: AlgorithmName }`
    const run = project(t, [
      ...(before ? [alias, base] : [base, alias]),
      'interface Derived extends Base { alg: string }',
      `const result: Derived = { alg: ${valid ? '"B"' : '42'} };`
    ].join('\n'))
    assert.deepEqual(run('check', valid ? 0 : 1, '--v2', '--json').reports.map(r => r.code), valid ? [] : [2322])
  }
})

test('v2 checks typed array constructor properties', t => {
  const run = project(t, 'const bytes: Uint8Array = Uint8Array.prototype; const size: string = Uint8Array.BYTES_PER_ELEMENT;')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 separates static and instance overrides and checks derived Error constructors', t => {
  const run = project(t, [
    'class Failure extends Error {',
    '  static code: string = "base"; code: number = 1;',
    '  constructor(message?: string, options?: { cause?: unknown }) { super(message, options); this.name = this.constructor.name; }',
    '}',
    'class Child extends Failure { static override code: string = "child"; override code: number = 2; }',
    'const instance: string = new Child("bad").code;',
    'const tag: number = Child.code;'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[6, 2322], [7, 2322]])
})

test('v2 checks WebCrypto usage literals and optional tuple entries in returned records', t => {
  const run = project(t, [
    'interface Options { usages: KeyUsage[]; formats?: readonly [first: "raw" | "jwk", second?: "spki"] }',
    'function defaults(): Options { return { usages: ["encrypt", "decrypt"], formats: ["raw"] }; }',
    'const bad: KeyUsage = "read";'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[3, 2322]])
})

test('v2 checks typed arrow bodies after publishing their signatures in an import cycle', t => {
  const run = project(t, 'import { read } from "./other.js"; export interface Options { id: string } export const x: number = read({ id: "x" });', {
    'src/other.ts': 'import type { Options } from "./main.js"; type Read = (opts: Options) => number; export const read: Read = opts => opts.id;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks the resolved result of a WebCrypto signature', t => {
  const run = project(t, 'async function f(key: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<string> { return await crypto.subtle.sign("HMAC", key, data); }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 propagates signed shifts through async returns and nested initializers', t => {
  const run = project(t, 'export const x = 1 + (2 << 3); async function shifted(): Promise<string> { return x >> 2; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks named fields after nested tuple and rest destructuring', t => {
  const run = project(t, [
    'function f(tuple: [{ key: number; value: string }, boolean, number]): string {',
    '  const [{ key, ...rest }, , last] = tuple;',
    '  const valid: string = rest.value;',
    '  return key + last;',
    '}'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[4, 2322]])
})

test('v2 keeps a pending promise visible in its finally callback', t => {
  const run = project(t, [
    'async function f(input: Promise<number>): Promise<string> {',
    '  let active: Promise<number> | undefined;',
    '  const pending = (active = input.finally(() => { if (active === pending) active = undefined; }));',
    '  return await pending;',
    '}'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[4, 2322]])
})

test('v2 checks optional receiver narrowing and signed array offsets', t => {
  const run = project(t, [
    'function f(bytes?: Uint8Array): string {',
    '  return bytes?.byteLength ? bytes.subarray(bytes.byteLength >> 1).byteLength : 0;',
    '}'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322, 2322])
})

test('v2 preserves unused declarations during error recovery and declaration merging', t => {
  const run = project(t, [
    'export {};',
    'class Sample { read() { return this.missing; } }',
    'const fn: () => number = () => "bad";',
    'const value: Absent = 1;',
    'interface Item { id: number } interface Item { id: string }',
    'interface Used { a: number } interface Used { b: string }',
    'export function f(x: Used) { return x.a; }'
  ].join('\n'), {}, { compilerOptions: { strict: true, target: 'ES2022', types: [], noUnusedLocals: true } })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [
    [2, 6196], [2, 2339], [3, 6133], [3, 2322], [4, 6133], [4, 2304], [5, 6196], [5, 6196], [5, 2717]
  ])
})

test('v2 checks public parameter properties after a derived constructor prelude', t => {
  const run = project(t, [
    'export class Detail extends Error {',
    '  constructor(public input: number) {',
    '    const description = String(input);',
    '    super(description);',
    '  }',
    '}',
    'const bad: string = new Detail(1).input;'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[7, 2322]])
})

test('v2 rejects a missing super call after a derived constructor prelude', t => {
  const run = project(t, 'class Detail extends Error { constructor(public value: number) { const copy = value; } }')
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 resolves symbol queries and computed keys across modules', t => {
  const run = project(t, [
    'import { tag } from "./keys";',
    'export interface Tagged { [tag](): string }',
    'export type Value = ReturnType<Tagged[tag]>;',
    'const bad: Value = 1;'
  ].join('\n'), { 'src/keys.ts': 'export const tag = Symbol.for("tag"); export type tag = typeof tag;' })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[4, 2322]])
})

test('v2 validates recursive tuple and mapped type operands', t => {
  const source = [
    'type Tail<T extends readonly unknown[]> = T extends readonly [any, ...infer R] ? Tail<R> : [];',
    'type Common<A, B> = { [K in keyof A & keyof B]: [A[K], B[K]] };',
    'type Guard<T> = (value: unknown) => value is T;',
    'type Value<F> = F extends (value: any) => value is infer R ? R : never;'
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('B[K]', 'Missing[K]'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 diagnoses a recursive conditional instantiation only on the nonterminating branch', t => {
  const run = project(t, 'type Loop<T> = T extends string ? Loop<T> : T; type OK = Loop<number>; type Bad = Loop<"x">;')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.code, r.column]), [[2589, 83]])
})

test('v2 distinguishes 100 and 101 levels of structural comparison', t => {
  const tuples = (type, levels) => '['.repeat(levels) + type + ']'.repeat(levels)
  const records = (type, levels) => tuples(`{ x: ${type} }`, levels - 1)
  const arrays = (type, levels) => type + '[]'.repeat(levels)
  for (const nest of [tuples, records, arrays]) {
    const source = (levels, target) => `type A = ${nest('number', levels)}; type B = ${nest(target, levels)}; declare const a: A; const b: B = a;`
    assert.equal(project(t, source(100, 'number'))('check', 0, '--v2', '--json').stats.Unsupported, 0)
    const run = project(t, source(101, 'string'))
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.code, r.message]),
      [[2321, "Excessive stack depth comparing types 'A' and 'B'."]])
  }
})

test('v2 narrows a boolean discriminant on a constructor parameter property', t => {
  const run = project(t, `type State<T> = { done: true; result: T } | { done: false; result: undefined };
    const empty: State<never> = {done: false, result: undefined};
    class Task<K,T> {
      constructor(private key: K, private state: State<T>) {}
      result(other: T): T { if (this.state.done) return this.state.result; return other; }
      reset(): Task<K,T> { return new Task(this.key, empty); }
    }`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

for (const row of readFileSync(join(import.meta.dirname, 'path-map.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  test('v2 path mapping ' + row, t => {
    const [pattern, target, capture] = row.split('\t')
    const name = capture === 'nested' ? 'sub/item' : 'item'
    const suffix = pattern === 'suffix' ? '/api' : ''
    const spec = 'pkg/lib/' + name + suffix
    const key = pattern === 'exact' ? spec : 'pkg/lib/*' + suffix
    const path = './lib/' + (pattern === 'exact' ? name : '*') + '/entry'
    const paths = { 'pkg/*': ['./wrong'], [key]: target === 'first' ? [path, './wrong'] : ['./missing', path] }
    const run = project(t, `import { n } from '${spec}'; const x: string = n;`, {
      [`lib/${name}/entry.ts`]: 'export const n: number = 1;',
      'wrong.ts': 'export const n = "wrong";'
    }, { compilerOptions: { strict: true, target: 'ES2022', paths } })
    const { reports, stats } = run('check', 1, '--v2', '--json')
    assert.equal(stats.Unsupported, 0)
    assert.deepEqual(reports.map(r => r.code), [2322])
  })
}

const classicJsx = { compilerOptions: { strict: true, target: 'ES2022', jsx: 'react', jsxFactory: 'h', jsxFragmentFactory: 'Fragment' }, include: ['src/**/*.tsx'] }
const jsxDeclarations = `export {};
declare function h(...args: any[]): any;
declare const Fragment: string;
declare global {
  namespace JSX {
    interface Element { node: number }
    interface IntrinsicElements { 'x-tag': { title: string; content?: JSX.Element }; div: {} }
    interface ElementChildrenAttribute { content: {} }
    interface IntrinsicAttributes { key?: string }
  }
}
`
test('v2 classic JSX checks custom attributes and nested children', t => {
  const run = project(t, '', { 'src/view.tsx': jsxDeclarations + 'const view: JSX.Element = <x-tag title={42}><div /></x-tag>;' }, classicJsx)
  const { reports, stats } = run('check', 1, '--v2', '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => [r.code, r.line, r.column, r.related[0].code, r.related[0].column]), [[2322, 12, 34, 6500, 46]])
})
test('v2 classic JSX checks fragments and function components', t => {
  const run = project(t, '', { 'src/view.tsx': jsxDeclarations + `
function Label(props: { text: string }): JSX.Element { return <x-tag title={props.text} />; }
const view: JSX.Element = <><Label text="ok" key="id" /><div /></>;` }, classicJsx)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 resolves active DOM event bases and redundant reference directives', t => {
  const run = project(t, `/// <reference lib="dom" />
interface Toggle extends Event { readonly source: Element | null }
interface Init extends EventInit { source?: Element | null }
function nameOf(event: Toggle): string { return event.type; }
function check(event: Toggle): number { return event.bubbles; }
const options: Init = { cancelable: true };`, {}, {
    compilerOptions: { strict: true, target: 'ES2022', lib: ['es2022', 'dom'] }
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})
test('v2 declines inactive library and path reference directives', t => {
  for (const directive of ['lib="dom"', 'path="./types.d.ts"']) {
    const run = project(t, '/// <reference ' + directive + ' />\nconst n = 1;', {}, {
      compilerOptions: { strict: true, target: 'ES2022', lib: ['es2022'] }
    })
    assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 checks an ambient event constructor and its instance', t => {
  const run = project(t, `export {};
interface Toggle extends Event { readonly source: Element | null }
declare var Toggle: { prototype: Toggle; new (type: string, init?: Init): Toggle };
interface Init extends EventInit { source?: Element | null }
const event = new Toggle("open");
const wrong: number = event.type;`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})
test('v2 classic JSX uses a leading pragma and factory namespace before global JSX', t => {
  const run = project(t, '', { 'src/view.tsx': `/** @jsx createElement */
export {};
declare function createElement(...args: any[]): any;
declare namespace createElement.JSX {
  interface Element { node: number }
  interface IntrinsicElements { div: {} }
}
declare global { namespace JSX { interface Element { other: string } } }
const view: { node: number } = <div />;` }, classicJsx)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 maps inherited CSS property names after omitting methods', t => {
  const run = project(t, `type Style = { [K in keyof Omit<CSSStyleDeclaration, 'item' | 'removeProperty'>]?: string | number | null | undefined };
interface Props extends Style { cssText?: string | null }
const good: Props = { marginTop: 20, cssText: null };
function check(style: Props): boolean { return style.marginTop; }`, {}, {
    compilerOptions: { strict: true, target: 'ES2022', lib: ['es2022', 'dom'] }
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 follows DOM element heritage for generic defaults and member access', t => {
  const run = project(t, `interface Target<T extends EventTarget = SVGElement> { current: T }
function read(t: Target<HTMLDivElement>): string { return t.current.tagName; }
function invalid(t: Target<SVGElement>): number { return t.current.tagName; }`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[3, 2322]])
})

test('v2 checks forward generic interface bases in declaration files', t => {
  const run = project(t, 'import { data } from "./lib"; const bad: number = data.value;', {
    'src/lib.d.ts': 'export interface Row<T> extends Base<T> { id: number }\ninterface Base<T> { value: T }\nexport declare const data: Row<string>;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})
test('v2 declines circular generic interface bases', t => {
  const run = project(t, 'export {};', {
    'src/lib.d.ts': 'export interface A<T> extends B<T> {}\ninterface B<T> extends A<T> {}'
  })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

{
  // tscがエラーにする形。v2は診断を実装していないので、受理せずtscへ回す(終了コード2)。
  const strictReturns = { compilerOptions: { strict: true, target: 'ES2022', types: [], noImplicitReturns: true } }
  const unsound: [string, string, Record<string, string>?, object?][] = [
    ['TS2367 literal', "export const f = (a: 'a' | 'b'): boolean => a === 'c';"],
    ['TS2367 narrowed', "export function f(a: 'x' | 'y'): boolean { if (a === 'x') { return a === 'y'; } return false; }"],
    ['TS2322 invariant', 'interface Cell<T> { get: () => T; set: (v: T) => void } export const f = (c: Cell<string>): Cell<string | number> => c;'],
    ['TS2706', 'export interface P<A = string, B> { a: A; b: B }'],
    ['TS2302', 'export class C<T> { static v: T | undefined; }'],
    ['TS2677', "export const g = (v: string): v is number => v === 'a';"],
    ['TS2448', 'export const a = b; const b = 1;'],
    ['TS2417', "class A { static s(): number { return 1; } } export class B extends A { static s(): string { return ''; } }"],
    ['TS2415', 'class A { a = 1 } export class B extends A { private a = 2; }'],
    ['TS2684', 'function f(this: { a: number }): number { return this.a; } export const n = f();'],
    ['TS1345', 'const v = (): void => {}; if (v()) { } export {};'],
    ['TS2704', 'export const f = (o: { readonly a?: number }): boolean => delete o.a;'],
    ['TS2774', 'const g = (): boolean => true; export function f(): number { if (g) { return 1; } return 2; }'],
    ['TS2310', "import type { A } from './a'; export interface B extends A { b: number }",
      { 'src/a.ts': "import type { B } from './main'; export interface A extends B { a: number }" }],
    ['TS7030', 'export const f = (b: boolean) => { if (b) { return 1; } };', {}, strictReturns]
  ]
  for (const [name, source, files, config] of unsound)
    test('v2 never accepts a program tsc rejects: ' + name, t => {
      assert.ok(project(t, source, files, config)('check', 2, '--v2', '--json').stats.Unsupported >= 1)
    })
  // 上の検査の隣にある正しい形。辞退が広がりすぎていないことを確かめる。
  const sound: [string, string, Record<string, string>?, object?][] = [
    ['overlapping literals', "export const f = (a: 'a' | 'b'): boolean => a === 'b';"],
    ['covariant interface', 'interface Source<T> { get: () => T } export const f = (c: Source<string>): Source<string | number> => c;'],
    ['trailing type parameter default', 'export interface P<A, B = string> { a: A; b: B }'],
    ['instance member type parameter', 'export class C<T> { v: T | undefined; }'],
    ['deferred use before const', 'export function f(): number { return b; } const b = 1;'],
    ['shadowed use before const', 'export function f(b: number): number { return b; } const b = 1; export const c = b;'],
    ['optional callback test', 'export function f(cb?: () => void): number { if (cb) { return 1; } return 2; }'],
    ['cross-module base', "import type { A } from './a'; export interface B extends A { b: number }",
      { 'src/a.ts': "import type { B } from './main'; export interface A { next: B | null }" }],
    ['every path returns', 'export const f = (b: boolean) => { if (b) { return 1; } return 2; };', {}, strictReturns]
  ]
  for (const [name, source, files, config] of sound)
    test('v2 still accepts the valid counterpart: ' + name, t => {
      assert.equal(project(t, source, files, config)('check', 0, '--v2', '--json').stats.Unsupported, 0)
    })
}

test('v2 instantiates a generic base across an ambient import cycle', t => {
  const run = project(t, 'import { x } from "./derived"; const wrong: number = x.value;', {
    'src/derived.d.ts': 'import { Base } from "./base"; export interface Row<T> extends Base<T> { id: number } export declare const x: Row<string>;',
    'src/base.d.ts': 'import { Row } from "./derived"; export interface Base<T> { value: T } export type Item = Row<string>;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves forward indexed members with interface defaults', t => {
  const run = project(t, 'interface Entry<T = string> { alias: Entry["value"]; value: T } function read(e: Entry<number>): number { return e.alias; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves a constraint referencing a later type parameter', t => {
  const run = project(t, `interface Box<T> { value: T }
type Data<X extends Box<T>, T extends EventTarget = EventTarget> = X;
export {};`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks inherited and own fields of active DOM event types', t => {
  const run = project(t, 'function read(ev: MouseEvent): string { return ev.type; } function bad(ev: MouseEvent): boolean { return ev.clientX; }')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 extracts the DOM parser input type from its method parameters', t => {
  const run = project(t, "type Html = Parameters<DOMParser['parseFromString']>[0]; const bad: Html = 0;")
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 imports a JSX namespace through a declaration factory alias', t => {
  const run = project(t, '', {
    'src/ui.d.ts': `export namespace Types {
  export interface Element { node: number }
  export interface IntrinsicElements { div: { title: string } }
}
export function h(...args: any[]): any;
export namespace h { export import JSX = Types; }`,
    'src/view.tsx': 'import { h } from "./ui"; const view: {node: number} = <div title="ok" />; const bad: string = view.node;'
  }, classicJsx)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 merges an ambient abstract class with its generic interface', t => {
  const run = project(t, 'import { Component } from "./ui"; function f(c: Component<string>): string { c.mount(); return c.props; } function bad(c: Component<number>): string { return c.props; }', {
    'src/ui.d.ts': 'export interface Component<P = {}> { mount(): void } export abstract class Component<P> { constructor(props?: P); props: P; abstract render(): string; }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves global type names from export as namespace', t => {
  const run = project(t, 'import { x } from "./ui"; const value: ui.Data = x; const bad: string = value.length;', {
    'src/ui.d.ts': 'export as namespace ui; export type Data = ArrayLike<string>; export declare const x: Data;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 selects JSX props using required attributes and literal values', t => {
  const run = project(t, '', {
    'src/view.tsx': `function h(): void {}
declare namespace JSX {
  interface Element {}
  interface IntrinsicElements { a: { href: string, role: 'link' } | { href?: never, role: 'button' } }
}
const first = <a href="x" role="link" />;
const second = <a role="button" />;`
  }, classicJsx)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks destructured parameters in an inferred subclass override', t => {
  const run = project(t, 'import { Base } from "./ui"; class Derived extends Base<{name: string}> { render({name}: {name: string}) { return name; } }', {
    'src/ui.d.ts': 'export interface Base<P> {} export abstract class Base<P> { constructor(props?: P); abstract render(props: P): string; }'
  })
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 scans directives independently of declaration diagnostics in TSX', t => {
  const run = project(t, '', {
    'src/main.tsx': `// @ts-expect-error
const invalid: string = 1;
class X implements { id: string } {}
const duplicate = 1;
const duplicate = 2;`
  }, classicJsx)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2500, 2451, 2451])
})

test('v2 narrows nullable values in the true arm of a conjunction', t => {
  const run = project(t, 'function clamp(x: number, y: number | null | undefined): number { return y != null && x > y ? y : x; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 types callback defaults and iteration over readonly array entries', t => {
  const run = project(t, `function map<T>(items: readonly T[], get: (value: T, index: number) => T = x => x): T[] {
  const out: T[] = [];
  for (const [i, item] of items.entries()) out.push(get(item, i));
  return out;
}
const bad: string = map([1])[0];`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks string and number library results in array callbacks', t => {
  const run = project(t, `function ordered(items: readonly string[]): string[] {
  return items.slice().sort((a: string, b: string) => a.localeCompare(b));
}
const text: string = Math.random();
const score: number = 'abc'.substring(0, 1);`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322, 2322])
})

test('v2 infers the same indexed argument across repeated generic reads', t => {
  const run = project(t, `function same<T>(a: T, b: T): boolean { return Object.is(a, b); }
function compare<T>(a: T, b: T, key: keyof T): boolean { return same(a[key], b[key]); }`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks unseeded reductions and string replacement callbacks', t => {
  const run = project(t, `function max(xs: readonly number[]): number { return xs.reduce((a, b) => Math.max(a, b, 0)); }
function upper(text: string): string { return text.replace(/a/g, ch => ch.toUpperCase()); }
const wrong: number = upper('abc');`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks numeric index signatures and omitted for initializers', t => {
  const run = project(t, `interface Sequence { [index: number]: bigint; length: number }
function first(xs: Sequence): bigint {
  let i = 0;
  for (; i < xs.length; i++) { return xs[i]; }
  return xs[0];
}`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks typed rest callbacks and generic promise executors', t => {
  const run = project(t, `function later<T>(item: T): Promise<T> { return new Promise<T>(resolve => resolve(item)); }
function wrap<T extends any[], R>(fn: (...args: T) => R): (...args: T) => R {
  return (...args: T): R => fn(...args);
}`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 respects readonly fields initialized in the constructor', t => {
  const run = project(t, `class Limit {
  readonly remaining: number;
  constructor(readonly maximum: number) {
    if (maximum <= 0) throw new Error('invalid');
    this.remaining = maximum;
  }
}
const limit = new Limit(2);
limit.remaining = 3;`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2540])
})

test('v2 checks calls through unions with different arities', t => {
  const run = project(t, `function choose<T>(test: boolean, fn: (n: number) => T, value: T): T {
  const get = test ? fn : () => value;
  return get(1);
}`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 types indexed array map and optional filter callbacks', t => {
  const run = project(t, `function indices(xs: readonly string[]): number[] {
  return xs.map((item, index) => index + item.length);
}
function filter(xs: readonly number[]): number[] {
  return xs?.filter(x => !!x);
}
const bad: string = indices(['x'])[0];`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks every callable union member when applying an argument list', t => {
  const run = project(t, `function run(fn: ((a: number) => string) | ((a: string) => string), args: any[]): string {
  const wrong: number = fn.apply(null, args as any);
  return fn.apply(null, args as any);
}`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks a delayed closure against a later typed local', t => {
  const run = project(t, `function run(n: number): number {
  const first = (value: number): number => next(value);
  const next = (value: number): number => value + 1;
  return first(n);
}`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks array length writes and iterates arrays mixed with iterables', t => {
  const run = project(t, `function collect(items: string[] | Iterable<string>, output: string[]): void {
  output.length = 0;
  for (const item of items) output.push(item);
}`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})
test('v2 keeps bigint arithmetic separate from number arithmetic', t => {
  const source = 'function step(x: bigint): bigint { let y = 0n; y += x * BigInt(2); return y > 0n ? y / 2n : -1n; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('2n', '2'))('check', 2, '--v2')
  project(t, source, {}, { compilerOptions: { strict: true, target: 'ES2019', types: [] } })('check', 2, '--v2')
})
test('v2 checks typed array construction and ambient values', t => {
  const source = 'export {}; declare let size: number; function make<T>(x: T): T[] { const a = new Array<T>(size); a[0] = x; return a; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('size: number', 'size: boolean'))('check', 2, '--v2')
})
test('v2 checks array callbacks and bigint defaults in the function body', t => {
  const source = 'function sort(xs: readonly bigint[], step = 1n): bigint[] { return xs.slice().sort((a,b) => a < b * step ? -1 : 1); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('b * step', 'b * 1'))('check', 2, '--v2')
})
test('v2 supports ambient global queries and binary object guards', t => {
  const source = 'export {}; declare let root: typeof globalThis; const alias: typeof globalThis = root || globalThis; function view(x: unknown) { return ArrayBuffer.isView(x) && !(x instanceof DataView); }'
  project(t, source)('check', 0, '--v2')
})
test('v2 checks array callbacks through generic wrappers', t => {
  const src = 'function map<T>(xs: readonly T[], f: (v: T) => unknown): T[] { return xs.slice(); } function wrap<U>(xs: U[], f: (v: U) => unknown): U[] { return map(xs, f); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('(v: U)', '(v: string)'))('check', 2, '--v2')
})
test('v2 supports ambient DOM constructor aliases and typeof switch arms', t => {
  const src = 'const C: typeof globalThis.DOMException = globalThis.DOMException; class E extends C { constructor() { super("error"); } } function size(x: unknown): number { switch (typeof x) { case "string": return x.length; case "number": return x; default: return 0; } }'
  project(t, src)('check', 0, '--v2')
})
test('v2 checks nested empty arrays and map entries', t => {
  const source = 'function rows(xs: string[], end = xs.length): string[][] { const m = new Map<string, number>([["n", end]]); return [[]]; }'
  project(t, source)('check', 0, '--v2')
})
test('v2 checks string and numeric library methods', t => {
  const source = 'function format(x: string): string { return Array.from(x.trimStart()).reverse().join("").padStart(Math.pow(2, 3), "0"); }'
  project(t, source)('check', 0, '--v2')
})
test('v2 distinguishes endless loops from reachable breaks', t => {
  const source = 'function f(x: boolean): number { while (true) { if (x) return 1; } }'
  project(t, source)('check', 0, '--v2')
  assert.deepEqual(project(t, source.replace('return 1', 'break'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2355])
})
test('v2 checks Iterator.from helpers against the active library', t => {
  const source = 'function f<T>(it: Iterator<T>, cb: (x: T, i: number) => boolean): boolean { return Iterator.from(it).some(cb); }'
  const config = { compilerOptions: { strict: true, target: 'ESNext', lib: ['ESNext'], types: [] } }
  project(t, source, {}, config)('check', 0, '--v2')
  project(t, source.replace('i: number', 'i: string'), {}, config)('check', 2, '--v2')
  project(t, source)('check', 2, '--v2')
})
test('v2 checks DataView offsets and numeric array buffers', t => {
  const source = 'function read(): number { const a = new Int32Array([1,2]); const v = new DataView(a.buffer); v.setInt32(0, 2); return ~v.getUint32(0) ^ 1; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('getUint32(0)', 'getUint32(false)'))('check', 2, '--v2')
})

test('v2 compares callback aliases inside parameter and result types', t => {
  const src = 'type Sink<T> = (x: T) => boolean; type Op = (emit: Sink<number>) => Sink<number>; function use<T>(x:T, op:Op):T {return x;} function f(op:(emit: Sink<number>) => Sink<number>):number {return use(1,op);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('emit: Sink<number>) => Sink<number>):number', 'emit: Sink<string>) => Sink<number>):number'))('check', 2, '--v2')
})

test('v2 preserves generic projections and casing assertions', t => {
  project(t, 'function f<T extends Record<string,any>, K extends keyof T>(x:T):Pick<T,K> {const r = {} as Pick<T,K>; return r;}')('check', 0, '--v2')
  project(t, 'function f<T extends string>(x:T):Capitalize<T> {return x.toUpperCase() as Capitalize<T>;}')('check', 0, '--v2')
})

test('v2 checks each delayed closure after binding captured constants', t => {
  const src = 'function f(signal?:AbortSignal):void { const a=()=>{ clearTimeout(id); }; const b=()=>{ clearTimeout(id); }; if(signal?.aborted) return; const id=1; a(); b(); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('id=1', 'id=false'))('check', 2, '--v2')
})

test('v2 checks recursive string alias constraints after completing the alias', t => {
  const source = 'type Join<S extends string> = S extends `${infer H}_${infer T}` ? `${Lowercase<H>}${Capitalize<Join<T>>}` : Lowercase<S>;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Lowercase<S>', '{x:number}'))('check', 2, '--v2')
})

test('v2 checks optional abort event listener options', t => {
  const src = 'function f(signal?:AbortSignal):void {const off=()=>{signal?.removeEventListener("abort",off);}; signal?.addEventListener("abort",off,{once:true});}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('once:true', 'once:1'))('check', 2, '--v2')
})

test('v2 checks key ownership across generic wrappers', t => {
  const src = 'function pick<T extends Record<string,any>, K extends keyof T>(x:T, keys:readonly K[]):Pick<T,K> {return {} as Pick<T,K>;} function f<T extends Record<string,any>, K extends keyof T>(x:T, keys:readonly K[]):Pick<T,K> {return pick(x,keys);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('keys:readonly K[]', 'keys:K[]'))('check', 2, '--v2')
})

test('v2 checks rest elements forwarded with a generic array', t => {
  const src = 'function append<T>(xs:readonly T[], ...items:T[]):T[] {return items;} function wrap<T>(xs:readonly T[], ys:T[]):T[] {return append(xs,...ys);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('ys:T[]', 'ys:number[]'))('check', 2, '--v2')
})

test('v2 checks partial writes through keyof', t => {
  const src = 'function f<T extends Record<string,number>>(obj:T, key:keyof T):Partial<T> {const out:Partial<T>={}; out[key]=obj[key]; return out;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('=obj[key]', '="bad"'))('check', 2, '--v2')
})

test('v2 narrows the common predicate of overloaded guards', t => {
  const src = 'function list(x?:any):x is any[]; function list<T>(x?:any):x is any[]; function list(x?:any):x is any[] {return Array.isArray(x);} function f<T>(x:T):number {if (list(x)) return x.length; return 0;}'
  project(t, src)('check', 0, '--v2')
})

test('v2 checks FlatArray assertions and numeric depth defaults', t => {
  const src = 'function f<T,D extends number=1>(x:T, depth=1 as D):FlatArray<T[],D> {Math.floor(depth); return x as FlatArray<T[],D>;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('1 as D', 'false as D'))('check', 2, '--v2')
  project(t, src, {}, {compilerOptions:{target:"ES2018",lib:["ES2018"],strict:true,types:[]}})('check', 2, '--v2')
})

test('v2 validates properties attached to returned functions', t => {
  const src = 'interface F { (x:number):number; clear:()=>void; } function make():F {const f=function (x:number) {return x;}; const clear=()=>{}; f.clear=clear; return f;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('f.clear=clear;', ''))('check', 2, '--v2')
  project(t, src.replace('return x;', 'return false;'))('check', 2, '--v2')
})

test('v2 checks explicit map parameters and one level of FlatArray substitution', t => {
  const src = 'function flat<T,D extends number=1>(xs:readonly T[], depth=1 as D):Array<FlatArray<T[],D>> {return [];} function f<T>(xs:T[][]):T[] {return flat(xs.map((x:T[], i:number)=>x));}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('i:number', 'i:string'))('check', 2, '--v2')
})

test('v2 checks explicit type arguments before forwarding a spread', t => {
  const src = 'function first<T,K>(x:T,k:K,...rest:number[]):T {return x;} function f<U>(x:U,ns:number[]):U {return first<U,string>(x,"key",...ns);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('ns:number[]', 'ns:string[]'))('check', 2, '--v2')
})

test('v2 tracks unique symbols on function declarations', t => {
  const src = 'export function f():number {return 1;} const tag:unique symbol=Symbol("tag"); f.tag=tag; const x:typeof tag=f.tag;'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('f.tag=tag;', ''))('check', 2, '--v2')
})

test('v2 validates the signal used to remove an event listener', t => {
  const src = 'function f(s?:AbortSignal):void {const c=new AbortController(); s?.addEventListener("abort",()=>c.abort(),{once:true,signal:c.signal});}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('signal:c.signal', 'signal:c'))('check', 2, '--v2')
})

test('v2 relates arrays to ArrayLike and map entries to Iterable', t => {
  const src = 'function f(xs:readonly string[], m:Map<number,string>):void {const x:ArrayLike<string>=xs; const y:Iterable<[number,string]>=m.entries();}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('ArrayLike<string>', 'ArrayLike<boolean>'))('check', 2, '--v2')
  project(t, src.replace('[number,string]', '[string,string]'))('check', 2, '--v2')
})

test('v2 resolves later module constants only in function bodies', t => {
  const src = 'export function rank(x:number):boolean {return x === rankValue;} const rankValue=1;'
  project(t, src)('check', 0, '--v2')
  project(t, src, {}, { compilerOptions: { strict: true, noUnusedLocals: true, target: 'ES2022', types: [] } })('check', 0, '--v2')
  project(t, 'const x=rankValue; const rankValue=1;')('check', 2, '--v2')
})

test('v2 checks typed array union members and mixed numeric ordering', t => {
  const src = 'function render(xs:Uint8Array|BigInt64Array):string {return xs.length ? xs.join(",") : "";} function lt(a:number|bigint,b:number|bigint):boolean {return a<b;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('BigInt64Array', 'ArrayBuffer'))('check', 2, '--v2')
})

test('v2 compares mapped projections independently of the bound key name', t => {
  const src = 'type Value<X> = X extends Iterator<infer V> ? V : never; function f<T extends Iterator<unknown>[]>(x:{[I in keyof T]:Value<T[I]>}):{[K in keyof T]:Value<T[K]>} {return x;}'
  project(t, src)('check', 0, '--v2')
})

test('v2 compares separate aliases of the same exclusion', t => {
  const src = 'type A<T> = Exclude<T, false | 0>; type B<T> = Exclude<T, false | 0>; function f<T>(xs:A<T>[]):B<T>[] {return xs;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('false | 0', 'false | 1'))('check', 2, '--v2')
})

test('v2 substitutes iterator element types in rest tuples', t => {
  const src = 'type Elem<X>=X extends Iterator<infer V>?V:never; declare function zip<T extends Iterator<unknown>[]>(...xs:T):{[K in keyof T]:Elem<T[K]>}; function f<T,U>(a:Iterator<T>,b:Iterator<U>):[T,U] {return zip(a,b);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace(':[T,U]', ':[U,T]'))('check', 2, '--v2')
})

test('v2 checks fixed arguments against a target rest element', t => {
  const src = 'function f(x: string, y: string): number {return x.length+y.length;} const g: (...args: string[]) => number = f;'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('args: string', 'args: number'))('check', 2, '--v2')
})

test('v2 handles direct recursive returns and callable length', t => {
  project(t, 'function f(x: boolean) {if (x) return true; return f(true);} const n: number = f.length;')('check', 0, '--v2')
})

test('v2 checks declared map callback results', t => {
  const src = 'function f(xs: string[]): number[] {return xs.map((x): number => x.length);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('x.length', 'x'))('check', 2, '--v2')
})

test('v2 forwards variadic tuples between equivalent mapped array aliases', t => {
  const src = 'type A<T extends unknown[]> = {[K in keyof T]: Array<T[K]>}; type B<T extends unknown[]> = {[I in keyof T]: Array<T[I]>}; declare function unzip<T extends unknown[]>(x: ReadonlyArray<[...T]>): A<T>; function f<T extends unknown[]>(x: ReadonlyArray<[...T]>): B<T> {const n: number = x[0].length; const r = unzip(x); r[0][0] = x[0][0]; return r;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('Array<T[I]>', 'Array<number>'))('check', 2, '--v2')
})

test('v2 preserves the key domain of record constraints in intersections', t => {
  const src = 'function f<T extends Record<PropertyKey, any>, S extends Record<PropertyKey, any>>(x: T): T & S {return x;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replaceAll('PropertyKey', 'string'))('check', 2, '--v2')
  project(t, src.replaceAll('any', 'unknown'))('check', 2, '--v2')
})

test('v2 narrows void callback results after an undefined check', t => {
  project(t, 'function check(fn: () => boolean | void): boolean {const x = fn(); if (x !== undefined) return x; return false;}')('check', 0, '--v2')
})

test('v2 checks rest callbacks passed through array destructuring', t => {
  const src = 'function run(...fs: Array<(...args: any[]) => any>) {const [first, ...tail] = fs; return first.apply(null, tail);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('Array<(...args: any[]) => any>', 'Array<number>'))('check', 2, '--v2')
})

test('v2 checks numeric date construction and mutable regexp state', t => {
  const src = 'function copy(d: Date, r: RegExp) {const re = new RegExp(r.source, r.flags); re.lastIndex = r.lastIndex; return new Date(d.getTime());}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('new Date(d.getTime())', 'new Date(true)'))('check', 2, '--v2')
})

test('v2 checks inherited array methods and optional properties', t => {
  const src = 'interface Group extends Array<number> {active?: boolean;} function add(group: Group, value: number) {group.active = true; group.push(value); return group.length;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('value: number', 'value: string'))('check', 1, '--v2')
})

test('v2 checks iterator factories on iterables', t => {
  project(t, 'function next(xs: Iterable<unknown>) {const iterator = xs[Symbol.iterator](); const step = iterator.next(); return step.done;}')('check', 0, '--v2')
})

test('v2 checks code point conversions and their optional results', t => {
  const src = 'function encode(s: string): string {const cp = s.codePointAt(0); return cp === undefined ? String.fromCharCode(0) : String.fromCodePoint(cp);}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('fromCodePoint(cp)', 'fromCodePoint(s)'))('check', 2, '--v2')
})

test('v2 checks XOR assignments inside loops without an update clause', t => {
  const src = 'function sum(xs: number[]) {let x = 0; for (let i = 0; i < xs.length;) {x ^= xs[i]; i++;} return x;}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('number[]', 'bigint[]'))('check', 2, '--v2')
  project(t, src.replace('let x', 'const x'))('check', 2, '--v2')
})

test('v2 checks segmenter availability and granularity', t => {
  const src = "function words(s: string) {const it = new Intl.Segmenter('en', {granularity: 'word'}); return it.segment(s);}"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace("'word'", "'invalid'"))('check', 2, '--v2')
  project(t, src.replace('segment(s)', 'segment(1)'))('check', 2, '--v2')
  project(t, src, {}, {compilerOptions: {strict: true, target: 'ES2020', types: []}})('check', 2, '--v2')
})

test('v2 preserves earlier exclusions on the false branch of a disjunction', t => {
  const src = "function keys(v: unknown) {if (v === null || typeof v !== 'object' || Array.isArray(v)) return 0; return Reflect.ownKeys(v).length;}"
  project(t, src)('check', 0, '--v2')
})

test('v2 limits output parameters to covariant interface members', t => {
  project(t, 'export interface View<out T> {readonly data: T;}')('check', 0, '--v2')
  project(t, 'export interface View<out T> {readonly put: (item: T) => void;}')('check', 2, '--v2')
  project(t, 'function read<out T>(item: T): T {return item;}')('check', 2, '--v2')
})

test('v2 preserves an optional generic callback across recursive calls', t => {
  const src = 'type Fn = <A, B extends keyof A>(a: A, b: B, value: A[B]) => any; function pass<T>(v: T, done: boolean, fn?: Fn): T {if (!done) return pass(v, true, fn); return v;}'
  project(t, src)('check', 0, '--v2')
})

test('v2 validates variance through recursive interface imports', t => {
  for (const [variance, bound, cyclic] of [
    ['out', false, false], ['in', true, true], ['in out', true, true],
    ['in', false, false], ['out', true, true], ['in out', false, true], ['in out', true, false]
  ]) {
    const item = 'export interface Item { n: number; }'
    const prefix = cyclic ? 'import type { Item } from "./item";' : item
    const files = cyclic ? {'src/item.ts': 'import type { View } from "./main"; export interface Item { n: number; view?: View<Item>; }'} : {}
    const fields = (variance === 'out' ? '' : 'put: (x: T) => void;') + (variance === 'in' ? '' : 'value: T;')
    project(t, prefix + `export interface View<${variance} T${bound ? ' extends Item' : ''}> { ${fields} }`, files)('check', 0, '--v2')
  }
  project(t, 'export interface Bad<in T> { value: T; }')('check', 2, '--v2')
  project(t, 'export interface Bad<in T> { get: () => T; }')('check', 2, '--v2')
})

test('v2 resolves a forward function query and checks quoted object methods', t => {
  project(t, 'export interface Source { read: typeof read; } export function read(): number { return 1; }')('check', 0, '--v2')
  project(t, "export const obj = { '~run'(n: number): number {return n;} };")('check', 0, '--v2')
  const { reports } = project(t, "export const obj = { '~run'(): number {return 'bad';} };")('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 checks a projected property under a named conditional constraint', t => {
  const src = "interface Shape { value: string } type Values<T extends Record<string, unknown>> = { [K in keyof T]: T[K] extends Shape ? T[K]['value'] : never };"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace("'value'", "'missing'"))('check', 2, '--v2')
})

test('v2 checks both parts of an overload against a tuple rest parameter', t => {
  const src = "function collect(x: string, y: number): void; function collect(...args: [string, ...number[]]): void {}"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('x: string', 'x: boolean'))('check', 2, '--v2')
  project(t, src.replace('y: number', 'y: string'))('check', 2, '--v2')
})

test('v2 compares input and invariant parameters in the declared directions', t => {
  const sink = 'interface Sink<in T> { put: (x: T) => void } '
  project(t, sink + 'function f(x: Sink<unknown>): Sink<number> { return x; }')('check', 0, '--v2')
  project(t, sink + 'function f(x: Sink<number>): Sink<unknown> { return x; }')('check', 2, '--v2')
  project(t, sink.replace('in T', 'in out T') + 'function f(x: Sink<unknown>): Sink<number> { return x; }')('check', 2, '--v2')
})

test('v2 substitutes earlier arguments in recursive constraints', t => {
  const pair = 'interface Pair<T, U extends T> { next: Pair<T, U> }'
  project(t, pair)('check', 0, '--v2')
  project(t, pair.replace('Pair<T, U>', 'Pair<U, T>'))('check', 2, '--v2')
  project(t, pair.replace('Pair<T, U>', 'Pair<string, U>'))('check', 2, '--v2')
})

test('v2 checks contextual quoted methods on returned generic objects', t => {
  for (const async of [false, true]) {
    const result = async ? 'Promise<number>' : 'number'
    const src = `interface Box<T> { value: T; '~run': (n: T) => ${result} }
      function make(): Box<number> { return { value: 1, ${async ? 'async ' : ''}'~run'(n) { return this.value + n; } }; }`
    project(t, src)('check', 0, '--v2')
    const { reports } = project(t, src.replace('this.value + n', "'bad'"))('check', 1, '--v2', '--json')
    assert.deepEqual(reports.map(r => r.code), [2322])
  }
})

test('v2 preserves exported generic functions referenced inside a generic interface', t => {
  const src = 'interface Item<T> { create: typeof create; value: T } export function create<T>(value: T): Item<T> { return { create, value }; }'
  project(t, src)('check', 0, '--v2')
})

test('v2 checks callback constraints with nested generic aliases', t => {
  const src = 'interface Box<out T> { value: T } type Fn<T> = string | ((x: T) => string); interface C<T extends Fn<Box<number>>> { fn: T } type A = C<Fn<Box<unknown>>>;'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('Box<unknown>', 'Box<string>'))('check', 2, '--v2')
})

test('v2 checks each interpolated value and both static template fragments', t => {
  const src = 'interface Label<T extends number> { text: `n=${T}!` } function make(n: number): Label<number> { return { text: `n=${n}!` }; }'
  project(t, src)('check', 0, '--v2')
  for (const bad of ['x=${n}!', 'n=${n}?', 'n=${false}!'])
    project(t, src.replace('n=${n}!', bad))('check', 2, '--v2')
})

test('v2 contextually checks a generic factory with an omitted receiver property', t => {
  const src = "interface Model { x: number; read: (n: number) => number } function fill<T extends Model>(obj: Omit<T,'x'> & ThisType<T>): T { return obj as T; } function make(): Model { return fill({ read(n) { return this.x + n; } }); }"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('this.x + n', "'bad'"))('check', 1, '--v2')
})

test('v2 distinguishes projected record keys from a concrete index signature', t => {
  const src = "function build<T extends readonly string[], V>(keys: T, value: V) {\n  const result: Record<T[number], V> = {};\n  return result;\n}"
  const { reports } = project(t, src)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.column, r.code, r.message]), [
    [2, 9, 2322, "Type '{}' is not assignable to type 'Record<T[number], V>'."]
  ])
  project(t, src.replace('  const', '  // @ts-expect-error\n  const'))('check', 0, '--v2')
  project(t, src.replace('T[number]', 'string[][number]'))('check', 0, '--v2')
})

test('v2 maps a rest tuple of keys into a regular expression', t => {
  const src = "const lengths = { a: 1, b: 2 } as const; type Key = keyof typeof lengths; function pattern(keys: [Key, ...Key[]]): RegExp { return RegExp(keys.map(k => `x{${lengths[k]}}`).join('|'), 'u'); }"
  project(t, src)('check', 0, '--v2')
})

test('v2 projects numeric access and map callbacks over mutable and readonly arrays', t => {
  const src = 'type List<T> = T[] | Readonly<T[]>; function read(xs: List<number>): number { return xs[0]; } function map(xs: List<number>): number[] { return xs.map(x => x + 1); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('): number {', '): string {'))('check', 1, '--v2')
  project(t, src.replace('x + 1', 'x.missing()'))('check', 2, '--v2')
})

test('v2 infers a generic argument through an optional application', t => {
  const src = 'interface Box<out T> { value: T } declare function read<T>(x?: Box<T>): T; function get(x?: Box<number>): number { return read(x); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('): number {', '): string {'))('check', 1, '--v2')
})

test('v2 narrows a truthy unknown before checking object membership', t => {
  const src = "function has(x: unknown) { if (x && typeof x === 'object') return 'key' in x; return false; }"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('x && ', ''))('check', 2, '--v2')
})

test('v2 distinguishes a required tuple from an optional undefined property', t => {
  const src = 'interface A { items?: undefined; value: number } interface B { items: [string, ...string[]]; value: string } function f(x: A | B): number { if (x.items) return x.value.length; return x.value; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('value.length', 'value'))('check', 1, '--v2')
})

test('v2 recognizes undefined even under an error directive', t => {
  const { reports } = project(t, '// @ts-expect-error\nconst value = undefined;')('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2578])
})

test('v2 enumerates keys of a narrowed object without assuming an index signature', t => {
  const src = "function keys(x: unknown): string[] { const names: string[] = []; if (x && typeof x === 'object') { for (const k in x) names.push(k); } return names; }"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('names.push(k)', 'names.push(x[k])'))('check', 2, '--v2')
})

test('v2 follows a numeric projection inside a generic return type', t => {
  const src = 'interface Item<out T> { value: T } type List<T> = T[] | Readonly<T[]>; type ElementOf<A extends List<unknown>> = A[number]; function read(xs: List<number>): Item<ElementOf<List<number>>> { return { value: xs[0] }; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('value: xs[0]', 'value: false'))('check', 2, '--v2')
})

test('v2 checks async map callback bindings and awaited results', t => {
  for (const [input, params, result] of [
    ['string[]', 'value, index', 'index'],
    ['[string, number][]', '[key, value]', 'value']
  ]) {
    const source = `async function f(xs: ${input}) {
      const rows = await Promise.all(xs.map(async (${params}) => { return ${result}; }));
      const n: number = rows[0];
    }`
    assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
    assert.equal(project(t, source.replace('n: number', 'n: string'))('check', 1, '--v2', '--json').reports[0].code, 2322)
  }
})

test('v2 tracks indexed writes before Promise.all and declines escaping arrays', t => {
  for (const type of ['number', 'string']) {
    const other = type === 'number' ? 'string' : 'number'
    for (const write of ['', 'const alias = xs; alias[1] = b;', 'xs[1] = b;']) {
      for (const valid of [true, false]) {
        const target = valid ? 'number | string' : other
        const source = `async function f(a: Promise<${type}>, b: Promise<${other}>) {
          const xs = [];
          xs[0] = a;
          ${write}
          const rows = await Promise.all(xs);
          const value: ${target} = rows[0];
        }`
        const status = write.includes('alias') ? 2 : valid ? 0 : 1
        const { stats, reports } = project(t, source)('check', status, '--v2', '--json')
        assert.equal(stats.Unsupported, Number(status === 2))
        if (status === 1) assert.equal(reports[0].code, 2322)
      }
    }
  }
})

test('v2 checks union writes and preserves positional types in async map', t => {
  const source = `interface A { readonly path?: [string, ...string[]] }
    interface B { readonly path?: [string, ...string[]] }
    async function f(items: (A | B)[]) {
      const rows = await Promise.all(items.map(async (item, i) => [i, item] as const));
      for (const [i, item] of rows) {
        const index: number = i;
        if (item.path) item.path.unshift("x");
        else item.path = ["x"];
      }
    }`
  const { reports } = project(t, source)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2540])
  assert.equal(project(t, source.replace('else item.path', 'else // @ts-expect-error\n item.path'))('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 checks overriding methods after a generic spread', t => {
  const source = `interface Job<T> { value: T; run: (x: T) => T }
    function wrap<T>(job: Job<T>): Job<T> {
      return { ...job, run(x) { return x; } };
    }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('return x;', 'return missing;'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks a projected array result through a mutable mapped type', t => {
  const source = `interface Item<T> { value: T }
    type Value<T extends Item<unknown>> = T['value'];
    type Values<T extends Item<unknown>[]> = { -readonly [K in keyof T]: Value<T[K]> };
    function values(xs: number[]): Values<Item<number>[]> { return xs; }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('xs: number[]', 'xs: string[]'))('check', 1, '--v2', '--json').reports[0].code, 2322)
})

test('v2 checks keys in optional map deletion', t => {
  const source = 'function clear(m: Map<string, number> | undefined, key: string) { m?.delete(key); }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('key: string', 'key: number'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 declines untracked writes around Promise.all', t => {
  for (const extra of ['xs[1] = "later";', 'const set = () => { xs[1] = "later"; };']) {
    const source = `async function f(p: Promise<number>) {
      const xs = [];
      xs[0] = p;
      const rows = await Promise.all(xs);
      ${extra}
      const n: number = rows[0];
    }`
    assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 projects the element types of a union of arrays', t => {
  const source = 'type Items = string[] | number[]; function f(x: string) { const v: Items[number] = x; }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('x: string', 'x: boolean'))('check', 1, '--v2', '--json').reports[0].code, 2322)
})

test('v2 checks async map does not treat the third parameter as an index', t => {
  const source = 'async function f(xs: string[]) { const ys = xs.map(async (x, i, array: number) => array); }'
  assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 preserves Promise.all tuple positions next to any', t => {
  const source = `async function f(a: any, b: Promise<number>) {
    const rows = await Promise.all([a, b]);
    const n: number = rows[1];
  }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('n: number', 'n: string'))('check', 1, '--v2', '--json').reports[0].code, 2322)
})

test('v2 checks both branches when inheriting a method receiver', t => {
  const source = `interface Job<T> { value: T; run: (x: number) => number }
    function wrap(job: Job<string> | Job<number>): Job<string | number> {
      return { ...job, run(x) { return x; } };
    }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('Job<string | number>', 'Job<string>'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks optional includes against every possible array element type', t => {
  const source = 'function f(xs: number[] | [number, ...number[]] | undefined) { return xs?.includes(1); }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('xs: number[]', 'xs: string[]'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 narrows optional array properties in conditional expressions', t => {
  const source = `function f(config?: { items?: string[] }) {
    const values = config?.items ? config.items.map(x => x.length) : [];
    const n: number = values[0];
  }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('n: number', 'n: string'))('check', 1, '--v2', '--json').reports[0].code, 2322)
})

test('v2 consumes an expected JSON.stringify overload error for a mixed replacer', t => {
  const source = `function stringify(x: unknown, replacer: ((k: string, v: any) => any) | string[]) {
    return JSON.stringify(x,
      // @ts-expect-error
      replacer, 2);
  }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 reads nested indexed projections on a rest tuple', t => {
  const source = `interface Item<T> { readonly types?: { issue: T } }
    type Issue<T extends Item<{message: string}>> = NonNullable<T['types']>['issue'];
    function f<T extends Item<{message: string}>>(xs: [Issue<T>, ...Issue<T>[]]) {
      const ys: [Issue<T>, ...Issue<T>[]] = xs;
      const text: string = ys[0].message;
    }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace('text: string', 'text: number'))('check', 1, '--v2', '--json').reports[0].code, 2322)
})

test('v2 checks a nested property after removing undefined from an indexed access', t => {
  const source = `interface Item<T> { readonly types?: { issue: T } }
    type Issue<T extends Item<{message: string}>> = NonNullable<T['types']>['issue'];
    function f<T extends Item<{message: string}>>(x: {message: string}): Issue<T> { return x; }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = source.replace('x: {message: string}', 'x: {message: number}')
  assert.equal(project(t, bad)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 preserves element types when iterating fixed and aliased tuples', t => {
  for (const shape of ['[number, number]', 'readonly [number, number]', 'Wrap<number[]>', 'Wrap<readonly number[]>']) {
    for (const valid of [true, false]) {
      const source = `type Wrap<T> = T | Readonly<T>;
        function visit(xs: ${shape}) {
          for (const x of xs) { const y: ${valid ? 'number' : 'string'} = x; }
        }`
      const { reports } = project(t, source)('check', valid ? 0 : 1, '--v2', '--json')
      assert.deepEqual(reports.map(r => r.code), valid ? [] : [2322])
    }
  }
})

test('v2 checks push against the uniform element of a rest tuple', t => {
  const source = 'function append(xs: [number, ...number[]]) { xs.push(1); }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = source.replace('push(1)', 'push(false)')
  assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 does not use an unreachable mapped value as a dictionary element', t => {
  const source = `interface Dictionary { [key: string]: number }
    type Values<T extends Dictionary> = { [K in keyof T]: K extends keyof T ? never : T[K] }[keyof T];
    const value: Values<Dictionary> = 1;`
  const result = project(t, source)('check', 2, '--v2', '--json')
  assert.equal(result.stats.Unsupported, 1)
})

test('v2 checks a method inherited from a generic spread', t => {
  const source = `interface Model { run(n: number): number }
    function copy<T extends Model>(source: T): Model {
      return { ...source, run(n) { return n; } };
    }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = source.replace('return n;', 'return "wrong";')
  const result = project(t, bad)('check', 1, '--v2', '--json')
  assert.deepEqual(result.reports.map(r => r.code), [2322])
})

for (const [scope, kind, invalid] of [
  ['exported', 'constant', false], ['local', 'type', false],
  ['exported', 'function', true], ['exported', 'type', true],
  ['local', 'constant', true], ['local', 'function', false]
]) {
  test(`v2 checks ${scope} namespace ${kind} (invalid=${invalid})`, t => {
    const body = `namespace Kit {
      type Private = number;
      export type Item = Private;
      export const version = { major: 4, patch: 7 as number } as const;
      export function read(x: Item): number { return x; }
    }`
    const files = scope === 'local' ? {} : {
      'src/lib.ts': 'export ' + body,
      'src/barrel.ts': 'export * from "./lib.js";'
    }
    const prefix = scope === 'local' ? body : 'import { Kit } from "./barrel.js";'
    const value = kind === 'function' ? 'Kit.read(1)' : kind === 'constant' ? 'Kit.version.patch' : 'item'
    const source = prefix + ` const item: Kit.Item = 1; const result: ${invalid ? 'string' : 'number'} = ${value};`
    const run = project(t, source, files)
    assert.deepEqual(run('check', invalid ? 1 : 0, '--v2', '--json').reports.map(r => r.code), invalid ? [2322] : [])
  })
}

test('v2 forwards both spaces through a namespace barrel', t => {
  const run = project(t, 'import { api } from "./barrel.js"; const x: api.Item = api.make(); const bad: string = x.value;', {
    'src/barrel.ts': 'export * as api from "./api.js";',
    'src/api.ts': 'export interface Item { value: number } export function make(): Item { return {value: 1}; }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves a later interface default and narrows initialized constructor parameters', t => {
  const run = project(t, `export interface Use<T = Later> { item: T }
    export interface Later<T = string> { data: T }
    class Doc {
      args: string[];
      constructor(args: string[] = [], flag: number = 0) { this.args = args; }
    }
    function read(x: Use): number { return x.item.data; }`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 preserves fluent this through an abstract generic base', t => {
  const source = `export abstract class Base<T = string> {
      abstract read(): T;
      chain(): this { return this; }
    }
    class Text extends Base<string> {
      read(): string { return "ok"; }
      size(): number { return 1; }
    }`
  const run = project(t, source + 'const wrong: string = new Text().chain().size();')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  project(t, source + 'new Base<string>();')('check', 2, '--v2')
})

test('v2 checks merged generic namespaces and common interface ancestors', t => {
  const run = project(t, `export interface Schema<T> { data: Schema.Data<T> }
    export declare namespace Schema {
      export interface Data<T> { value: T }
      export interface Left<T> extends Data<T> { left: string }
      export interface Right<T> extends Data<T> { right: number }
    }
    export interface Both<T> extends Schema.Left<T>, Schema.Right<T> {}
    function read(x: Both<string>): number { return x.value; }`)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 expands finite template products and resolves computed literal keys', t => {
  const run = project(t, 'type A = "x" | "y"; type B = "a" | "b"; type Tag = `${A}_${B}`; const key = "~tag"; type Row = { [key]: Tag }; const good: Row = { "~tag": "x_b" }; const bad: Tag = "x_c";')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 infers a map function expression and permits truthy filter callbacks', t => {
  const run = project(t, 'const values: string[] = ["a"]; const out = values.filter(x => x).map(function (x) { return x.repeat(2); }); const bad: number = out[0];')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 instantiates an inherited generic property before checking the override', t => {
  const source = `export interface Inner<T> { value: T }
    export interface Derived<T> extends Inner<T> { name: string }
    export interface Base<T> { data: Inner<T> }
    export interface Child<T> extends Base<T> { data: Derived<T> }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('data: Derived<T>', 'data?: Derived<T>'))('check', 2, '--v2')
})

test('v2 merges namespace blocks without publishing private aliases', t => {
  const lib = `export namespace Kit { type Private = string; export type Name = Private; export const name = "a"; }
    export namespace Kit { export function read(): Name { return name; } }`
  const files = { 'src/kit.ts': lib }
  const run = project(t, 'import { Kit } from "./kit.js"; const wrong: number = Kit.read();', files)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  project(t, 'import { Kit } from "./kit.js"; type Hidden = Kit.Private;', files)('check', 2, '--v2')
})

test('v2 publishes a value-only namespace and checks its body', t => {
  const source = 'export namespace Kit { export function read(): string { return 1; } }'
  assert.deepEqual(project(t, source)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves generic interface defaults through a cyclic namespace import', t => {
  const run = project(t, 'import type * as api from "./api.js"; export interface Item { field: api.Pair }', {
    'src/api.ts': 'import type { Item } from "./main.js"; export interface Pair<T = string, U = T> { first: T; second: U; parent?: Item } export function read(x: Pair): number { return x.second; }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 maps nonempty literal tuples to identity records in namespace calls', t => {
  const source = `export namespace Kit {
    export const tags = <T extends string, U extends [T, ...T[]]>(xs: U): { [K in U[number]]: K } => { throw 0; };
  }
  const tags: { a: "a"; b: "b" } = Kit.tags(["a", "b"]); const bad: number = tags.a;`
  assert.deepEqual(project(t, source)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 exports a literal record together with its keyof type', t => {
  const files = { 'src/kinds.ts': 'export const Kind = { a: "a", b: "b" } as const; export type Kind = keyof typeof Kind;' }
  const run = project(t, 'import { Kind } from "./kinds.js"; const ok: Kind = Kind.a; const wrong: Kind = "c";', files)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 binds exported intersections before cyclic imports use them', t => {
  const run = project(t, 'import type { Issue } from "./issues.js"; export interface Item { issue: Issue }', {
    'src/issues.ts': 'import type { Item } from "./main.js"; export type Issue = { parent?: Item } & { message: string };'
  })
  run('check', 0, '--v2')
})

test('v2 resolves a forward alias with an omitted type argument', t => {
  project(t, 'export interface Result { value: Box } export type Box<T = string> = { item: T };')('check', 0, '--v2')
})

test('v2 preserves tuple key order in diagnostics for exported identity records', t => {
  const run = project(t, 'import { Kind } from "./kinds.js"; const ok: Kind = Kind.a; const wrong: Kind = "c";', {
    'src/kit.ts': 'export namespace Kit { export const tags = <T extends string, U extends [T, ...T[]]>(xs: U): { [K in U[number]]: K } => { throw 0; }; }',
    'src/kinds.ts': 'import { Kit } from "./kit.js"; export const Kind = Kit.tags(["a", "b"]); export type Kind = keyof typeof Kind;'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.message), [`Type '"c"' is not assignable to type '"a" | "b"'.`])
})

test('v2 preserves getter results alongside optional tuple elements', t => {
  for (const [annotation, element, target] of [
    ['', 'number?', 'number'],
    [': number', 'value?: number', 'string'],
    [': number', 'number?', 'string'],
    ['', 'value?: number', 'string'],
    [': number', 'value?: number', 'number']
  ]) {
    const run = project(t, [
      `const args: [${element}] = [];`,
      `class Box { value = 1; get current()${annotation} { return this.value; } }`,
      `const result: ${target} = new Box().current;`
    ].join('\n'))
    const errors = target === 'string'
    assert.deepEqual(run('check', +errors, '--v2', '--json').reports.map(r => [r.line, r.code]), errors ? [[3, 2322]] : [])
  }
})

test('v2 checks paired accessors and object defaults on methods', t => {
  const run = project(t, [
    'interface Options { path: string[] }',
    'class Box {',
    '  value = 0;',
    '  get current() { return this.value; }',
    '  set current(input: number) { this.value = input; }',
    '  read(options: Options = { path: [] }): number { return this.current; }',
    '}',
    'const bad: string = new Box().read();'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[8, 2322]])
})

test('v2 validates key subsets through Pick aliases and conditional guards', t => {
  const run = project(t, [
    'type Without<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>>;',
    'type Fields<T extends { key: string }> = { [P in keyof Without<T, "key">]: T[P] };',
    'type Value<T> = "value" extends keyof T ? T["value"] : never;'
  ].join('\n'))
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 resolves forward string enum members without losing their identities', t => {
  const run = project(t, [
    'interface Item { kind: Kind.A }',
    'enum Kind { A = "a", B = "b" }',
    'const ok: Kind.A = Kind.A;',
    'const label: string = Kind.B;',
    'const wrong: Kind.A = Kind.B;'
  ].join('\n'))
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 completes a local ReturnType alias after inferring the function result', t => {
  const run = project(t, [
    'function make() { return { value: 1 }; }',
    'type Built = ReturnType<typeof make>;',
    'const wrong: Built = { value: "x" };'
  ].join('\n'))
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  assert.deepEqual(reports[0].related.map(r => [r.code, r.line, r.column]), [[6500, 1, 28]])
})

test('v2 checks anonymous default functions with nullable parameter defaults', t => {
  const run = project(t, 'import make from "./make"; const wrong: string = make();', {
    'src/make.ts': 'export default function (input: string | null = null): number { return 1; }'
  })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 reports the declared type for an invalid optional tuple element', t => {
  const run = project(t, 'const args: [number?] = ["bad"];')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.message),
    ["Type 'string' is not assignable to type 'number'."])
})

test('v2 resolves InstanceType for numeric typed array constructors', t => {
  const run = project(t, 'const bytes: InstanceType<typeof Uint8Array> = new Uint8Array(4);')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 binds a type parameter inside its own generic constraint', t => {
  const run = project(t, 'interface Box<T> { value: T } declare function read<T extends Box<T>>(x: T): T;')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 resolves optional mapped callbacks with an indexed return', t => {
  const run = project(t, 'declare function compute<T>(f: { [K in keyof T]?: (x: T) => T[K] }): T;')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects missing types in recursive bounds and mapped callbacks', t => {
  for (const source of [
    'declare function read<T extends Missing<T>>(x: T): T;',
    'declare function compute<T>(f: { [K in keyof T]?: (x: T) => Missing<K> }): T;'
  ]) {
    assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 checks mixed string and number indexes in either order', t => {
  for (const fields of ['[key: string]: string | number; [n: number]: string', '[n: number]: string; [key: string]: string | number']) {
    const run = project(t, `type Table = { ${fields} }; const bad: Table[number] = 1;`)
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(d => d.code), [2322])
  }
  project(t, 'type Bad = { [key: string]: string; [n: number]: number };')('check', 2, '--v2')
})

test('v2 retains a nullable record after assigning an empty default', t => {
  const run = project(t, 'interface Options<T> { flag?: boolean; item?: T } function run(options?: Options<any> | null) { const { flag } = (options ??= {}); return flag; }')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks the result of JSON.stringify with a null replacer and indentation', t => {
  const run = project(t, 'const bad: number = JSON.stringify({ a: 1 }, null, 2);')
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(d => d.code), [2322])
})

test('v2 checks rest tuple prefixes against a readonly constraint', t => {
  const source = 'interface List<T extends Readonly<[string, ...string[]]>> { items: T }'
  project(t, source + ' type Valid = List<Readonly<[string, string, ...string[]]>>;')('check', 0, '--v2')
  project(t, source + ' type Invalid = List<Readonly<[string, number, ...string[]]>>;')('check', 2, '--v2')
})

test('v2 checks generic application members against structural bounds', t => {
  const declarations = `
    interface Base { id: string }
    interface Detail<T> extends Base { value: T }
    interface Source<T = Detail<number>> { data: T }
    interface Container<T extends { data: Base }> { item: T }
  `
  project(t, declarations + 'declare function wrap<T extends Source>(x: T): Container<T>;')('check', 0, '--v2')
  project(t, declarations + 'type Invalid = Container<Source<{ id: number }>>;')('check', 2, '--v2')
})

test('v2 substitutes generic defaults in dependent members', t => {
  const run = project(t, `
    interface Pair<A, B> { first: A; second: B }
    interface Box<T, U = Pair<T, string>> { value: U }
    declare const box: Box<number>;
    const bad: string = box.value.first;
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(d => d.code), [2322])
})

test('v2 checks push with calls as both receiver and argument', t => {
  const source = 'function list(): string[] { return []; } function value(): string { return "ok"; } list().push(value());'
  assert.deepEqual(project(t, source.replace('string[]', 'number[]'))('check', 1, '--v2', '--json').reports.map(d => d.code), [2345])
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 accepts Set.has and WeakSet.has in conditions', t => {
  for (const source of [
    'function check(keys: string[], key: string) { const keySet = new Set(keys); if (keySet.has(key)) { keySet.delete(key); } }',
    'const seen = new WeakSet<object>([Object.prototype, Error.prototype]); function check(proto: object) { if (!seen.has(proto)) { seen.add(proto); } }',
  ]) {
    assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  }
})

test('v2 checks a WeakSet initializer containing built-in prototypes', t => {
  const run = project(t, 'const instances = new WeakSet<object>([Object.prototype, Error.prototype]); const contains = (value: object): boolean => instances.has(value);')
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
  project(t, 'const invalid = new WeakSet<string>(["a"]);')('check', 2, '--v2')
})

test('v2 follows input variance through generic record fields', t => {
  const prefix = 'interface Payload<T> { value: T } interface Handler<T> { run(x: Payload<T>): void } '
  project(t, prefix + 'interface Sink<in T> { handler: Handler<T> }')('check', 0, '--v2')
  project(t, prefix + 'interface Bad<in T> { payload: Payload<T> }')('check', 2, '--v2')
})

test('v2 checks explicit receivers in contextual object methods', t => {
  const source = 'interface Receiver { message: string } const obj: { get(): string } = { get(this: Receiver) { return this.message; } };'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('this.message', 'this.missing'))('check', 1, '--v2')
})

test('v2 infers never arrays in nested object fields', t => {
  project(t, 'const obj = { issues: [] }; const xs: string[] = obj.issues;')('check', 0, '--v2')
})

test('v2 checks descriptor setter arity after removing the receiver', t => {
  const source = 'Object.defineProperty({}, "x", { get() { return 1; }, set(this: object, value: unknown) {} });'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value: unknown', 'a: number, b: number'))('check', 2, '--v2')
})

test('v2 substitutes projected keys inside Exclude bounds', t => {
  const source = 'type Select<T extends { def: object }, K extends Exclude<keyof T["def"], "skip">> = K; interface Schema { def: { id: number; skip: string } } type Result = Select<Schema, "id">;'
  project(t, source)('check', 0, '--v2')
  for (const key of ['skip', 'missing'])
    project(t, source.replace('"id"', JSON.stringify(key)))('check', 2, '--v2')
})

test('v2 retains a forwarding getter type in a generic constraint', t => {
  const source = 'interface Data<T> { load: () => T } class Box<T extends object> { data!: Data<T>; get value() { return this.data.load(); } } type Wrap<T extends object> = T; type Value<B extends Box<{id: number}>> = Wrap<B["value"]>;'
  project(t, source)('check', 0, '--v2')
})

test('v2 checks nested projections of a conditional rest argument', t => {
  const source = 'type Input<T> = T extends { meta: { input: any } } ? T["meta"]["input"] : unknown; interface Box<T> { meta: { input: T } } type F<A extends Box<unknown[]>> = (...args: Input<A>) => void;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('unknown[]', 'number'))('check', 2, '--v2')
})

test('v2 validates every element of a union of excluded keys', t => {
  const source = 'type Select<T, K extends Exclude<keyof T, "skip">> = K; interface Schema { id: number; name: string; skip: boolean } type Result = Select<Schema, "id" | "name">;'
  project(t, source)('check', 0, '--v2')
  for (const key of ['skip', 'missing'])
    project(t, source.replace('"name"', JSON.stringify(key)))('check', 2, '--v2')
})

test('v2 validates both halves of remapped dictionary merges', t => {
  const prefix = 'type Dict = { [k: string]: number }; type Merge<A extends object, B extends object> = keyof A & keyof B extends never ? A & B : { [K in keyof A as K extends keyof B ? never : K]: A[K] } & { [K in keyof B]: B[K] }; interface Box<T extends Dict> { data: T } '
  project(t, prefix + 'type Good<X extends Dict, Y extends Dict> = Box<Merge<X, Y>>;')('check', 0, '--v2')
  project(t, prefix + 'type Bad<X extends Dict, Y extends { [k: string]: string }> = Box<Merge<X, Y>>;')('check', 2, '--v2')
})

test('v2 checks annotated regexp exports in cycles before and after linking', t => {
  for (const name of ['a', 'z']) {
    const run = project(t, `import {pattern} from "./${name}"; export function read(): RegExp { return pattern; }`,
      { [`src/${name}.ts`]: 'import "./main"; export const pattern: RegExp = /test/;' })
    run('check', 0, '--v2')
  }
})

test('v2 resolves key-constrained dictionary aliases in array bounds', t => {
  const source = 'interface Holder<T> { data: T } type Dict = { [key: string]: number }; type Entry<K extends string> = Holder<{ [P in K]: number } & Dict>; interface List<A extends readonly Entry<string>[]> { items: A } type View<K extends string, A extends readonly Entry<K>[]> = List<A>;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Entry<K>[]', 'Holder<{ bad: string }>[]'))('check', 2, '--v2')
})

test('v2 checks finite string record fields and rejects wrong values', t => {
  const source = 'const record: Record<"a" | "b", number> = { a: 1, b: 2 }; const n: number = record.b;'
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('b: 2', 'b: "bad"'))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 forwards a typed default import by name in a cycle', t => {
  const run = project(t, 'import { read } from "./bridge"; export function f(): number { return read(); }', {
    'src/bridge.ts': 'import read from "./impl"; export { read };',
    'src/impl.ts': 'import "./main"; const read: () => number = () => 1; export default read;'
  })
  run('check', 0, '--v2')
})

test('v2 rejects hidden output positions under generic applications', t => {
  for (const field of ['value: Promise<T>', 'value: Set<T>', '[key: number]: T']) {
    project(t, `interface Data<T> { ${field} } interface Invalid<in T> { data: Data<T> }`)('check', 2, '--v2')
  }
})

test('v2 rejects incompatible concrete callback inputs', t => {
  const source = 'interface Sink<T> { put: (value: T) => void } type Use<T extends Sink<unknown>> = T; type Bad = Use<Sink<string>>;'
  project(t, source)('check', 2, '--v2')
  const inherited = source.replace('type Use', 'interface Child<T> extends Sink<T> {} type Use').replace('Use<Sink<string>>', 'Use<Child<string>>')
  project(t, inherited)('check', 2, '--v2')
  project(t, inherited.replace('Child<string>', 'Child<unknown>'))('check', 0, '--v2')
})

test('v2 rejects incompatible dictionary aliases in contravariant wrappers', t => {
  const source = 'interface Holder<in T> { put: (value: T) => void } type Dict = { [key: string]: number }; type Entry<K extends string> = Holder<{ [P in K]: number } & Dict>; interface List<A extends readonly Entry<string>[]> { items: A } type View<K extends string, A extends readonly Entry<K>[]> = List<A>;'
  project(t, source)('check', 2, '--v2')
})

test('v2 keeps inferred default callbacks callable inside the implementation', t => {
  const source = 'function apply<T>(x: T, map = (value: T) => value) { return map(x) }'
  project(t, source)('check', 0, '--v2')
})

test('v2 narrows the same indexed read on the right of a disjunction', t => {
  const source = `
    interface Bounds { low?: number | bigint; high?: number | bigint }
    function compare(b: Bounds, k: "low" | "high", value: number | bigint): boolean {
      return b[k] === undefined || value > b[k]
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('> b[k]', '> b["high"]'))('check', 2, '--v2')
})

test('v2 checks optional option spreads with an explicit required field', t => {
  const source = `
    interface Options { value: string; label?: string }
    function use(options: Options): string { return options.value }
    function run(value: string, options?: Omit<Options, "value">): string {
      return use({ ...options, value })
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('label?:', 'label:'))('check', 1, '--v2')
})

test('v2 retains a property after initializing it with nullish assignment', t => {
  project(t, `
    interface Options { items?: number[] }
    function add(o: Options, x: number): void {
      o.items ??= []
      if (!o.items.includes(x)) o.items.push(x)
    }`)('check', 0, '--v2')
})

test('v2 checks explicit array arguments on generic factory calls', t => {
  const source = `
    function create<T>(make: () => T): T { return make() }
    function list<U>(): U[] { return create<U[]>(() => []) }`
  project(t, source)('check', 0, '--v2')
})

test('v2 reads the shared element type of independently instantiated arrays', t => {
  project(t, `
    interface Entry<T> { value: T; path: string[] }
    function first(e: Entry<number> | Entry<string>): string { return e.path[0] }
  `)('check', 0, '--v2')
})

test('v2 checks annotated map entries before dependent arrow functions', t => {
  const source = `
    const replacements: Map<string, string> = new Map([["a", "b"]])
    const replace = (s: string): string => replacements.get(s) ?? s`
  project(t, source)('check', 0, '--v2')
})

test('v2 narrows optional fields in contextual conditional object spreads', t => {
  project(t, `
    interface Options { values?: string[] }
    const update = (o: Options): Options =>
      o.values && !o.values.includes("a") ? { ...o, values: [...o.values, "a"] } : o
  `)('check', 0, '--v2')
})

test('v2 preserves closed record aliases through callback substitution', t => {
  project(t, `
    type Tree = { children?: Tree[]; [key: string]: unknown }
    type Visit<T> = (tree: Tree, value: T) => void
    function use(visit: Visit<string>): void {}
    function pass(visit: Visit<string>): void { use(visit) }
  `)('check', 0, '--v2')
})

test('v2 checks required fields after spreading unknown dictionary entries', t => {
  const source = `
    interface Options { label: string; enabled?: boolean }
    function use(o: Options): string { return o.label }
    function run(options: Record<string, unknown>, label: string): string {
      return use({ ...options, label })
    }`
  project(t, source)('check', 0, '--v2')
})

test('v2 checks generic record fields in inferred overload returns', t => {
  const source = `
    type Result<T> = { items: T[]; ok: boolean }
    function make<T>(x: T): Result<T>
    function make<T>(x: T) { return { items: [x], ok: true } }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('ok: true', 'ok: 42'))('check', 2, '--v2')
})

test('v2 reads length and maps an array union with an empty tuple', t => {
  project(t, `
    function copy(xs: string[] | []): string[] {
      if (xs.length) return xs.map(x => x)
      return []
    }`)('check', 0, '--v2')
})

test('v2 projects required argument fields from generic interfaces', t => {
  const source = `
    interface Box<T> { items: T[]; name: string }
    function read(box: { name: string }): string { return box.name }
    function run<T>(box: Box<T>): string { return read(box) }`
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('name: string }', 'name: number }'))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 reads a common array field across conditional alias branches', t => {
  const source = `
    type Tree<T, U> = T extends string ? { values: U[] } : { values: U[]; extra?: T }
    function append<T, U>(tree: Tree<T, U>, value: U): void { tree.values.push(value) }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('values: U[]; extra', 'other: U[]; extra'))('check', 2, '--v2')
})

test('v2 checks template alias arguments under an indexed conditional guard', t => {
  const source = 'type FormatValue<T> = T extends undefined ? "" : T; type Strings<A extends unknown[]> = { [K in keyof A]: A[K] extends string ? `${FormatValue<A[K]>}` : never };'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('extends string ?', 'extends object ?'))('check', 2, '--v2')
})

test('v2 retains the declared bound of a refined conditional key', t => {
  const source = `
    interface Box<T> { data: { id: T } }
    interface Flag { flag: true }
    type Value<T> = T extends { data: { id: any } } ? T["data"]["id"] : unknown
    type Lookup<K extends Box<string>> = K extends Flag ? Partial<Record<Value<K>, boolean>> : Record<Value<K>, boolean>`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Box<string>', 'Box<object>'))('check', 2, '--v2')
})

test('v2 checks callable interfaces with distributive never inputs', t => {
  const source = `
    type Input<T> = T extends any ? { value: T } : never
    interface Sink<T> { (input: Input<T>): string }
    interface Base<T> { sink?: Sink<never> }
    interface Derived<T> extends Base<T> { sink?: Sink<string>; data: T }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Sink<never>', 'Sink<number>'))('check', 2, '--v2')
})

test('v2 checks secondary generic bases and self-indexed constraints', t => {
  const source = `
    interface Root { id: string }
    interface Pair<out A, out B> extends Root { a: A; b: B }
    interface Extra { extra: number }
    interface Both<T> extends Extra, Pair<T, number> {}
    interface Parent<T> { pair: Pair<T, number> }
    interface Good<A> extends Parent<A> { pair: Both<A> }
    interface Wrap<A, B, T extends Pair<A, B>> { pair: T }
    interface View<T extends Pair<unknown, unknown>> extends Wrap<T["a"], T["b"], T> {}`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Both<A>', 'Both<boolean>'))('check', 2, '--v2')
})

test('v2 resolves local inferred results before dependent functions', t => {
  project(t, `
    const empty: symbol[] = []
    function normalize(xs: symbol[]) { return { keys: xs.length ? xs : empty } }
    type Normalized = ReturnType<typeof normalize>
    function count(input: Normalized) { return input.keys.length }
  `)('check', 0, '--v2')
})

test('v2 checks arguments on optional methods of any receivers', t => {
  const source = 'function run(o: any, key: string) { return o?.traits?.has(key) }'
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('has(key)', 'has(1 + true)'))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2365])
})

test('v2 declines stale property reads after replacing the receiver', t => {
  project(t, `
    interface Options { items?: number[] }
    function count(o: Options) { o.items ??= []; o = {}; return o.items.length }
  `)('check', 2, '--v2')
})

test('v2 resolves optional fields inherited through a flattened conditional alias', t => {
  const source = `
    type Identity<T> = T;
    type Flat<T> = Identity<{ [P in keyof T]: T[P] }>;
    type Nonempty<T> = keyof T extends never ? never : T;
    type Options<T> = Flat<Partial<Nonempty<T>>>;
    interface Config extends Options<{ count: number }> { name: string }
    const value: Config = { name: "ok" };
    const count: number | undefined = value.count;`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('number | undefined', 'string'))('check', 1, '--v2')
})

test('v2 distributes contextual object aliases over tagged records', t => {
  const source = `
    type Result<T> = T extends any ? T & { note?: string } : never;
    type Choice = { kind: "left", left: number } | { kind: "right", right: string };
    const value: Result<Choice> = { kind: "left", left: 1 };`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('left: 1', 'left: false'))('check', 1, '--v2')
})

test('v2 checks dictionary bounds in derived generic holders', t => {
  const source = `
    type Dict = { [key: string]: number };
    interface Base { name: string }
    interface Holder<T extends Dict> extends Base { data: T; next(): Holder<T> }
    type Entry<K extends string> = Holder<{ [P in K]: number } & Dict>;
    interface List<A extends readonly Entry<string>[]> { items: A }
    type View<K extends string, A extends readonly Entry<K>[]> = List<A>;`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('data: T', 'put: (input: T) => void'))('check', 2, '--v2')
})

test('v2 keeps the second interface contribution to nested projected keys', t => {
  const source = `
    interface A { info: { def: { left: string } } }
    interface B { info: { def: { right: string } } }
    type PickKey<T extends A & B, K extends keyof T["info"]["def"]> = K;
    type Use<T extends A & B> = PickKey<T, "left" | "right">;`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('"right"', '"missing"'))('check', 2, '--v2')
})

test('v2 uses secondary boolean literals when record tags coincide', t => {
  const source = `
    type Entry = { code: "x", inclusive?: true, values: number[] } | { code: "x", inclusive: false, values: [], indices: number[] };
    type Input<T> = T extends any ? T & { data: unknown } : never;
    const entry: Input<Entry> = { code: "x", data: 1, inclusive: false, values: [], indices: [1] };`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('indices: [1]', 'indices: ["bad"]'))('check', 1, '--v2')
})

test('v2 resolves constructor prototypes and verifies abstract calls', t => {
  const source = `
    abstract class Item {
      abstract read(value: number): string;
      constructor(input: number) {
        const proto = new.target.prototype;
        if (Object.setPrototypeOf) Object.setPrototypeOf(this, proto);
      }
      run(): string { return this.read(1); }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('this.read(1)', 'this.read(false)'))('check', 1, '--v2')
})

test('v2 checks an inferred getter against an implemented property', t => {
  const source = `
    interface Named { name: string }
    class Entry implements Named {
      value: string = "";
      get name() {
        if (!this.value) { this.value = "default"; }
        return this.value;
      }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('name: string', 'name: number'))('check', 2, '--v2')
})

test('v2 checks the replacer and result of JSON.stringify in a getter', t => {
  const source = `
    function replace(key: string, value: any): any { return value; }
    class Details {
      get message(): string { return JSON.stringify({ id: 1 }, replace, 2); }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('key: string', 'key: number'))('check', 2, '--v2')
})

test('v2 narrows a tagged record through a switch and a nested in guard', t => {
  const source = `
    type InputEventRecord = { tag: "text"; value: string | { prefix: string } | { suffix: string } } |
      { tag: "count"; count: number };
    function render(event: InputEventRecord): string {
      switch (event.tag) {
        case "text":
          if (typeof event.value === "object") {
            if ("prefix" in event.value) return event.value.prefix;
            return event.value.suffix;
          }
          return event.value;
        case "count": return event.count.toString();
        default: return "";
      }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('event.count.toString()', 'event.count'))('check', 1, '--v2')
})

test('v2 checks optional string dictionaries and finite required mapped keys', t => {
  const source = `
    type Key = "a" | "b";
    type Label = { value: string };
    const labels: { [k in "left" | "right"]: Label } = { left: { value: "L" }, right: { value: "R" } };
    const names: { [k in Key | (string & {})]?: string } = { a: labels.left.value };
    function lookupName(key: string): string { return names[key] ?? key; }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('a: labels.left.value', 'a: 42'))('check', 1, '--v2')
})

test('v2 checks each variant of a returned record with a union tag', t => {
  const source = `
    type Result = { state: "ok"; value: number } | { state: "dirty"; value: number } | { state: "stop" };
    function result(state: "ok" | "dirty" | "stop", value: number): Result {
      return { state, value };
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value: number):', 'value: string):'))('check', 1, '--v2')
})

test('v2 removes a promised branch after a generic predicate returns false', t => {
  const source = `
    type Item<T> = { kind: "ok"; data: T } | { kind: "empty" };
    type Later<T> = Promise<Item<T>>;
    type Either<T> = Item<T> | Later<T>;
    const isLater = <T>(value: Either<T>): value is Later<T> => value instanceof Promise;
    function unwrap<T>(value: Either<T>): Item<T> {
      if (isLater(value)) throw new Error("async");
      return value;
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('if (isLater(value))', 'if (!isLater(value))'))('check', 2, '--v2')
})

test('v2 distributes a spread over an intersection of omitted variants', t => {
  const source = `
    type EventData = { tag: "ok"; path: string; value: number } | { tag: "error"; path: string; reason: string };
    type Strip<T extends object> = T extends any ? Omit<T, "path"> : never;
    type Input = Strip<EventData> & { path?: string };
    function normalize(data: Input): EventData {
      return { ...data, path: "root" };
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('path: "root"', 'path: 1'))('check', 1, '--v2')
})

test('v2 preserves readonly dictionary values and entry types', t => {
  const source = `
    type Dict = Readonly<Record<string, string | number>>
    function values(d: Dict): (string | number)[] { return Object.values(d) }
    function entries(d: Dict): [string, string | number][] { return Object.entries(d) }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('(string | number)[]', 'number[]'))('check', 1, '--v2')
  project(t, source.replace('[string, string | number]', '[string, number]'))('check', 1, '--v2')
})

test('v2 infers a class parameter from a getter callback', t => {
  const source = `
    class Box<T> {
      read: (() => T) | undefined;
      cached: T | undefined;
      constructor(getter: () => T) { this.read = getter; this.cached = undefined }
      get value(): T { return this.read!() }
    }
    function make<T>(getter: () => T): { value: T } { return new Box(getter) }
  `
  project(t, source)('check', 0, '--v2')
})

test('v2 narrows filtered dictionary values with a typeof guard', t => {
  const source = `
    function numbers(d: Readonly<Record<string, string | number>>): number[] {
      return Object.values(d).filter(v => typeof v === "number")
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('number[]', 'string[]'))('check', 1, '--v2')
})

test('v2 checks Number.EPSILON as a numeric constant', t => {
  project(t, 'const tolerance: number = 4 * Number.EPSILON')('check', 0, '--v2')
  project(t, 'const tolerance: string = Number.EPSILON')('check', 1, '--v2')
})

test('v2 infers a unique symbol for a described const sentinel', t => {
  project(t, 'const key = Symbol("key"); const copy: typeof key = key')('check', 0, '--v2')
})

test('v2 binds inherited generic return arguments to the derived receiver', t => {
  project(t, `
    class Base {
      wrap(): Wrap<this> { throw 1 }
      twice(): Wrap<Wrap<this>> { return this.wrap().wrap() }
    }
    class Wrap<T> extends Base { item!: T }
  `)('check', 0, '--v2')
})

test('v2 checks optional ErrorConstructor extensions', t => {
  const source = 'let ctor: (ErrorConstructor & { limit?: number }) | null = "capture" in Error ? Error : null;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('limit?', 'limit'))('check', 2, '--v2')
})

test('v2 preserves generic defineProperty targets and checks keys', t => {
  const source = 'function define<T, K extends keyof T>(obj: T, key: K): T { return Object.defineProperty(obj, key, { value: 1 }); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('key: K', 'key: boolean'))('check', 2, '--v2')
})

test('v2 checks empty typed WeakSets and function prototypes', t => {
  const source = 'function Item(this: any) {} Item.prototype = {}; const seen = new WeakSet<object>();'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('WeakSet<object>', 'WeakSet<string>'))('check', 2, '--v2')
})

test('v2 checks assertions to unconstrained generic indexed values', t => {
  const source = 'function read<T, K extends keyof T>(): T[K] { return undefined as T[K]; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('T, K', 'T extends {x:number}, K').replace('extends keyof T', 'extends "x"'))('check', 2, '--v2')
})

test('v2 checks descriptor setter bodies with contextual values', t => {
  const source = 'Object.defineProperty({}, "x", { set(value) { const n: number = value; } });'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('= value', '= "bad"'))('check', 1, '--v2')
  project(t, 'const o = { set(value) {} };')('check', 2, '--v2')
})

test('v2 narrows the result of an aliased conjunction', t => {
  const src = 'function f(opts?: { x: string }) { const seen = opts && new WeakSet<object>(); if (seen) seen.add({}); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('add({})', 'add(1)'))('check', 2, '--v2')
})

test('v2 checks assertions from Function to callable records', t => {
  const source = 'interface Getter { (): number; raw: number } declare const fn: Function; const n: number = (fn as Getter).raw;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('(): number;', ''))('check', 2, '--v2')
})

test('v2 checks constructors of empty derived class expressions', t => {
  const src = 'abstract class Base { constructor(...args: any[]) {} } const Derived: new () => any = class extends Base {};'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('...args: any[]', 'x: number'))('check', 2, '--v2')
  project(t, src.replace('constructor', 'abstract run(): void; constructor'))('check', 2, '--v2')
})

test('v2 checks guarded optional constructors and well-known symbol keys', t => {
  const source = 'function setup(o?: { Parent?: new () => any }) { Object.defineProperty({}, Symbol.hasInstance, { value: (x: any) => { if (o?.Parent && x instanceof o.Parent) return true; return false; } }); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('new () => any', 'number'))('check', 2, '--v2')
})

test('v2 relates both parts of a callable alias assertion', t => {
  const src = 'type Fn<T> = ((x: unknown) => T) & { code?: string }; function cast<T>(fn: Fn<T>) { return fn as Fn<unknown>; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('fn: Fn<T>', 'fn: Fn<number>').replace('as Fn<unknown>', 'as Fn<string>'))('check', 2, '--v2')
})

test('v2 checks symbol index values across optional reads and writes', t => {
  const src = 'declare const key: unique symbol; declare const r: Record<symbol, number> | undefined; const n: number | undefined = r?.[key]; if (r) r[key] = 1;'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('= 1;', '= "bad";'))('check', 1, '--v2')
})

test('v2 instantiates callable intersections at generic call sites', t => {
  const src = 'type Fn<T> = ((x: number) => T) & { code?: string }; function apply<T>(x: T, f: (x: number) => T): T { return f(1); } function use<T>(x: T, f: Fn<T>): T { apply(x, f); return f(1); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('f: Fn<T>', 'f: Fn<string>'))('check', 2, '--v2')
})

test('v2 spreads map keys and selects the string overload', t => {
  const src = 'declare function write(fn: () => void): void; declare function write(line: string): void; declare const map: Map<string, number>; const names = ["first", ...map.keys()]; write(names.join(","));'
  project(t, src)('check', 0, '--v2')
  project(t, 'declare const iter: Iterator<number>; const items = [...iter];')('check', 2, '--v2')
})

test('v2 checks promise method queries and dynamic binding', t => {
  const src = 'function f(p: Promise<unknown>, fn: any) { if (typeof p.then === "function") fn.bind(p); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('p.then', 'p.missing'))('check', 2, '--v2')
})

test('v2 checks optional fields on generic callable intersections', t => {
  const src = 'type Fn<T> = ((x: unknown) => T) & { code?: string }; function f<T>(fn: Fn<T>) { fn.code = "ok"; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('"ok"', '1'))('check', 1, '--v2')
})

test('v2 keeps the continuation reachable after a literal switch break', t => {
  const src = 'function f(x: "a" | "b"): number { switch (x) { case "a": break; case "b": return 2; default: void (x satisfies never); throw new Error(); } return 1; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('return 1', 'return "bad"'))('check', 1, '--v2')
})

test('v2 checks optional set membership and contextual method callbacks', t => {
  const source = 'interface Doc { visit(fn: (d: Doc) => void): void; tags?: Set<string> } function run(doc: Doc) { doc.visit(d => { if (d.tags?.has("a") === true) return; }); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('has("a")', 'has(42)'))('check', 2, '--v2')
})

test('v2 resolves namespace constants in optional computed keys', t => {
  const src = 'import * as ns from "./key"; declare const obj: { [ns.key]?: number } | undefined; const n: number | undefined = obj?.[ns.key];'
  project(t, src, { 'src/key.ts': 'export const key = "field";' })('check', 0, '--v2')
  project(t, src, { 'src/key.ts': 'export const key = "field" as string;' })('check', 2, '--v2')
})

test('v2 flattens a single array level with contextual elements', t => {
  const src = 'declare const rows: { values: number[] }[]; const flat = rows.flatMap(row => row.values); const n: number = flat[0];'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('n: number', 'n: string'))('check', 1, '--v2')
})

test('v2 narrows a negated typeof disjunction on the same variable', t => {
  const src = 'function key(x: unknown, y: unknown): string | symbol { if (!(typeof x === "string" || typeof x === "number" || typeof x === "symbol")) throw new Error(); return typeof x === "number" ? x.toString() : x; }'
  project(t, src)('check', 0, '--v2')
  const { reports } = project(t, src.replace('typeof x === "symbol"', 'typeof y === "symbol"'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.code, r.column]), [[2322, 202]])
})

test('v2 checks unannotated implementations of generic methods', t => {
  const src = 'interface Ops { copy<T extends object>(value: T, extra: boolean): T } const ops: Ops = { copy(value) { return value; } };'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('return value', 'return {}'))('check', 2, '--v2')
})

test('v2 narrows a for loop guard only within the loop', t => {
  const src = 'function f(x: object | undefined, seen: Set<object>) { for (; x && !seen.has(x); x = undefined) { seen.add(x); } }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('} }', '} seen.add(x); }'))('check', 2, '--v2')
})

test('v2 checks the finalizer after a catch and preserves termination', t => {
  const src = 'function f(): number { try { return 1; } catch (e) { throw e; } finally { const x: number = 1; } }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('x: number', 'x: string'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 contextually initializes an optional weak set', t => {
  project(t, 'function f(s: {seen?: WeakSet<object>}, key: object) { s.seen ??= new WeakSet(); s.seen.add(key); }')('check', 0, '--v2')
})

test('v2 contextually checks tuple results of array map', t => {
  const src = 'function f(keys: string[]) { const pairs: [string, number][] = keys.map(key => [key, 1]); return pairs; }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('[key, 1]', '[key, key]'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 preserves literal fallbacks and optional string search positions', t => {
  const src = 'function f(s: string, pos?: number, mode?: "a" | "b") { const m: "a" | "b" = mode ?? "a"; return s.includes(m, pos); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('pos?: number', 'pos?: string'))('check', 2, '--v2')
})

test('v2 checks anonymous record fields against the string index type', t => {
  const src = 'function f(r: { a: number; b: number }) { const map: Record<string, number> = r; return map; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('b: number', 'b: string'))('check', 2, '--v2')
})

test('v2 narrows array and optional numeric fields on their guarded paths', t => {
  const src = 'interface Link { up?: Link; issues: Link | number | unknown[] } function f(link?: Link) { if (typeof link?.issues === "number") { const n: number = link.issues; } while (link && Array.isArray(link.issues)) { const a: unknown[] = link.issues; link = link.up; } }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('n: number', 'n: string'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 contextualizes tuple fields returned by an immediately invoked arrow', t => {
  const src = 'const bounds: Record<"a" | "b", [number, number]> = (() => ({ a: [-1, 1], b: [0, 2] }))();'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('[0, 2]', '[0, "x"]'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 allows bivariant method inputs but checks their result type', t => {
  const src = 'interface Handler { run(x: unknown): number } function f(run: (x: string) => number) { const h: Handler = { run }; return h; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('=> number', '=> string'))('check', 2, '--v2')
})

test('v2 infers a generator with a single yield and constant object fields', t => {
  const src = 'function f() { const opts = { off: null, start: -1 } as const; return function* () { yield opts.start; }; }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('opts.start', 'opts.missing'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2339])
})

test('v2 writes optional properties against their declared types after narrowing', t => {
  const src = 'function f(x: { ref?: string | null }) { if (x.ref === null) return; x.ref = null; }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('x.ref = null', 'x.ref = 42'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 narrows a union by a disjunction of tags', t => {
  const src = 'function f(x: { k: "a"; n: number } | { k: "b"; n: number } | { k: "c" }) { if (x.k === "a" || x.k === "b") { const n: number = x.n; } }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('const n: number', 'const n: string'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 provides the string key to a JSON replacer', t => {
  const src = 'function f(x: unknown) { return JSON.stringify(x, (key, value) => { const k: string = key; return value; }); }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('k: string', 'k: number'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks the last remaining discriminant before narrowing to never', t => {
  const src = 'declare function done(x: never): void; function f(x: { kind: "a" } | { kind: "b" }) { if (x.kind === "a") return; else if (x.kind === "b") return; else done(x); }'
  project(t, src)('check', 0, '--v2')
})

test('v2 propagates optional calls through a required property', t => {
  const src = 'function f(get?: () => { name: string }) { const name: string = get?.().name ?? "none"; }'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('const name: string', 'const name: number'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 instantiates nested constructor parameter types', t => {
  const src = 'class Box<T> { constructor(readonly input: { value: T }) {} } const b = new Box<string>({ value: "ok" });'
  project(t, src)('check', 0, '--v2')
  assert.deepEqual(project(t, src.replace('"ok"', '1'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 narrows a unique symbol independently of undefined', t => {
  const src = 'const pending: unique symbol = Symbol("pending"); function read(v: string | typeof pending | undefined): string { if (v === pending) return "wait"; if (v !== undefined) return v; return ""; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('return v;', 'return 1;'))('check', 1, '--v2')
})

test('v2 preserves optionality when indexing a mapped callback table', t => {
  const src = 'type Key = "a" | "b"; type Table = { [K in Key]?: (value: K) => number }; function read(table: Table, key: Key) { return table[key]; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('key: Key', 'key: "c"'))('check', 2, '--v2')
})

test('v2 permits fixed projections in bivariant method parameters', t => {
  const src = 'interface View<out T extends { value: string }> { clone(value?: T["value"]): this; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('clone(value?: T["value"]): this', 'clone: (value?: T["value"]) => this'))('check', 2, '--v2')
})

test('v2 checks method predicates against the named parameter', t => {
  const src = 'interface Guard { valid(value: unknown): value is string; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('unknown', 'number'))('check', 2, '--v2')
})

test('v2 resolves a type through a re-exported namespace', t => {
  const files = { 'src/base.ts': 'export type Item = number;', 'src/index.ts': 'export * as group from "./base";' }
  const src = 'import * as api from "./index"; export const value: api.group.Item = 1;'
  project(t, src, files)('check', 0, '--v2')
  project(t, src.replace('= 1', '= "bad"'), files)('check', 1, '--v2')
})

test('v2 infers a result through an inherited generic application', t => {
  const src = 'interface Base<out T> { value: T } interface Derived<T> extends Base<T> { tag: string } declare function read<T, U>(x: Base<T>, y: U): T; function run(d: Derived<number>): number { return read(d, 1); }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('): number', '): string'))('check', 1, '--v2')
})

test('v2 retains literal equality narrowing alongside unique symbol guards', t => {
  project(t, 'function read(v: string | true): string { if (v === true) return "wait"; return v; }')('check', 0, '--v2')
})

test('v2 checks keys intersected with the domain of an indexed shape', t => {
  const src = `
    type Mask<K extends PropertyKey> = { [P in K]?: true };
    interface Obj<S extends Record<string, number> = Record<string, number>> { shape: S }
    declare function pick<T extends Obj, M extends Mask<keyof T["shape"]>>(v: T, m: M): Pick<T["shape"], keyof T["shape"] & keyof M>;
  `
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('keyof T["shape"] & ', ''))('check', 2, '--v2')
})

test('v2 compares quoted overrides with both inherited declarations', t => {
  const src = 'interface Left { "x-y": string } interface Right { "x-y": number } interface Both extends Left, Right { "x-y": never }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('never', 'string'))('check', 2, '--v2')
})

test('v2 declines predicates on rest parameters and incompatible mapped overrides', t => {
  project(t, 'interface Guard { valid(...xs: unknown[]): xs is string[] }')('check', 2, '--v2')
  project(t, 'interface A<T, U> { x: Record<keyof T, number> } interface B<T, U> extends A<T, U> { x: Record<keyof U, number> }')('check', 2, '--v2')
})

test('v2 compares anonymous overload options with omitted optional fields', t => {
  const source = `
    function create<T extends string[]>(options: { items: T }): void
    function create(options?: { items?: string[] | number; flag?: boolean }): void {}`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('items: T', 'items: boolean'))('check', 2, '--v2')
})

test('v2 rebinds inherited aliases of this before checking overrides', t => {
  const source = `
    interface Box<T> { value: T }
    interface Extended<T> extends Box<T> { extra: number }
    type BaseView<T> = Box<T>
    type View<T> = Extended<T>
    interface Base { view: BaseView<this> }
    interface Child extends Base { view: View<this> }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('extends Box<T>', 'extends Box<number>'))('check', 2, '--v2')
})

test('v2 compares generic fluent methods with renamed parameters', t => {
  const source = `
    interface Base<T> { value: T; set<U>(x: U): Base<U> }
    interface Child<T> extends Base<T> { set<V>(x: V): Child<V> }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Child<V>', 'Child<string>'))('check', 2, '--v2')
})

test('v2 checks optional mapped callbacks against the selected field', t => {
  const source = `
    interface Row { name: string; count: number }
    declare function compute<T>(f: { [K in keyof T]?: (x: T) => T[K] }): T
    const row = compute<Row>({ name: x => x.name })`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('name: x', 'missing: x'))('check', 2, '--v2')
  project(t, source.replace('x.name', 'x.count'))('check', 1, '--v2')
})

test('v2 forwards an optional tuple after a fixed argument', t => {
  const source = `
    declare function send(prefix: string, n?: number): boolean
    const forward: (n?: number) => boolean = (...args) => send("key", ...args)`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('forward: (n?: number)', 'forward: (n?: string)'))('check', 2, '--v2')
})

test('v2 preserves empty tuple and constrained array spreads', t => {
  project(t, `
    declare function empty(): number
    function forward(...args: Parameters<typeof empty>) { return empty(...args) }`)('check', 0, '--v2')
  project(t, `
    function forward<T extends any[]>(fn: (...args: T) => number, ...args: T) {
      return (fn as any)(...args)
    }`)('check', 0, '--v2')
})

test('v2 applies a directive to both missing runtime references in a conditional', t => {
  const source = "export const version = typeof Bun !== 'undefined' ? Bun.version : undefined"
  for (const directive of ['expect-error', 'ignore']) {
    const run = project(t, '// @ts-' + directive + '\n' + source + '\nexport const bad: number = "x"')
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  }
})

test('v2 checks string methods, function arity and numeric literal exclusions', t => {
  const run = project(t, `
    type Code = 101 | 200 | 204 | -1
    type Body = Exclude<Code, 101 | 204>
    export const status: Body = 200
    export const last = (s: string) => s.concat('a').at(-1)
    export const arity = (f: Function): number => f.length
    export const bad: Body = 101
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves Node async storage through inherited compiler options', t => {
  const files = {
    'base.json': JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, target: 'ES2022', types: ['node'] } }),
    'node_modules/@types/node/index.d.ts': '/// <reference path="async_hooks.d.ts" />',
    'node_modules/@types/node/async_hooks.d.ts': `declare module "async_hooks" {
      class AsyncLocalStorage<T> {
        getStore(): T | undefined;
        run<R>(store: T, callback: () => R): R;
      }
    }
    declare module "node:async_hooks" { export * from "async_hooks"; }`
  }
  const config = { extends: './base.json', compilerOptions: { noUnusedLocals: true } }
  const source = `import { AsyncLocalStorage as Storage } from 'node:async_hooks'
    const storage = new Storage<string>()
    export const current: string | undefined = storage.getStore()
    export const value: number = storage.run('ok', () => 1)`
  project(t, source, files, config)('check', 0, '--v2')
  project(t, source.replace('value: number', 'value: boolean'), files, config)('check', 1, '--v2')
  const root = 'node_modules/@types/node/'
  const cli = `import { resolve as path } from "node:path"
    import { parseArgs } from "node:util"
    const args = parseArgs({allowPositionals:true,options:{out:{type:"string",default:"."},verbose:{type:"boolean"}}})
    export const out: string = path(args.values.out,"file")
    export const flag: boolean | undefined = args.values.verbose
    export const items: string[] = args.positionals`
  project(t, cli, files, config)('check', 2)
  files[root + 'index.d.ts'] += '\n/// <reference path="path.d.ts" />\n/// <reference path="util.d.ts" />\n/// <reference path="globals.d.ts" />'
  files[root + 'path.d.ts'] = 'declare module "path" { interface PlatformPath { resolve(...paths: string[]): string; } const path: PlatformPath; export = path; } declare module "node:path" { import path = require("path"); export = path; }'
  files[root + 'util.d.ts'] = 'declare module "util" { export function parseArgs<T extends ParseArgsConfig>(config?: T): ParsedResults<T>; } declare module "node:util" { export * from "util"; }'
  files[root + 'globals.d.ts'] = 'declare namespace NodeJS { interface ReadableStream extends EventEmitter { setEncoding(encoding: BufferEncoding): this; } }'
  project(t, cli, files, config)('check', 0)
  for (const bad of [cli.replace('"file"', '1'), cli.replace('out: string','out: number'), cli.replace('boolean | undefined','boolean'), cli.replace('default:"."','default:42')])
    project(t, bad, files, config)('check', 1)
  project(t, cli.replace('resolve as','missing as'), files, config)('check', 2)
  const stream = `import { resolve } from 'node:path'
    import { parseArgs } from 'node:util'
    export async function run(input: NodeJS.ReadableStream, argv?: string[]) {
      let args
      try {
        args = parseArgs({args: argv, allowPositionals: true, options: {file:{type:'string',short:'f'}, verbose:{type:'boolean'}}})
      } catch (e) { return }
      const { positionals: [mode], values: opts } = args
      let n = 1
      input.setEncoding('utf8')
      input.on('data', chunk => console.log(chunk))
      input.on('end', () => { n ||= 2 })
      switch (opts.verbose || mode) {
        case undefined:
        case 'run': return opts.file ? (await import(resolve(opts.file))).default : null
      }
    }`
  const esm = { ...config, compilerOptions: { module: 'ESNext' } }
  project(t, stream, files, esm)('check', 0)
  for (const bad of [stream.replace('resolve(opts.file)', 'resolve(42)'), stream.replace('n ||= 2', "n ||= 'oops'"),
    stream.replace("'utf8'", '42'), stream.replace('args: argv', 'args: 42'), stream.replace("short:'f'", 'short:42'),
    stream.replace('console.log(chunk)', 'n = true'), stream.replace('resolve(opts.file)', 'resolve(opts.verbose)')])
    project(t, bad, files, esm)('check', 1)
  project(t, stream.replace("'utf8'", "'bogus'"), files, esm)('check', 2)
  project(t, stream.replace('input.setEncoding', '// @ts-expect-error\n      input.setEncoding'), files, esm)('check', 1)
  for (const file of ['path.d.ts', 'util.d.ts']) {
    const path = root + file
    project(t, cli, { ...files, [path]: '// ' + files[path] }, config)('check', 2)
  }
  project(t, stream, { ...files, [root + 'globals.d.ts']: '' }, esm)('check', 2)
  const context = `class Options<T = unknown> {
      constructor(opts: { mode?: 'first' | 'last' } & { n?: number } = {}) {}
    }
    function configure(mode: string) {
      new Options({ mode: mode, n: 2 })
    }`
  project(t, context)('check', 1)
  const annotated = context.replace('new Options', '// @ts-expect-error\n      new Options')
  project(t, annotated)('check', 0)
  project(t, annotated.replace('mode: string', "mode: 'first'"))('check', 1)
  delete files['node_modules/@types/node/index.d.ts']
  project(t, source, files, config)('check', 2, '--v2')
})

test('v2 reports each missing Bun reference once without the directive', t => {
  const run = project(t, "export const ok = typeof Bun !== 'undefined' ? Bun.version : undefined")
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.code, r.column]), [[2868, 26], [2868, 48]])
})

test('v2 checks reassignment inside a recursive let initializer and preserves unrelated diagnostics', t => {
  const run = project(t, `
    export let cached = (): boolean => {
      // @ts-expect-error The optional runtime is not installed.
      const version: string = typeof Bun !== 'undefined' ? Bun.version : undefined
      const result = version.startsWith('1.')
      cached = () => result
      return result
    }
    export const bad: number = cached()
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks filtered mapped keys and const object values', t => {
  project(t, `
    type TextKeys<T> = { [K in keyof T as K extends symbol ? never : K]: T[K] }
    export type Values<T> = { [K in keyof TextKeys<T>]: T[K] }
    export const kinds = { '3d': 'image', text: 'text' } as const
    export type Kind = (typeof kinds)[keyof typeof kinds]
  `)('check', 0, '--v2')
})

test('v2 checks response headers, string sets and loops with omitted conditions', t => {
  project(t, `
    const seen = new Set('abc')
    export const read = (request: Request): string | null => {
      for (let i = 0; ; i++) {
        if (seen.has(request.url.charAt(i))) break
      }
      return request.headers.get('x-id')
    }
  `)('check', 0, '--v2')
})

test('v2 rejects comments pretending to declare an ambient Node class', t => {
  const files = {
    'node_modules/@types/node/index.d.ts': '/// <reference path="async_hooks.d.ts" />',
    'node_modules/@types/node/async_hooks.d.ts': `/*
      declare module "async_hooks" {
        class AsyncLocalStorage<T> {
          getStore(): T | undefined;
          run<R>(store: T, callback: () => R): R;
        }
      }
      declare module "node:async_hooks" { export * from "async_hooks"; }
    */`
  }
  const config = { compilerOptions: { strict: true, skipLibCheck: true, target: 'ES2022', types: ['node'] } }
  project(t, `import { AsyncLocalStorage } from 'node:async_hooks'
    export const store = new AsyncLocalStorage<string>()`, files, config)('check', 2, '--v2')
})

test('v2 checks binary body conversions and digest results', t => {
  project(t, `
    export const hash = (s: string): Promise<ArrayBuffer> => {
      const data: ArrayBufferView | ArrayBuffer = new TextEncoder().encode(s)
      return crypto.subtle.digest({ name: 'SHA-256' }, data as ArrayBuffer)
    }
    export const form = (input: ArrayBuffer, mime: string): Promise<FormData> => {
      const response = new Response(input, { headers: { 'Content-Type': mime } })
      return response.formData()
    }
  `)('check', 0, '--v2')
})

test('v2 validates deferred keys and default type arguments after resolving aliases', t => {
  const source = `
    export type InputValue<T extends Input | Input['value']> = T
    export type Input = { value?: string }
    export type Result<T> = Response | Promise<T>
    export type Handler<T extends Result<any> = Response> = () => T
    export type Options<T extends Partial<Flags> = {}> = T
    export type Flags = { all: boolean }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("Input['value']", "Input['missing']"))('check', 2, '--v2')
  project(t, source.replace('= Response>', '= number>'))('check', 2, '--v2')
})

test('v2 retains array operations on an intersection with metadata', t => {
  project(t, `
    type Parts = (string | Promise<string>)[]
    type BufferWithTags = Parts & { tags: string[] }
    export const build = (items: unknown[]): number => {
      const parts = [''] as BufferWithTags
      for (const item of items.flat(Infinity)) {
        const value = item as any
        if (typeof value === 'number') {
          (parts[0] as string) += value
        } else {
          parts.unshift('', value)
        }
      }
      return parts.length
    }
  `)('check', 0, '--v2')
})

test('v2 checks toString on a value narrowed from any to bigint', t => {
  const run = project(t, `
    export function stringify(value: any): string {
      if (typeof value === 'bigint') return value.toString()
      return ''
    }
    export const bad: number = stringify(1n)
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves global event types shadowed by exported aliases', t => {
  project(t, `
    export type Event = globalThis.Event
    export type MouseEvent = globalThis.MouseEvent
    export type DragEvent = globalThis.DragEvent
    export type ComponentClass<_Props = {}, _State = {}> = unknown
  `)('check', 0, '--v2')
})

test('v2 follows DocumentFragment ancestry and preserves numeric spread elements', t => {
  const run = project(t, `
    declare const fragment: DocumentFragment
    const node: Node = fragment
    const bytes = new Uint8Array([0xff, ...new TextEncoder().encode("key")])
    const numbers: number[] = [...bytes]
    const bad: string[] = numbers
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  project(t, 'declare const data: ArrayBuffer; const xs = [...data]')('check', 2, '--v2')
})

test('v2 resolves concrete interface tests against the global Function type', t => {
  const run = project(t, `
    interface Empty {}
    interface Callable { (x: string): number }
    type A = Empty extends Function ? number : string
    type B = Callable extends Function ? number : string
    const a: A = "ok"
    const b: B = 1
    const bad: A = 1
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 projects fetch request options from the DOM library', t => {
  const run = project(t, `
    interface Options extends Omit<RequestInit, "headers"> { headers?: HeadersInit }
    declare const options: Options
    const method: string | undefined = options.method
    const bad: number = options.keepalive
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  project(t, 'declare const options: RequestInit', {}, { compilerOptions: { strict: true, lib: ['ES2022'] } })('check', 2, '--v2')
})

test('v2 links a generic class exported under a local alias in a type cycle', t => {
  project(t, `
    import type { Factory } from './factory'
    class Product<T> { factory?: Factory<T> }
    export { Product as Item }
  `, { 'src/factory.ts': "import type { Item } from './main'; export interface Factory<T> { (): Item<T> }" })('check', 0, '--v2')
})

test('v2 checks optional class initializers and earlier constant references', t => {
  project(t, 'const label = "ok"; export class Box { label: string = label; items?: string[] = [] }')('check', 0, '--v2')
  project(t, 'export class Box { items?: string[] = [42] }')('check', 1, '--v2')
})

test('v2 clones request headers and spreads bytes into String.fromCharCode', t => {
  project(t, `
    declare const request: Request
    const headers = new Headers(request.headers)
    headers.delete("test")
    const text: string = String.fromCharCode(...new Uint8Array(2))
  `)('check', 0, '--v2')
})

test('v2 checks generic implementations with trailing optional arguments', t => {
  const source = `
    interface Pool { run<T>(fn: () => T): Promise<T> }
    function make(): Pool {
      const run = async <U>(fn: () => U, extra?: Promise<U>): Promise<U> => fn()
      return { run }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('extra?:', 'extra:'))('check', 2, '--v2')
})

test('v2 combines required properties and optional indexed projections', t => {
  project(t, `
    type Keys = 'window' | 'priority'
    type Options = Required<Omit<RequestInit, Keys>> & { [K in Keys]?: RequestInit[K] }
    declare const options: Options
    const method: string = options.method
    const priority: RequestPriority | undefined = options.priority
  `)('check', 0, '--v2')
})

test('v2 infers the second element of a required parameter tuple', t => {
  project(t, `
    type Fn = (value: string, props?: number) => void
    type Props = [...Required<Parameters<Fn>>] extends [unknown, infer P] ? P : unknown
    const props: Props = 42
    const bad: Props = "x"
  `)('check', 1, '--v2')
})

test('v2 checks a single assignment from a constructor options object', t => {
  project(t, 'class Box<T> { #xs: T[] = []; constructor(init: {xs:T[]}) { this.#xs = init.xs } }')('check', 0, '--v2')
})

test('v2 narrows an optional promise after logical assignment', t => {
  project(t, `
    function ensure<T>(p?: Promise<T>, done?: (x:T) => void): Promise<T> {
      p ||= new Promise<T>(r => (done = r))
      return p
    }
  `)('check', 0, '--v2')
})

test('v2 checks private methods and tuple arguments read from arrays', t => {
  project(t, `
    class Box { #read(): number { return 1 } }
    interface Sink { put(x: string, y: number): void }
    function send(s: Sink, rows: [string, number][]) { s.put(...rows[0]) }
  `)('check', 0, '--v2')
})

test('v2 preserves key domains for nested generic projections and optional maps', t => {
  project(t, `
    interface Env { vars: Record<string, unknown> }
    interface Read<E extends Env> { <K extends keyof E['vars']>(key: K): E['vars'][K] }
    interface Fields { name: string; age: number }
    type Flags = { [K in keyof Fields]?: {} }
    const flags: Flags = { name: true }
  `)('check', 0, '--v2')
})

test('v2 checks omitted timer delays and request properties', t => {
  project(t, `
    declare const request: Request
    const method: string = request.method
    const signal: AbortSignal = request.signal
    setTimeout(() => method)
  `)('check', 0, '--v2')
  project(t, 'setTimeout(42)')('check', 2, '--v2')
})

test('v2 checks readable stream controllers and pipe options', t => {
  project(t, `
    declare const dest: WritableStream
    const stream = new ReadableStream({
      async pull(controller) {
        controller.enqueue("x")
        controller.close()
      },
      cancel: () => {}
    })
    dest.getWriter().releaseLock()
    stream.pipeTo(dest, {preventClose: true, preventAbort: true})
  `)('check', 0, '--v2')
  project(t, 'new ReadableStream({ async pull(controller) { controller.missing() } })')('check', 2, '--v2')
})

test('v2 infers a callback result through optional promise arguments', t => {
  project(t, `
    function run<T>(fn: () => T, p?: Promise<T>, done?: (x: T) => void): Promise<T> {
      p ||= new Promise<T>(r => (done = r))
      setTimeout(() => run(fn, p, done))
      return p
    }
  `)('check', 0, '--v2')
})

test('v2 checks methods returning the same generic tuple alias', t => {
  project(t, `
    import type { Output, Provider } from "./provider"
    class Box<T> {
      get(key: string): Output<T> { throw 0 }
      install(p: Provider<T>) { this.get = p.get.bind(p) }
    }
  `, { 'src/provider.ts': 'export type Output<T> = [[T, Record<string, number>][], string[]] | [[T, Record<string, string>][]]; export interface Provider<T> { get(key: string): Output<T> }' })('check', 0, '--v2')
})

test('v2 preserves template index domains when projecting their values', t => {
  const source = 'type Table = { [name: `$${Lowercase<string>}`]: number }; type Value = Table[keyof Table]; '
  project(t, source + 'const good: Value = 1')('check', 0, '--v2')
  project(t, source + 'const bad: Value = "wrong"')('check', 1, '--v2')
  project(t, source + 'type Bad = Table["other"]')('check', 2, '--v2')
})

test('v2 accepts generic response metadata and empty constructor options', t => {
  project(t, `
    type Metadata<T> = { data: T }
    interface Send { <T>(value:T): Response & Metadata<T> }
    type Options<T> = { value?: T } & ({ strict?: true } | { strict: false })
    class Box<T> { constructor(options: Options<T> = {}) {} }
  `)('check', 0, '--v2')
})

test('v2 checks abstract readonly properties in subclasses', t => {
  const source = 'abstract class EventBase { abstract readonly request: Request; abstract wait(): void } '
  project(t, source + 'class EventImpl extends EventBase { readonly request!: Request; wait(): void {} }')('check', 0, '--v2')
  project(t, source + 'class Missing extends EventBase { wait(): void {} }')('check', 2, '--v2')
})

test('v2 preserves conditional results on generic call signatures', t => {
  project(t, 'interface Convert { <T extends string | Promise<string>>(x:T): T extends string ? Response : Promise<Response> }')('check', 0, '--v2')
})

test('v2 treats unknown as the identity of intersections', t => {
  project(t, 'type Props = unknown & { value: string }; const a: Props = {value: "ok"}')('check', 0, '--v2')
  project(t, 'type Props = unknown & { value: string }; const a: Props = {value: 1}')('check', 1, '--v2')
})

test('v2 instantiates conditional callback aliases and File defaults', t => {
  project(t, `
    interface Empty {}
    type Handler<T> = (x:T) => Empty extends Response ? Empty : Response
    type Fields<T extends string | Blob = string | File> = { data:T }
    declare const h: Handler<number>
    declare const f: Fields
  `)('check', 0, '--v2')
})

test('v2 checks generic factories with explicit type arguments and no value arguments', t => {
  const source = 'type Factory = new <T>() => { value: T }; declare const C: Factory; '
  project(t, source + 'const n: number = new C<number>().value')('check', 0, '--v2')
  project(t, source + 'const n: string = new C<number>().value')('check', 1, '--v2')
  project(t, source + 'new C<number>(1)')('check', 2, '--v2')
})

test('v2 scopes inferred mapped values to the true branch', t => {
  const source = 'type Value<T, K extends string> = T extends { [P in K]: infer R } ? R : never;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace(': never', ': R'))('check', 2, '--v2')
  project(t, source.replace('? R', '? P'))('check', 2, '--v2')
})

test('v2 normalizes redundant string intersections', t => {
  project(t, 'type Header = string & {}; type Table = Record<string & Header, string>; const t: Table = {key: "x"}')('check', 0, '--v2')
})

test('v2 limits union keys to shared properties', t => {
  const source = 'type Options = { a: number; b?: string } | { b: string; c: number }; '
  project(t, source + 'const key: keyof Options = "b"')('check', 0, '--v2')
  project(t, source + 'const key: keyof Options = "a"')('check', 1, '--v2')
})

test('v2 resolves repeated alias applications in nested maps', t => {
  project(t, `
    type Wrap<T> = { props: T }
    type Copy<T> = { [P in keyof Wrap<T>]: { [K in keyof Wrap<T>[P]]: Wrap<T>[P][K] } }
  `)('check', 0, '--v2')
})

test('v2 narrows a scalar wrapped as a singleton array', t => {
  project(t, `
    function wrap(value: string | Promise<string> | (string | Promise<string>)[]) {
      if (!Array.isArray(value)) value = [value]
      return value.length
    }
  `)('check', 0, '--v2')
})

test('v2 projects common keys and filters literal keys', t => {
  project(t, `
    type Options = { a: string; b: number } | { a: string; b: number; c: boolean }
    function read(o: Options, key: keyof Options): string | number { return o[key] }
    type BodyMap = { json: any; text: string; bytes: Uint8Array }
    type Read<K extends Exclude<keyof BodyMap, "json">> = BodyMap[K]
  `)('check', 0, '--v2')
})

test('v2 checks optional matches and slices of literal unions', t => {
  project(t, `
    declare const input: string | undefined
    declare const choice: 'Strict' | 'Lax'
    const tail: string = choice.slice(1)
    if (input?.match(/x/)) { const text: string = input }
  `)('check', 0, '--v2')
})

test('v2 narrows optional receivers and fields after a guard returns', t => {
  project(t, `
    function read(o?: { values?: unknown[][] }) {
      if (!o?.values) return
      const row: unknown[] = o.values[0]
    }
  `)('check', 0, '--v2')
})

test('v2 checks object bounds on conditional record intersections', t => {
  project(t, `
    interface Vars {}
    interface Env { vars?: object }
    interface Box<T extends Env> { data: T }
    type Wrapped<T extends Env> = Box<T extends never ? { vars: Vars & Record<PropertyKey, any> } : T>
    type Opt<T> = T extends true ? { key: string } & { required: true } : { key: string }
    declare function accept(o?: { key: string }): void
    function send<T>(v?: Opt<T>) { accept(v) }
  `)('check', 0, '--v2')
})

test('v2 retains readonly intersections and const tuple guards', t => {
  project(t, `
    interface Fields {}
    class Container<T extends { data: object }> {
      get value(): Readonly<Fields & (T extends never ? {} : T['data'])> { return {} as any }
    }
    function first(raw: readonly [string, number] | string | null) {
      const input = raw
      const array = Array.isArray(input)
      const key: string = array ? input[0] : input || ''
    }
  `)('check', 0, '--v2')
})

test('v2 distinguishes object unions from scalar spread arguments', t => {
  project(t, `
    class Box { name?: string = undefined }
    function hasHeaders(r: Box | Request) { return 'headers' in r }
  `)('check', 0, '--v2')
  project(t, 'declare function one(n: number): void; one(...new Uint8Array(3))')('check', 2, '--v2')
})

test('v2 checks explicit fields alongside a spread string index', t => {
  project(t, `
    type HeadersMap = Record<'mime', 'text'> | Record<string, string | string[]>
    function merge(mime: string, extra?: HeadersMap): HeadersMap {
      return { mime, ...extra }
    }
  `)('check', 0, '--v2')
})

test('v2 accepts common keys of equivalent generic alias applications', t => {
  project(t, `
    type Result<K extends keyof Targets> = K
    type Targets<A = string, B = number> = { a: A, b: B }
    type Select<I, K extends keyof I & keyof Targets> = Result<K>
  `)('check', 0, '--v2')
})

test('v2 resolves the qualified DOM response initializer', t => {
  project(t, 'function make(init?: globalThis.ResponseInit): Response { return new Response(null, init) }')('check', 0, '--v2')
})

test('v2 verifies both branches of a recursive tuple intersection', t => {
  const source = `
    type Env = { value?: number }
    type Wrap<T extends Env> = { env: T }
    type Use<A extends Env, B extends Env> = Wrap<Fold<[A, B]>>
    type Head<T> = T extends Env ? (Env extends T ? {} : T) : T
    type Fold<T extends any[]> = T extends [infer H, ...infer R] ? Head<H> & Fold<R> : {}
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Fold<R> : {}', 'Fold<R> : { value: string }'))('check', 2, '--v2')
})

test('v2 resolves the DOM form entry alias and narrows Request', t => {
  project(t, `
    function get(entry: FormDataEntryValue, x: Request | string): string {
      return x instanceof Request ? x.url : x
    }
  `)('check', 0, '--v2')
})

test('v2 checks remapped values against nested template index constraints', t => {
  const source = `
    type Endpoint = { status: number }
    type Schema = { [path: string]: { [method: \`get\${string}\`]: Endpoint } }
    type Base<S extends Schema> = { schema: S }
    type Use<S extends Schema> = Base<S | Remap<S>>
    type Path<K extends string> = \`\${K}\`
    type Remap<S extends Schema> = {
      [P in keyof S as Path<P & string>]: [S[P]] extends [Record<string, Endpoint>]
        ? { [M in keyof S[P]]: Copy<S[P][M]> } : never
    }
    type Copy<T extends Endpoint> = T extends unknown ? { status: T['status'] } : never
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("T['status']", 'string'))('check', 2, '--v2')
})

test('v2 evaluates conditional dictionary entries selected by boolean options', t => {
  const source = `
    type Values<T> = string | (T extends { all: true } ? string[] : never)
    type Select<T> = { [K in keyof T]: string[] extends T[K] ? string | string[] : string } & {}
    type Fields<T> = Select<Record<string, Values<T>>>
    function read(fields: Fields<{ all: true }>, key: string): string | string[] {
      return fields[key]
    }
  `
  project(t, source)('check', 0, '--v2')
})

test('v2 checks the signature selected by an overloaded callable assertion', t => {
  const source = `
    type Convert = { (s: string, count: number): string; (): string }
    const convert: Convert = ((s: string | undefined, count: number): string => s || '') as Convert
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('count: number): string =>', 'count: number): number =>').replace("s || ''", 'count'))('check', 2, '--v2')
})

test('v2 retains map callback key and value order through optional calls', t => {
  const source = `
    function visit(data: Map<string, number> | undefined): void {
      data?.forEach((value, key) => { const n: number = value; const s: string = key })
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('n: number', 'n: string'))('check', 1, '--v2')
})

test('v2 types nested readonly assignments only in a constructor', t => {
  const source = `
    class Field {
      readonly name?: string
      constructor(value?: string) {
        if (value) { this.name = value }
      }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('constructor', 'setName'))('check', 1, '--v2')
})

test('v2 handles logical assignment to a recursive generic dictionary', t => {
  project(t, `
    class Tree<T> {
      #children: Record<string, Tree<T>> = Object.create(null)
      child(key: string): Tree<T> {
        return (this.#children[key] ||= new Tree())
      }
    }
  `)('check', 0, '--v2')
})

test('v2 contextualizes a DOM headers callback and preserves optional string methods', t => {
  project(t, `
    function read(headers: Headers): string | undefined {
      const result: Record<string, string> = {}
      headers.forEach((value, key) => { result[key] = value })
      return headers.get('type')?.split(';')[0].trim().toLowerCase()
    }
  `)('check', 0, '--v2')
})

test('v2 checks a generic instantiation expression in a type query', t => {
  const source = `
    function pick<T extends string>(value: T): T { return value }
    const fn: typeof pick<string> = pick
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('pick<string>', 'pick<number>'))('check', 2, '--v2')
})

test('v2 declines unsafe optional method receivers and constructor callbacks', t => {
  project(t, 'function read(x?: { name?: string }) { return x?.name.trim() }')('check', 2, '--v2')
  project(t, 'class Job {}\nqueueMicrotask(Job)')('check', 2, '--v2')
})

test('v2 captures later mutable numeric module bindings in functions', t => {
  project(t, 'function bump(): void { version++ }\nlet version = 0')('check', 0, '--v2')
})

test('v2 checks the message of Error called without new', t => {
  project(t, "function fail(): never { throw Error('missing') }")('check', 0, '--v2')
  project(t, "function fail(): never { throw Error(42) }")('check', 2, '--v2')
})

test('v2 checks lazy initialization of an optional DOM property', t => {
  project(t, `
    class Page {
      #response: Response | undefined
      response(value: Response): Response { return (this.#response ||= value) }
    }
  `)('check', 0, '--v2')
})

test('v2 matches an instantiated constructor alias against an optional target', t => {
  project(t, `
    type Box<T> = { value: T }
    type Factory = new <T>() => Box<T>
    function create(factory: Factory): Box<string> | undefined {
      let result: Box<string> | undefined
      result = new factory<string>()
      return result
    }
  `)('check', 0, '--v2')
})

test('v2 checks right-fold callback types with an initial value', t => {
  const source = 'function sum(xs: number[]): number { return xs.reduceRight((a, x) => a + x, 0) }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('a + x', "'wrong'"))('check', 2, '--v2')
})

test('v2 checks tuple assertions before assigning nullable aliases', t => {
  const source = `
    type Entry<T> = [T, number]
    function save<T>(data: Record<string, Entry<T> | null>, value: T): void {
      data['item'] = [value, 1] as Entry<T>
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value, 1', "value, 'bad'"))('check', 2, '--v2')
})

test('v2 uses tuple length to choose an unambiguous union member', t => {
  project(t, `
    type Entry<T> = [T, string] | [T]
    function save<T>(data: Record<string, Entry<T>>, value: T): void {
      data['item'] = [value, 'key']
    }
  `)('check', 0, '--v2')
})

test('v2 checks hoisted local function bodies even after a return', t => {
  for (const [async, after, bad] of [[true, true, false], [false, false, false], [false, true, true], [true, false, true]]) {
    const type = async ? 'Promise<number>' : 'number'
    const fn = `${async ? 'async ' : ''}function read(): ${type} { return ${bad ? '"wrong"' : '42'}; }`
    const body = after ? `return read(); ${fn}` : `${fn} return read();`
    const run = project(t, `function outer(): ${type} { ${body} }`)
    assert.deepEqual(run('check', bad ? 1 : 0, '--v2', '--json').reports.map(d => d.code), bad ? [2322] : [])
  }
})

test('v2 projects constructor parameters using class parameter constraints', t => {
  const source = 'class Pair<T extends string> { constructor(x: T, y: number) {} } function read(args: ConstructorParameters<typeof Pair>): number { return args[1]; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('args[1]', 'args[0]'))('check', 1, '--v2')
})

test('v2 checks response bodies and response metadata passed to a wrapper', t => {
  const source = 'function wrap(body?: BodyInit | null, options?: globalThis.ResponseInit): Response { return new Response(body, options); } function copy(res: Response) { return wrap(res.body, res); }'
  project(t, source)('check', 0, '--v2')
})

test('v2 resolves an inherited index through a namespace interface', t => {
  const source = 'namespace N { export interface Base { value: string } } interface Derived extends N.Base {} type Value = Derived["value"]; const x: Value = "ok";'
  project(t, source)('check', 0, '--v2')
})

test('v2 preserves dictionary rest bindings', t => {
  project(t, 'function read(props: Record<string, any>) { const { x, ...rest } = props; return rest.y || x; }')('check', 0, '--v2')
})

test('v2 publishes typed array exports in a cycle', t => {
  const source = 'import { read } from "./other"; export const values: string[] = []; export function get(): string { return read(); }'
  project(t, source, { 'src/other.ts': 'import { values } from "./main"; export function read(): string { return values[0]; }' })('check', 0, '--v2')
})

test('v2 checks assertions across instantiations with an unknown argument', t => {
  project(t, 'interface Store<T> { items: T[]; save: (value:T) => void } function erase<T>(s: Store<T>) { return s as Store<unknown>; }')('check', 0, '--v2')
})

test('v2 uses the constraint for return-only promise type parameters', t => {
  project(t, 'declare function read<T extends string>(key: number): Promise<T>; const result = read(1);')('check', 0, '--v2')
})

test('v2 resolves a captured immutable binding without exposing it to eager reads', t => {
  const source = 'function run() { const read = () => state.value; const state: {value: number} = {value: 1}; return read(); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('() => ', ''))('check', 2, '--v2')
})

test('v2 checks header entries, cookie lists and append arguments', t => {
  const source = 'function copy(h: Headers) { for (const [key, value] of h.entries()) h.append(key, value); for (const value of h.getSetCookie()) h.append("set-cookie", value); }'
  project(t, source)('check', 0, '--v2')
})

test('v2 checks string literal assertions to branded strings', t => {
  project(t, 'type Brand = string & { tag: true }; const value = "" as Brand;')('check', 0, '--v2')
})

test('v2 reads inherited DOM attributes by name', t => {
  project(t, 'function read(e: HTMLElement): string | null { return e.getAttribute("rel"); }')('check', 0, '--v2')
})

test('v2 preserves a numeric literal under a finite generic constraint', t => {
  const source = 'function respond<T extends string, U extends 200 | 404>(text: T, code: U): U { return code; } const result: 404 = respond("missing", 404);'
  project(t, source)('check', 0, '--v2')
})

test('v2 keeps distinct accessor read and write types', t => {
  const source = 'class Box { get current(): number { return 1; } set current(value: number | undefined) {} } const box = new Box(); box.current = undefined; const value: number = box.current;'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value: number = box', 'value: string = box'))('check', 1, '--v2')
})

test('v2 checks a generic callback assertion against its unknown instantiation', t => {
  const source = 'type Scope = <T>(fn?: () => T) => T; const scope = ((fn?: () => unknown) => { if (fn) return fn(); }) as Scope;'
  project(t, source)('check', 0, '--v2')
})

test('v2 infers a callback input from a later generic argument', t => {
  const source = 'function make<R,A>(create: (get: () => A) => R, arg: A): R { return create(() => arg); } const result: number = make(get => get(), 1);'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('result: number', 'result: string'))('check', 1, '--v2')
})

test('v2 distributes a string conditional across promise and string arguments', t => {
  const source = 'declare function convert<T extends string | Promise<string>>(v: T): T extends string ? number : boolean; function run(v: string | Promise<string>): number | boolean { return convert(v); }'
  project(t, source)('check', 0, '--v2')
})

test('v2 counts captured module state as read in a function initializer', t => {
  const source = 'let pending = false; const read = (): boolean => !pending; export const result = read();'
  project(t, source, {}, { compilerOptions: { strict: true, noUnusedLocals: true, target: 'ES2022', types: [] } })('check', 0, '--v2')
})

test('v2 checks the boolean bodyUsed flag', t => {
  const source = 'function consumed(res: Response): boolean { return res.bodyUsed; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('boolean', 'string'))('check', 1, '--v2')
})

test('v2 exposes a typed function table through a module cycle', t => {
  const source = 'import { read } from "./other"; export const api = { value: (x: string): string => x }; export function get(): string { return read(); }'
  project(t, source, { 'src/other.ts': 'import { api } from "./main"; export function read(): string { return api.value("a"); }' })('check', 0, '--v2')
})

test('v2 preserves closed recursive union aliases through generic records', t => {
  const source = 'type Child = string | Child[]; type Box<T> = { value: T; children: Child }; function read(b: Box<number>): Child { return b.children; }'
  project(t, source)('check', 0, '--v2')
})

test('v2 updates numeric tuple positions only on writable tuples', t => {
  const source = 'function bump(pair: [number, string]) { return pair[0]++; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('[number', 'readonly [number'))('check', 2, '--v2')
})

test('v2 iterates typed DOM query results and checks a labelled break', t => {
  const source = 'function find(root: HTMLElement, tag: string) { const nodes: NodeListOf<HTMLElement> = root.querySelectorAll<HTMLElement>(tag); outer: for (const e of nodes) { if (e.getAttribute("id")) break outer; } }'
  project(t, source)('check', 0, '--v2')
})

test('v2 narrows an unconstrained type parameter in a promise guard', t => {
  project(t, 'function run<T>(value: T) { if (value instanceof Promise) return value.finally(() => {}) as T; return value; }')('check', 0, '--v2')
})

test('v2 checks both alternatives of a tuple array push', t => {
  const source = 'function save(a: [string, Record<string, number>][] | [string, Record<string, string>][], key: string) { a.push([key, {}]); }'
  project(t, source)('check', 0, '--v2')
})

test('v2 accepts a named cleanup for finally', t => {
  project(t, 'function done(): void {} function run(input: Promise<number>): Promise<number> { return input.finally(done); }')('check', 0, '--v2')
})

test('v2 writes select values and indices', t => {
  const source = 'function update(el: HTMLSelectElement, value: string) { el.value = value; if (!el.multiple && el.selectedIndex === -1) el.selectedIndex = 0; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value: string', 'value: number'))('check', 1, '--v2')
})

test('v2 initializes an indexed any slot with an empty array', t => {
  project(t, 'function init(a: any[], i: number) { return a[i] ||= []; }')('check', 0, '--v2')
})

test('v2 iterates generic dictionary aliases stored in tuples', t => {
  project(t, 'type Dict<T> = Record<string, T>; function keys<T>(item: [Dict<T>]) { for (const k in item[0]) { return k; } }')('check', 0, '--v2')
})

test('v2 narrows unknown errors using the DOM exception constructor', t => {
  const source = 'function invalid(e: unknown): boolean { return e instanceof DOMException && e.name === "InvalidCharacterError"; }'
  project(t, source)('check', 0, '--v2')
})

test('v2 captures module dictionaries initialized without a prototype', t => {
  const source = 'let cache: Record<string, HTMLElement> = Object.create(null); const read = (key: string) => cache[key];'
  project(t, source)('check', 0, '--v2')
})

test('v2 slices union arrays without conflating element types', t => {
  const source = 'function copy(items: number[] | string[]): number[] | string[] { return items.slice(); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): number[] | string[]', '): boolean[]'))('check', 1, '--v2')
})

test('v2 checks ChildNode indexing and text creation against Node', t => {
  const source = 'function nodeText(doc: Document, list: NodeListOf<ChildNode>): Node { return list.length ? list[0] : doc.createTextNode(\'\'); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): Node', '): number'))('check', 1, '--v2')
})

test('v2 preserves the selected optional tuple slot', t => {
  const source = 'function first(pair: [string, number] | undefined): string | undefined { return pair?.[0]; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): string | undefined', '): number | undefined'))('check', 1, '--v2')
})

test('v2 projects a computed literal key across record unions', t => {
  const source = 'function value(obj: { key: number } | { key: string }, k: string): number | string { return obj[k as \'key\']; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): number | string', '): number'))('check', 1, '--v2')
})

test('v2 flattens a union of scalar and array elements by one level', t => {
  const source = 'function flatten(path: string | string[]): string[] { return [path].flat(); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): string[]', '): number[]'))('check', 1, '--v2')
})

test('v2 accepts non-boolean find predicates and preserves the result type', t => {
  const source = 'function choose(items: string[]): string | undefined { return items.find(s => s.length); }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('): string | undefined', '): number | undefined'))('check', 1, '--v2')
})

test('v2 checks deletion against the declared optional property', t => {
  const source = 'function remove(o: { active?: boolean }) { if (o.active) delete o.active; }'
  project(t, source)('check', 0, '--v2')
})

test('v2 preserves const keys when spreading a readonly tuple', t => {
  const source = 'function lookup(o: { a: string, b: string }) { const keys = [\'a\'] as const; const other = \'b\' as const; return [...keys, other].map(k => o[k]); }'
  project(t, source)('check', 0, '--v2')
})

test('v2 permits writes to let bindings in entry iteration', t => {
  const source = 'function modify(o: Record<string, string>) { for (let [key, value] of Object.entries(o)) { key = key.trim(); o[key] = value; } }'
  project(t, source)('check', 0, '--v2')
})

test('v2 recognizes the ChildNode mixin on Element', t => {
  const source = 'function view(x: Element): ChildNode { return x; }'
  project(t, source)('check', 0, '--v2')
})

test('v2 checks each member of a constrained union and the nullish fallback', t => {
  const source = 'function statusCode<T extends 301 | 302>(status?: T): 301 | 302 | 303 { return status ?? 302; }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('?? 302', '?? 304'))('check', 1, '--v2')
  project(t, source.replace('301 | 302 | 303', '302 | 303'))('check', 1, '--v2')
})

test('v2 distributes return types and calls across callback aliases', t => {
  const source = `
    type Fn<T> = (arg: T) => T
    type Both = Fn<string> | Fn<number>
    const result: ReturnType<Both> = 1`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('= 1', '= false'))('check', 1, '--v2')
})

test('v2 binds a contextual rest tuple after a fixed parameter', t => {
  const source = `const f: (head: string, count: number, flag?: boolean) => number =
    (head, ...tail) => { return tail[0] }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('tail[0]', 'head'))('check', 1, '--v2')
})

test('v2 projects optional element access over every key', t => {
  const source = `function read(obj: { x: string, y: number } | undefined, key: 'x' | 'y'): string | number | undefined {
    return obj?.[key]
  }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("'y'", "'missing'"))('check', 2, '--v2')
})

test('v2 preserves rest fields in an intersection with a discriminated union', t => {
  project(t, `
    type Options<T> = { value: T } & ({ strict?: true } | { strict: false })
    function read<T>(options: Options<T>) {
      const { strict, ...rest } = options
      return rest.value
    }`)('check', 0, '--v2')
})

test('v2 checks request cloning and response construction', t => {
  const source = `
    function copy(req: Request, init?: RequestInit): Request {
      const cloned = req.clone()
      return new Request(cloned, init)
    }
    async function respond(r: Promise<Response>, mime: string | null) {
      const headers = new Response(null, { headers: mime ? { 'Content-Type': mime } : undefined })
      return new Response(null, await r)
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('req.clone()', 'req.clone(42)'))('check', 2, '--v2')
})

test('v2 resolves literal indexed promise results before then callbacks', t => {
  const source = `
    type Parts = { raw: ArrayBuffer, label: string }
    declare function get<K extends keyof Parts>(key: K): Promise<Parts[K]>
    const text = get('raw').then(buffer => new TextDecoder().decode(buffer))`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("get('raw')", "get('label')"))('check', 2, '--v2')
})

test('v2 checks aliased rest callbacks against each overload', t => {
  const source = `
    class Payload<P extends string> {
      name: string = ''
    }
    type Fn<P extends string> = (value: Payload<P>) => void
    type Path<A extends string, B extends string> = A extends '' ? B : A
    interface Register<A extends string> {
      <T extends string>(...handlers: Fn<Path<A, T>>[]): void
      <T extends string>(name: string, handler: Fn<T>): void
    }
    class Service<A extends string> {
      register: Register<A> = (first: string | Fn<string>, ...handlers: Fn<string>[]) => {}
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('...handlers: Fn<string>[]', '...handlers: number[]'))('check', 2, '--v2')
})

test('v2 checks all observable fields of this against a specialized union arm', t => {
  const source = `
    type Options = { flag: boolean }
    interface Consumer {
      <O extends Partial<Options>, U extends string>(value: Box | number, opts?: O): Promise<U>
      <U extends string>(value: Box | number, opts?: Partial<Options>): Promise<U>
    }
    declare const consume: Consumer
    class Box<T extends string = 'a', I = {}> {
      get<U extends string>(value: U): U
      get(value: string) { return value }
      value: string = 'a'
      check(opts?: Partial<Options>): Promise<string> { return consume(this, opts) }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("value: string = 'a'", "value!: T"))('check', 2, '--v2')
})

test('v2 calls every member of a deferred callback union', t => {
  const source = `
    type Callback<T> = (value: T) => string
    type Other<T> = (value: T) => number
    type Action<T> = Callback<T> | Other<T>
    function run<T>(fn: Action<T>, value: T) { return fn(value) }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('fn(value)', 'fn()'))('check', 2, '--v2')
})

test('v2 reads request metadata and checks indexed body methods', t => {
  const source = `
    function copy(req: Request) {
      const init: RequestInit = { cache: req.cache, credentials: req.credentials, keepalive: req.keepalive }
      return new Request(req.url, init)
    }
    function read<K extends 'blob' | 'formData'>(key: K, req: Request) { return req[key]() }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("'blob'", "'bodyUsed'"))('check', 2, '--v2')
})

test('v2 keeps a fluent path parameter out of observable fields', t => {
  const source = `
    type Path<A extends string, B extends string> = A extends '' ? B : A
    class Builder<P extends string> {
      label: string = ''
      next<Q extends string>(key: Q): Builder<Path<P, Q>> { return this }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("label: string = ''", 'label!: P'))('check', 2, '--v2')
})

test('v2 contextually checks named async functions and literal defaults', t => {
  const source = `
    type Handler = (value: number) => Promise<number>
    function make({ offset = 1 }: { offset?: number }): Handler {
      return async function add(value) { return value + offset }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value + offset', '"bad"'))('check', 1, '--v2')
})

test('v2 preserves optional calls and literal tuple element types', t => {
  const source = `
    const names = ['first', 'last'] as const
    type Field = (typeof names)[number]
    function build(base: string, field: Field, value?: string) {
      const url = new URL('/path', base)
      url.searchParams.append(field, value?.replace(/x/g, '') ?? '')
      return url.href
    }
    const field: Field = 'first'`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("= 'first'", "= 'missing'"))('check', 1, '--v2')
})

test('v2 narrows a double negation before testing a string', t => {
  project(t, 'const matches = (s: string | null): boolean => !!s && /a/.test(s)')('check', 0, '--v2')
  project(t, 'const matches = (s: string | null): boolean => /a/.test(s)')('check', 1, '--v2')
})

test('v2 checks a generic implementation in a constructor fallback', t => {
  const source = `
    interface Store<T> { read(): T }
    class Empty<T> implements Store<T> { read(): T { throw new Error() } }
    class Chain<T> implements Store<T> {
      constructor(init: { stores: Store<T>[] }) {}
      read(): T { throw new Error() }
    }
    class Base<T> { store!: Store<T> }
    class Derived<T> extends Base<T> {
      constructor(options: { store?: Store<T> }) {
        super()
        this.store = options.store ?? new Chain({ stores: [new Empty()] })
      }
    }`
  project(t, source)('check', 0, '--v2')
})

test('v2 checks an optional callback inside a conditional tuple', t => {
  const source = `
    type Read = (input: string | string[]) => string | string[]
    function reader(skip: boolean): [Read | undefined, string] {
      return skip ? [undefined, ''] : [(input) => input.slice(), 'copy']
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('input.slice()', '42'))('check', 1, '--v2')
})

test('stream instances are valid weak keys', t => {
  project(t, 'const m:WeakMap<ReadableStream,string>=new WeakMap<ReadableStream,string>();')('check', 0, '--v2')
  project(t, 'type Invalid=WeakMap<string,string>;')('check', 2, '--v2')
})

test('bigint shifts preserve the operand domain', t => {
  const src = 'let x=1n; x <<= 8n; const y:bigint=(x >> 2n) | 1n;'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('8n', '8'))('check', 2, '--v2')
})
test('array conversions and insertions check their element types', t => {
  const src = "const a='1.2'.split('.').map(Number); a.splice(0,1,3,4); a.fill(0);"
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('3,4', "3,'4'"))('check', 2, '--v2')
})

test('v2 checks annotated route callback patterns and stream pairs', t => {
  const run = project(t, `
    interface Route { path: string }
    const routes: Route[] = [{ path: '/' }]
    const paths: string[] = routes.map(({ path }: Route) => path)
    routes.reduce((acc, { path }: Route) => { acc.push(path); return acc }, [] as string[])
    function connect() {
      const { readable, writable } = new TransformStream()
      const input: ReadableStream = readable
      const output: WritableStream = writable
    }
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks message data and URL constructor unions', t => {
  const run = project(t, `
    type Incoming = Omit<MessageEvent, 'data'> & { readonly data: string }
    const create = (data: string): Incoming => new MessageEvent('message', { data: data })
    const copy = (url: string | URL | null): URL | null => url ? new URL(url) : null
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks optional overload parameters and indexed route alternatives', t => {
  const run = project(t, `
    interface Lookup {
      (s: string): string
      (s: string, key: string, prefix?: string): string | undefined
    }
    const lookup: Lookup = (s, key?, prefix?: string) => key ? prefix : s
    const pattern = (p: readonly [string, string, RegExp | true] | '*'): RegExp =>
      p[2] === true || p === '*' ? /./ : p[2]
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects an incompatible annotated callback pattern', t => {
  const run = project(t, `
    const routes = [{ path: '/' }]
    routes.map(({ path }: { path: number }) => path)
  `)
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 discriminates callable tuple heads and retains spread overrides', t => {
  const run = project(t, `
    interface Options { secure?: boolean }
    const secure = (opt?: Options): Options => ({ ...opt, secure: true })
    const route = (...args: [() => string, Options] | [Options, string]): string => {
      if (typeof args[0] === 'function') {
        const [get] = args
        return get()
      }
      return args[1]
    }
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 narrows fixed tuple unions by length in both branches', t => {
  const run = project(t, `
    const read = (rows: [string[]] | [number[], string[]]): string =>
      rows.length === 2 ? rows[1][rows[0][0]] : rows[0][0]
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 retains the class type and constructor query on type-only imports', t => {
  const run = project(t, `
    import type { Box } from './box'
    type Read = (typeof Box.prototype)['read']
    export const read = (box: Box): string => box.read()
  `, { 'src/box.ts': 'export class Box { read(): string { return "ok" } }' })
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks nested optional maps over numeric and string literal keys', t => {
  const run = project(t, `
    type Status = -1 | 200
    type Format = 'text' | 'json'
    type Responses = { [S in Status]?: { [F in Format]?: unknown } }
    const responses: Responses = {}
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 string enum values must match the literal union', t => {
  const run = project(t, `
    enum Usage { Read = 'read', Other = 'other' }
    type Access = 'read' | 'write'
    const ok: Access = Usage.Read
    const bad: Access = Usage.Other
  `)
  const { reports, stats } = run('check', 1, '--v2', '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 preserves string enum elements through Object.values', t => {
  const run = project(t, `
    enum Mode { Read = 'read', Write = 'write' }
    const modes = Object.values(Mode)
    const present: boolean = modes.includes(Mode.Read)
    const wrong: number = modes[0]
  `)
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 checks named callbacks and typed generator expressions', t => {
  const run = project(t, `
    function apply(fn: (input: string) => unknown) { return fn('ok') }
    const value = apply(function convert(input) { return input.toUpperCase() })
    const items = function* <T>(item: T): Generator<T> { yield item }
    const request: Request = new Request('https://example.org')
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 joins definite object assignments across try and catch', t => {
  const run = project(t, `
    function read(): { ok: boolean } {
      let result: { ok: boolean } | undefined
      try { result = { ok: true } } catch (error) { result = { ok: false } }
      return result
    }
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 diagnoses an undefined object return when only one try path assigns', t => {
  const run = project(t, `
    function read(): { ok: boolean } {
      let result: { ok: boolean } | undefined
      try { result = { ok: true } } catch (error) {}
      return result
    }
  `)
  const { stats, reports } = run('check', 1, '--v2', '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => [r.code, r.line, r.column]), [[2322, 5, 7]])
  assert.match(reports[0].message, /Type 'undefined' is not assignable/)
})

test('v2 checks URLSearchParams callbacks and tuple forwarding', t => {
  const run = project(t, `
    const params = new URLSearchParams()
    params.forEach((value, key) => { params.append(key, value) })
    const connect = (...args: ConstructorParameters<typeof WebSocket>) => new WebSocket(...args)
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 checks an empty interface augmentation against a relative re-export', t => {
  const run = project(t, `
    import type { Fields } from './fields'
    declare module './api' { interface Variables extends Fields {} }
  `, {
    'src/api.ts': "export type { Variables } from './context'",
    'src/context.ts': 'export interface Variables {}',
    'src/fields.ts': 'export interface Fields { id: string }'
  })
  assert.equal(run('check', 0, '--v2', '--json').stats.Independent, 4)
})

test('v2 narrows a property for overload selection with a typeof equality guard', t => {
  const run = project(t, `
    interface ReadKey { (key: string): string; (): number }
    declare const readKey: ReadKey
    function read(options: { key: string | { name: string } }): string {
      if (typeof options.key == 'string') return readKey(options.key)
      return readKey(options.key.name)
    }
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 checks bigint defaults and membership on conditional sets', t => {
  const run = project(t, `
    function has(x: { value?: bigint; flag?: boolean }, { list = [] }: { list?: string[] }) {
      const a: Set<bigint> = new Set()
      const b: Set<bigint> = new Set()
      const flag = (x.flag ||= list.length > 0)
      const value = (x.value ||= 1n)
      return (flag ? a : b).has(value)
    }
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 resolves nested literal keys on a forward generic alias', t => {
  const run = project(t, `
    type Box<T> = { inner: { value: T } }
    type TextBox = Box<string>
    type Value = TextBox['inner']['value']
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 rejects conflicting inherited fields in a module augmentation', t => {
  const run = project(t, `
    import type { Fields } from './fields'
    declare module './api' { interface Variables extends Fields {} }
  `, {
    'src/api.ts': 'export interface Variables { id: number }',
    'src/fields.ts': 'export interface Fields { id: string }'
  })
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 declines an unresolved nested key on a forward generic alias', t => {
  const run = project(t, `
    type Box<T> = { inner: { value: T } }
    type TextBox = Box<string>
    type Value = TextBox['inner']['missing']
  `)
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 preserves a generic value through an overloaded initializer', t => {
  const run = project(t, `
    type State = { <T>(x: T | (() => T)): [T]; <T = undefined>(): [T | undefined] }
    declare const state: State
    function wrap<T>(x: T): T { const [v] = state(() => x); return v }
    function wrong<T>(x: T): string { const [v] = state(() => x); return v }
  `)
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 declines unproven compatibility of an exposed generic default', t => {
  const run = project(t, `
    class Box<A = any, B extends object = {}> { first!: A; value!: B }
    declare const box: Box
    function read<A = any, B extends object = {}>(): Box<A, B> { return box }
  `)
  assert.equal(run('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 narrows a correlated tuple value only on the present branch', t => {
  const run = project(t, `
    type Pair = [undefined] | [{ id: number }, { value: string }]
    function read(pair: Pair): string {
      const [key, item] = pair
      if (key) return item.value
      return item.value
    }
  `)
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.code]), [[6, 18048]])
})

test('v2 eliminates the true literal after a truthy optional property guard', t => {
  const run = project(t, `
    function pick(opts?: { stream?: boolean | { id: number } }): number {
      if (opts?.stream) {
        if (opts.stream === true) return 0
        const bad: string = opts.stream.id
        return opts.stream.id
      }
      return 1
    }
  `)
  const { reports } = run('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 accepts a Promise as an object', t => {
  const run = project(t, `
    declare const pending: Promise<number>
    const result: object = pending
  `)
  assert.deepEqual(run('check', 0, '--v2', '--json').reports, [])
})

test('v2 checks ambient variables, forward Partial, Promise bases and guarded indexes', t => {
  const run = project(t, `
    export interface Subscription<T> extends Promise<T> { cancel(): void }
    interface Source<T, E> { subscribe(observer: Partial<Observer<T, E>>): void }
    export interface Observer<T, E> { next(value: T): void; error(value: E): void }
    export type Values<T> = string extends keyof T ? T[string] : number extends keyof T ? T[number] : never
  `, { 'src/env.d.ts': 'declare var runtime: { env: Record<string, string | undefined> }' })
  assert.equal(run('check', 0, '--v2', '--json').stats.Independent, 2)
})

test('v2 narrows function-scoped variables after a false predicate exits', t => {
  const run = project(t, `
    function object(x: unknown): x is Record<string, unknown> { return typeof x === 'object' }
    function check(x: unknown): boolean {
      var ctor, proto
      if (object(x) === false) return false
      ctor = x.constructor
      proto = ctor.prototype
      if (object(proto) === false) return false
      return proto.hasOwnProperty('key')
    }
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks disposal hooks and reports readonly symbol writes', t => {
  const run = project(t, `
    Symbol.dispose ??= Symbol()
    Symbol.asyncDispose ??= Symbol()
    function wrap<T>(value: T) {
      const it = value as T & Partial<Disposable>
      const previous = it[Symbol.dispose]
      it[Symbol.dispose] = () => { previous?.call(it) }
    }
  `, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2023', 'ESNext.Disposable'] } })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2540, 2540])
})

test('v2 substitutes the inherited Promise result type', t => {
  const run = project(t, `
    export interface Subscription<T> extends Promise<T> { cancel(): void }
    declare const pending: Subscription<number>
    const valid: Promise<number> = pending
    const invalid: Promise<string> = pending
  `)
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => [r.line, r.code]), [[5, 2322]])
})

test('v2 preserves numeric inverse keys and all names sharing a value', t => {
  const source = `
    type Names<V, T extends Record<PropertyKey, PropertyKey>> = { [K in keyof T]: V extends T[K] ? K : never }[keyof T]
    type Inverse<T extends Record<PropertyKey, PropertyKey>> = { [V in T[keyof T]]: Names<V, T> }
    const codes = { first: -1, second: -1, third: -2 } as const
    const inverse: Inverse<typeof codes> = { [-1]: 'second', [-2]: 'third' }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace("'second'", "'third'"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks branded literals, mixed index domains and async iterable inference', t => {
  const source = `
    type Brand = 'tag' & { brand: 'tag' }
    type Json = string | { readonly [key: string | number]: Json; [key: symbol]: never }
    type Transform<T> = T extends AsyncIterable<infer A, infer B, infer C> ? AsyncIterable<A, B, C> : T
    type Exact = { a?: 0 | undefined } extends { a?: 0 } ? false : true
    const exact: Exact = false
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('symbol]: never', 'symbol]: Missing'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 requires both branches to initialize a protected field', t => {
  const source = `
    class Box {
      protected readonly value: string
      protected constructor(input: string)
      protected constructor(input: number)
      protected constructor(input: string | number) {
        if (typeof input === 'string') { this.value = input } else { this.value = 'default' }
      }
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  for (const invalid of [source.replace("this.value = 'default'", ''), source + 'new Box(1)']) {
    assert.equal(project(t, invalid)('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 checks a closure capturing a later subscription and an async iterator', t => {
  const source = `
    interface Handle { stop(): void }
    interface Source { listen(): Handle }
    function observe(source: Source, signal: AbortSignal): AsyncIterableIterator<number> {
      function cancel() { subscription.stop() }
      const subscription = source.listen()
      signal.addEventListener('abort', cancel, { once: true })
      const iterator: AsyncIterableIterator<number> = {
        [Symbol.asyncIterator]() { return iterator },
        async next() { return { value: 1, done: false } }
      }
      return iterator
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 narrows the source of a destructured settlement tag', t => {
  const source = `
    function read<T>(input: PromiseSettledResult<T>): T {
      const result = input
      const { status } = result
      if (status === 'fulfilled') { return result.value }
      throw result.reason
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('result.value', 'result.missing'))('check', 1, '--v2', '--json').reports[0].code, 2339)
})

test('v2 checks DOM exception predicates, construction and form entry tuples', t => {
  const source = `
    function aborted(x: unknown): x is DOMException | Error { return x instanceof Error }
    function read(data: FormData) {
      for (const [key, value] of data.entries()) {
        const entry: FormDataEntryValue = value
        throw new DOMException(key, 'AbortError')
      }
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('DOMException(key', 'DOMException(42'))('check', 1, '--v2', '--json').reports[0].code, 2345)
})

test('v2 checks a guarded freeze and indexed Error subclass', t => {
  const source = `
    class Wrapped extends Error {
      [key: string]: unknown
      constructor(input: object) {
        super('wrapped')
        if (Object.freeze) Object.freeze(input)
      }
    }
    function wrap(input: object): Error { return new Wrapped(input) }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 keeps generic keys in a recursive comparison after truthiness guards', t => {
  const source = `
    const equal = <T>(a: T, b: T): boolean => {
      const objects = a && b && typeof a === 'object' && typeof b === 'object'
      return !!objects && Object.entries(a).every(([k, v]) => equal(v, b[k as keyof T]))
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks recursive proxy traps and their arguments', t => {
  const source = `
    const empty = () => {}
    function make(path: readonly string[], memo: Record<string, unknown>) {
      const name = path.join('.')
      memo[name] ??= new Proxy(empty, {
        get(target, key) {
          if (typeof key !== 'string') return undefined
          return make([...path, key], memo)
        }
      })
      return memo[name]
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('...path, key', '...path, missing'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks callbacks against the direct generic base of a factory result', t => {
  const source = `
    interface Sink<T, E> { next(value: T): void; error(error: E): void }
    interface Stream<T, E> { subscribe(sink: Partial<Sink<T, E>>): void }
    interface Extended<T, E> extends Stream<T, E> { close(): void }
    declare function create<T, E>(cb: (sink: Sink<T, E>) => void): Extended<T, E>
    function map<T, E>(input: Stream<T, E>): Stream<T, E> {
      return create(sink => {
        input.subscribe({ next(value) { sink.next(value) }, error(e) { sink.error(e) } })
      })
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('sink.next(value)', 'sink.next(missing)'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks string union separators and inherited Blob properties', t => {
  const source = `
    interface NamedBlob extends Blob { readonly name: string }
    function normalize(file: NamedBlob, sep: '.' | '-' | '_'): string {
      return file.name.split(sep).join('.') + file.size
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('file.size', 'missing'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 projects constructor methods and specialized inferred returns', t => {
  const source = `
    interface Bus { on(key: string, cb: (event: number) => void): void }
    type Ctor = new (url: string) => Bus
    type Listener<T extends Ctor> = Parameters<InstanceType<T>['on']>[1]
    type Payload<T extends Ctor> = Parameters<Listener<T>>[0]
    function box<T>(value: T) { return { value } }
    type Box<T> = ReturnType<typeof box<T>>
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace("'on'", "'missing'"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 narrows async iterator steps before enqueuing a stream chunk', t => {
  const source = `
    function stream<T>(input: AsyncIterable<T, void>): ReadableStream<T> {
      const it = input[Symbol.asyncIterator]()
      return new ReadableStream({
        async cancel() { await it.return?.() },
        async pull(controller) {
          const step = await it.next()
          if (step.done) { controller.close(); return }
          controller.enqueue(step.value)
        }
      })
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('step.value', '42'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks the disposal contract of an async iterator resource', t => {
  const source = `
    declare function acquire<T, R, N>(input: AsyncIterable<T, R, N>): AsyncIterator<T, R, N> & AsyncDisposable
    async function* read<T>(input: AsyncIterable<T>): AsyncGenerator<T> {
      await using it = acquire(input)
      const step = await it.next()
      if (step.done) return step.value
      yield step.value
    }
  `
  const config = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2023', 'ESNext.Disposable'], types: [] } }
  assert.equal(project(t, source, {}, config)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace(' & AsyncDisposable', ''), {}, config)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 preserves literal brands and selected generic fields', t => {
  const source = `
    const marker = 'tag' as 'tag' & { brand: 'tag' }
    interface Box<T> { value: T }
    type Selected<T> = Pick<Box<T>, 'value'>
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace("'value'", "'missing'"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 resolves branded computed keys and constrained dictionary defaults', t => {
  const source = `
    const key = 'ready' as 'ready' & { brand: 'ready' }
    type Flag = { [key]: true }
    interface Dictionary { [key: string]: number }
    type Options<T extends Dictionary = {}> = { values: T }
    type Default = Options
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('[key]', '[missing]'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 resolves declared object types before checking function signatures', t => {
  const source = `export const codes: Record<number, string> = { 400: 'bad' } as const;
    export function lookup(code: keyof typeof codes): string { return codes[code]; }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks numeric inverse values against the declared source names', t => {
  const source = `
    type Names<V, T extends Record<PropertyKey, PropertyKey>> = { [K in keyof T]: V extends T[K] ? K : never }[keyof T]
    type Inverse<T extends Record<PropertyKey, PropertyKey>> = { [V in T[keyof T]]: Names<V, T> }
    export const codes: Record<'bad' | 'missing', number> = { bad: 400, missing: 404 }
    export const names: Inverse<typeof codes> = { 400: 'bad', 404: 'missing' } as const
    export function lookup(code: keyof typeof names) { return names[code] }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  for (const value of ["'other'", 'unknownName'])
    assert.equal(project(t, source.replace("400: 'bad'", '400: ' + value))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 retains constraints on recursive generic method results', t => {
  const source = `
    interface Builder<T, B extends boolean> { add<U>(value: U): Builder<U, B> }
    declare function create<T>(): Builder<T, false>
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('T, false', 'T, string'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 narrows a function-local registry symbol in a closure', t => {
  const src = 'function memo(value: string) { const key = Symbol.for("memo"); let slot: string | typeof key = value; return (): string => { if (slot !== key) return slot; return value; }; }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('return slot;', 'return 1;'))('check', 1, '--v2')
})

test('v2 checks a numeric limit on optional string splitting', t => {
  const src = 'declare const s: string | undefined; const part: string | undefined = s?.split(";", 1)[0]?.trim();'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('string | undefined =', 'number | undefined ='))('check', 1, '--v2')
})

test('v2 partitions constrained arrays before mapping', t => {
  const src = 'interface A { n: number } interface B { s: string } function f<T extends A | B | A[] | B[]>(x: T) { return Array.isArray(x) ? x.map(item => typeof item) : typeof x }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('typeof item', 'missing(item)'))('check', 2, '--v2')
})

test('v2 inherits optional fields from a generic omission', t => {
  const src = 'interface Base<T> { value: T; drop: string } interface Options<T> extends Partial<Omit<Base<T>, "drop">> { drop: number } const x: Options<number> = { drop: 1 }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('drop: 1', 'drop: "bad"'))('check', 1, '--v2')
})

test('v2 projects every numeric key and narrows unknown status fields', t => {
  const src = `
    declare const codes: { "400": "bad"; "404": "missing" }
    declare const key: 400 | 404
    const label: "bad" | "missing" = codes[key]
    function statusCode(data: Record<string, unknown>): number {
      if (typeof data["status"] === "number") return data["status"]
      return 200
    }
  `
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('label: "bad" | "missing"', 'label: "bad"'))('check', 1, '--v2')
})

test('v2 propagates optional access only through a required array field', t => {
  const src = 'declare const info: { items: { n: number }[] } | undefined; const values: number[] | undefined = info?.items.map(item => item.n)'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('items:', 'items?:'))('check', 2, '--v2')
})

test('v2 distributes a conditional spread over record alternatives', t => {
  const src = 'function merge(x: { a: string } | { b: number }, flag: boolean) { return { ...x, ...(flag && { ok: true }) } }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('ok: true', 'ok: missing()'))('check', 2, '--v2')
})

test('v2 checks each array alternative in a contextual spread', t => {
  const src = 'declare const xs: string[] | number[]; declare function take(x: (string | number)[]): void; take([...xs])'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('number[]', 'boolean[]'))('check', 2, '--v2')
})

test('v2 contextualizes named async callbacks in array fields', t => {
  const src = 'declare function take(x: Partial<{ fs: ((x: number) => Promise<number>)[] }>): void; take({ fs: [async function f(x) { return x }] })'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('return x', 'return missing(x)'))('check', 2, '--v2')
})

test('v2 tracks an immediate property assignment on a local arrow', t => {
  const src = 'function make(n: number) { const f = () => n; f.value = n; return f.value }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('= n;', '= missing;'))('check', 2, '--v2')
})

test('v2 infers the promised result of an async thunk', t => {
  const src = 'declare function run<T>(fn: () => Promise<T>): T; const x: number = run(async () => 1)'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('=> 1', '=> missing()'))('check', 2, '--v2')
})

test('v2 isolates nested generator yield annotations from outer inference', t => {
  const src = 'async function* outer() { async function* inner(): AsyncGenerator<number> { yield 1 } yield 2 }'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('yield 1', 'yield "bad"'))('check', 1, '--v2')
})

test('v2 checks nonrecursive leaves of a recursive mapped index', t => {
  const src = `
    interface Tree { [key: string]: string | Tree }
    type CopyTree<T extends Tree> = { [K in keyof T]: T[K] extends infer V ? V extends string ? V : V extends Tree ? CopyTree<V> : never : never }
    type Checked<T extends Tree> = T
    type Result<T extends Tree> = Checked<CopyTree<T>>
  `
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('extends string ? V', 'extends string ? number'))('check', 2, '--v2')
})

test('v2 preserves optional chains and ambient global dictionaries', t => {
  project(t, `
    export function read(headers: Headers) {
      const test = globalThis.settings?.env?.['MODE'] === 'test'
      return test && headers.get('accept')?.split(',').some(s => s.trim() === 'json')
    }`, { 'src/env.d.ts': 'declare var settings: { env: Record<string, string | undefined> };' })('check', 0, '--v2')
})

test('v2 checks annotated callbacks and discriminated tuple spreads', t => {
  project(t, `
    type Pair = [undefined, string] | [Error, undefined]
    type Row = [...Pair, index: number]
    function rows(xs: string[]) {
      return xs.map((s, i): Row => { return [undefined, s, i] })
    }`)('check', 0, '--v2')
  project(t, 'function done() { return { done: true, value: undefined } as const }')('check', 0, '--v2')
})

test('v2 joins a guarded assertion with the undefined branch', t => {
  project(t, `
    function ensure(x: unknown): asserts x is string { if (typeof x !== 'string') throw new Error() }
    function read(x: unknown): string | undefined {
      if (x !== undefined) { ensure(x) }
      return x
    }`)('check', 0, '--v2')
  project(t, 'function tag(x: unknown): "stop" { if (x === "stop") return x; throw new Error() }')('check', 0, '--v2')
})

test('v2 validates header rows and async iterator element types', t => {
  project(t, 'const headers = new Headers([["vary", "accept"]])')('check', 0, '--v2')
  project(t, 'const headers = new Headers([["vary", 1]])')('check', 2, '--v2')
  project(t, 'function stream(x: AsyncIterableIterator<string>): AsyncIterable<unknown> { return x }')('check', 0, '--v2')
  project(t, 'function stream(x: AsyncIterableIterator<string>): AsyncIterable<number> { return x }')('check', 2, '--v2')
})

test('v2 checks conditional constructor arguments against the awaited callback result', t => {
  const source = `
    type Callback = (...args: any[]) => object | Promise<object>
    type Unwrap<T> = T extends (...args: any[]) => infer R ? Awaited<R> : T
    class Box<T extends object> {
      change<U extends object | Callback>() { return new Box<U extends Callback ? Unwrap<U> : U>() }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Promise<object>', 'Promise<string>'))('check', 2, '--v2')
})

test('v2 keeps optional fields after destructuring a partial generic record', t => {
  const source = `
    interface Options<T> { items: T[]; label: string }
    type Input = Options<number>
    function read(o: Partial<Input>) { const { items = [], ...rest } = o; return rest.label }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Partial<Input>)', 'Partial<Input>): number'))('check', 1, '--v2')
})

test('v2 joins a cached promise only after replacing its unique symbol sentinel', t => {
  const source = `
    function once<T>(fn: () => Promise<T>): () => Promise<T> {
      const empty = Symbol()
      let value: Promise<T> | typeof empty = empty
      return (): Promise<T> => {
        if (value === empty) value = fn()
        return value
      }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value = fn()', 'value = empty'))('check', 2, '--v2')
})

test('v2 narrows indexed receivers and retains the generic spread source', t => {
  const guard = `
    function isRecord(x: unknown): x is Record<string, unknown> { return typeof x === 'object' && x !== null }
    function valid(value: unknown) { return isRecord(value) && isRecord(value['item']) && 'code' in value['item'] }`
  project(t, guard)('check', 0, '--v2')
  project(t, guard.replace(" && isRecord(value['item'])", ''))('check', 2, '--v2')
  const update = "function update<T extends { value: string }>(item: T): T { return { ...item, value: 'ok' } }"
  project(t, update)('check', 0, '--v2')
  project(t, update.replace('...item, ', ''))('check', 2, '--v2')
})

test('v2 checks readonly bigint result fields and constructor assignments', t => {
  const source = `
    class Result {
      readonly count: bigint
      readonly changed?: bigint
      constructor(count: bigint, changed: bigint | undefined) {
        this.count = count
        this.changed = changed
      }
    }
    class Maybe {
      readonly count: bigint | undefined
      constructor(count: bigint | undefined) { this.count = count }
    }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('this.count = count', 'this.count = changed'))('check', 1, '--v2')
})

test('v2 infers optional booleans from destructured defaults', t => {
  const source = 'function enabled({ flag = false } = {}): boolean { return flag }'
  project(t, source + '\nenabled(); enabled({ flag: true })')('check', 0, '--v2')
  project(t, source + '\nenabled({ flag: 1 })')('check', 1, '--v2')
})

test('v2 resolves an ambient class before its declaration', t => {
  project(t, `
    export interface Client { send(request: RequestData): void }
    export declare class RequestData { pause(): void }
  `)('check', 0, '--v2')
})

test('v2 checks a global typed array subclass with static signatures', t => {
  project(t, 'export const value = 1', {
    'src/bytes.d.ts': `declare class Bytes extends Uint8Array {
      static isBytes(value: unknown): value is Bytes
      static compare(a: Uint8Array, b: Uint8Array): number
    }`
  })('check', 0, '--v2')
})

test('v2 retains string key constraints inside conditional templates', t => {
  project(t, 'export type Label<O,T> = { [K in keyof O & string]: K extends keyof T ? `field:${K}` : never }')('check', 0, '--v2')
  project(t, 'export type Label<O,T> = { [K in keyof O]: K extends keyof T ? `field:${K}` : never }')('check', 2, '--v2')
})

test('v2 follows mapped keys through nested conditional aliases', t => {
  project(t, `
    type Filter<V,K> = V extends null ? never : K
    type Keep<V,K> = V extends undefined ? never : Filter<V,K>
    type Keys<T> = { [K in keyof T]: Keep<T[K],K> }[keyof T]
    export type Fields<T> = { [K in Keys<T>]: T[K] }
  `)('check', 0, '--v2')
})

test('v2 narrows object unions in array and string guards', t => {
  project(t, `
    function text(x: unknown): x is string { return typeof x === 'string' }
    export function size(x: ArrayLike<unknown> | string | object): number {
      if (Array.isArray(x) || text(x)) return x.length
      return 0
    }
  `)('check', 0, '--v2')
})

test('v2 preserves generic readonly results and array elements', t => {
  project(t, `
    function freeze<T>(value: T): Readonly<T> { return Object.freeze(value) }
    function list(value: unknown): value is readonly unknown[] { return Array.isArray(value) }
    export function wrap<T>(value: T | ReadonlyArray<T>): ReadonlyArray<T> {
      if (list(value)) return value
      return freeze([value])
    }
  `)('check', 0, '--v2')
})

test('v2 recognizes string dictionaries through tuple identity aliases', t => {
  project(t, `
    type Identity<T> = [T] extends [unknown] ? T : never
    type Dict<K extends keyof any,V> = Identity<{ [P in K]: V }>
    function read(x: Record<string, unknown>) { return x.key }
    export function use(x: Dict<string,unknown>) { return read(x) }
  `)('check', 0, '--v2')
})

test('v2 checks detached Object prototype tags', t => {
  project(t, 'const tag = Object.prototype.toString; export function name(x: unknown): string { return tag.call(x) }')('check', 0, '--v2')
})

test('v2 checks readonly factories and their method bodies', t => {
  const source = `
    interface NodeBase { readonly kind: 'item' | 'other' }
    interface Item extends NodeBase { readonly kind: 'item'; readonly name: string }
    function freeze<T>(x: T): Readonly<T> { return Object.freeze(x) }
    type Factory = Readonly<{ is(x: NodeBase): x is Item; create(name: string): Readonly<Item> }>
    export const factory: Factory = freeze<Factory>({
      is(x): x is Item { return x.kind === 'item' },
      create(name) { return freeze({ kind: 'item', name }) }
    })
    export const item: Item = factory.create('a')
  `
  project(t, source)('check', 0, '--v2')
  const wrong = source.replace("kind: 'item', name", "kind: 'item', name: 42")
  const { reports } = project(t, wrong)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 checks readonly object returns with optional spreads and defaults', t => {
  project(t, `
    interface Item { readonly name: string; readonly flag?: boolean }
    type Maker = { create(name: string, flag?: boolean, opts?: { flag?: boolean }): Readonly<Item> }
    export const maker: Maker = { create(name, flag = false, opts?) { return { name, flag, ...opts } } }
  `)('check', 0, '--v2')
})

test('v2 preserves finite suffixes and numeric template spans', t => {
  project(t, 'type Op = "a" | "b"; export type Label = `${Op}$` | `size(${number}, ${number})`')('check', 0, '--v2')
})

test('v2 checks spreads from readonly dictionaries', t => {
  project(t, `
    function freeze<T>(value: T): Readonly<T> { return Object.freeze(value) }
    const first: Readonly<Record<'a' | 'b', true>> = freeze({ a: true, b: true })
    const second: Readonly<Record<'d' | 'e', true>> = freeze({ d: true, e: true })
    export const all: Readonly<Record<'a' | 'b' | 'c' | 'd' | 'e', true>> = freeze({ ...first, ...second, c: true })
  `)('check', 0, '--v2')
})

test('v2 checks readonly fields initialized by a generic call', t => {
  project(t, `
    function freeze<T>(value: T): Readonly<T> { return Object.freeze(value) }
    interface Props { readonly names: readonly string[] }
    export class Holder {
      readonly #props: Props
      constructor(props: Props) { this.#props = freeze(props) }
      getNames(): readonly string[] { return this.#props.names }
    }
    export function empty(): readonly string[] { return freeze([]) }
  `)('check', 0, '--v2')
})

test('v2 checks contextual overloads with a shared result', t => {
  const source = `
    type Maker = { make(x: string, n: number): string; make(x: number, n: number): string }
    export const maker: Maker = { make(x, n) { return String(x) } }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('String(x)', 'n'))('check', 1, '--v2')
})

test('v2 checks correlated keys of a forward projection', t => {
  const source = `
    type Props = Omit<Item, 'id'>
    interface Item { id: string; flag?: true; name?: string }
    type Maker = Readonly<{ make<K extends keyof Props>(key: K, value: Required<Props>[K]): Readonly<Item> }>
    function freeze<T>(value: T): Readonly<T> { return Object.freeze(value) }
    export const maker: Maker = freeze<Maker>({
      make(key, value) { return freeze({ id: 'a', [key]: value }) }
    })
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('[key]: value', '[key]: 42'))('check', 2, '--v2')
})

test('v2 narrows a stable computed key and checks readonly generic updates', t => {
  project(t, `
    type Fields = { a?: string; b?: string }
    function freeze<T>(value: T): Readonly<T> { return Object.freeze(value) }
    function copy(s: string): string { return s }
    type Maker = { update<T extends Fields>(x: T, a: string): Readonly<T> }
    export const maker: Maker = { update(x, a) { return freeze({ ...x, a }) } }
    export function read(x: Fields, first: boolean) {
      const key = first ? 'a' : 'b'
      return x[key] ? copy(x[key]) : ''
    }
  `)('check', 0, '--v2')
})

test('v2 validates union predicates after cyclic imports resolve', t => {
  const source = `
    import type { B } from './b'
    export interface A { kind: 'a' }
    type Both = A | B
    export type Factory = Readonly<{ is(x: { kind: string }): x is Both }>
  `
  const files = kind => ({ 'src/b.ts': `import type { A } from './main'; export interface B { kind: ${kind}; a?: A }` })
  project(t, source, files("'b'"))('check', 0, '--v2')
  project(t, source, files('number'))('check', 2, '--v2')
})

test('v2 checks explicit overload parameters and readonly array assertions', t => {
  project(t, `
    interface Item { name: string }
    interface Result { items: Item[] }
    type Maker = { make(x: Item[], flag?: boolean): Result; make(x: string[], flag?: boolean): Result }
    function freeze<T>(x: T): Readonly<T> { return Object.freeze(x) }
    export const maker: Maker = {
      make(x: Item[] | string[], flag?: boolean): Result { return freeze({ items: freeze(x) as Item[] }) }
    }
  `)('check', 0, '--v2')
})

test('v2 queries exported string arrays and infers readonly array wrappers', t => {
  const source = `
    export const items = ["a", "b"]
    type Item<T> = T extends ReadonlyArray<infer I> ? I : never
    export type Name = Item<typeof items>
    function wrap<T>(value: T | ReadonlyArray<T>): ReadonlyArray<T> { throw 0 }
    function trim(value: string): string { return value.trim() }
    function names(value: string | ReadonlyArray<string>): string[] { return wrap(value).map(trim) }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source + 'const bad: typeof items = [1]')('check', 1, '--v2')
})

test('v2 checks lazy record initialization and generic builder copies', t => {
  const source = `
    interface Props { value: number }
    let cached: Props
    function make(): Props { return { value: 1 } }
    function get(): Props { return cached ||= make() }
    class Builder<N extends string> {
      readonly #props: Props
      constructor(props: Props) { this.#props = props }
      copy(): Builder<N> { return new Builder({ ...this.#props, value: 2 }) }
    }
    class Choice<T> {
      readonly #value: string | number
      constructor(value: string | number) { this.#value = value }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('||= make()', '||= missing()'))('check', 2, '--v2')
})

test('v2 narrows inherited union members and private fields through predicates', t => {
  const source = `
    interface Base { value: number }
    interface Child<out T> extends Base { item: T }
    function isBase(x: unknown): x is Base { throw 0 }
    function parse(x: string | Child<number>): string {
      if (isBase(x)) throw 0
      return x.trim()
    }
    interface Left { kind: "left"; left: string }
    interface Right { kind: "right"; right: string }
    interface Guard { is(x: Left | Right): x is Left }
    function guard(): Guard { throw 0 }
    const check = guard()
    class Path<T> {
      readonly #node: Left | Right
      constructor(node: Left | Right) { this.#node = node }
      read(): string {
        if (check.is(this.#node)) return this.#node.left
        return this.#node.right
      }
    }
    type ElementOf<O> = NonNullable<O>[keyof NonNullable<O> & number]
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('return this.#node.right', 'return this.#node.left'))('check', 1, '--v2')
})

test('v2 checks bound methods declared after a dispatch table', t => {
  const source = `
    function freeze<T>(x: T): Readonly<T> { return Object.freeze(x) }
    export abstract class Visitor {
      readonly #handlers: Record<'a', (x: string) => void> = freeze({ a: this.visit.bind(this) })
      protected abstract visit(x: string): void
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('this.visit', 'this.missing'))('check', 2, '--v2')
})

test('v2 checks a readonly record keyed by discriminants', t => {
  const source = `
    type NodeKind = { kind: 'a' } | { kind: 'b' }
    export const kinds: Readonly<Record<NodeKind['kind'], true>> = { a: true, b: true }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('b: true', 'b: false'))('check', 1, '--v2')
})

test('v2 resolves the required property selected by an inferred key', t => {
  const source = `
    interface Item { id: string; flag?: true; name?: string }
    type Props = Omit<Item, 'id'>
    type Factory = Readonly<{ make<K extends keyof Props>(key: K, value: Required<Props>[K]): Item }>
    export function create(factory: Factory) { return factory.make('name', 'abc') }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace("'name', 'abc'", "'flag', 'abc'"))('check', 2, '--v2')
})

test('v2 checks every key in a mapped intersection on return', t => {
  const source = `
    type Complete<T> = T & { [K in keyof T]-?: unknown }
    interface Item { kind: 'item'; name?: string }
    export function copy(x: Item): Item {
      return { kind: 'item', name: x.name } satisfies Complete<Item>
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace(', name: x.name', ''))('check', 1, '--v2')
})

test('v2 resolves protected overrides against the base method', t => {
  const base = 'class Base { protected map(x: string): string { return x } }'
  for (const modifier of ['protected override', 'protected', 'override']) {
    const source = base + ` class Child extends Base { ${modifier} map(x: string): string { return super.map(x) } }`
    assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  }
  project(t, base.replace('protected', 'private') + ' class Child extends Base { map(x: string): string { return x } }')('check', 2, '--v2', '--json')
})

test('v2 checks super arguments and rejects instance fields on super', t => {
  const child = ' class Child extends Base { run(): string { return super.map(1) } }'
  const method = 'class Base { protected map(x: string): string { return x } }'
  const field = 'class Base { protected map = (x: number): string => "ok" }'
  assert.equal(project(t, method + child)('check', 1, '--v2', '--json').reports[0].code, 2345)
  project(t, field + child)('check', 2, '--v2', '--json')
})

test('v2 preserves generic protected overrides and private guards', t => {
  const source = `
    interface Item { name: string }
    class Base { protected visit<T extends Item>(x: T): T { return x } }
    class Child extends Base {
      protected override visit<T extends Item>(x: T): T { return super.visit(x) }
      #isText(x: unknown): x is string { return typeof x === "string" }
      size(x: unknown): number { if (this.#isText(x)) return x.length; return 0 }
    }`
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 retains conditional template keys for nested indexed types', t => {
  const source = 'type Lookup<D, K extends keyof D, S extends string> = S extends `${infer A}.${infer B}.${infer C}` ? `${A}.${B}` extends K ? C extends keyof D[`${A}.${B}`] ? D[`${A}.${B}`][C] : never : never : never'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks named WeakSet elements and distinct inherited private slots', t => {
  const source = 'interface Item { id: number } class Base { #items = 1 } class Child extends Base { #items = new WeakSet<Item>() }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 checks a private callback stored by a generic constructor', t => {
  const source = 'class Task<T> { readonly #run: () => Promise<T>; constructor(run: () => Promise<T>) { this.#run = run } async execute(): Promise<T> { return await this.#run() } }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 checks conditional class parameters and explicit any rest overloads', t => {
  const source = 'class Choice<T> { take(x: unknown extends T ? string : T): void; take(...args: any): void {} }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 rechecks forward overload aliases and rejects incompatible signatures', t => {
  const files = { 'src/types.ts': 'export type List<T> = T | readonly T[]' }
  const source = "import type { List } from './types'; class Box<T> { take(x: readonly T[]): void; take(x: List<T>): void {} }"
  assert.equal(project(t, source, files)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source, { 'src/types.ts': 'export type List<T> = { value: T }' })('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 rejects non-array rest types and incompatible generic overload results', t => {
  for (const source of [
    'function f(...args: number): void {}',
    'class Box<T> { value: T } function f(): Box<string>; function f(): Box<number> { throw 1 }',
  ]) assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 rejects an invalid forward key alias after constraint substitution', t => {
  const source = 'type Query<D, K extends keyof D> = D[K]; class Builder<D, K extends keyof D> { use(x: Query<D, Keys<K>>): void {} } type Keys<K> = K | "missing"'
  assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks overloads against individual tuple union alternatives', t => {
  const src = 'function f(x: string): void; function f(x: number, y: boolean): void; function f(...args: [string] | [number, boolean]): void {}'
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('y: boolean', 'y: string'))('check', 2, '--v2')
})

test('v2 recognizes covariant class parameters', t => {
  project(t, 'class Box<out T> { get(x: T): T { return x } }')('check', 0, '--v2')
})

test('v2 preserves required arity after a default initializer', t => {
  const src = 'function f(x: string = "x", y: number): string { return x } '
  project(t, src + 'f(undefined, 1)')('check', 0, '--v2')
  project(t, src + 'f("x")')('check', 1, '--v2')
})

test('v2 publishes a unique symbol asserted from never only once', t => {
  project(t, 'export const key: unique symbol = {} as never')('check', 0, '--v2')
})

test('v2 retains intersections in generic method return arguments', t => {
  project(t, 'interface Result<T> { value: T } class Query<O> { add<U>(x: O & U): Result<O & U> { return { value: x } } }')('check', 0, '--v2')
})

test('v2 checks keys of conditional mapped aliases in both branches', t => {
  const source = 'type Box<D, K extends keyof D> = K; type Extend<D, A extends string> = string extends A ? D & { [P in A]: number } : { [P in keyof D | A]: number }; type Key<D, A extends string> = Box<Extend<D, A>, A>'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('keyof D | A', 'keyof D'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 exhausts the final string literal after an early return', t => {
  const source = "function f(x: 'a' | 'b') { if (x === 'a') return; if (x === 'b') return; throw new Error(\x60${x satisfies never}\x60) }"
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace(" | 'b'", " | 'b' | 'c'"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 infers an unused string parameter while checking constructor properties', t => {
  const source = 'interface Props { name: string } class Box<N extends string> { readonly #props: Props; constructor(props: Props) { this.#props = props } } function make(name: string) { return new Box({ name }) }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks conditional overload results with corresponding branches', t => {
  const source = 'type A<T> = T extends string ? number : boolean; type B<T> = T extends string ? number : boolean; interface Box<T> { value: T } class C<T> { f(): Box<A<T>>; f(): Box<B<T>> { throw 1 } }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('number : boolean; interface', 'number : string; interface'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 binds variant class parameters and compares recursive method results', t => {
  const run = project(t, `
    interface Chain<T> { next(): Chain<T>; value(): T }
    class Builder<out T> implements Chain<T> {
      next(): Builder<T> { return this }
      value(): T { throw new Error() }
    }`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 matches generic callback overrides with fewer parameters', t => {
  const run = project(t, `
    abstract class Base { abstract run<T>(fn: () => Promise<T>, flag?: boolean): Promise<T> }
    class Child extends Base { run<U>(fn: () => Promise<U>): Promise<U> { return fn() } }`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects a changed callback result and an extra required method parameter', t => {
  for (const source of [
    'abstract class Base { abstract run<T>(): Promise<T> } class Child extends Base { run<U>(): Promise<string> { throw new Error() } }',
    'interface Link { next(): Link } class Chain implements Link { next(n: number): Chain { return this } }'
  ]) {
    assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 compares fluent generic results with a receiver-only type parameter', t => {
  for (const result of ['U', 'number']) {
    const run = project(t, `
      interface Context<T> { read(): T }
      interface Chain<T> { value(): T; next<R, A>(this: Context<R>, arg: A): Chain<A> }
      class Builder<T> implements Chain<T> {
        value(): T { throw new Error() }
        next<U>(arg: U): Builder<${result}> { throw new Error() }
      }`)
    const ok = result === 'U'
    assert.equal(run('check', ok ? 0 : 2, '--v2', '--json').stats.Unsupported, ok ? 0 : 1)
  }
})

test('v2 checks generic callback receivers and explicit rest implementations', t => {
  const run = project(t, `
    interface Fluent<T> {
      apply<R>(fn: (item: this) => R): R
      add<K extends string>(key: K, value: T): Fluent<T>
    }
    class Builder<T> implements Fluent<T> {
      apply<U>(fn: (item: this) => U): U { return fn(this) }
      add(...args: any[]): Fluent<T> { throw new Error() }
    }`)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 rejects mismatched fluent callback and rest results', t => {
  for (const source of [
    'interface I { call<T>(f: (x: this) => T): T } class C implements I { call<U>(f: (x: this) => U): number { return 1 } }',
    'interface I { add<T>(x: T): string } class C implements I { add(...args: any[]): number { return 1 } }'
  ]) {
    assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 resolves forward partial omissions and contextual builder arguments', t => {
  const run = project(t, `
    type Patch = Omit<Partial<Props>, 'id'>
    interface Props { id: string; active?: boolean }
    function patch(p: Patch): Patch { return p }
    class Builder<V extends string> {
      readonly #props: Props
      constructor(p: Props) { this.#props = p }
      next(): Builder<V> { return new Builder({ ...this.#props, active: true }) }
    }
    function make<T extends string>(): Builder<T> { return new Builder({ id: "a", active: true }) }
    const updated = patch({ active: true })
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks each union method and narrows string parameters', t => {
  const source = `
    interface Left { use(x: string): Left; value(): string }
    interface Right { use(x: string): Right; value(): number }
    function isText(x: unknown): x is string { return typeof x === 'string' }
    function read<C extends string>(x: C | Left): string { return isText(x) ? x : x.value() }
    function chain(x: Left | Right): string | number { return x.use('a').value() }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('Right { use(x: string)', 'Right { use(x: number)'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 maps string columns through a mapped key projection', t => {
  const run = project(t, `
    type Column<DB, K extends keyof DB> = { [P in K]: keyof DB[P] }[K] & string
    function parse(column: Column<any, any>): number { return 1 }
    function columns(xs: readonly string[]): number[] { return xs.map(parse) }
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 narrows aliased string unions and checks empty list arguments', t => {
  const source = `
    interface NodeRef { read(): number }
    type Column<DB, K extends keyof DB> = { [P in K]: keyof DB[P] }[K] & string
    type Ref<DB, K extends keyof DB> = Column<DB, K> | NodeRef
    function isText(x: unknown): x is string { return typeof x === 'string' }
    function read(x: Ref<any, any>): number { return isText(x) ? 0 : x.read() }
    function count(xs: Ref<any, any> | readonly Ref<any, any>[]): number { return 0 }
    const size = count([])
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('| NodeRef', '| NodeRef | boolean'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks boolean library guards and length-only array sources', t => {
  const run = project(t, `
    function isText(value: unknown): value is string { return typeof value === 'string' }
    function read(xs: readonly unknown[], keys: Map<string, number>, text: string): unknown[] {
      const sep = '.'
      const values = Array.from({ length: keys.size })
      if (xs.some(isText) && !keys.has(text) && text.includes(sep)) return text.split(sep)
      return values
    }
  `)
  assert.equal(run('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 keeps generic arguments inside array elements', t => {
  const source = `
    type Wrapped<T> = { read(): T } | readonly T[]
    function take(value: string): void {}
    function use(value: Wrapped<any>): void { take(value) }
  `
  assert.equal(project(t, source)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks literal union membership in templates and forwards optional error options', t => {
  const source = [
    "type Mode = 'read' | 'write'",
    "export const message = \`mode \${'read' satisfies Mode}\`",
    'export class Failure extends Error { constructor(options?: ErrorOptions) { super(message, options) } }'
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace("'read' satisfies", "'other' satisfies"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 follows readonly array item aliases through includes and record access', t => {
  const source = `
    export const levels = ['info', 'warn'] as const
    type Item<T> = T extends ReadonlyArray<infer I> ? I : never
    type Level = Item<typeof levels>
    export function enabled(level: Level, mask: Readonly<Record<Level, boolean>>): boolean {
      return levels.includes(level) && mask[level]
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const invalid = source.replace('includes(level)', "includes('missing')")
  assert.equal(project(t, invalid)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 infers a promise result from a contextual async consumer with options', t => {
  const source = `
    interface Client { id: number }
    interface Options { timeout: number }
    interface Provider {
      run<T>(fn: (client: Client) => Promise<T>, options?: Options): Promise<T>
    }
    export async function use(provider: Provider, options?: Options): Promise<number> {
      return await provider.run(async client => { return client.id }, options)
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  for (const [invalid, code] of [
    [source.replace('client.id', 'client.missing'), 2339],
    [source.replace('Promise<number>', 'Promise<string>'), 2322]
  ]) {
    const { reports } = project(t, invalid)('check', 1, '--v2', '--json')
    assert.deepEqual(reports.map(r => r.code), [code])
  }
})

test('v2 checks symbol fallbacks without the disposable library', t => {
  const source = `
    export {}
    declare global {
      interface AsyncDisposable {}
      interface SymbolConstructor { readonly asyncDispose: unique symbol }
    }
    // @ts-ignore
    Symbol.asyncDispose ??= Symbol('asyncDispose')
    class Resource implements AsyncDisposable {}
  `
  const config = { compilerOptions: { strict: true, target: 'ES2023', lib: ['ES2023'] } }
  assert.equal(project(t, source, {}, config)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const unsuppressed = project(t, source.replace('// @ts-ignore', ''), {}, config)
  assert.deepEqual(unsuppressed('check', 1, '--v2', '--json').reports.map(r => r.code), [2540])
})

test('v2 preserves the selected parameter of an open conditional assertion', t => {
  const source = `
    interface Failure<T> { error: T }
    export function unwrap<W, R extends string>(x: unknown extends W ? R : Failure<W>): R {
      return x as R
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks readonly generic results against the original application', t => {
  const source = `
    interface Props<T> { readonly node: T }
    declare function freeze<T>(value: T): Readonly<T>
    class Wrapper<N> {
      readonly #props: Props<N>
      constructor(props: Props<N>) { this.#props = freeze(props) }
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 checks a generic factory with a constrained array argument', t => {
  const source = `
    class Box<A, B, T> { constructor(readonly name: string) {} }
    type Ref<A, B> = A | B
    export function make<A, B, C extends Ref<A, B>, T>(
      column: C,
    ): Box<A, B, T> {
      const factory = <O>(name: string, args?: ReadonlyArray<Ref<A, B>>): Box<A, B, O> => { return new Box(name) }
      return factory('avg', [column])
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  assert.equal(project(t, source.replace('[column]', '[missing()]'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks inherited async consumers with optional options', t => {
  const source = `
    interface Client { id: number }
    interface Provider {
      run<T>(fn: (client: Client) => Promise<T>, options?: { timeout: number }): Promise<T>
    }
    interface Executor extends Provider { name: string }
    export async function query(e: Executor): Promise<number> {
      return e.run(async client => { return client.id })
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const invalid = source.replace('client.id', 'client.missing')
  assert.deepEqual(project(t, invalid)('check', 1, '--v2', '--json').reports.map(r => r.code), [2339])
})

test('v2 checks attached methods as well as a generic call signature', t => {
  const source = `
    class Box<A, B, T> { constructor(readonly name: string) {} }
    type Ref<A, B> = A | B
    interface Factory<A, B> {
      <T, C extends Ref<A, B> = Ref<A, B>>(name: string, args?: ReadonlyArray<C>): Box<A, B, T>
      size(): number
    }
    export function make<A, B>(): Factory<A, B> {
      const fn = <T>(name: string, args?: ReadonlyArray<Ref<A, B>>): Box<A, B, T> => { return new Box(name) }
      return Object.assign(fn, { size(): number { return 1 } })
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const wrong = source.replace('size(): number { return 1 }', 'size(): string { return "one" }')
  assert.equal(project(t, wrong)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 retains index signatures and excludes string literals across predicates', t => {
  const source = `
    interface Named { name: string }
    declare function dictionary(x: unknown): x is Record<string, unknown>
    declare function named(x: unknown): x is Named
    declare function stringValue(x: unknown): x is string
    export function has(x: unknown) { return dictionary(x) && named(x) && stringValue(x.extra) }
    export function pick(x: 'a' | 'b' | Named): Named {
      if (stringValue(x)) return { name: x }
      return x
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const invalid = source.replace('dictionary(x) && ', '')
  assert.deepEqual(project(t, invalid)('check', 1, '--v2', '--json').reports.map(r => r.code), [2339])
})

test('v2 compares both branches of conditional async results', t => {
  const source = `
    type Row<T> = { value: T }
    type Many<T> = T extends string ? T : Row<T>
    type One<T> = T extends string ? T : Row<T> | undefined
    export async function first<T>(items: Promise<Many<T>[]>): Promise<One<T>> {
      const [item] = await items
      return item
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const wrong = source.replace('Row<T> | undefined', 'boolean | undefined')
  assert.equal(project(t, wrong)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks delegated array elements in async generators', t => {
  const source = 'export async function* rows(xs: number[]): AsyncIterableIterator<number> { yield* xs }'
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const wrong = source.replace('xs: number', 'xs: string')
  assert.deepEqual(project(t, wrong)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks substitutions in generic template tags', t => {
  const source = `
    interface Box<T> { value: T }
    declare function tag<T = unknown>(s: TemplateStringsArray, ...args: unknown[]): Box<T>
    export function run(x: number): Box<string> { return tag\`id=\${x}\` }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const missing = source.replace('${x}', '${missing()}')
  assert.equal(project(t, missing)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks the argument and result of a generic property constructor', t => {
  const source = `
    interface Cursor<T> { read(): T }
    interface Options { cursor: new <T>(s: string) => Cursor<T> }
    interface Client {
      query<T>(s: string, args: unknown[]): Promise<T>
      query<T>(c: Cursor<T>): Cursor<T>
    }
    export function read<T>(o: Options, db: Client): T {
      return db.query(new o.cursor<T>('row')).read()
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const wrong = source.replace("'row'", '42')
  assert.deepEqual(project(t, wrong)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 narrows numeric predicates through a guarded disjunction', t => {
  const source = `
    declare function num(x: unknown): x is number
    declare function big(x: unknown): x is bigint
    export function small(x: unknown): boolean {
      if (big(x) || (num(x) && x % 1 === 0)) return x < 10
      return false
    }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const wrong = source.replace('return x < 10', 'return x.missing()')
  assert.equal(project(t, wrong)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 infers array-like elements without erasing the result', t => {
  const source = `
    function last<T>(xs: ArrayLike<T>): T | undefined { return xs[xs.length - 1] }
    export function get(xs: readonly string[]): string | undefined { return last(xs) }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const bad = source.replace('readonly string[]', 'readonly number[]')
  assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks the explicit result parameter of a generic template tag', t => {
  const source = `
    interface Box<T> { value: T }
    declare function tag<T = unknown>(s: TemplateStringsArray, ...args: unknown[]): Box<T>
    export function read(): string { return tag<string>\`id\`.value }
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Unsupported, 0)
  const bad = source.replace('tag<string>', 'tag<number>')
  assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 binds the receiver constraint of a three-parameter method', t => {
  const source = `
    interface Query<T> { join<A extends T, B, C>(a: A, b: B, c: C): A }
    declare const q: Query<string>
    const result: string = q.join('table', 1, true)
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('v2 checks aliased table literals against the keys of the receiver', t => {
  const source = [
    'type Table<D> = keyof D & string',
    'type Named<D> = `${Table<D>} as ${string}`',
    'type Input<D, X> = Table<D> | Named<D> | X',
    'interface Query<D> { from<T extends Input<D, never>>(table: T): T }',
    'declare const q: Query<{ users: number }>',
    "const picked: 'users as u' = q.from('users as u')"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replaceAll('users as u', 'missing as u'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks column arguments against the selected table', t => {
  const source = `
    type DB = { people: { name: string }, pets: { age: number } }
    type Column<D, K extends keyof D> = { [P in K]: keyof D[P] }[K] & string
    declare function pick(x: Column<DB, 'people'>): void
    pick('name')
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = project(t, source + "pick('age')\npick(42)")
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2345, 2345])
})

test('v2 preserves the selected column literal across overloads', t => {
  const source = `
    type DB = { people: { name: string, id: number } }
    type Column<D, K extends keyof D> = { [P in K]: keyof D[P] }[K] & string
    interface Query {
      select<S extends Column<DB, 'people'>>(s: readonly S[]): S
      select<S extends Column<DB, 'people'>>(s: S): S
    }
    declare const query: Query
    const selected: 'name' = query.select('name')
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = project(t, source.replace("selected: 'name'", "selected: 'id'"))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 preserves literal columns in a readonly list overload', t => {
  const source = `
    type DB = { people: { name: string, id: number }, pets: { age: number } }
    type Keys<D, K extends keyof D> = { [P in K]: keyof D[P] }[K] & string
    type Choice<D, K extends keyof D> = Keys<D, K> | { expression: string }
    interface Query {
      select<S extends Choice<DB, 'people'>>(s: readonly S[]): S
      select<S extends Choice<DB, 'people'>>(s: S): S
    }
    declare const query: Query
    const result: 'name' | 'id' = query.select(['name', 'id'])
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.equal(project(t, source.replace("'id']", "'age']"))('check', 2, '--v2', '--json').stats.Unsupported, 1)
  const bad = project(t, source.replace("'name' | 'id'", "'id'"))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 resolves a remapped selection against the concrete row', t => {
  const source = `
    type DB = { people: { name: string, id: number } }
    type Keys<D, K extends keyof D> = { [P in K]: keyof D[P] }[K] & string
    type ReadCol<D, K extends keyof D, C> = K extends keyof D ? D[K][C & keyof D[K]] : never
    type Parse<D, K extends keyof D, C extends string> = C extends Keys<D, K> ? ReadCol<D, K, C> : never
    type ReadKey<D, K extends keyof D, C> = C extends string ? Parse<D, K, C> : never
    type Plain<C extends string> = C extends \`\${string}.\${infer A}\` ? A : C
    type Label<C> = C extends string ? Plain<C> : never
    interface Box<T> { value: T }
    type Flat<S> = S extends Box<infer V> ? V : S
    type Unbox<T> = T extends Box<infer V> ? V : T
    type SelectedRow<D, K extends keyof D, S> = [D] extends [unknown]
      ? { [C in Flat<S> as Label<C>]: Unbox<ReadKey<D, K, C>> } : {}
    type Drain<T> = [T] extends [unknown] ? T : never
    type CopyRow<T> = Drain<{ [K in keyof T]: T[K] } & {}>
    type Result<T> = T extends Box<string> | Box<number> ? T : CopyRow<T>
    export interface Q<O> { execute(): Promise<Result<O>[]> }
    export declare function select(): Q<SelectedRow<DB, 'people', 'name'>>
  `
  const main = `import { select } from "./lib.js"
    async function query(): Promise<{ name: string }[]> { return await select().execute() }
  `
  assert.equal(project(t, main, { 'src/lib.ts': source })('check', 0, '--v2', '--json').stats.Independent, 2)
  const bad = project(t, main.replace('Promise<{ name: string', 'Promise<{ name: number'), { 'src/lib.ts': source })
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks literal lists against a dependent reference bound', t => {
  const source = `
    type DB = { meta: { kind: 'table' | 'view', id: number } }
    type Keys<D, K extends keyof D> = { [P in K]: keyof D[P] }[K] & string
    type ReadCol<D, K extends keyof D, C> = K extends keyof D ? D[K][C & keyof D[K]] : never
    type Parse<D, K extends keyof D, C extends string, F = unknown> = C extends Keys<D, K> ? ReadCol<D, K, C> : F
    type Raw<D, K extends keyof D, C, F> = C extends string ? Parse<D, K, C> : F
    interface Box<T> { value: T }
    type Unbox<T> = T extends Box<infer V> ? V : T
    type Ref<D, K extends keyof D, C, F = unknown> = Unbox<Raw<D, K, C, F>>
    type Expr<D, K, V> = V | Box<V>
    type Values<D, K, V> = Expr<D, K, V> | ReadonlyArray<Expr<D, K, V>>
    type Operand<D, K extends keyof D, C> = Values<D, K, NoInfer<Ref<D, K, C>> | null>
    interface Query<D, K extends keyof D> {
      where<C extends Keys<D, K>, V extends Operand<D, K, C>>(c: C, op: string, v: V): void
    }
    declare const q: Query<DB, 'meta'>
    q.where('kind', 'in', ['table', 'view'])
  `
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const invalid of ["['table', 'other']", "['table', 1]", '42']) {
    const bad = project(t, source.replace("['table', 'view']", invalid))
    assert.equal(bad('check', 2, '--v2', '--json').stats.Unsupported, 1)
  }
})

test('v2 checks aliased table keys after omitting a receiver property', t => {
  const source = [
    'type Table<D> = keyof D & string',
    'type Named<D> = `${Table<D>} as ${string}`',
    'type Input<D, X> = Table<D> | Named<D> | X',
    'interface Query<D> { join<T extends Input<D, never>, A, B>(table: T, a: A, b: B): T }',
    "type WithPet<D> = D & { pets: string }",
    "declare const q: Query<WithPet<Omit<{ users: number, hidden: string }, 'hidden'>>>",
    "const picked: 'users as u' = q.join('users as u', 1, true)"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = project(t, source.replace("picked: 'users as u'", "picked: 'users as x'"))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  assert.equal(project(t, source.replaceAll('users as u', 'hidden as u'))('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 requires a table key in both branches of a mapped receiver', t => {
  const source = [
    'type Table<D> = keyof D & string',
    'type Named<D> = `${Table<D>} as ${string}`',
    'type Input<D, X> = Table<D> | Named<D> | X',
    'interface Query<D> { join<T extends Input<D, never>, A, B>(table: T, a: A, b: B): T }',
    'type Fields<D, K extends string, R> = { [P in keyof D | K]: R }',
    'type Extend<D, K extends string, R> = string extends K | keyof D ? D & { [P in K]: R } : Fields<D, K, R>',
    "declare const q: Query<Extend<{ users: number }, 'pets', string>>",
    "const picked: 'users as u' = q.join('users as u', 1, true)"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const bad = project(t, source.replace("picked: 'users as u'", "picked: 'users as x'"))
  assert.deepEqual(bad('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  const dropped = source.replace('P in keyof D | K', 'P in K')
  assert.equal(project(t, dropped)('check', 2, '--v2', '--json').stats.Unsupported, 1)
})

test('v2 checks join columns against their own table aliases', t => {
  const source = [
    'type Drain<T> = T',
    'type Alias<D,E> = E extends string ? E extends `${string} as ${infer A}` ? A : E extends keyof D ? E : never : never',
    'type Row<D,E,A> = E extends `${infer T} as ${infer X}` ? X extends A ? T extends keyof D ? D[T] : never : never : never',
    'type From<D,E> = Drain<{[C in keyof D | Alias<D,E>]: C extends Alias<D,E> ? Row<D,E,C> : C extends keyof D ? D[C] : never}>',
    'type Tables<D,B extends keyof D,E> = Drain<B | Alias<D,E>>',
    'type Col<D,B extends keyof D> = {[T in B]: keyof D[T]}[B] & string',
    'type Qualified<D,B extends keyof D> = {[T in B]: `${T & string}.${keyof D[T] & string}`}[B]',
    'type Ref<D,B extends keyof D,E> = Drain<Col<From<D,E>,Tables<D,B,E>> | Qualified<From<D,E>,Tables<D,B,E>>>',
    "type Table<D> = keyof D & string",
    "type Named<D> = `${Table<D>} as ${string}`",
    "type Input<D,B> = Table<D> | Named<D> | B",
    'interface Query<D,B extends keyof D> { leftJoin<E extends Input<D,B>, L extends Ref<D,B,E>, R extends Ref<D,B,E>>(table:E,l:L,r:R): E }',
    'declare const q: Query<{users:{uid:number}, pets:{pid:number}}, "users">',
    "q.leftJoin('pets as p', 'p.pid', 'users.uid')"
  ].join('\n')
  for (const text of [source, source.replace('p.pid', 'pid')])
    assert.equal(project(t, text)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const text of [source.replace('p.pid', 'x.pid'), source.replace('users.uid', 'users.pid')])
    assert.deepEqual(project(t, text)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 checks both sides of references in a constrained join callback', t => {
  const source = [
    'type Drain<T> = T',
    'type Alias<D,E> = E extends string ? E extends `${string} as ${infer A}` ? A : E extends keyof D ? E : never : never',
    'type Row<D,E,A> = E extends `${infer T} as ${infer X}` ? X extends A ? T extends keyof D ? D[T] : never : never : never',
    'type From<D,E> = Drain<{[C in keyof D | Alias<D,E>]: C extends Alias<D,E> ? Row<D,E,C> : C extends keyof D ? D[C] : never}>',
    'type Tables<D,B extends keyof D,E> = Drain<B | Alias<D,E>>',
    'type Col<D,B extends keyof D> = {[T in B]: keyof D[T]}[B] & string',
    'type Qualified<D,B extends keyof D> = {[T in B]: `${T & string}.${keyof D[T] & string}`}[B]',
    'type Ref<D,B extends keyof D,E> = Drain<Col<From<D,E>,Tables<D,B,E>> | Qualified<From<D,E>,Tables<D,B,E>>>',
    "type Table<D> = keyof D & string",
    "type Named<D> = `${Table<D>} as ${string}`",
    "type Input<D,B> = Table<D> | Named<D> | B",
    'type Column<D,B extends keyof D> = Col<D,B> | Qualified<D,B>',
    'declare class Join<D,B extends keyof D> { onRef<L extends Column<D,B>, R extends Column<D,B>>(l:L, op:string, r:R): Join<D,B>; on<L extends Column<D,B>>(l:L, op:string, value:string): Join<D,B>; on(x:boolean): Join<D,B> }',
    'type Callback<D,B extends keyof D,E> = (j:Join<From<D,E>,Tables<D,B,E>>) => Join<any,any>',
    'interface Query<D,B extends keyof D> { start():Query<D,B>; leftJoin<E extends Input<D,B>, L extends Ref<D,B,E>, R extends Ref<D,B,E>>(table:E,l:L,r:R): Query<D,B>; leftJoin<E extends Input<D,B>, const F extends Callback<D,B,E>>(table:E,fn:F): Query<D,B> }',
    'declare const q: Query<{users:{uid:number}, pets:{pid:number,name:string}}, "users">',
    "const joined = q.start().leftJoin('pets as p', j => j.onRef('p.pid', '=', 'users.uid').on('p.name', '=', 'spot'))"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const key of ['p.pid', 'users.uid', 'p.name'])
    assert.deepEqual(project(t, source.replace(key, 'p.uid'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
  const open = source.replace('{users:{uid:number}, pets:{pid:number,name:string}}', 'any')
    .replace('p.pid', 'p.other').replace('op:string', "op:'=' | '!='")
  assert.equal(project(t, open)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const bad of [open.replace("'p.other'", '123'), open.replace(", '=',", ", '>',")])
    assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
  const qualified = open.replace('= Col<D,B> | Qualified<D,B>', '= Qualified<D,B>')
  assert.equal(project(t, qualified)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.deepEqual(project(t, qualified.replace('p.other', 'bad.other'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
  const wrongReturn = open.replace(/j => .+$/, 'j => 123)')
  assert.deepEqual(project(t, wrongReturn)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks qualified column aliases in constrained arrays', t => {
  const source = [
    'type Col<D,B extends keyof D> = {[T in B]: `${T & string}.${keyof D[T] & string}`}[B]',
    'type Named<D,B extends keyof D> = `${Col<D,B>} as ${string}`',
    'type Choice<D,B extends keyof D> = Named<D,B> | Col<D,B>',
    'interface Query<D,B extends keyof D> { select<E extends Choice<D,B>>(xs:readonly E[]): E }',
    'declare const q: Query<{users:{id:number}, pets:{name:string}}, "users" | "pets">',
    "const result = q.select(['users.id as uid', 'pets.name as pet'])"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const bad of ['users.name', 'other.name', 'pets.none', 'pets.nameX'])
    assert.deepEqual(project(t, source.replace('pets.name', bad))('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
  const open = source.replace('{users:{id:number}, pets:{name:string}}', 'any').replace('pets.name', 'pets.other')
  assert.equal(project(t, open)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const bad of [open.replace('pets.other', 'bad.other'), open.replace("'users.id as uid'", '123')])
    assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 checks each column in a conditional query callback', t => {
  const source = [
    'type Col<D,B extends keyof D> = {[T in B]: `${T & string}.${keyof D[T] & string}`}[B]',
    'type Ref<D,B extends keyof D> = Col<D,B> | "other"',
    'interface Query<D,B extends keyof D,O> { start():Query<D,B,O>; where<R extends Ref<D,B>>(r:R,op:string,v:string): Query<D,B,O>; where(b:boolean):Query<D,B,O>; $if<X>(b:boolean,fn:(qb:this)=>Query<D,B,O>):Query<D,B,O> }',
    'declare const q: Query<{users:{id:number,name:string}}, "users", {}>',
    "const filtered = q.start().$if(true, qb => qb.where('users.id', '!=', '1').where('users.name', '!=', 'x'))"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const key of ['users.id', 'users.name'])
    assert.deepEqual(project(t, source.replace(key, 'users.missing'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 checks callbacks mixed with column aliases', t => {
  const source = [
    'type Col<D,B extends keyof D> = {[T in B]: `${T & string}.${keyof D[T] & string}`}[B]',
    'type Named<D,B extends keyof D> = `${Col<D,B>} as ${string}`',
    'type Choice<D,B extends keyof D> = Named<D,B> | ((eb:{id:number})=>number)',
    'interface Query<D,B extends keyof D> { start():Query<D,B>; select<E extends Choice<D,B>>(xs: readonly E[]): E; select<E extends Choice<D,B>>(x:E): E }',
    'declare const q: Query<{users:{id:number}}, "users">',
    "const result = q.start().select(['users.id as uid', eb => eb.id])"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  assert.deepEqual(project(t, source.replace('eb.id', '"bad"'))('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks set operands and ordered output keys', t => {
  const source = [
    'interface Expr<O> { readonly expressionType: O | undefined }',
    'type Operand<O> = Expr<O> | ReadonlyArray<Expr<O>> | (() => Expr<O>)',
    'type Order<O> = (keyof O & string) | Expr<unknown>',
    'interface Query<O> extends Expr<O> { unionAll<E extends Operand<O>>(e:E):Query<O>; orderBy<K extends Order<O>>(key:K):Query<O>; execute():Promise<O[]> }',
    'declare const lhs: Query<{id:number,name:string}>',
    'declare const rhs: Query<{id:number,name:string}>',
    "const rows: Promise<{id:number,name:string}[]> = lhs.unionAll(rhs).orderBy('name').orderBy('id').execute()"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  for (const bad of [source.replace('rhs: Query<{id', 'rhs: Query<{other'), source.replace('rhs: Query<{id:number', 'rhs: Query<{id:string'), source.replace("'name'", "'missing'")])
    assert.deepEqual(project(t, bad)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
  const wrongResult = source.replace('rows: Promise<{id:number', 'rows: Promise<{id:string')
  assert.deepEqual(project(t, wrongResult)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 preserves literal names and contextual rows in named factories', t => {
  const source = [
    'type Factory<DB,N> = (db: DB) => {id:number}',
    'type Expression<DB,N> = {id:number} | Factory<DB,N>',
    'interface Creator<DB> { with<N extends string,E extends Expression<DB,N>>(name:N | (()=>N), expr:E):N }',
    'declare function creator(): Creator<{id:number}>',
    "const nameResult: 'items' = creator().with('items', db => db)"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const wrong = source.replace("nameResult: 'items'", "nameResult: number")
  assert.deepEqual(project(t, wrong)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 keeps undefined through optional split, find and replace', t => {
  const source = [
    'declare const sql: string',
    "const column: string | undefined = sql?.split(/,/)?.find(s => s.toLowerCase().includes('key'))?.trimStart()?.split(/ +/)?.[0]?.replace(/x/g, '')"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const wrong = source.replace('string | undefined', 'string')
  assert.deepEqual(project(t, wrong)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('v2 checks an aliased table alongside an inherited expression', t => {
  const source = [
    'interface Expr<R,A> { row:R; alias:A }',
    'interface Raw<R,A> extends Expr<R,A> { raw:true }',
    "declare function raw():Raw<{cid:number},'p'>",
    'type Name<D> = keyof D & string',
    'type Named<D> = `${Name<D>} as ${string}`',
    'type Factory<D,B extends keyof D> = (d:D)=>Expr<any,any>',
    'type Other<D,B extends keyof D> = Expr<any,any> | Factory<D,B>',
    'type Table<D,B extends keyof D> = Named<D> | Name<D> | Other<D,B>',
    'type Tables<D,B extends keyof D> = Table<D,B> | ReadonlyArray<Table<D,B>>',
    'type From<D,B extends keyof D,T extends Tables<D,B>> = [T] extends [keyof D] ? never : [T] extends [`${infer S} as ${infer A}`] ? never : T extends ReadonlyArray<infer I> ? D : never',
    'interface Creator<D> { selectFrom<T extends Tables<D,never>>(tables:T): From<D,never,T> }',
    'declare function creator():Creator<{items:{name:string}}>',
    "const db: {items:{name:string}} = creator().selectFrom(['items as t', raw()])"
  ].join('\n')
  assert.equal(project(t, source)('check', 0, '--v2', '--json').stats.Independent, 1)
  const wrong = source.replace('items as t', 'other as t')
  assert.deepEqual(project(t, wrong)('check', 1, '--v2', '--json').reports.map(r => r.code), [2345])
})

test('v2 checks numeric Date UTC getters', t => {
  for (const part of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
    const source = `const n: number = new Date().getUTC${part}();`
    project(t, source)('check', 0, '--v2')
    const { reports } = project(t, source.replace('number', 'string'))('check', 1, '--v2', '--json')
    assert.deepEqual(reports.map(r => r.code), [2322])
  }
})

test('v2 checks every Date.UTC component', t => {
  for (let count = 1; count <= 7; count++) {
    const args = Array(count).fill('1')
    const source = values => `const n: number = Date.UTC(${values.join(', ')});`
    project(t, source(args))('check', 0, '--v2')
    for (let i = 0; i < count; i++) {
      const { reports } = project(t, source(args.with(i, '"bad"')))('check', 1, '--v2', '--json')
      assert.deepEqual(reports.map(r => r.code), [count === 1 ? 2345 : 2769])
    }
  }
})

test('Date.UTC uses the active date overloads', t => {
  const src = 'const n: number = Date.UTC(2025, undefined);'
  project(t, src)('check', 0, '--v2')
  const config = { compilerOptions: { strict: true, lib: ['ES5'], types: [] } }
  const { reports } = project(t, src, {}, config)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2345])
})

for (const [name, source] of [
  ['named default function', 'export default function identity<T>(x: T): T { return x }\nconst value: string = identity("ok");'],
  ['match binding defaults', 'function parse(input: string) { const [, part = ""] = input.match(/(.*)/) || [];\nconst value: string = part; }'],
]) {
  test('v2 preserves types through ' + name, t => {
    for (const bad of [false, true]) {
      const run = project(t, bad ? source.replace('value: string', 'value: number') : source)
      const { reports, stats } = run('check', Number(bad), '--v2', '--json')
      assert.equal(stats.Unsupported + stats.Shared + stats.FullFallback, 0)
      assert.deepEqual(reports.map(r => r.code), bad ? [2322] : [])
      assert.equal(run('lint', 0, '--json').stats.TypedLint, 1)
    }
  })
}

test('v2 keeps the return type of an unchecked string helper across imports', t => {
  const files = { 'src/helper.ts': `// @ts-nocheck
export function format(value) {
  return (function (input) {
    let prefix = "";
    return prefix + input;
  })(value);
}` }
  for (const bad of [false, true]) {
    const source = `import { format } from "./helper"; const result: ${bad ? 'number' : 'string'} = format(1);`
    const { reports, stats } = project(t, source, files)('check', Number(bad), '--v2', '--json')
    assert.equal(stats.Independent, 2)
    assert.deepEqual(reports.map(r => r.code), bad ? [2322] : [])
  }
})


test('v2 checks the implementation of conditional event overloads', t => {
  const source = `interface Emitter<E extends Record<string | symbol, unknown>> {
  emit<K extends keyof E>(key: K, value: E[K]): void;
  emit<K extends keyof E>(key: undefined extends E[K] ? K : never): void;
}
export default function make<E extends Record<string | symbol, unknown>>(): Emitter<E> {
  return {
    emit<K extends keyof E>(key: K, value?: E[K]) {
      const copy: K = key;
    }
  };
}`
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('copy: K', 'copy: number'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.line, r.column, r.code]), [[8, 13, 2322]])
  assert.match(reports[0].message, /string \| number \| symbol/)
})

test('v2 checks code containing a non-directive nocheck comment', t => {
  const source = 'const a = 1; // @ts-nocheck\nconst b: string = a;'
  const { reports } = project(t, source)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('lint still visits a promise guarded by a comparison', t => {
  const source = 'function run(a: number, b: number) { a < b && ++a > 1 && Promise.resolve(1); }'
  const { reports } = project(t, source)('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('v2 declines unchecked modules with a bare early return', t => {
  const files = { 'src/helper.ts': '// @ts-nocheck\nexport function f(x) { if (x) return; return "a"; }\n' }
  project(t, 'import { f } from "./helper"; const s: string = f(1);', files)('check', 2, '--v2')
})

test('v2 declines unchecked IIFE modules with a bare early return', t => {
  const files = { 'src/helper.ts': '// @ts-nocheck\nexport function f(x) { return (function () { if (x) return; return "a"; })(); }\n' }
  project(t, 'import { f } from "./helper"; const s: string = f(1);', files)('check', 2, '--v2')
})

test('v2 does not accept PropertyKey indexing or cross-parameter keyof on Record<string, unknown>', t => {
  project(t, 'function f<T extends Record<string, unknown>, K extends string | number | symbol>(t: T, k: K): T[K] { return t[k]; }')('check', 2, '--v2')
  project(t, 'function g<T extends Record<string, unknown>, E extends Record<string, unknown>>(t: T, k: keyof E): T[keyof E] { return t[k]; }')('check', 2, '--v2')
})

test('v2 relates Record<string | symbol, unknown> indexed by keyof across generic handler casts', t => {
  const source = `type EventType = string | symbol;
type Handler<T = unknown> = (event: T) => void;
type WildcardHandler<T = Record<string, unknown>> = (type: keyof T, event: T[keyof T]) => void;
type EventHandlerList<T = unknown> = Array<Handler<T>>;
export function wrap<Events extends Record<EventType, unknown>>() {
  type GenericEventHandler = Handler<Events[keyof Events]> | WildcardHandler<Events>;
  return function on<Key extends keyof Events>(_type: Key, handler: GenericEventHandler) {
    const list = [handler] as EventHandlerList<Events[keyof Events]>;
    return list;
  };
}`
  project(t, source)('check', 0, '--v2')
})

test('v2 preserves keyof provenance on Array<keyof T> and rejects cross-parameter keyof', t => {
  const ok = `export function pick<T extends Record<PropertyKey, unknown>>(obj: T) {
  const keys = Object.keys(obj) as Array<keyof T>;
  type V = T[(typeof keys)[number]];
  const values: V[] = [];
  return values;
}`
  const badCross = `export function pick<T extends Record<string, unknown>, E extends Record<PropertyKey, unknown>>(_obj: T, keys: Array<keyof E>) {
  type V = T[(typeof keys)[number]];
  const values: V[] = [];
  return values;
}`
  const badPropKey = `export function pick<T extends Record<string, unknown>>(_obj: T, keys: PropertyKey[]) {
  type V = T[(typeof keys)[number]];
  const values: V[] = [];
  return values;
}`
  project(t, ok)('check', 0, '--v2')
  project(t, badCross)('check', 2, '--v2')
  project(t, badPropKey)('check', 2, '--v2')
})

test('v2 relates primitive symbol to boxed Symbol one-way only', t => {
  project(t, 'function f(x: Symbol): string { return x.description ?? ""; } export function g(s: symbol): string { return f(s); }')('check', 0, '--v2')
  project(t, 'function f(x: Symbol): string { return x.description ?? ""; } export const sym: unique symbol = Symbol(); export const out = f(sym);')('check', 0, '--v2')
  project(t, 'function f(x: Symbol): string { return x.description ?? ""; } export function g(s: string): string { return f(s); }')('check', 1, '--v2')
  const { reports } = project(t, 'function f(x: symbol): symbol { return x; } export function g(s: Symbol): symbol { return f(s); }')('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.code, r.column]), [[2345, 93]])
  assert.match(reports[0].message, /'Symbol' is a wrapper object/)
})

test('v2 supports TypedArrayConstructor unions, InstanceType, spread, and new ctor(values)', t => {
  const src = `type TAC = Int8ArrayConstructor | Uint8ArrayConstructor;
type BTAC = BigInt64ArrayConstructor | BigUint64ArrayConstructor;
type TA = InstanceType<TAC | BTAC>;
export function roundtrip(v: TA, ctor: TAC, bctor: BTAC) {
  const items = [...v];
  const a = new ctor([1, 2]);
  const b = new bctor([1n, 2n]);
  return [items.length, a.constructor.name, b.constructor.name];
}`
  project(t, src)('check', 0, '--v2')
  project(t, 'export const ok: Int8ArrayConstructor = Int8Array;')('check', 0, '--v2')
  project(t, 'export const bad: Int8ArrayConstructor = Uint8Array;')('check', 2, '--v2')
})

test('v2 narrows array-or-record unions with isArray, tagged tuple switches, and Record<string, T> inference', t => {
  const src = `type Ann = [string[]] | [string[], Record<string, string[]>] | Record<string, string[]>;
type Tag = ['symbol', string] | ['class', number];
const isArr = (x: any): x is any[] => Array.isArray(x);
function forEach<T>(rec: Record<string, T>, run: (v: T, k: string) => void) {
  for (const k of Object.keys(rec)) run(rec[k], k);
}
export function handle(a: Ann, t: Tag): string | number {
  if (isArr(a)) {
    const [root, other] = a;
    if (other) forEach(other, (v, k) => { void v.length; void k; });
    void root.length;
  } else {
    forEach(a, (v, k) => { void v.length; void k; });
  }
  switch (t[0]) {
    case 'symbol': return t[1];
    case 'class': return t[1];
  }
}`
  project(t, src)('check', 0, '--v2')
})

test('v2 expands fresh spread literals into generic interfaces and nested union tuple conditionals', t => {
  const src = `interface CT<I, O> { name: string; isApplicable: (v: any) => v is I; serialize: (v: I) => O; deserialize: (v: O) => I; }
class Reg { register<I, O>(_t: CT<I, O>) {} }
export function regCustom<I, O>(reg: Reg, t: Omit<CT<I, O>, 'name'>, name: string) {
  reg.register({ name, ...t });
}
type Leaf<T> = [T];
type Inner<T> = [T, Record<string, Tree<T>>];
type Tree<T> = Inner<T> | Leaf<T>;
type Pending = { kind: 'p' };
type Annotations = Tree<string> | Pending | undefined;
export function pickAnn(inner: Pending | undefined, tag: string | undefined): Annotations {
  const a: Annotations = inner
    ? tag
      ? [tag, {}]
      : inner
    : tag
    ? [tag]
    : undefined;
  return a;
}`
  project(t, src)('check', 0, '--v2')
})

test('lint handles default class imports, super calls, predicate object types, and Map|Set keys', t => {
  const files = {
    'src/base.ts': 'export default class Base { readonly items: string[] = []; ok(): void {} async bad(): Promise<void> {} }\n',
  }
  const okSrc = `import Base from './base.js';
export class Sub extends Base { run() { super.ok(); this.items.map(x => [x]).forEach(y => { void y; }); } }
export const isObj = (x: any): x is { [k: string]: any } => { return typeof x === 'object' && x !== null; };
export function walk(v: Map<string, number> | Set<string>) { const it = v.keys(); it.next(); }`
  project(t, okSrc, files)('lint', 0)
  const badSrc = `import Base from './base.js';
export class Sub extends Base { run() { super.bad(); } }`
  const { reports } = project(t, badSrc, files)('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('v2 and lint soundness regressions: tuple switch fallthrough, let-before-const TDZ, contextual predicate, Map|Set values()', t => {
  project(t, `type Tag = ['a', string] | ['b', number];
export function f(t: Tag): number {
  switch (t[0]) {
    case 'a': void 0;
    case 'b': return t[1];
  }
}`)('check', 2, '--v2')
  project(t, 'let copy = later; const later = 1; export const out = copy;')('check', 2, '--v2')
  project(t, 'export const f: (x: number) => boolean = (x): x is string => { void x; return true; };')('check', 2, '--v2')
  const { reports } = project(t, `export function run(v: Map<string, Promise<void>> | Set<Promise<void>>) {
  for (const p of v.values()) { p; }
}`)('lint', 1, '--json')
  assert.deepEqual(reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('v2 Opus soundness regressions: uncontextual generic call, trailing empty tuple switch, labeled for(;;), readonly array isArray', t => {
  project(t, `declare function make<T>(): T;
interface Foo { a: string }
export function g(): Foo {
  const x = make();
  void x.a;
  return { a: 'ok' };
}`)('check', 2, '--v2')
  project(t, `type Tag = ['a', string] | ['b', number];
export function f(t: Tag): string {
  switch (t[0]) {
    case 'a': return t[1];
    case 'b':
  }
}`)('check', 1, '--v2')
  project(t, `export function f(xs: number[]): number {
  outer: for (;;) {
    for (const x of xs) {
      if (x > 0) break outer;
    }
    return 1;
  }
}`)('check', 1, '--v2')
  project(t, `const isArr = (x: any): x is any[] => Array.isArray(x);
export function f(a: readonly string[] | { k: number }): number {
  if (isArr(a)) return 0;
  return a.k;
}`)('check', 2, '--v2')
})

test('v2 evaluates Get<T, K, F> and Mutate<S, []> conditionals with callable intersections and rejects mismatches', t => {
  const source = `interface Api<T> {
  setState: { _(p: T, r?: false): void; _(s: T, r: true): void }['_'];
  getState: () => T;
}
type Get<T, K, F> = K extends keyof T ? T[K] : F;
type Mutate<S, Ms> = number extends Ms['length' & keyof Ms] ? S : Ms extends [] ? S : never;
type Creator<T, Mis extends [string, unknown][] = [], Mos extends [string, unknown][] = [], U = T> = ((
  setState: Get<Mutate<Api<T>, Mis>, 'setState', never>,
  getState: Get<Mutate<Api<T>, Mis>, 'getState', never>,
  store: Mutate<Api<T>, Mis>,
) => U) & { $$tags?: Mos };
const c: Creator<number> = (set, get, api) => {
  set(get(), true);
  return api.getState();
};
export function check(fn: Creator<number>) {
  type R = ReturnType<typeof fn>;
  const ok: R = 1;
  return ok;
}`
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('const ok: R = 1;', 'const ok: R = "bad";'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
})

test('v2 propagates declare module interface augmentations into exported keyof aliases and rejects unknown keys', t => {
  const files = {
    'src/core.ts': `export interface Registry<S, A> {}
export type RegistryKey = keyof Registry<unknown, unknown>;`,
    'src/ext.ts': `import type { RegistryKey } from './core.ts';
declare module './core' {
  interface Registry<S, A> {
    ['pkg/ext']: S & { extra: A };
  }
}
export type ExtEntry = [RegistryKey, number];
export const key: RegistryKey = 'pkg/ext';`,
  }
  const config = { compilerOptions: { strict: true, target: 'ES2022', allowImportingTsExtensions: true, noEmit: true, types: [] } }
  project(t, "import { key } from './ext.ts'; export const k = key;", files, config)('check', 0, '--v2')
  const badFiles = { ...files, 'src/ext.ts': files['src/ext.ts'].replace("= 'pkg/ext'", "= 'pkg/missing'") }
  const res = project(t, "import { key } from './ext.ts'; export const k = key;", badFiles, config)('check', 1, '--v2', '--json')
  assert.deepEqual(res.reports.map(r => r.code), [2322])
})

test('v2 checks overloaded callable as-assertions and reports TS2352 on non-overlapping types', t => {
  const source = `type Impl = <T>(fn: () => T) => { value: T };
type Factory = {
  <T>(fn: () => T): { value: T };
  <T>(): (fn: () => T) => { value: T };
};
const impl: Impl = (fn) => ({ value: fn() });
export const make = ((fn) => (fn ? impl(fn) : impl)) as Factory;`
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('(fn ? impl(fn) : impl)', '123'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2352])
})

test('v2 narrows PromiseLike with type predicates, contextual thenables, and try/catch definite assignment', t => {
  const source = `const isPromiseLike = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as PromiseLike<unknown>)?.then === 'function';
const toSync = <V>(value: V): PromiseLike<V> => ({
  then(onFulfilled) {
    return onFulfilled ? toThenable(onFulfilled)(value) : (this as PromiseLike<any>);
  },
});
const toThenable =
  <R, I>(fn: (input: I) => R | PromiseLike<R>) =>
  (input: I): PromiseLike<R> => {
    const result = fn(input);
    return isPromiseLike(result) ? result : toSync(result as R);
  };
export function run(get: () => string | PromiseLike<string>): PromiseLike<number> | undefined {
  let raw: string | PromiseLike<string>;
  try {
    raw = get();
  } catch {
    return;
  }
  if (isPromiseLike(raw)) {
    return raw.then((s) => s.length);
  }
  return toSync(raw.length);
}`
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('return toSync(raw.length);', 'const bad: string = raw.length; return toSync(raw.length);'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
  project(t, source.replace('return toSync(raw.length);', 'return toSync("wrong");'))('check', 2, '--v2')
})

test('v2 supports window.localStorage Storage, JSON.parse unknown reviver, and intersection property assignment', t => {
  const source = `interface Box { a: number }
interface Extra { tag: string }
interface StorageLike { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; removeItem: (k: string) => void }
export function init(box: Box, reviver?: (k: string, v: unknown) => unknown): StorageLike {
  const s: StorageLike = window.localStorage;
  const parsed = JSON.parse('{"a":1}', reviver) as Box;
  (box as Box & Extra).tag = String(parsed.a);
  return s;
}`
  const config = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } }
  project(t, source, {}, config)('check', 0, '--v2')
  const bad = project(t, source.replace('String(parsed.a)', 'parsed.a'), {}, config)('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
})

test('lint checks curried generic arrows, overloaded bivariance wrappers, object spreads, and multi-type-arg calls', t => {
  const clean = `interface Storage<S, R = unknown> { removeItem: (k: string) => R }
interface Opts<S> { storage?: Storage<S, unknown> | undefined; onDone?: (s: S) => ((s?: S) => void) | void }
function makeStorage<S, R = unknown>(get: () => unknown): Storage<S, unknown> | undefined { return undefined; }
type SetInternal<T> = {
  _(p: T, r?: false): void;
  _(s: T, r: true): void;
}['_'];
type Impl = <T>(opts: Opts<T>) => (set: SetInternal<T>, get: () => T) => T;
const toThenable = <R, I>(fn: (i: I) => R | PromiseLike<R>) => (i: I): PromiseLike<R> => Promise.resolve(fn(i));
export const impl: Impl = (baseOptions) => (set, get) => {
  type S = ReturnType<typeof get>;
  let options = { storage: makeStorage<S, void>(() => ({})), ...baseOptions };
  let storage = options.storage;
  storage?.removeItem('k');
  const cb = options.onDone?.(get()) || undefined;
  cb?.(get());
  set(get(), true);
  void toThenable((x: string) => x)('ok');
  return get();
};`
  const ok = project(t, clean)('lint', 0, '--json')
  assert.equal(ok.stats.TypedLint, 1)
  assert.equal(ok.stats.Unsupported, 0)
  const floating = project(t, clean.replace("void toThenable((x: string) => x)('ok');", "toThenable((x: string) => x)('ok');"))('lint', 1, '--json')
  assert.equal(floating.stats.TypedLint, 1)
  assert.equal(floating.stats.Unsupported, 0)
  assert.deepEqual(floating.reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('v2 and lint soundness regressions from zustand review: index signature, overload as/rest/Parameters, infer result, module augmentation constraints, lint spread & keyof branch', t => {
  project(t, 'declare const x: { [k: string]: number; present: number }; export const y: { present: number; missing: number } = x;')('check', 2, '--v2')
  project(t, 'declare const x: { [k: string]: string; present: number }; export const y: { present: number; opt?: number } = x;')('check', 2, '--v2')
  project(t, 'export const f = ((x) => (s: string) => s) as { (x: string): (n: number) => number; (x: number): (b: boolean) => boolean; };')('check', 2, '--v2')
  project(t, 'export const f: { (x: string): void; (x: number): void } = (...args) => { args[0].toFixed(); };')('check', 2, '--v2')
  project(t, 'type C<S> = S extends { get: () => infer T; ok: () => string } ? T : never; export const x: C<{ get: () => number; ok: () => boolean }> = 1;')('check', 1, '--v2')
  project(t, 'function f(x: string): void; function f<T extends number>(x: T): void; function f(x: unknown): void {} export const a: Parameters<typeof f> = ["wrong"];')('check', 2, '--v2')
  project(t, 'interface F { (x: string): void; (x: number): void } export const p: Parameters<F> = ["a"];')('check', 1, '--v2')
  const augFiles = {
    'src/a.ts': 'export interface R<T extends string> {}\n',
    'src/b.ts': 'import "./a";\ndeclare module "./a" { interface R<T extends number> { value: T } }\n',
  }
  project(t, 'import "./b"; export const ok = 1;', augFiles)('check', 2, '--v2')
  const spread1 = project(t, 'const x = { ...{ run: () => 0 }, run: () => Promise.resolve(1) }; x.run();')('lint', 1, '--json')
  assert.deepEqual(spread1.reports.map(r => r.ruleId), ['no-floating-promises'])
  project(t, 'const x = { run: () => Promise.resolve(1), ...{ run: () => 0 } }; x.run();')('lint', 0)
  const keyofLint = project(t, 'type C<T, K> = K extends keyof T ? Promise<number> : void; declare function f(): C<{ x: number }, "x">; f();')('lint', 1, '--json')
  assert.deepEqual(keyofLint.reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('v2 checks Readonly/Partial/Mutable mapped types, Object.freeze, Object.fromEntries(Map), and optional intersections', t => {
  const source = `
    type Mutable<T> = { -readonly [K in keyof T]: T[K] };
    interface Api { (x: string): number; readonly version: number; }
    declare const api: Api;
    const m: Mutable<Api> = { version: 1 };
    m.version = 2;
    const obj = { a: 1, b: 'x' };
    const frozen = Object.freeze(obj);
    const ro: Readonly<{ a: number; b: string }> = frozen;
    const map = new Map<string, number>([['k', 1]]);
    const rec: { [k: string]: number } = Object.fromEntries(map);
    type Marked = { a: number } & { tag?: string };
    const plain: { a: number } = { a: 1 };
    const marked: Marked = plain;
    export { m, ro, rec, marked };
  `
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('m.version = 2;', 'm.version = "bad";'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
})

test('v2 checks break narrowing in infinite loops, terminating catch narrowing, optional chain guards, and generic predicates', t => {
  const source = `
    function loopNarrow(get: () => string | undefined): string {
      let result: string | undefined;
      for (;;) {
        const next = get();
        if (next !== undefined) {
          result = next;
          break;
        }
      }
      return result;
    }
    function tryNarrow(get: () => number): number {
      let val: number | undefined;
      try {
        val = get();
      } catch {
        throw new Error('fail');
      }
      return val;
    }
    function optGuard(x: { label?: string } | undefined): number {
      if (x?.label) return x.label.length;
      return 0;
    }
    interface Tagged<T = unknown> { tag: string; payload: T }
    function isTagged<T = unknown>(v: unknown): v is Tagged<T> {
      return typeof v === 'object' && v !== null && 'tag' in v;
    }
    function usePred(v: unknown): string {
      return isTagged(v) ? v.tag : '';
    }
    export { loopNarrow, tryNarrow, optGuard, usePred };
  `
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('return result;', 'const n: number = result; return result;'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
})

test('v2 checks MessageChannel/MessagePort and Request/Response destructuring', t => {
  const domConfig = { compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [] } }
  const source = `
    type PortWithUnref = MessagePort & { unref?: () => void };
    export function setup() {
      const ch = new MessageChannel();
      const p1 = ch.port1 as PortWithUnref;
      const p2 = ch.port2 as PortWithUnref;
      if (typeof p1.unref === 'function') p1.unref();
      p1.onmessage = () => { p2.postMessage(null); };
      p2.postMessage('hi');
    }
    export function inspect(req: Request, res: Response): [string, boolean] {
      const { url, method } = req;
      const { ok } = res;
      return [url + method, ok];
    }
  `
  project(t, source, {}, domConfig)('check', 0, '--v2')
  const bad = project(t, source.replace('return [url + method, ok];', 'return [ok, url];'), {}, domConfig)('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322, 2322])
})

test('lint checks EventTarget subclasses, Set<() => void> iteration, Date.UTC/setUTCFullYear, URLSearchParams intersections, and multi-declarator const/let', t => {
  const domConfig = { compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [] } }
  const clean = `
    const sym: unique symbol = Symbol('s');
    type MarkedParams = URLSearchParams & { [sym]?: Set<string> };
    type PortWithUnref = MessagePort & { unref?: () => void };
    export class Emitter extends EventTarget {
      #cbs = new Set<() => void>();
      fire() {
        this.dispatchEvent(new Event('x'));
        for (const cb of this.#cbs) cb();
      }
    }
    export function helpers(ch: MessageChannel) {
      const d = new Date(Date.UTC(2025, 0, 1));
      d.setUTCFullYear(2026);
      const p: MarkedParams = new URLSearchParams();
      p.delete('a');
      const p1 = ch.port1 as PortWithUnref, p2 = ch.port2 as PortWithUnref;
      p1.postMessage(null);
      p2.postMessage(null);
    }
  `
  const ok = project(t, clean, {}, domConfig)('lint', 0, '--json')
  assert.equal(ok.stats.TypedLint, 1)
  assert.equal(ok.stats.Unsupported, 0)
  const floating = project(t, clean.replace('Set<() => void>()', 'Set<() => Promise<void>>()'), {}, domConfig)('lint', 1, '--json')
  assert.equal(floating.stats.Unsupported, 0)
  assert.deepEqual(floating.reports.map(r => r.ruleId), ['no-floating-promises'])
})

test('Date construction checks both required and all optional components', t => {
  for (let count = 2; count <= 7; count++) {
    for (let index = 0; index < count; index++) {
      for (const arg of ['1', 'undefined', '"bad"']) {
        const args = Array(count).fill('1').with(index, arg)
        const ok = arg === '1' || (index >= 2 && arg === 'undefined')
        const source = `const d: Date = new Date(${args.join(',')});`
        const { reports } = project(t, source)('check', ok ? 0 : 1, '--v2', '--json')
        assert.deepEqual(reports.map(r => r.code), ok ? [] : [2345], source)
      }
    }
  }
  project(t, 'new Date("2026-12-20")')('check', 0, '--v2')
  project(t, 'new Date(1,2,3,4,5,6,7,8)')('check', 2, '--v2')
})

test('Date local getters return numbers', t => {
  for (const part of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds', 'TimezoneOffset']) {
    const src = `const n: number = new Date().get${part}();`
    project(t, src)('check', 0, '--v2')
    const { reports } = project(t, src.replace('number', 'string'))('check', 1, '--v2', '--json')
    assert.deepEqual(reports.map(r => r.code), [2322])
  }
})

test('any index preserves numeric record and string element types', t => {
  for (const [type, element] of [['Record<number, boolean>', 'boolean'], ['string', 'string']]) {
    const src = `function f(data: ${type}, k: any) { const value: ${element} = data[k]; }`
    project(t, src)('check', 0, '--v2')
    const { reports } = project(t, src.replace('value: ' + element, 'value: number'))('check', 1, '--v2', '--json')
    assert.deepEqual(reports.map(r => r.code), [2322])
  }
})

test('v2 checks mapped dictionaries traversed with for-in', t => {
  const source = `
    function first<Value, Obj extends { [P in string | number]: Value }>(
      object: Obj, predicate: (value: Value) => boolean
    ): keyof Obj | undefined {
      for (const key in object) {
        if (Object.prototype.hasOwnProperty.call(object, key) && predicate(object[key])) return key
      }
      return undefined
    }`
  project(t, source)('check', 0, '--v2')
  const wrong = source.replace('predicate(object[key])', 'predicate(123)')
  assert.notEqual(project(t, wrong)('check', 2, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 keeps only falsy width literals on the short-circuit path', t => {
  const source = `
    declare const width: 'a' | 'b' | undefined
    declare const patterns: { a: RegExp, b: RegExp }
    const pattern: RegExp = (width && patterns[width]) || patterns.a
  `
  project(t, source)('check', 0, '--v2')
  const result = project(t, source.replace(' || patterns.a', ''))('check', 1, '--v2', '--json')
  assert.deepEqual(result.reports.map(d => d.code), [2322])
})

test('v2 infers a generic factory result from an optional callback alias', t => {
  const source = `
    type Convert<A, R> = (value: A) => R
    interface Options<R> { pattern: RegExp; map?: Convert<string, R> }
    interface Parsed<R> { value: R; rest: string }
    type Parser<R> = (text: string) => Parsed<R> | null
    declare function parser<R>(options: Options<R>): Parser<R>
    const parse: Parser<number> = parser({ pattern: /./, map: value => parseInt(value, 10) })
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('value => parseInt(value, 10)', 'function (value) { return value.length }'))('check', 0, '--v2')
  project(t, source.replace('parseInt(value, 10)', 'value'))('check', 2, '--v2')
})

test('v2 publishes typed arrays in a cycle and checks their initializer', t => {
  const main = 'import { items } from "./items"; export interface Row { id: string } export const first = items[0].id;'
  const body = 'import type { Row } from "./main"; export const items: Row[] = [{ id: "ok" }];'
  project(t, main, { 'src/items.ts': body })('check', 0, '--v2')
  const bad = project(t, main, { 'src/items.ts': body.replace('"ok"', '42') })('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(d => d.code), [2322])
})

test('v2 checks common fields on coalesced Pick projections', t => {
  const source = `
    interface Locale { id: string; label: (x: number) => string }
    interface Options<K extends keyof Locale> { locale?: Pick<Locale, K> }
    declare const options: Options<"label">
    declare const defaults: Options<keyof Locale>
    declare const fallback: Locale
    const locale = options.locale ?? defaults.locale ?? fallback
    const result: string = locale.label(1)
  `
  project(t, source)('check', 0, '--v2')
  const bad = project(t, source.replace('result: string', 'result: number'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(d => d.code), [2322])
})

test('v2 separates a Date subtype from a tuple after Array.isArray', t => {
  const src = `
    function value<T extends Date>(result: T | [T, number]): T {
      if (Array.isArray(result)) return result[0]
      return result
    }`
  project(t, src)('check', 0, '--v2')
  project(t, src.replace('result[0]', 'result[1]'))('check', 2, '--v2')
})

test('v2 types replacement callbacks on unions of string literals', t => {
  const src = "function title(unit: 'year' | 'day') { return unit.replace(/./, m => m.toUpperCase()) }"
  project(t, src)('check', 0, '--v2')
  const bad = project(t, src.replace('m.toUpperCase()', 'm.length'))('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(d => [d.code, d.column]), [[2769, 70]])
})

test('v2 maps the legacy esnext.asynciterable name to the active ES2018 library', t => {
  const src = '/// <reference lib="esnext.asynciterable" />\nexport type Feed = AsyncIterable<string>;'
  const config = { compilerOptions: { strict: true, target: 'ES2017', lib: ['ES2017'], types: [] } }
  project(t, src, {}, config)('check', 2, '--v2')
  for (const lib of ['es2018.asynciterable', 'ESNext.AsyncIterable']) {
    const active = { compilerOptions: { ...config.compilerOptions, lib: ['ES2017', lib] } }
    project(t, src, {}, active)('check', 0, '--v2')
    project(t, src.replace('esnext.asynciterable', 'esnext.baditerable'), {}, active)('check', 2, '--v2')
  }
})

test('v2 checks all branches of a recursive conditional against a union bound', t => {
  const source = `
    export class Leaf<T = unknown> { value!: T }
    export class Branch<T extends Tree = Tree> { children!: T[] }
    export type Tree = Leaf | Branch
    export type Shape<T> = T extends number ? Leaf<T>
      : T extends Array<any> ? Branch<Shape<T[number]>>
      : Tree
    export type Wrap<T> = Branch<Shape<T>>
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace(': Tree\n', ': string\n'))('check', 2, '--v2')
  const overload = source + `
    export class Factory {
      create<T>(value: T): Shape<T>
      create(value: unknown): Tree { return new Leaf() }
    }
  `
  project(t, overload)('check', 0, '--v2')
  project(t, overload.replace('Leaf<T>\n', 'string\n'))('check', 2, '--v2')
  const sink = source.replace('children!: T[]', 'accept!: (value: T) => void')
  project(t, sink)('check', 2, '--v2')
})

test('v2 resolves typeof on a class imported only as a type in a cycle', t => {
  const files = { 'src/other.ts': `import type { Box } from './main'
    export class Other { static readonly tag = 'a'; box!: Box }` }
  const source = `import type { Other } from './other'
    export class Box { other!: Other }
    export function read(ctor: typeof Other): string { return ctor.tag }`
  project(t, source, files)('check', 0, '--v2')
  project(t, source + '\nexport const bad = new Other()', files)('check', 2, '--v2')
})

test('v2 compares the content of exported literal constants across modules', t => {
  const files = { 'src/values.ts': `export const MODE = 'flow'
    export function fold(mode: 'flow' | 'block' = 'flow') { return mode }` }
  const source = "import { MODE, fold } from './values'; export function run() { return fold(MODE) }"
  project(t, source, files)('check', 0, '--v2')
  const invalid = { 'src/values.ts': files['src/values.ts'].replace("= 'flow'", "= 'other'") }
  const { reports } = project(t, source, invalid)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2345])
})

test('v2 checks new this in static factory methods against the declaring constructor', t => {
  const source = `export class Group<T = unknown> {
    constructor(public name: string, items?: T[]) {}
    static create(name: string): Group { return new this(name) }
  }`
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('static create', 'create'))('check', 2, '--v2')
  const bad = source.replace('new this(name)', 'new this(42)')
  const { reports } = project(t, bad)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2345])
  const withStaticField = source.replace('static create', 'static tag = "g"; static create')
    .replace('return new this(name)', 'const mk = () => this.tag; mk(); return new this(name)')
  project(t, withStaticField)('check', 0, '--v2')
})

test('v2 infers this in calls constrained to a union of generic classes', t => {
  const source = `
    export class Alternative<T = unknown> { item!: T }
    export class Box<T extends string | number = string | number> {
      data!: T
      clone(name?: string): this { return copy(this, name) }
    }
    function copy<T extends Box | Alternative>(box: T, name?: string): T { return box }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('extends Box |', 'extends Box<number> |'))('check', 2, '--v2')
})

test('v2 compares sibling fields after a recursive clone signature', t => {
  const source = `
    class Left { clone(): Left { return this } value = 'a' }
    class Right { clone(): Right { return this } value = 1 }
    function use(input: Left) { return input.value }
    export function test(value: Right) { return use(value) }
  `
  project(t, source.replace('value = 1', "value = 'b'"))('check', 0, '--v2')
  const { reports } = project(t, source)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2345])
})

test('v2 checks sort comparators against instantiated generic elements', t => {
  const source = `
    class Item<T = unknown> { value!: T }
    export function sort<T>(items: Iterable<Item<T>>, compare: (a: Item, b: Item) => number) {
      return Array.from(items).sort(compare)
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('=> number', '=> string'))('check', 2, '--v2')
  project(t, source.replace('a: Item,', 'a: Item<number>,'))('check', 2, '--v2')
})

test('v2 verifies generic receivers passed to every arm of a union method', t => {
  const source = `
    export class Box<T extends string | number = string | number> {
      item!: T
      apply(action: Read | Write) { return action.run(this) }
    }
    interface Read { run(box: Box): string }
    interface Write { run(box: Box): number }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Box): number', 'Box<number>): number'))('check', 2, '--v2')
})

test('v2 selects sync and async visitor overloads with optional callbacks', t => {
  const source = `
    type Sync = (() => number) | { value?: () => number }
    type Async = (() => number | Promise<number>) | { value?: () => number | Promise<number> }
    declare function visit(fn: Sync): number
    declare function visit(fn: Async): number | Promise<number>
    export function sync(fn: Sync): number { return visit(fn) }
    export async function run(fn: Async): Promise<number> { return await visit(fn) }
  `
  project(t, source)('check', 0, '--v2')
  const bad = source.replace('async function run(fn: Async): Promise<number> { return await', 'function run(fn: Async): number { return')
  const { reports } = project(t, bad)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2322])
})

test('v2 checks inherited Array element arguments when using this as a map key', t => {
  const source = `
    class List<T = string | number> extends Array<T> {}
    export class Names extends List<string> {
      save(map: Map<List | null, number>) { map.set(this, 1) }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Map<List |', 'Map<List<number> |'))('check', 2, '--v2')
  project(t, source.replace('Array<T> {}', 'Array<T> { accept!: (value: T) => void }'))('check', 2, '--v2')
})

test('v2 preserves string literal types in readonly static fields and disjunctions', t => {
  const source = `
    class Version { static readonly NEXT = 'next' }
    type Mode = "1.1" | "1.2" | "next"
    class Config { constructor(opts: { version: Mode }) {} }
    export function read(opts: { version?: Mode }) {
      let version: Mode
      version = Version.NEXT
      return new Config({ version: opts.version || '1.2' })
    }
  `
  project(t, source)('check', 0, '--v2')
  const invalid = source.replace("= 'next'", "= 'other'").replace("|| '1.2'", "|| 'other'")
  const { reports } = project(t, invalid)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2322, 2322])
})

test('v2 narrows a negated receiver field in the false branch of a disjunction', t => {
  const source = `
    export class State {
      active = false
      doc: { errors: string[] } | null = null
      save() {
        if (this.active || !this.doc) this.active = true
        else this.doc.errors.push('ok')
      }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('else this.doc', 'this.doc'))('check', 2, '--v2')
})

test('v2 removes the false alternative of a short-circuited class instance in a fallback', t => {
  const source = `
    class Counter { add = (n: number): number => n }
    class Reader { constructor(fn?: (n: number) => void) {} }
    export function read(opts: { counter?: Counter }, active: boolean) {
      const counter = opts.counter || (active && new Counter()) || null
      const value: Counter | null = counter
      return new Reader(counter?.add)
    }
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('Counter | null', 'Counter | true'))('check', 1, '--v2', '--json')
  assert.equal(reports[0].code, 2322)
})

test('v2 distinguishes nullish values from non-null record types', t => {
  const source = `
    type Point = { x: number }
    export const a: Point | null = null
    export const b: Point | undefined = undefined
  `
  project(t, source)('check', 0, '--v2')
  const invalid = source.replace(' | null', '').replace(' | undefined', '')
  const { reports } = project(t, invalid)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(d => d.code), [2322, 2322])
})

test('v2 discovers relative path references before traversing the module graph', t => {
  const main = `// comment
/// <reference path="../lib/extra.ts" />
/// <reference path='../lib/extra.ts' />
export const x: number = 1`
  const extra = '/// <reference path="../src/main.ts" />\nexport const y: number = 1'
  const clean = project(t, main, { 'lib/extra.ts': extra })('check', 0, '--v2')
  assert.equal(clean.stats.Independent, 2)
  const { reports } = project(t, main, { 'lib/extra.ts': extra.replace('= 1', '= false') })('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.code, r.line]), [[2322, 2]])
  project(t, main, { 'src/extra.ts': extra })('check', 2, '--v2')
  project(t, main.replace(' />', ' >'), { 'lib/extra.ts': extra })('check', 2, '--v2')
})

test('v2 binds readonly symbol augmentations before checking other components', t => {
  const globals = 'export {}; declare global { interface SymbolConstructor { readonly custom: symbol } }'
  const source = "export const key: symbol | string = (typeof Symbol === 'function' && Symbol.custom) || 'key'"
  const files = { 'src/z.ts': globals }
  project(t, source, files)('check', 0, '--v2')
  project(t, source)('check', 2, '--v2')
  project(t, source.replace('custom', 'missing'), files)('check', 2, '--v2')
  project(t, source, { 'src/z.ts': globals.replace('readonly ', '') })('check', 2, '--v2')
  project(t, source, { 'src/z.ts': 'export interface SymbolConstructor { readonly custom: symbol }' })('check', 2, '--v2')
  const { reports } = project(t, 'export const key: number = Symbol.custom', files)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 checks the right-hand result of a conjunction with a well-known symbol', t => {
  const source = 'export function has(obj: any): boolean { return Symbol.asyncIterator && typeof obj?.[Symbol.asyncIterator] === "function" }'
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace(': boolean', ': string'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 preserves parameter property types when an initializer makes an argument optional', t => {
  const source = `
    export class Interval {
      constructor(public start: number, public end: number = Infinity) {
        const n: number = end
      }
    }
    const one: number = new Interval(1).end
    const two: number = new Interval(1, undefined).end
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('= Infinity', '= "bad"'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
})

test('v2 checks assignment effects and the resulting value in a comma expression', t => {
  const source = `
    export function collect(keys: string[], values: any[]) {
      return keys.reduce((result, key, i) => ((result[key] = values[i]), result), {} as any)
    }
    let n: number = 0
    const text: string = (n = 1, "ok")
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('n = 1', 'n = false').replace(', "ok"', ', 3'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322, 2322])
  project(t, source.replace('values[i]', 'missing()'))('check', 2, '--v2')
})

test('v2 checks legacy Error subclass initialization through call and prototype', t => {
  const source = `
    export function factory<T>(init: (parent: any) => any): T {
      const parent = (instance: any) => {
        Error.call(instance)
        instance.stack = new Error().stack
      }
      const ctor = init(parent)
      ctor.prototype = Object.create(Error.prototype)
      ctor.prototype.constructor = ctor
      return ctor
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('call(instance)', 'call(missing())'))('check', 2, '--v2')
})

test('v2 keeps distinct names for global symbol queries and ignores a namespace named global', t => {
  const symbols = 'interface SymbolConstructor { readonly alpha: symbol; readonly beta: symbol }'
  const source = 'export const x: typeof Symbol.alpha = Symbol.alpha'
  const files = { 'src/z.ts': '\ufeffexport {}\ndeclare /* note */ global { ' + symbols + ' }' }
  project(t, source, files)('check', 0, '--v2')
  const { reports } = project(t, source.replace('= Symbol.alpha', '= Symbol.beta'), files)('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  assert.match(reports[0].message, /typeof Symbol.beta.*typeof Symbol.alpha/)
  project(t, 'export const key = Symbol.alpha', {
    'src/z.ts': 'export {}\ndeclare namespace global { ' + symbols + ' }'
  })('check', 2, '--v2')
})

test('v2 preserves the predicate and return values of destructured standard library methods', t => {
  const source = `
    const { isArray: list } = Array
    const { keys: names, prototype: proto, getPrototypeOf } = Object
    export function inspect(value: string | string[], obj: object): string[] {
      if (list(value)) return value
      if (getPrototypeOf(obj) === proto) return names(obj)
      return [value]
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('isArray:', 'missing:'))('check', 2, '--v2')
  project(t, source.replace('const { isArray: list } = Array', 'function list(x: any) { return true }'))('check', 1, '--v2')
})

test('v2 narrows the indexed member of a generic argument list with a destructured predicate', t => {
  const source = `
    const { isArray } = Array
    export function unpack<T>(args: (T | T[])[]): T[] {
      return args.length === 1 && isArray(args[0]) ? args[0] : args as T[]
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('isArray(args[0])', 'isArray(missing)'))('check', 2, '--v2')
})

test('v2 calls toString on every alternative in a string and Error union', t => {
  const source = 'export function format(errors: (Error | string)[]) { return errors.map((e, i) => e.toString()).join(",") }'
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('Error | string', 'Error | null'))('check', 2, '--v2')
})

test('v2 retains the constrained dictionary and array arms after sequential predicates', t => {
  const source = `
    const { isArray } = Array
    function isObject(obj: any): obj is object { return obj && typeof obj === 'object' }
    export function unpack<T, O extends Record<string, T>>(args: T[] | [O] | [T[]]): T[] {
      if (args.length === 1) {
        const first = args[0]
        if (isArray(first)) return first
        if (isObject(first)) return Object.keys(first).map(key => first[key])
      }
      return args as T[]
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('key => first[key]', 'key => missing[key]'))('check', 2, '--v2')
})

test('v2 contextually types rest methods that forward required and optional arguments', t => {
  const source = `
    type Schedule = (callback: () => void, ms?: number, ...args: any[]) => number
    interface Provider { start: Schedule; delegate: { start: Schedule } | undefined }
    export const provider: Provider = {
      start(callback: () => void, ms?: number, ...args) {
        const { delegate } = provider
        if (delegate?.start) return delegate.start(callback, ms, ...args)
        return setTimeout(callback, ms, ...args)
      },
      delegate: undefined
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('ms, ...args)', 'ms, ...unknownArgs)'))('check', 2, '--v2')
})

test('v2 forwards a contextual rest tuple to an optional delegate or a fallback', t => {
  const source = `
    type Start = (callback: () => void, ...args: any[]) => number
    declare function fallback(callback: () => void): number
    interface Provider { start: Start; delegate: { start: Start } | undefined }
    export const provider: Provider = {
      start(...args) {
        const { delegate } = provider
        return (delegate?.start || fallback)(...args)
      },
      delegate: undefined
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('return (delegate?.start || fallback)(...args)', 'return fallback(missing)'))('check', 2, '--v2')
})

test('v2 uses the same symbol identity for a computed generic interface key and an indexed read', t => {
  const source = `
    export {}
    declare global { interface SymbolConstructor { readonly item: symbol; readonly other: symbol } }
    interface Box<T> { [Symbol.item]: () => T }
    export function read(box: Box<number>): number { return box[Symbol.item]() }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('box[Symbol.item]', 'box[Symbol.other]'))('check', 2, '--v2')
})

test('v2 checks XMLHttpRequest fields against the active DOM library', t => {
  const source = `
    export function data(xhr: XMLHttpRequest) {
      const code: number = xhr.status
      const kind: XMLHttpRequestResponseType = xhr.responseType
      switch (xhr.responseType) {
        case 'json': if ('response' in xhr) return xhr.response
        case 'document': return xhr.responseXML
        default: return xhr.responseText
      }
    }
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('code: number', 'code: string'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  project(t, source, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022'], types: [] } })('check', 2, '--v2')
})

test('v2 keeps DOM-only XMLHttpRequest members out of worker projects', t => {
  const config = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'WebWorker'], types: [] } }
  const source = 'const request = new XMLHttpRequest(); const kind: XMLHttpRequestResponseType = request.responseType'
  project(t, source, {}, config)('check', 0, '--v2')
  project(t, source + '; request.responseXML', {}, config)('check', 2, '--v2')
})

test('v2 resolves a static factory initializer after declaring the instance and constructor', t => {
  const source = `
    export class State {
      public static EMPTY = (() => {
        const empty = new State()
        empty.closed = true
        return empty
      })()
      public closed = false
      constructor(private notify?: () => void) {}
      run(): void { if (this.notify) this.notify() }
    }
    const state: State = State.EMPTY
    const flag: boolean = State.EMPTY.closed
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('closed = true', 'closed = 1'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  project(t, source.replace('new State()', 'new State(missing)'))('check', 2, '--v2')
})

test('v2 excludes void and undefined while retaining functions returning void', t => {
  const source = `
    type Logic = number | (() => void) | void | undefined
    type Active = Exclude<Logic, void>
    export const a: Active = 1
    export const b: Active = () => {}
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('a: Active = 1', 'a: Active = undefined'))('check', 1, '--v2')
})

test('v2 checks PromiseConstructorLike executors and retains the thenable result', t => {
  const source = `
    export function make(ctor: PromiseConstructorLike = Promise): PromiseLike<number> {
      return new ctor<number>((resolve, reject) => { resolve(1); reject() })
    }
    const native: typeof Promise = Promise
    const value: Promise<number> = new native<number>(resolve => resolve(1))
    const like: PromiseConstructorLike = native
  `
  project(t, source)('check', 0, '--v2')
  const { reports } = project(t, source.replace('resolve(1)', 'resolve("bad")'))('check', 1, '--v2', '--json')
  assert.deepEqual(reports.map(r => [r.code, r.line, r.column, r.message]), [
    [2345, 3, 62, "Argument of type 'string' is not assignable to parameter of type 'number | PromiseLike<number>'."]
  ])
  project(t, source.replace('resolve(1)', 'resolve(missing)'))('check', 2, '--v2')
})

test('v2 uses the selected Promise constructor after a fallback assignment', t => {
  const source = `
    declare const config: { Promise?: PromiseConstructorLike }
    function select(ctor: PromiseConstructorLike | undefined) {
      return ctor ?? config.Promise ?? Promise
    }
    export function run(ctor?: PromiseConstructorLike): Promise<void> {
      ctor = select(ctor)
      return new ctor<void>((resolve, reject) => { resolve(); reject() }) as Promise<void>
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('resolve();', 'resolve(missing);'))('check', 2, '--v2')
})

test('v2 checks dynamic class method bodies without inventing a static property', t => {
  const source = `
    declare const key: string | symbol
    export class Item<T> {
      [key]() { return this }
      name(): string { return 'ok' }
    }
  `
  project(t, source)('check', 0, '--v2')
  project(t, source.replace('return this', 'return missing'))('check', 2, '--v2')
  project(t, source.replace('string | symbol', 'boolean'))('check', 2, '--v2')
  project(t, source + '; new Item<number>()[key]()')('check', 2, '--v2')
})

test('wave2 nested array binding and applied utility types', t => {
  const src = `interface Box<T> { value: T }
    function read(x: Partial<Box<string>>, y: Readonly<Box<number>>) {
      const { items: [first], count: n } = {items: ["s"], count: y.value}
      const num: number = n
      const val: string | undefined = x.value
      return first
    }
    const result: string = read({}, {value: 1})`
  project(t, src)('check', 0)
  for (const bad of [src.replace('result: string', 'result: number'), src.replace('num: number', 'num: string'), src.replace('val: string', 'val: number')])
    project(t, bad)('check', 1)
})

test('wave2 checks optional private fields and comma expressions', t => {
  const src = `class Box {
    constructor(private value?: number) {}
    read(items: number[]) {
      const {value: v} = this
      const maybe: number | undefined = v
      return (items.push(1), items)
    }
  }`
  project(t, src)('check', 0)
  for (const bad of [src.replace('number | undefined', 'number'), src.replace('push(1)', 'push("no")')])
    project(t, bad)('check', 1)
  project(t, src+' const x = new Box().value')('check', 1)
})

test('wave2 validates a constructor guard and inferred generic predicate', t => {
  const src = `interface Info { code: number }
    interface Ctor { new(): Info }
    declare const C: Ctor
    function read(x: unknown): number { return x instanceof C ? x.code : 0 }
    interface Box<T> { v: T }
    declare function isBox<T>(v: any): v is Box<T>
    function get(v: unknown) { if (isBox(v)) { const x: unknown = v.v } }`
  project(t, src)('check', 0)
  project(t, src.replace('x: unknown): number', 'x: unknown): string'))('check', 1)
  project(t, src.replace('const x: unknown', 'const x: number'))('check', 1)
})

test('wave2 checks overlapping assertions and generic field bodies', t => {
  const src = `interface Msg<T> {kind: "ok"; value: T}
    function make(kind: "ok" | "err", value: any, error: any) { return {kind, value, error} }
    function wrap<T>(value: T) { return make("ok", value, undefined) as Msg<T> }
    class Factory { static make: (...args: any[]) => any = <T>(x?: T) => { return x } }`
  project(t, src)('check', 0)
  project(t, src.replace('return x', 'const n: number = "bad"; return x'))('check', 1)
  project(t, src.replace('kind: "ok";', 'kind: "other";'))('check', 2)
})

test('wave2 generic receiver and Partial callback contracts', t => {
  const self = `class Chain<T> {
    value!: T
    source: Chain<any> | undefined
    lift<R>() {
      const next = new Chain<R>()
      next.source = this
      return next
    }
  }`
  project(t, self)('check', 0)
  project(t, self.replace('Chain<any>', 'Chain<string>'))('check', 2)
  const src = `interface Observer<T> { next: (x: T) => void }
    interface Source<T> { subscribe(o: Partial<Observer<T>>): void }
    class Feed<T> implements Source<T> {
      subscribe(o?: Partial<Observer<T>> | ((x:T) => void)): void {}
    }`
  project(t, src)('check', 0)
  project(t, src.replace('o?: Partial<Observer<T>>', 'o?: Partial<Observer<number>>'))('check', 2)
})

test('wave2 infers callback union constructors and checks all arguments', t => {
  const src = `class Source<T> {
    value!: T
    constructor(next?: ((x:T) => void) | null, error?: ((e?:any) => void) | null) {}
  }
  function start(next?: ((x:string) => void) | null, error?: ((e:any) => void) | null) {
    const s = new Source(next, error)
    const value: string = s.value
  }`
  project(t, src)('check', 0)
  project(t, src.replace('value: string', 'value: number'))('check', 1)
  project(t, src.replace('Source(next, error)', 'Source(next, 42)'))('check', 2)
  const cb = 'function f(x: any) {} const cb: (x?: any) => void = f'
  project(t, cb)('check', 0)
  project(t, cb.replace('x: any', 'x: number').replace('x?: any', 'x?: string'))('check', 2)
})

test('wave2 checks captured bind and callable guard branches', t => {
  const src = `const bind = Function.prototype.bind
    function keep<F extends (...args: any[]) => any>(fn: F, receiver: any): F {
      return bind.call(fn, receiver)
    }
    function callable(x: any): x is (...args: any[]) => any { return typeof x === 'function' }
    interface Handle { stop(): void }
    function use(x: Handle | (() => void)) {
      if (callable(x)) x()
      else x.stop()
    }`
  project(t, src)('check', 0)
  project(t, src.replace('bind.call(fn', 'bind.call(1'))('check', 2)
  project(t, src.replace('else x.stop()', 'else x()'))('check', 2)
})

test('wave2 publishes checked IIFEs across a cycle', t => {
  const src = `import { read } from "./read"
    export const item = (() => make())()
    function make() { return { value: 42 } }
    export const n: number = read()`
  const read = `import { item } from "./main"
    export function read(): number { return item.value }`
  project(t, src, {'src/read.ts':read})('check', 0)
  project(t, src.replace('n: number', 'n: string'), {'src/read.ts':read})('check', 1)
  project(t, src.replace('value: 42', 'value: "bad"'), {'src/read.ts':read})('check', 1)
})

test('wave2 checks callbacks on object arguments to explicit constructors', t => {
  const src = `interface Options<T> { next?: (value:T) => void }
    class Sink<T> {
      constructor(options?: Options<T> | ((x:T) => void)) {}
      accept(x:T): void {}
    }
    function start() {
      const sink = new Sink<number>({next: value => { sink.accept(value) }})
    }`
  project(t, src)('check', 0)
  project(t, src.replace('sink.accept(value)', 'sink.accept("no")'))('check', 1)
  project(t, src.replace('sink.accept(value)', 'const s: string = value'))('check', 1)
})

test('wave2 selects instance overloads through optional receivers', t => {
  const src = `class Item<T> { constructor(public value:T) {} }
    class Target {
      run(item: Item<string>): string
      run(cb?: (() => void) | null): number
      run(x: any): any { return x }
    }
    function use(target: Target | undefined, item: Item<string>) {
      const s: string | undefined = target?.run(item)
      return s
    }`
  project(t, src)('check', 0)
  project(t, src.replace('s: string | undefined', 's: string'))('check', 1)
  project(t, src.replace('s: string | undefined', 's: number | undefined'))('check', 1)
})

test('wave2 instantiates inherited callable array elements and identity', t => {
  const src = `interface Fn<A,B> { (x:A):B }
    interface Derived<A,B> extends Fn<A[],B[]> {}
    function identity<T>(x:T):T { return x }
    const id = identity as Fn<string,string>
    declare function select<A,B>(items: Fn<A,B>[]): Fn<A,B>
    function run(items: Derived<string,number>[], xs:string[]) {
      const ys: number[] = select(items)(xs)
      return id("x")
    }`
  project(t, src)('check', 0)
  project(t, src.replace('ys: number[]', 'ys: string[]'))('check', 1)
  project(t, src.replace('id("x")', 'id(42)'))('check', 1)
})

test('wave2 infers an instance from a typed record argument', t => {
  const src = `interface Entry<T> { value: T }
    class Box<T> { constructor(public entry: Entry<T>) {} }
    function use(arg: Entry<number>) {
      const box = new Box(arg)
      const n: number = box.entry.value
    }`
  project(t, src)('check', 0)
  project(t, src.replace('n: number', 'n: string'))('check', 1)
  project(t, src.replace('Entry<number>', 'Entry<string>'))('check', 1)
})

test('wave2 checks super methods in constructors and optional callback inference', t => {
  const base = `class Base { protected f(x:number):void {} }
    class Child extends Base { constructor() { super(); super.f(1) } }`
  project(t, base)('check', 0)
  project(t, base.replace('super.f(1)', 'super.f("bad")'))('check', 1)
  const src = `class Handler<T> {
      value!: T
      constructor(name:string, cb?: (x:T)=>void, done?: ()=>void) {}
    }
    function make(cb?: (x:number)=>void) {
      const h = new Handler("name", cb)
      const n: number = h.value
    }`
  project(t, src)('check', 0)
  project(t, src.replace('n: number', 'n: string'))('check', 1)
  project(t, src.replace('"name"', '1'))('check', 1)
})

test('wave2 DOM ProgressEvent, FrameRequestCallback, XMLHttpRequest methods and destructuring', t => {
  const domCfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: [] } }
  const noDomCfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022'], types: [] } }
  const src = `
    export interface P { now(): number }
    export function nowDate(d?: P): number { return (d || Date).now() }
    export function nowPerf(d?: P): number { return (d || performance).now() }
    export function raf(cb: FrameRequestCallback): number {
      const req: typeof requestAnimationFrame = requestAnimationFrame
      const cancel: typeof cancelAnimationFrame = cancelAnimationFrame
      const id = req(cb)
      cancel(id)
      return id
    }
    export function xhrRead(xhr: XMLHttpRequest, ev: ProgressEvent): string {
      const { status, responseType } = xhr
      const { loaded, total } = ev
      const hdrs = xhr.getAllResponseHeaders()
      const ct = xhr.getResponseHeader('content-type')
      void status; void responseType; void loaded; void total; void ct
      return hdrs
    }
  `
  project(t, src, {}, domCfg)('check', 0)
  project(t, src.replace('return hdrs', 'return loaded'), {}, domCfg)('check', 1)
  project(t, src.replace('return id', 'return "bad"'), {}, domCfg)('check', 1)
  project(t, `export function f(x: ProgressEvent): void {}`, {}, noDomCfg)('check', 2)
})

test('wave2 reduce empty object seed from param annotation and PromiseLike.then(null, ...)', t => {
  const reduceSrc = `
    export function parse(raw: string): Record<string, string> {
      return raw.split('\\n').reduce((headers: Record<string, string>, line) => {
        const idx = line.indexOf(': ')
        headers[line.slice(0, idx)] = line.slice(idx + 2)
        return headers
      }, {})
    }
  `
  project(t, reduceSrc)('check', 0)
  project(t, reduceSrc.replace('return headers', 'return 42'))('check', 2)
  const thenSrc = `
    export function forward<T>(p: PromiseLike<T>, onErr: (e: any) => void): PromiseLike<T | void> {
      return p.then((v) => v, onErr).then(null, onErr)
    }
  `
  project(t, thenSrc)('check', 0)
  project(t, thenSrc.replace('PromiseLike<T | void>', 'number'))('check', 2)
})

test('wave2 generic overload alpha-renaming, single-param ctor inference, and instantiated super heritage', t => {
  const ovSrc = `
    export class Box<T> { constructor(public v?: T) {} }
    export interface Cfg<D> { defaultValue: D }
    export function first<T, D>(b: Box<T>, cfg: Cfg<D>): Promise<T | D>;
    export function first<T>(b: Box<T>): Promise<T>;
    export function first<T, D>(b: Box<T>, cfg?: Cfg<D>): Promise<T | D> {
      return Promise.resolve(undefined as any)
    }
  `
  project(t, ovSrc)('check', 0)
  const ctorSrc = `
    export interface Obs<T> { next(v: T): void }
    export class Base<T> {
      protected _try(x: T): void {}
    }
    export class Sub<T> extends Base<T> implements Obs<T> {
      next(v: T) {}
      run(x: T): void { super._try(x) }
      make(): Base<T> { return new Anon(this, this) }
    }
    export class Anon<T> extends Sub<T> {
      constructor(public dest?: Obs<T>, public src?: Base<T>) { super() }
    }
  `
  project(t, ctorSrc)('check', 0)
  project(t, ctorSrc.replace('super._try(x)', 'super._try(123)'))('check', 2)
})

test('wave2 AsyncGenerator to AsyncIterable, for-await generic T, typeof call guard, and callable rest union', t => {
  const asyncSrc = `
    export async function* gen<T>(x: AsyncIterable<T>): AsyncGenerator<T> {
      for await (const v of x) { const y: T = v; yield y }
    }
    export function consume<T>(a: AsyncIterable<T>): void {}
    export function run<T>(x: AsyncIterable<T>): void { consume(gen(x)) }
    export async function drain<T>(a: AsyncIterable<T>, out: (v: T) => void): Promise<void> {
      for await (const value of a) { out(value) }
    }
  `
  project(t, asyncSrc)('check', 0)
  project(t, asyncSrc.replace('out(value)', 'out(123)'))('check', 2)
  const utilSrc = `
    function last<T>(arr: T[]): T | undefined { return arr[arr.length - 1] }
    export function popNum(args: any[], d: number): number {
      return typeof last(args) === 'number' ? args.pop()! : d
    }
    export function callUnion(f: ((...args: any[]) => any) | (() => any)): any {
      return f()
    }
  `
  project(t, utilSrc)('check', 0)
})

test('wave2 generic method overload bivariance and distinct TYPE_APPLICATION structural match', t => {
  const schedSrc = `
    export interface Sub { unsubscribe(): void }
    export interface Action<T> extends Sub { schedule(state?: T, delay?: number): Sub }
    export interface TimestampProvider { now(): number }
    export interface SchedulerLike extends TimestampProvider {
      schedule<T>(work: (this: Action<T>, state: T) => void, delay: number, state: T): Sub;
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay: number, state?: T): Sub;
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay?: number, state?: T): Sub;
    }
    export class Scheduler implements SchedulerLike {
      public now: () => number = () => 0
      public schedule<T>(work: (this: Action<T>, state?: T) => void, delay: number = 0, state?: T): Sub {
        return { unsubscribe() {} }
      }
    }
  `
  project(t, schedSrc)('check', 0)
  project(t, schedSrc.replace('return { unsubscribe() {} }', 'return 42'))('check', 2)
  const appSrc = `
    export interface Obs<T> { next(v: T): void }
    export class Sub<T> implements Obs<T> { next(v: T) {} }
    export class Subj<T> {
      observers: Obs<T>[] = []
      add(s: Sub<any>): void { this.observers.push(s) }
      asObs(s: Sub<any>): Obs<number> { return s }
    }
  `
  project(t, appSrc)('check', 0)
  project(t, appSrc.replace('asObs(s: Sub<any>): Obs<number>', 'asObs(s: Sub<string>): Obs<number>'))('check', 1)
})

test('wave2 parameter properties, class ctor new this.ctor, ts-ignore field, and DOM callbacks', t => {
  const clsSrc = `
    export class Replay {
      constructor(private _buf = Infinity, protected _win = 1) {}
      get size(): number { return this._buf + this._win }
    }
    export class Action<T> {
      constructor(public sched: Sched, public work: (this: Action<T>, s?: T) => void) {}
    }
    export class Sched {
      constructor(private actionCtor: typeof Action) {}
      run<T>(work: (this: Action<T>, s?: T) => void): Action<T> {
        return new this.actionCtor<T>(this, work)
      }
    }
    export interface Box { n: number }
    export class Ignored {
      // @ts-ignore
      public slot: Box;
      constructor() {}
    }
  `
  project(t, clsSrc)('check', 0)
  project(t, clsSrc.replace('// @ts-ignore\n      public slot: Box;', 'public slot: Box;'))('check', 2)
  const domSrc = `
    interface Provider {
      requestAnimationFrame: typeof requestAnimationFrame;
      schedule(cb: FrameRequestCallback): number;
    }
    export const p: Provider = {
      requestAnimationFrame(...args) { return (p.requestAnimationFrame || requestAnimationFrame)(...args) },
      schedule(cb) { return requestAnimationFrame((ts) => { cb(ts) }) },
    }
    export function decode(e: MessageEvent): any { return JSON.parse(e.data) }
    export function encode(v: any): string { return JSON.stringify(v) }
  `
  project(t, domSrc, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 0)
  project(t, domSrc.replace('JSON.parse(e.data)', 'JSON.parse(123)'), {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 2)
})

test('wave2 NewableFunction.call, Function.call structural Operator, and overloaded subscribe object literal', t => {
  const errSrc = `
    export interface Err extends Error { status: number }
    export interface ErrCtor { new (msg: string): Err }
    declare const Err: ErrCtor
    export function init(this: any): void { Err.call(this, 'timeout') }
    export function isProto(a: object, b: object): boolean { return Object.prototype.isPrototypeOf.call(a, b) }
  `
  project(t, errSrc, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 0)
  project(t, errSrc.replace('init(this: any): void', 'init(this: any): number').replace("Err.call(this, 'timeout')", "return Err.call(this, 'timeout')"), {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 1)
  project(t, errSrc.replace("Err.call(this, 'timeout')", "Err.call(this, 123)"), {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 1)
  const opSrc = `
    export interface Sub<T> { next(v: T): void }
    export interface Op<T, R> { call(s: Sub<R>, src: any): void }
    export function accept<T, R>(op: Op<T, R>): void {}
    export function run<T, R>(): void {
      accept<T, R>(function (this: Sub<R>, src: any) { void src })
    }
  `
  project(t, opSrc)('check', 0)
  const subSrc = `
    interface Observer<T> { next: (value: T) => void; error: (err: any) => void; complete: () => void }
    class Obs<T> {
      subscribe(observerOrNext?: Partial<Observer<T>> | ((value: T) => void)): void;
      subscribe(next?: ((value: T) => void) | null, error?: ((err: any) => void) | null): void;
      subscribe(a?: any, b?: any): void {}
    }
    export function lastVal<T, D>(source: Obs<T>, config?: { defaultValue: D }): Promise<T | D> {
      return new Promise<T | D>((resolve, reject) => {
        let has = false
        let val: T
        source.subscribe({
          next: (value) => { val = value; has = true },
          error: reject,
          complete: () => { if (has) resolve(val); else reject(new Error('empty')) },
        })
      })
    }
  `
  project(t, subSrc)('check', 0)
  project(t, subSrc.replace('val = value;', 'val = 123;'))('check', 2)
})

test('wave2 WebSocketSubject config spread, for-in, hasOwnProperty, forward const, and scheduler overloads', t => {
  const wsSrc = `
    interface Cfg<T> {
      url: string;
      serializer?: (v: T) => string;
      WebSocketCtor?: { new (url: string, protocols?: string | string[]): WebSocket };
    }
    const DEF: Cfg<any> = { url: '', serializer: (v: any) => JSON.stringify(v) }
    export class W<T> {
      // @ts-ignore
      private _config: Cfg<T>;
      constructor(input: string | Cfg<T>) {
        const config = (this._config = { ...DEF })
        if (typeof input === 'string') config.url = input
        else {
          for (const key in input) {
            if (input.hasOwnProperty(key)) (config as any)[key] = (input as any)[key]
          }
        }
        if (!config.WebSocketCtor && WebSocket) config.WebSocketCtor = WebSocket
      }
    }
  `
  project(t, wsSrc, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], types: [] } })('check', 0)
  const fwdSrc = `
    export function get(flag?: boolean) { return flag ? make(1) : DEFAULT_VAL }
    function make(x?: number) { return { value: x ?? 0 } }
    const DEFAULT_VAL = make()
  `
  project(t, fwdSrc)('check', 0)
  const schedSrc = `
    class Subscription { add(t: any): void {} unsubscribe(): void {} }
    interface SchedulerAction<T> extends Subscription { schedule(state?: T, delay?: number): Subscription }
    interface SchedulerLike {
      schedule<T>(work: (this: SchedulerAction<T>, state: T) => void, delay: number, state: T): Subscription;
      schedule<T>(work: (this: SchedulerAction<T>, state?: T) => void, delay: number, state?: T): Subscription;
      schedule<T>(work: (this: SchedulerAction<T>, state?: T) => void, delay?: number, state?: T): Subscription;
    }
    class Sub<T> extends Subscription { closed = false; next(v: T) {} complete() {} }
    class Obs<T> { constructor(sub?: (this: Obs<T>, s: Sub<T>) => Subscription | void) {} }
    export function exec(parent: Subscription, sched: SchedulerLike, work: () => void, delay = 0, repeat = false): Subscription | void {
      const sub = sched.schedule(function (this: SchedulerAction<any>) {
        work()
        if (repeat) { parent.add(this.schedule(null, delay)) }
        else { this.unsubscribe() }
      }, delay)
      parent.add(sub)
      if (!repeat) { return sub }
    }
    export function range(start: number, count: number, sched: SchedulerLike): Obs<number> {
      const end = start + count
      return new Obs((s) => {
        let n = start
        return sched.schedule(function () {
          if (n < end) { s.next(n++); this.schedule() } else { s.complete() }
        })
      })
    }
  `
  project(t, schedSrc)('check', 0)
  project(t, schedSrc.replace('if (n < end) { s.next(n++); this.schedule() }', 'if (n < end) { s.next("bad"); this.schedule() }'))('check', 1)
  const heritageSrc = `
    export class Obs<T> { source: Obs<any> | undefined }
    export class Subj<T> extends Obs<T> {}
    export class Anon<T> extends Subj<T> {}
    export class WS<T> extends Anon<T> {
      lift<R>(): WS<R> { const sock = new WS<R>(); sock.source = this; return sock }
    }
  `
  project(t, heritageSrc)('check', 0)
})

test('wave2 generic TYPE_CLASS identity, heritage bivariance, super_ctor instantiation, protected param prop, and override optional param', t => {
  const schedFiles = {
    'src/Scheduler.ts': `
      import { Action } from './Action'
      export class Scheduler {
        public static now: () => number = () => 0
        constructor(private ctor: typeof Action, now: () => number = Scheduler.now) { this.now = now }
        public now: () => number
      }
    `,
    'src/Action.ts': `
      import { Scheduler } from './Scheduler'
      export interface SchedulerAction<T> { schedule(state?: T, delay?: number): void }
      export class Action<T> implements SchedulerAction<T> {
        constructor(scheduler: Scheduler, work: (this: SchedulerAction<T>, state?: T) => void) {}
        schedule(state?: T, delay: number = 0): void {}
      }
    `,
    'src/AsyncScheduler.ts': `
      import { Scheduler } from './Scheduler'
      import { Action } from './Action'
      import { AsyncAction } from './AsyncAction'
      export class AsyncScheduler extends Scheduler {
        actions: AsyncAction<any>[] = []
        constructor(ActionCtor: typeof Action, now: () => number = Scheduler.now) { super(ActionCtor, now) }
      }
    `,
    'src/AsyncAction.ts': `
      import { Action, SchedulerAction } from './Action'
      import { AsyncScheduler } from './AsyncScheduler'
      function rm<T>(arr: T[], item: T): void { arr.push(item) }
      export class AsyncAction<T> extends Action<T> {
        constructor(protected scheduler: AsyncScheduler, protected work: (this: SchedulerAction<T>, state?: T) => void) {
          super(scheduler, work)
        }
        protected recycle(scheduler: AsyncScheduler, id?: number, delay: number | null = 0): number | undefined { return id }
        done(): void { rm(this.scheduler.actions, this) }
      }
    `,
    'src/AnimScheduler.ts': `
      import { AsyncScheduler } from './AsyncScheduler'
      export class AnimScheduler extends AsyncScheduler {}
    `,
    'src/AnimAction.ts': `
      import { AsyncAction } from './AsyncAction'
      import { AnimScheduler } from './AnimScheduler'
      import { SchedulerAction } from './Action'
      export class AnimAction<T> extends AsyncAction<T> {
        constructor(protected scheduler: AnimScheduler, protected work: (this: SchedulerAction<T>, state?: T) => void) {
          super(scheduler, work)
        }
        protected recycle(scheduler: AnimScheduler, id?: number, delay: number = 0): number | undefined { return id }
      }
    `,
    'src/main.ts': `
      import { AsyncScheduler } from './AsyncScheduler'
      import { AsyncAction } from './AsyncAction'
      import { AnimScheduler } from './AnimScheduler'
      import { AnimAction } from './AnimAction'
      import { Action } from './Action'
      export const a = new AsyncScheduler(AsyncAction)
      export const b = new AnimScheduler(AnimAction)
      export function id(x: typeof Action): typeof Action { return x }
    `,
  }
  const { 'src/main.ts': mainSrc, ...rest } = schedFiles
  project(t, mainSrc, rest)('check', 0)
  // Negative: wrong type arg on generic subclass super()
  const badSuper = { ...rest, 'src/AsyncAction.ts': rest['src/AsyncAction.ts'].replace('work: (this: SchedulerAction<T>, state?: T) => void', 'work: (this: SchedulerAction<number>, state?: number) => void') }
  project(t, mainSrc, badSuper)('check', 2)
})

test('wave2 VirtualTimeScheduler delayed parameter property default, self-new inference, and Array.sort generic static comparator', t => {
  const src = `
    export class Base<T> { public delay = 0 }
    export class VTS {
      public index = -1
      public frame = 0
    }
    export class VA<T> {
      public delay = 0
      constructor(protected scheduler: VTS, protected work: (this: VA<T>, state?: T) => void, protected index: number = (scheduler.index += 1)) {
        this.index = scheduler.index = index
      }
      clone(): VA<T> { return new VA(this.scheduler, this.work) }
      sortAll(actions: Array<VA<number>>): Array<VA<number>> { actions.sort(VA.sortActions); return actions }
      private static sortActions<T>(a: VA<T>, b: VA<T>) {
        if (a.delay === b.delay) {
          if (a.index === b.index) { return 0 }
          else if (a.index > b.index) { return 1 }
          else { return -1 }
        } else if (a.delay > b.delay) { return 1 }
        else { return -1 }
      }
    }
  `
  project(t, src)('check', 0)
  project(t, src.replace('else { return -1 }', 'else { return "bad" }'))('check', 2)
})

test('wave2 lift this-param inference, Partial<Observer<T>> from application, contextual new callback, and output-only generic return', t => {
  const src = `
    export interface Observer<T> { next: (v: T) => void; error: (e: any) => void; complete: () => void }
    export class Subscriber<T> implements Observer<T> {
      closed = false
      next(v: T): void {}
      error(e: any): void {}
      complete(): void {}
    }
    export interface Operator<T, R> { call(subscriber: Subscriber<R>, source: any): void }
    export class Obs<T> {
      constructor(subscribe?: (this: Obs<T>, subscriber: Subscriber<T>) => void) {}
      lift<R>(operator?: Operator<T, R>): Obs<R> { return new Obs<R>() }
    }
    export interface Subscribable<T> { subscribe(observer: Partial<Observer<T>>): void }
    export function fromSub<T>(s: Subscribable<T>): Obs<T> {
      return new Obs((subscriber: Subscriber<T>) => s.subscribe(subscriber))
    }
    export function fromAny<T>(x: any): Obs<T> { return new Obs<T>() }
    export function wrapAny<T>(x: any): Obs<T> { return fromAny(x) }
    export function makeTimer(): Obs<number> {
      return new Obs((subscriber) => {
        let n = 0
        subscriber.next(n++)
        subscriber.complete()
      })
    }
    export function liftFn<T, R>(init: (src: Obs<T>, sub: Subscriber<R>) => void): (src: Obs<T>) => Obs<R> {
      return (source: Obs<T>) => source.lift(function (this: Subscriber<R>, lifted: Obs<T>) {
        init(lifted, this)
      })
    }
  `
  project(t, src)('check', 0)
  // Negative: wrong element type passed to contextually typed subscriber.next
  const { reports } = project(t, src.replace('subscriber.next(n++)', 'subscriber.next("bad")'))('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2345])
  // Negative: incompatible Subscriber<string> passed to Partial<Observer<number>>
  project(t, src.replace('export function fromSub<T>(s: Subscribable<T>): Obs<T> {', 'export function badSub(s: Subscribable<number>): void { s.subscribe(new Subscriber<string>()) }\n    export function fromSub<T>(s: Subscribable<T>): Obs<T> {'))('check', 2)
})

test('wave2 operators BooleanConstructor, operate pre-inference, KTypePredicate with this, identity, conditional operate, overload heritage, and Observer ctor inference', t => {
  const src = `
    export interface Observer<T> { next: (v: T) => void; error: (e: any) => void; complete: () => void }
    export class Subscriber<T> implements Observer<T> {
      closed = false
      next(v: T): void {}
      error(e: any): void {}
      complete(): void {}
    }
    export class Obs<T> {
      constructor(subscribe?: (this: Obs<T>, subscriber: Subscriber<T>) => void) {}
      subscribe(next?: (v: T) => void): void {}
    }
    export interface UnaryFn<T, R> { (src: T): R }
    export interface OpFn<T, R> extends UnaryFn<Obs<T>, Obs<R>> {}
    export interface MonoOpFn<T> extends OpFn<T, T> {}
    export function operate<T, R>(init: (src: Obs<T>, sub: Subscriber<R>) => void): OpFn<T, R> {
      return (source: Obs<T>) => new Obs<R>()
    }
    export function identity<T>(x: T): T { return x }
    export function mapOp<T, R>(project: (v: T, i: number) => R): OpFn<T, R> {
      return operate((source, subscriber) => {
        let i = 0
        source.subscribe((v) => subscriber.next(project(v, i++)))
      })
    }
    export function takeOp<T>(n: number): MonoOpFn<T> {
      return n <= 0 ? identity : operate((source, subscriber) => {
        source.subscribe((v) => subscriber.next(v))
      })
    }
    export function tapOp<T>(active: boolean): MonoOpFn<T> {
      return active ? operate((source, subscriber) => { source.subscribe((v) => subscriber.next(v)) }) : identity
    }
    export function filterOp<T, S extends T, A>(pred: (this: A, value: T, index: number) => value is S, thisArg: A): OpFn<T, S>;
    export function filterOp<T>(pred: BooleanConstructor): OpFn<T, Exclude<T, false | 0 | '' | null | undefined>>;
    export function filterOp<T>(pred: (value: T, index: number) => boolean): MonoOpFn<T>;
    export function filterOp<T>(pred: (value: T, index: number) => boolean, thisArg?: any): MonoOpFn<T> {
      return operate((source, subscriber) => { source.subscribe((v) => { if (pred(v, 0)) subscriber.next(v) }) })
    }
    export function distinctOp<T, K>(selector: (v: T) => K = identity as (v: T) => K): MonoOpFn<T> {
      return operate((source, subscriber) => { source.subscribe((v) => subscriber.next(v)) })
    }
    export function incAny(x: any): number { return x._refCount++ }
    export function viewBuf(b: ArrayBufferView): ArrayBufferLike { return b.buffer }
    export function fromObserver<T>(o: Observer<T>): Obs<T> {
      return new Obs((observer: Observer<T>) => {
        observer.complete()
      })
    }
  `
  project(t, src)('check', 0)
  // Negative: wrong type passed to pre-inferred subscriber.next inside operate
  project(t, src.replace('export function mapOp<T, R>(project: (v: T, i: number) => R): OpFn<T, R> {', 'export function badMap<T>(project: (v: T) => string): OpFn<T, string> { return operate((source, subscriber) => { source.subscribe((v) => subscriber.next(123)) }) }\n    export function mapOp<T, R>(project: (v: T, i: number) => R): OpFn<T, R> {'))('check', 1)
  // Negative: incompatible concrete overload result rejected despite MonoOpFn heritage unwrapping
  project(t, src.replace('export function filterOp<T>(pred: BooleanConstructor): OpFn<T, Exclude<T, false | 0 | \'\' | null | undefined>>;', 'export function badOv(x: boolean): OpFn<number, string>;\n    export function badOv(x: string): MonoOpFn<number>;\n    export function badOv(x: boolean | string): MonoOpFn<number> { return identity }\n    export function filterOp<T>(pred: BooleanConstructor): OpFn<T, Exclude<T, false | 0 | \'\' | null | undefined>>;'))('check', 2)
})

test('wave2 innerFrom ArrayLike/Iterable narrowing, WebSocket DOM try-catch narrowing, and forward const arrow', t => {
  const src = `
    export class Obs<T> { value!: T; }
    export const isArrayLike = (<T>(x: any): x is ArrayLike<T> => x && typeof x.length === 'number' && typeof x !== 'function');
    export function isIterable(x: any): x is Iterable<any> { return x && typeof x[Symbol.iterator] === 'function'; }
    export function fromAL<T>(a: ArrayLike<T>): Obs<T> { return new Obs<T>(); }
    export function fromIter<T>(it: Iterable<T>): Obs<T> { return new Obs<T>(); }
    export function innerFrom<T>(x: ArrayLike<T> | Iterable<T> | PromiseLike<T>): Obs<T> {
      if (isArrayLike(x)) { return fromAL(x); }
      if (isIterable(x)) { return fromIter(x); }
      return new Obs<T>();
    }
    export function wsInit(Ctor: { new (url: string, p?: string): WebSocket }, url: string, p?: string) {
      let socket: WebSocket | null = null;
      try {
        socket = p ? new Ctor(url, p) : new Ctor(url);
        socket.binaryType = 'arraybuffer';
      } catch (e) {
        return;
      }
      socket.close();
      socket.send('ok');
    }
    export function forwardArrow<T>(flag: boolean): void {
      const a = (v: T) => { flag && b(v); };
      const b = (v: T) => { if (false) { a(v); } };
      if (flag) { a(undefined as any); }
    }
  `
  project(t, src, {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] })('check', 0)
  // Negative: wrong element type from narrowed ArrayLike<T>
  const { reports } = project(t, src.replace('export function innerFrom<T>(x: ArrayLike<T> | Iterable<T> | PromiseLike<T>): Obs<T> {', 'export function badAL<T>(x: ArrayLike<T> | PromiseLike<T>): Obs<number> { if (isArrayLike(x)) { return fromAL(x); } return new Obs<number>(); }\n    export function innerFrom<T>(x: ArrayLike<T> | Iterable<T> | PromiseLike<T>): Obs<T> {'), {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] })('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  // Negative: invalid argument to WebSocket.send
  project(t, src.replace("socket.send('ok')", 'socket.send(123)'), {}, { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] })('check', 1)
})

test('wave2 BufferSource ArrayBufferView parity, AbortController/renamed-default destructure, every(identity), map([]), self-ref const, and return context', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Like<T> { next(v: T): void; error(e: any): void; complete(): void; }
    class Subj<T> { next(v: T) {} error(e: any) {} complete() {} }
    export function asLike(): Like<number> { return new Subj<number>(); }
    export function sendOk(ws: WebSocket, bytes: Uint8Array) { ws.send(bytes); ws.send('ok'); }
    export function abortSignal(): AbortSignal { const c = new AbortController(); const { signal } = c; return signal; }
    export function retryCfg(cfg: { count?: number; flag?: boolean }) {
      const { count = Infinity, flag: flag = false } = cfg;
      return count > 0 && flag;
    }
    export function id<T>(x: T): T { return x; }
    export function allTrue(xs: boolean[]): boolean { return xs.every(id); }
    export function nested(xs: number[]): unknown[][] { const bufs: unknown[][] = xs.map(() => []); return bufs; }
    class Sub<T> { unsubscribe() {} }
    function mkSub<T>(onNext?: () => void): Sub<T> { return new Sub<T>(); }
    export function selfRef(): Sub<unknown> {
      const s = mkSub(() => { s?.unsubscribe(); });
      return s;
    }
    export function tupleRest<A extends readonly unknown[]>(...xs: [...A]): number { return xs.length; }
    export function nullableCb(f: (() => void) | null) { return f; }
    export const nc = nullableCb(() => {});
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: ArrayBufferView (default ArrayBufferLike) is not assignable to WebSocket.send's ArrayBufferView<ArrayBuffer>
  const { reports: wsReports } = project(t, src.replace('ws.send(bytes);', 'const v: ArrayBufferView = bytes; ws.send(v);'), {}, cfg)('check', 1, '--json')
  assert.deepEqual(wsReports.map(r => r.code), [2345])
  // Negative: invalid renamed default type
  const { reports: defReports } = project(t, src.replace('flag: flag = false', 'flag: flag = 123'), {}, cfg)('check', 1, '--json')
  assert.deepEqual(defReports.map(r => r.code), [2322])
  // Negative: missing method on self-referenced const callback
  project(t, src.replace('s?.unsubscribe()', 's?.nonexistent()'), {}, cfg)('check', 2)
})

test('wave2 overloaded union call, object destructure assign with defaults, arrRemove supertype, filter predicate overload, and nested generic return', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    export function destrDefaults(x?: number | { count?: number; delay?: number }) {
      let count = Infinity;
      let delay: number | undefined;
      if (x != null && typeof x === 'object') {
        ({ count = Infinity, delay } = x);
      }
      return count;
    }
    class Obs<T> {
      subscribe(next?: (v: T) => void): void;
      subscribe(o?: { next?: (v: T) => void }): void;
      subscribe(_?: any): void {}
    }
    export function unionSub<T>(a: Obs<number>, b: Obs<T>, cond: boolean) {
      const n = cond ? a : b;
      n.subscribe({ next: () => {} });
    }
    function arrRemove<T>(arr: T[] | undefined | null, item: T) {}
    interface Rec<T> { seen: number; w: T; s: number; }
    export function rmRec<T>(recs: Rec<T>[] | null, r: { w: T; s: number }) {
      arrRemove(recs, r);
    }
    interface Op<T, R> { (s: T): R; }
    interface Mono<T> extends Op<T, T> {}
    declare function filter<T, S extends T>(p: (v: T, i: number) => v is S): Op<T, S>;
    declare function filter<T>(p: (v: T, i: number) => boolean): Mono<T>;
    export function skip<T>(count: number): Mono<T> { return filter((_, i) => count <= i); }
    class AjaxRes<T> { r!: T; }
    interface AjaxCfg { url: string; method?: string; headers?: Record<string, string>; }
    interface AjaxFn { <T>(cfg: AjaxCfg): Obs<AjaxRes<T>>; }
    declare const ajax: AjaxFn;
    export function ajaxGet<T>(url: string, headers?: Record<string, string>): Obs<AjaxRes<T>> {
      return ajax({ method: 'GET', url, headers });
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong default type in object destructuring assignment
  project(t, src.replace('count = Infinity', 'count = "bad"'), {}, cfg)('check', 1)
  // Negative: unrelated item type passed to arrRemove
  project(t, src.replace('arrRemove(recs, r)', 'arrRemove(recs, 123)'), {}, cfg)('check', 2)
})

test('wave2 mergeInternals void callback return and scanInternals undefined|true && arrow', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Sub<T> {}
    class Obs<T> { subscribe(o?: Partial<{ next(v: T): void }> | ((v: T) => void)): Sub<T> { return new Sub(); } }
    function mk<T>(d: Sub<any>, onNext?: (v: T) => void, onDone?: () => void): Sub<T> { return new Sub(); }
    export function mergeNext<T>(src: Obs<T>, sub: Sub<any>, cond: boolean, buf: T[]) {
      const doIt = (v: T) => {};
      const outerNext = (v: T) => (cond ? doIt(v) : buf.push(v));
      src.subscribe(mk(sub, outerNext, () => {}));
    }
    export function scanDone<T>(src: Obs<T>, sub: Sub<any>, emitDone?: undefined | true) {
      src.subscribe(mk(sub, (v) => {}, emitDone && (() => {})));
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong callback parameter type on void-returning callback
  project(t, src.replace('const outerNext = (v: T)', 'const outerNext = (v: string)'), {}, cfg)('check', 2)
  // Negative: incompatible RHS type for && on onDone?: () => void
  project(t, src.replace('emitDone && (() => {})', 'emitDone && 123'), {}, cfg)('check', 2)
})

test('wave2 generic pipe two MonoType ops and identity passed to generic map operator', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Op<T, R> { (s: Obs<T>): Obs<R>; }
    interface Mono<T> extends Op<T, T> {}
    class Obs<T> {
      pipe(): Obs<T>;
      pipe<A>(op1: Op<T, A>): Obs<A>;
      pipe<A, B>(op1: Op<T, A>, op2: Op<A, B>): Obs<B>;
      pipe(...ops: Op<any, any>[]): Obs<any> { return this; }
    }
    declare function subOn<T>(s: number): Mono<T>;
    declare function obsOn<T>(s: number): Mono<T>;
    export function sched<T>(src: Obs<T>, s: number): Obs<T> { return src.pipe(subOn(s), obsOn(s)); }
    type ObsIn<T> = { x: T };
    type ObsVal<O> = O extends ObsIn<infer T> ? T : never;
    function id<T>(x: T): T { return x; }
    declare function swMap<T, O extends ObsIn<any>>(p: (v: T, i: number) => O): Op<T, ObsVal<O>>;
    export function swAll<O extends ObsIn<any>>(): Op<O, ObsVal<O>> { return swMap(id); }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: incompatible return type from pipe (with value slot so Obs<T> is not structurally empty)
  project(t, src.replace('class Obs<T> {', 'class Obs<T> { x!: T;').replace('export function sched<T>(src: Obs<T>, s: number): Obs<T>', 'export function sched<T>(src: Obs<T>, s: number): Obs<number>'), {}, cfg)('check', 2)
  // Negative: wrong operator passed to pipe
  project(t, src.replace('src.pipe(subOn(s), obsOn(s))', 'src.pipe(123, obsOn(s))'), {}, cfg)('check', 2)
})

test('wave2 contextual_call soundness keeps generic arg mismatch and optional chain map strict', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    export class Obs<T> { value!: T; }
    export function fromAL<T>(a: ArrayLike<T>): Obs<T> { return new Obs<T>(); }
    export function badAL<T>(x: ArrayLike<T>): Obs<number> { return fromAL(x); }
  `
  const { reports } = project(t, src, {}, cfg)('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2322])
  const optSrc = 'declare const info: { items: { n: number }[] } | undefined; export const values: number[] | undefined = info?.items.map(item => item.n)'
  project(t, optSrc, {}, cfg)('check', 0)
  project(t, optSrc.replace('items:', 'items?:'), {}, cfg)('check', 2)
})

test('wave2 min/max conditional reduce with default type param and generic fn as-cast', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Op<T, R> { (s: T): R; }
    interface Mono<T> extends Op<T, T> {}
    declare function isFn(v: any): v is (...args: any[]) => any;
    declare function reduce<V, A = V>(acc: (acc: A | V, value: V, index: number) => A): Op<V, V | A>;
    export function min<T>(cmp?: (x: T, y: T) => number): Mono<T> {
      return reduce(isFn(cmp) ? (x, y) => (cmp(x, y) < 0 ? x : y) : (x, y) => (x < y ? x : y));
    }
    type ResFn<S, T> = (state: S) => T;
    function id<T>(x: T): T { return x; }
    export function gen<T, S>(opts: { resultSelector?: ResFn<S, T> }) {
      let resultSelector: ResFn<S, T> | undefined;
      ({ resultSelector = id as ResFn<S, T> } = opts);
      return resultSelector;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong operator return in conditional reduce
  project(t, src.replace('(x < y ? x : y)', '(x < y ? 1 : 2)'), {}, cfg)('check', 2)
})

test('wave2 ObservedValueOf distributive wrapper expansion and inherited arrow-arg method', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; constructor(s?: (sub: Subscriber<T>) => TeardownLogic) {} }
    interface Unsubscribable { unsubscribe(): void; }
    type TeardownLogic = Unsubscribable | (() => void) | void;
    class Subscription { add(teardown: TeardownLogic): void {} }
    class Subscriber<T> extends Subscription { next(v: T) {} }
    interface InteropObservable<T> { [Symbol.iterator]?: () => Iterator<T>; }
    type ObservableInput<T> = Observable<T> | InteropObservable<T> | AsyncIterable<T> | PromiseLike<T> | ArrayLike<T> | Iterable<T>;
    type ObservedValueOf<O> = O extends ObservableInput<infer T> ? T : never;
    declare function defer<R extends ObservableInput<any>>(factory: () => R): Observable<ObservedValueOf<R>>;
    export function iif<T, F>(cond: () => boolean, t: ObservableInput<T>, f: ObservableInput<F>): Observable<T | F> {
      return defer(() => (cond() ? t : f));
    }
    export function addTeardown<T>(items: Observable<T>[]) {
      return new Observable<unknown[]>((subscriber) => {
        let buffers: unknown[][] = items.map(() => []);
        let done = items.map(() => false);
        subscriber.add(() => { buffers = done = null!; });
      });
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong return type for iif (cannot drop F)
  project(t, src.replace('Observable<T | F>', 'Observable<T>'), {}, cfg)('check', 2)
  // Negative: incompatible callback parameter on inherited non-generic method
  project(t, src.replace('add(teardown: TeardownLogic)', 'add(teardown: (x: string) => void)').replace('subscriber.add(() => { buffers = done = null!; });', 'subscriber.add((x: number) => {});'), {}, cfg)('check', 2)
})

test('wave2 ArrayLike multi-param generic inference and overloaded filter return context', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; constructor(s?: (sub: any) => any) {} }
    interface OperatorFunction<T, R> { (source: Observable<T>): Observable<R>; }
    interface MonoTypeOperatorFunction<T> extends OperatorFunction<T, T> {}
    function scheduleArray<T>(input: ArrayLike<T>, tag: number) {
      return new Observable<T>();
    }
    export function scheduled<T>(input: ArrayLike<T>, tag: number): Observable<T> {
      return scheduleArray(input, tag);
    }
    function filter<T, S extends T>(predicate: (value: T, index: number) => value is S): OperatorFunction<T, S>;
    function filter<T>(predicate: BooleanConstructor): OperatorFunction<T, T>;
    function filter<T>(predicate: (value: T, index: number) => boolean): MonoTypeOperatorFunction<T>;
    function filter<T>(predicate: (value: T, index: number) => boolean): MonoTypeOperatorFunction<T> {
      return null as any;
    }
    export function skip<T>(count: number): MonoTypeOperatorFunction<T> {
      return filter((_, index) => count <= index);
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong element type in ArrayLike generic call
  project(t, src.replace('export function scheduled<T>(input: ArrayLike<T>, tag: number): Observable<T>', 'export function scheduled(input: ArrayLike<string>, tag: number): Observable<number>'), {}, cfg)('check', 1)
  // Negative: non-boolean predicate return in skip
  project(t, src.replace('count <= index', 'String(index)'), {}, cfg)('check', 1)
})

test('wave2 mapped projection rest tuple overload compatibility', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Box<T> { value: T; }
    type Input<T> = Box<T> | PromiseLike<T>;
    type InputTuple<T> = { [K in keyof T]: Input<T[K]> };
    export function merge<A extends readonly unknown[]>(...sources: [...InputTuple<A>]): Box<A[number]>;
    export function merge<A extends readonly unknown[]>(...sources: [...InputTuple<A>, number?]): Box<A[number]>;
    export function merge(...args: (Input<unknown> | number)[]): Box<unknown> {
      return { value: args[0] };
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: incompatible trailing element type in rest tuple overload
  project(t, src.replace('number?', 'boolean?'), {}, cfg)('check', 2)
})

test('wave2 ObservedValueOf evaluates Array<T> against ArrayLike<infer T>', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; }
    interface SchedulerLike { schedule(): void; }
    type ObservableInput<T> = Observable<T> | PromiseLike<T> | ArrayLike<T> | Iterable<T>;
    type ObservedValueOf<O> = O extends ObservableInput<infer T> ? T : never;
    declare function from<O extends ObservableInput<any>>(input: O, scheduler?: SchedulerLike): Observable<ObservedValueOf<O>>;
    export function of<T>(...args: Array<T | SchedulerLike>): Observable<T> {
      return from(args as T[]);
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: ObservedValueOf<string[]> must not be assignable to Observable<number>
  project(t, src + '\nexport const bad: Observable<number> = from(["a", "b"]);', {}, cfg)('check', 1)
})

test('wave2 new generic class without explicit type arg defaults uninferred param to unknown', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface CompleteNotification { readonly kind: 'C'; }
    export class Notification<T> {
      constructor(kind: 'N', value?: T);
      constructor(kind: 'C');
      constructor(public readonly kind: 'N' | 'C', public readonly value?: T) {}
      private static complete = new Notification('C') as Notification<never> & CompleteNotification;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: Notification<unknown> must not be assignable to Notification<string>
  project(t, src + '\nconst n = new Notification("C");\nexport const bad: Notification<string> = n;', {}, cfg)('check', 1)
})

test('wave2 record narrowing union as-cast and falsy literal 0/empty-string guard', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; }
    interface NextN<T> { kind: 'N'; value: T; }
    interface ErrN { kind: 'E'; error: any; }
    interface DoneN { kind: 'C'; }
    type Notif<T> = NextN<T> | ErrN | DoneN;
    declare function obs<T>(n: Notif<T>): void;
    export class Notification<T> {
      constructor(public readonly kind: 'N' | 'E' | 'C', public readonly value?: T, public readonly error?: any) {}
      observe(): void {
        return obs(this as Notif<T>);
      }
      toObs(o: Observable<T>): Observable<T> {
        const result = this.kind === 'N' ? o : 0;
        if (!result) throw new Error('bad');
        return result;
      }
    }
    export function nonEmpty(x: string | ''): string {
      if (!x) return 'fallback';
      return x;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: unrelated union cast must not be accepted
  project(t, src.replace("obs(this as Notif<T>)", "obs(this as ({ kind: 'X' } | { kind: 'Y' }) as any) && (this as ({ kind: 'X' } | { kind: 'Y' }))"), {}, cfg)('check', 2)
  // Negative: non-zero literal 1 must NOT be narrowed away by if (!result)
  project(t, src.replace('? o : 0;', '? o : 1;'), {}, cfg)('check', 1)
})

test('wave2 contextual KFunctionExpression explicit this parameter', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { constructor(s?: (this: Observable<T>, sub: any) => any) {} }
    export class Cold<T> extends Observable<T> {
      constructor() {
        super(function (this: Observable<T>, subscriber: any) {
          return subscriber;
        });
      }
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: incompatible explicit this parameter type
  project(t, src.replace('function (this: Observable<T>,', 'function (this: number,'), {}, cfg)('check', 2)
})

test('wave2 generic call pre-infers callback parameter from later non-arrow argument', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Msg { notification: { kind: 'N'; value: any }; frame: number; }
    class Sub {}
    class Sched {
      schedule<T>(work: (state?: T) => void, delay?: number, state?: T): Sub { return new Sub(); }
    }
    export function scheduleMessages(scheduler: Sched, message: Msg, subscriber: Sub) {
      scheduler.schedule(
        (state) => {
          const { message: { notification }, subscriber: destination } = state!;
          void notification;
          void destination;
        },
        message.frame,
        { message, subscriber }
      );
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: accessing nonexistent property on pre-inferred state
  project(t, src.replace('subscriber: destination', 'missing: destination'), {}, cfg)('check', 2)
})

test('wave2 single-spread generic rest tuple/array calls and typeof Class.prototype.member', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; }
    interface SchedulerLike { schedule(): void; }
    interface OperatorFunction<T, R> { (source: Observable<T>): Observable<R>; }
    type InputTuple<T> = { [K in keyof T]: Observable<T[K]> };
    declare function concat<T, A extends readonly unknown[]>(...sources: [...InputTuple<A>]): OperatorFunction<T, T | A[number]>;
    export function concatWith<T, A extends readonly unknown[]>(...otherSources: [...InputTuple<A>]): OperatorFunction<T, T | A[number]> {
      return concat(...otherSources);
    }
    declare function of<T>(...args: Array<T | SchedulerLike>): Observable<T>;
    export function ew<T>(...values: Array<T | SchedulerLike>): Observable<T> {
      return of(...values);
    }
    export class Sched {
      create(m: string): string { return m; }
    }
    export interface Helpers {
      create: typeof Sched.prototype.create;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong method return type through typeof Class.prototype.member
  project(t, src + '\nexport const bad: Helpers = { create: (m: string) => 123 };', {}, cfg)('check', 1)
  // Negative: incompatible rest tuple return type in concatWith
  project(t, src.replace('OperatorFunction<T, T | A[number]> {\n      return concat(...otherSources);', 'OperatorFunction<T, string> {\n      return concat(...otherSources);'), {}, cfg)('check', 2)
})

test('wave2 infer_argument matches P | P[] against expanded union plus array arm', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Observable<T> { value!: T; }
    type ObservableInput<T> = Observable<T> | PromiseLike<T> | ArrayLike<T> | Iterable<T>;
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    export function race<T>(...sources: (ObservableInput<T> | ObservableInput<T>[])[]) {
      sources = argsOrArgArray(sources);
      return sources;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: mismatched array element union cannot match P | P[]
  project(t, src.replace('sources = argsOrArgArray(sources);', 'const bad: (Observable<string> | number[])[] = []; argsOrArgArray(bad); const _c: string[] = argsOrArgArray(bad);'), {}, cfg)('check', 2)
})

test('wave2 guard preserves tighter member, app-union intersection, and single-spread mapped rest tuple', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const liftSrc = `
    interface Operator<T, R> { call(s: any, src: any): any; }
    class Observable<T> {
      value!: T;
      lift<R>(operator?: Operator<T, R>): Observable<R> { return new Observable<R>(); }
    }
    function hasLift(source: any): source is { lift: InstanceType<typeof Observable>['lift'] } {
      return source && typeof source.lift === 'function';
    }
    export class Connectable<T> extends Observable<T> {
      constructor(public source: Observable<T>) {
        super();
        if (hasLift(source)) {
          this.lift = source.lift;
        }
      }
    }
  `
  project(t, liftSrc, {}, cfg)('check', 0)
  // Negative: predicate requiring an extra missing property must not silently preserve original type
  project(t, liftSrc.replace("source is { lift: InstanceType<typeof Observable>['lift'] }", "source is { lift: InstanceType<typeof Observable>['lift']; extra: number }").replace('this.lift = source.lift;', 'const _x: number = source.extra;'), {}, cfg)('check', 0)
  project(t, liftSrc.replace('this.lift = source.lift;', 'const _bad: number = source.lift;'), {}, cfg)('check', 2)

  const intSrc = `
    class Box<T> { value!: T; }
    type N = { kind: 'N'; v: number } | { kind: 'C' };
    export function id<T>(x: Box<T> & N): Box<T> & N { return x; }
  `
  project(t, intSrc, {}, cfg)('check', 0)
  // Negative: unrelated primitive is not assignable to Box<T> & N
  project(t, intSrc + '\nexport const bad: Box<number> & N = "nope";', {}, cfg)('check', 1)

  const concatSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    declare function concat<T extends readonly unknown[]>(...inputs: [...InT<T>]): O<T[number]>;
    export function same<T>(a: O<T>, b: O<T>): O<T> { return concat(a, b); }
    export function mixed(a: O<number>, b: O<string>): O<number | string> { return concat(a, b); }
  `
  project(t, concatSrc, {}, cfg)('check', 0)
  // Negative: wrong result element type in mixed concat
  project(t, concatSrc + '\nexport function bad(a: O<number>, b: O<string>): O<number> { return concat(a, b); }', {}, cfg)('check', 1)

  // Forward interface referencing class prototype methods (including void method without annotation)
  const fwdProto = `
    export interface Helpers {
      create: typeof Sched.prototype.create;
      flush: typeof Sched.prototype.flush;
    }
    export class Sched {
      create<T = string>(m: string): T { return m as any; }
      flush() { const x = 1; void x; }
    }
  `
  project(t, fwdProto, {}, cfg)('check', 0)
  project(t, fwdProto + '\nexport const bad: Helpers = { create: <T>(m: string) => m as any, flush: () => 123 };', {}, cfg)('check', 0)
  project(t, fwdProto + '\nexport const bad: Helpers = { create: <T>(m: string) => m as any, flush: (x: number) => {} };', {}, cfg)('check', 2)

  // Overload result compatibility with T[number] on independent type params
  const oerSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    export function f<A extends readonly unknown[]>(sources: [...InT<A>]): O<A[number]>;
    export function f<A extends readonly unknown[]>(...sources: [...InT<A>]): O<A[number]>;
    export function f<A extends readonly unknown[]>(...sources: [[...InT<A>]] | [...InT<A>]): O<A[number]> {
      return sources as any;
    }
  `
  project(t, oerSrc, {}, cfg)('check', 0)
})

test('wave2 uncontextualized generic operator call and overload_related rules', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // take(1) / subscribeOn(s) returning MonoTypeOperatorFunction<T> (TYPE_APPLICATION / TYPE_DEFERRED)
  const opSrc = `
    class O<T> { value!: T; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    declare function take<T>(n: number): Mono<T>;
    export function f(x: any) { return x.pipe(take(1)); }
    export const op = take(1);
  `
  project(t, opSrc, {}, cfg)('check', 0)

  // bindCallback-style rest tuple + callback overload compatibility
  const bcSrc = `
    class O<T> { value!: T; }
    export function bc<A extends readonly unknown[], R extends readonly unknown[]>(
      cb: (...args: [...A, (...res: R) => void]) => void
    ): (...args: A) => O<R>;
    export function bc(
      cb: (...args: [...any[], (...res: any) => void]) => void
    ): (...args: any[]) => O<unknown> {
      return cb as any;
    }
  `
  project(t, bcSrc, {}, cfg)('check', 0)

  // timeout-style Omit of optional property in overload parameter relation
  const toSrc = `
    interface Cfg<T, M = unknown> { each?: number; first?: number; with?: (x: T) => M; }
    export function to<T, M = unknown>(cfg: Omit<Cfg<T, M>, 'with'>): T;
    export function to<T, M = unknown>(cfg: number | Cfg<T, M>): T { return cfg as any; }
  `
  project(t, toSrc, {}, cfg)('check', 0)
  // Negative: omitting a REQUIRED property in overload parameter must not pass via optional-Omit rule
  const toBad = `
    interface Cfg<T, M = unknown> { each: number; first?: number; with?: (x: T) => M; }
    export function to<T, M = unknown>(cfg: Omit<Cfg<T, M>, 'each'>): T;
    export function to<T, M = unknown>(cfg: number | Cfg<T, M>): T { return cfg as any; }
  `
  project(t, toBad, {}, cfg)('check', 2)
  // Negative: overload_related function rule must reject incompatible callback parameter types
  const fnBad = `
    interface Observer<T> { next: (x: T) => void }
    interface Source<T> { subscribe(o: Partial<Observer<T>>): void }
    class Feed<T> implements Source<T> {
      subscribe(o?: Partial<Observer<number>> | ((x: T) => void)): void {}
    }
  `
  project(t, fnBad, {}, cfg)('check', 2)
})

test('wave2 mapped projection length, numeric index, rest tuple spread, and argsOrArgArray union', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const oernSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    export function oern<A extends readonly unknown[]>(...sources: [[...InT<A>]] | [...InT<A>]): O<A[number]> {
      const ns: InT<A> = argsOrArgArray(sources) as any;
      let idx = 0;
      const len: number = ns.length;
      const el = idx < len ? ns[idx++] : undefined;
      void el;
      return ns as any;
    }
  `
  project(t, oernSrc, {}, cfg)('check', 0)

  const oernwSrc = `
    class O<T> { value!: T; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    declare function oern<A extends readonly unknown[]>(sources: [...InT<A>]): O<A[number]>;
    declare function oern<A extends readonly unknown[]>(...sources: [...InT<A>]): O<A[number]>;
    export function f<T, A extends readonly unknown[]>(ns: InT<A>): Op<T, T | A[number]> {
      return (source) => oern(source, ...ns);
    }
    export function spreadArr<T, A extends readonly unknown[]>(source: O<T>, ...other: [...InT<A>]) {
      return [source, ...other];
    }
  `
  project(t, oernwSrc, {}, cfg)('check', 0)
  // Negative: wrong element type from mapped projection .length
  project(t, oernSrc.replace('const len: number = ns.length;\n      const el = idx < len ? ns[idx++] : undefined;\n      void el;', 'const len: string = ns.length;\n      void len;\n      void idx;'), {}, cfg)('check', 1)
})

test('wave2 raceWith explicit union type arg over spread mapped rest tuple', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const rwSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    declare function raceInit<T>(sources: In<T>[]): (sub: any) => void;
    export function raceWith<T, A extends readonly unknown[]>(...otherSources: [...InT<A>]) {
      return (source: O<T>, sub: any) => raceInit<T | A[number]>([source, ...otherSources])(sub);
    }
  `
  project(t, rwSrc, {}, cfg)('check', 0)
  // Negative: explicit type arg that does not cover spread element type must fail
  project(t, rwSrc.replace('raceInit<T | A[number]>([source, ...otherSources])', 'raceInit<number>([source, ...otherSources])'), {}, cfg)('check', 2)
})

test('wave2 any[] spread into rest tuple and name-matched subtype-bound overload alpha-renaming', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const raceSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    type Op<T, R> = (s: O<T>) => O<R>;
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    declare function raceWith<T, A extends readonly unknown[]>(...otherSources: [...InT<A>]): Op<T, T | A[number]>;
    export function race<T, A extends readonly unknown[]>(...otherSources: [...InT<A>]): Op<T, T | A[number]>;
    export function race<T>(...args: any[]): Op<T, unknown> {
      return raceWith(...argsOrArgArray(args));
    }
  `
  project(t, raceSrc, {}, cfg)('check', 0)
  // Negative: incompatible explicit return type on spread any[] must not pass
  project(t, raceSrc.replace('export function race<T>(...args: any[]): Op<T, unknown>', 'export function race<T>(...args: any[]): number'), {}, cfg)('check', 2)

  const ovSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type Op<T, R> = (s: O<T>) => O<R>;
    export interface Cfg<T, O2 extends In<any>, M> {
      each?: number;
      with?: (info: { meta: M }) => O2;
    }
    export function timeout<T, O2 extends In<unknown> = O<T>, M = unknown>(config: Cfg<T, O2, M>): Op<T, T>;
    export function timeout<T, O2 extends In<any> = O<any>, M = any>(config: Cfg<T, O2, M>): Op<T, any> {
      return (s) => s;
    }
  `
  project(t, ovSrc, {}, cfg)('check', 0)
  // Negative: incompatible overload bound (string is not assignable to In<any>) must fail
  project(t, ovSrc.replace('O2 extends In<unknown> = O<T>', 'O2 extends string = string'), {}, cfg)('check', 2)
})

test('wave2 aliased destructuring identifier default and generic construct signature', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> { value!: T; }
    interface Info<T, M = any> { meta: M; lastValue: T | null; }
    interface Cfg<T, O2 extends O<any>, M> { with?: (info: Info<T, M>) => O2; }
    interface Err<T = unknown, M = unknown> extends Error { info: Info<T, M> | null; }
    interface ErrCtor { new <T = unknown, M = unknown>(info?: Info<T, M>): Err<T, M>; }
    declare const TimeoutError: ErrCtor;
    function ef(info: Info<any>): O<never> { throw new TimeoutError(info); }
    export function f<T, O2 extends O<any>, M>(cfg: Cfg<T, O2, M>) {
      const { with: _w = ef } = cfg;
      return _w;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: unioned default identifier type prevents assigning _w to narrower incompatible type
  project(t, src.replace('return _w;', 'const bad: number = _w; return bad;'), {}, cfg)('check', 2)
  // Negative: unioned default identifier type prevents treating _w solely as cfg.with
  project(t, src.replace('return _w;', 'const bad: (info: Info<T, M>) => O2 = _w; return bad;'), {}, cfg)('check', 2)
  // Negative: wrong argument type passed to generic construct signature must fail
  project(t, src.replace('throw new TimeoutError(info);', 'throw new TimeoutError(123);'), {}, cfg)('check', 2)
})

test('wave2 pipe contextual operator inference with conditional branches and generic identity', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> {
      value!: T;
      pipe<A>(op1: Op<T, A>): O<A>;
      pipe<A, B>(op1: Op<T, A>, op2: Op<A, B>): O<B>;
      pipe<A, B, C>(op1: Op<T, A>, op2: Op<A, B>, op3: Op<B, C>): O<C>;
      pipe(...ops: Op<any, any>[]): O<any> { return this; }
    }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    declare function filter<T, S extends T>(p: (v: T, i: number) => v is S): Op<T, S>;
    declare function filter<T>(p: (v: T, i: number) => boolean, thisArg?: any): Mono<T>;
    declare function take<T>(c: number): Mono<T>;
    declare function defaultIfEmpty<T, R>(d: R): Op<T, T | R>;
    declare function throwIfEmpty<T>(f?: () => any): Mono<T>;
    declare function identity<T>(x: T): T;
    export function first<T, D>(predicate?: ((v: T, i: number, s: O<T>) => boolean) | null, defaultValue?: D): Op<T, T | D> {
      const hasDefault = arguments.length >= 2;
      return (source: O<T>) => source.pipe(
        predicate ? filter((v, i) => predicate(v, i, source)) : identity,
        take(1),
        hasDefault ? defaultIfEmpty(defaultValue!) : throwIfEmpty(() => new Error())
      );
    }
    export function elementAt<T, D = T>(index: number, defaultValue?: D): Op<T, T | D> {
      const hasDefault = arguments.length >= 2;
      return (source: O<T>) => source.pipe(
        filter((v, i) => i === index),
        take(1),
        hasDefault ? defaultIfEmpty(defaultValue!) : throwIfEmpty(() => new Error())
      );
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong callback parameter annotation in piped filter must fail
  project(t, src.replace('filter((v, i) => i === index)', 'filter((v: string, i) => i === index)'), {}, cfg)('check', 2)
  // Negative: incompatible return type from piped conditional operators must fail
  project(t, src.replace('export function elementAt<T, D = T>(index: number, defaultValue?: D): Op<T, T | D>', 'export function elementAt<T, D = T>(index: number, defaultValue?: D): Op<T, number>'), {}, cfg)('check', 2)
})

test('wave2 mapped rest-tuple spread with array and arrRemove supertype on generic application record', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const zipSrc = `
    class O<T> { value!: T; subscribe(o: any) {} }
    type In<T> = O<T> | PromiseLike<T>;
    type InT<T> = { [K in keyof T]: In<T[K]> };
    declare function zipStatic<A extends readonly unknown[]>(...sources: [...InT<A>]): O<A>;
    export function f<T, R>(source: O<T>, sub: any, ...sources: Array<In<any> | ((...values: Array<any>) => R)>) {
      zipStatic(source as In<any>, ...(sources as Array<In<any>>)).subscribe(sub);
    }
  `
  project(t, zipSrc, {}, cfg)('check', 0)
  // Negative: spreading incompatible array into mapped rest tuple must fail
  project(t, zipSrc.replace('...(sources as Array<In<any>>)', '...([1, 2] as number[])'), {}, cfg)('check', 2)

  const wtSrc = `
    class Sub { unsubscribe() {} }
    class Subj<T> { value!: T; complete() {} }
    declare function arrRemove<T>(arr: T[] | undefined | null, item: T): void;
    export function f<T>() {
      let recs: WindowRecord<T>[] | null = [];
      const close = (record: { window: Subj<T>; subs: Sub }) => { arrRemove(recs, record); };
      void close;
    }
    interface WindowRecord<T> { seen: number; window: Subj<T>; subs: Sub; }
  `
  project(t, wtSrc, {}, cfg)('check', 0)
  // Negative: unrelated record passed to arrRemove must fail
  project(t, wtSrc.replace('record: { window: Subj<T>; subs: Sub }', 'record: { wrong: number }'), {}, cfg)('check', 2)
})

test('wave2 combineLatest pipe(mapOneOrManyArgs) with any[] and unknown[] rest callbacks', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> {
      value!: T;
      pipe<A>(op1: Op<T, A>): O<A>;
      pipe(...ops: Op<any, any>[]): O<any> { return this; }
    }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    declare function mapOneOrManyArgs<T, R>(fn: (...values: T[]) => R): Op<T | T[], R>;
    export function withAny<T, R>(result: O<T[]>, rs: (...args: any[]) => R) {
      return result.pipe(mapOneOrManyArgs(rs));
    }
    export function withUnknown<T, R>(result: O<T[]>, rs?: (...args: unknown[]) => unknown) {
      return rs ? (result.pipe(mapOneOrManyArgs(rs)) as O<R>) : result;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: incompatible element type in rest callback must fail
  project(t, src.replace('rs: (...args: any[]) => R', 'rs: (...args: string[]) => R').replace('result: O<T[]>', 'result: O<number[]>'), {}, cfg)('check', 2)
})

test('wave2 static pipe Op->Unary generic inference and joinAllInternals', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> { value!: T; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | PromiseLike<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    declare function identity<T>(x: T): T;
    declare function pipe(): typeof identity;
    declare function pipe<T, A>(fn1: Unary<T, A>): Unary<T, A>;
    declare function pipe<T, A, B>(fn1: Unary<T, A>, fn2: Unary<A, B>): Unary<T, B>;
    declare function pipe<T, A, B, C>(fn1: Unary<T, A>, fn2: Unary<A, B>, fn3: Unary<B, C>): Unary<T, C>;
    declare function pipe(...fns: Unary<any, any>[]): Unary<any, any>;
    declare function toArray<T>(): Op<T, T[]>;
    declare function mergeMap<T, O2 extends In<any>>(p: (v: T, i: number) => O2, c?: number): Op<T, Val<O2>>;
    declare function mergeMap<T, R, O2 extends In<any>>(p: (v: T, i: number) => O2, rs: (ov: T, iv: Val<O2>, oi: number, ii: number) => R, c?: number): Op<T, R>;
    declare function mapOneOrManyArgs<T, R>(fn: (...values: T[]) => R): Op<T | T[], R>;
    export function chain(a: Op<number, string>, b: Op<string, boolean>) { return pipe(a, b); }
    export function joinAllInternals<T, R>(j: (s: In<T>[]) => O<T>, p?: (...a: any[]) => R) {
      return pipe(
        toArray() as Op<In<T>, In<T>[]>,
        mergeMap((s) => j(s)),
        p ? mapOneOrManyArgs(p) : (identity as any)
      );
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: mismatched chained operator input/output types must fail
  project(t, src.replace('b: Op<string, boolean>', 'b: Op<number, boolean>'), {}, cfg)('check', 2)
})

test('wave2 covariant generic subclass passed to uncontextualized higher-order operator (ConnectableObservable.refCount)', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    export interface Unary<T, R> { (source: T): R; }
    export interface Op<T, R> extends Unary<O<T>, O<R>> {}
    export interface Mono<T> extends Op<T, T> {}
    export class O<T> {
      source: O<any> | undefined;
      subscribe(next: (v: T) => void): void {}
      pipe<A>(op1: Op<T, A>): O<A> { return op1(this); }
    }
    declare function refCount<T>(): Mono<T>;
    export class Conn<T> extends O<T> {
      refCount(): O<T> {
        return refCount()(this) as O<T>;
      }
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: contravariant/invariant class must NOT be treated as covariant to unknown
  const invSrc = `
    export interface Unary<T, R> { (source: T): R; }
    export interface Op<T, R> extends Unary<Box<T>, Box<R>> {}
    export interface Mono<T> extends Op<T, T> {}
    export class Box<T> {
      value!: T;
      set: (v: T) => void = () => {};
    }
    declare function rc<T>(): Mono<T>;
    export class SubBox<T> extends Box<T> {
      bad(): Box<number> { return rc()(this) as Box<number>; }
    }
  `
  project(t, invSrc.replace('bad(): Box<number> { return rc()(this) as Box<number>; }', 'bad(x: Box<number>): Box<string> { return x; }'), {}, cfg)('check', 2)
})

test('wave2 overload result compatibility with erased impl params and Op/Conn heritage climbing', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> { value!: T; }
    class Subj<T> extends O<T> { next(v: T) {} }
    class Conn<T> extends O<T> { constructor(public source: O<T>, protected sf: () => Subj<T>) { super(); } }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | PromiseLike<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    export function multicast<T>(subject: Subj<T>): Unary<O<T>, Conn<T>>;
    export function multicast<T, O2 extends In<any>>(subject: Subj<T>, selector: (s: O<T>) => O2): Op<T, Val<O2>>;
    export function multicast<T, R>(s: Subj<T> | (() => Subj<T>), sel?: (s: O<T>) => O<R>): Op<T, R> {
      return ((src: O<T>) => src as any) as Op<T, R>;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: unrelated overload return type (number vs Op<any, any>) must still fail
  project(t, src.replace('Unary<O<T>, Conn<T>>', 'number'), {}, cfg)('check', 2)
})

test('wave2 instantiate_call_result simplifies ObservedValueOf<Observable<T>> for MonoTypeOperatorFunction', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> {
      value!: T;
      pipe<A>(op1: Op<T, A>): O<A>;
      pipe<A, B>(op1: Op<T, A>, op2: Op<A, B>): O<B>;
      pipe(...ops: Op<any, any>[]): O<any> { return this; }
    }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    type In<T> = O<T> | PromiseLike<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    declare function innerFrom<T>(x: In<T>): O<T>;
    declare function take<T>(c: number): Mono<T>;
    declare function mapTo<R>(value: R): Op<unknown, R>;
    declare function mapTo<T, R>(value: R): Op<T, R>;
    declare function mergeMap<T, O2 extends In<any>>(p: (v: T, i: number) => O2, c?: number): Op<T, Val<O2>>;
    export function delayWhen<T>(sel: (v: T, i: number) => In<any>): Mono<T> {
      return mergeMap((value, index) => innerFrom(sel(value, index)).pipe(take(1), mapTo(value)));
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: returning a different element type must NOT satisfy MonoTypeOperatorFunction<T>
  project(t, src.replace('mapTo(value)', 'mapTo(123)'), {}, cfg)('check', 2)
})

test('wave2 forward typeof Class.prototype.method returning object literal with methods and arrows', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    export interface RunHelpers { expectObservable: typeof TS.prototype.expectObservable; }
    class TS {
      expectObservable<T>(obs: T, sub: string | null = null) {
        return {
          toBe(m: string, v?: any) { void m; void v; },
          toEqual: (other: T) => { void other; },
        };
      }
    }
    export function use(h: RunHelpers) {
      const r = h.expectObservable(42);
      r.toBe('a', { a: 42 });
      r.toEqual(42);
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong argument type passed to inferred toEqual method must fail
  const { reports } = project(t, src.replace('r.toEqual(42);', "r.toEqual('bad');"), {}, cfg)('check', 1, '--json')
  assert.deepEqual(reports.map(r => r.code), [2345])
})

test('wave2 generic subclass constructor passed to optional base class constructor param (TestScheduler super)', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class AS { x = 1; }
    class VTSBase extends AS { y = 2; }
    class AA<T> { constructor(protected s: AS, protected w: (x?: T) => void) {} }
    class VA<T> extends AA<T> { constructor(protected s: VTSBase, protected w: (x?: T) => void, protected i: number = 0) { super(s, w); } }
    class VTS { constructor(c: typeof AA = VA as any, public max = Infinity) {} }
    export class TS extends VTS { constructor() { super(VA, 750); } }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: unrelated class must NOT be accepted as typeof AA
  project(t, src.replace('super(VA, 750)', 'super(class Unrelated {}, 750)'), {}, cfg)('check', 2)
  // Negative: subclass requiring more constructor args than base expects must fail
  project(t, src.replace('protected i: number = 0', 'protected i: number'), {}, cfg)('check', 2)
})

test('wave2 non-generic class implements interface recorded for union nullish coalescing (timeoutWith)', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface SL { now(): number; schedule(w: () => void, d?: number): void; }
    class Scheduler implements SL {
      public now() { return 0; }
      public schedule(w: () => void, d: number = 0): void {}
    }
    class AsyncScheduler extends Scheduler { actions: number[] = []; }
    declare const async: AsyncScheduler;
    export function f(scheduler?: SL) {
      scheduler = scheduler ?? async;
      return scheduler;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: unrelated class does not implement SL
  project(t, src.replace('scheduler = scheduler ?? async;', 'scheduler = scheduler ?? (new (class Bad { x = 1; })());'), {}, cfg)('check', 2)
  // Negative: primitive fallback is not assignable to SL | undefined
  project(t, src.replace('scheduler = scheduler ?? async;', 'scheduler = scheduler ?? 123;'), {}, cfg)('check', 2)
})

test('wave2 explicit type arguments on overloaded generic functions skip wrong-arity overloads', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const feSrc = `
    class O<T> { value!: T; pipe<A>(op1: any): O<A> { return this as any; } }
    interface EL { capture?: boolean; }
    declare function mooma<T, R>(fn: (...v: T[]) => R): any;
    export function fromEvent<T>(t: { addEventListener: any }, e: string): O<T>;
    export function fromEvent<T, R>(t: { addEventListener: any }, e: string, rs: (ev: T) => R): O<R>;
    export function fromEvent<T>(t: { addEventListener: any }, e: string, o: EL): O<T>;
    export function fromEvent<T, R>(t: { addEventListener: any }, e: string, o: EL, rs: (ev: T) => R): O<R>;
    export function fromEvent<T>(t: any, e: string, o?: EL | ((...a: any[]) => T), rs?: (...a: any[]) => T): O<T> {
      if (rs) return fromEvent<T>(t, e, o as EL).pipe(mooma(rs));
      return new O<T>();
    }
  `
  project(t, feSrc, {}, cfg)('check', 0)

  const toSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | PromiseLike<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    interface Op<T, R> { (s: O<T>): O<R>; }
    interface Cfg<T, O2 extends In<any>, M> { first?: number; with?: (info: { meta: M }) => O2; }
    export function timeout<T, O2 extends In<unknown>, M = unknown>(cfg: Cfg<T, O2, M> & { with: (info: { meta: M }) => O2 }): Op<T, T | Val<O2>>;
    export function timeout<T>(each: number, sched?: any): Op<T, T>;
    export function timeout<T, O2 extends In<any>, M>(cfg: number | Cfg<T, O2, M>, sched?: any): Op<T, T | Val<O2>> {
      return ((s: O<T>) => s as any) as Op<T, T | Val<O2>>;
    }
    export function timeoutWith<T, R>(first: number, w: () => In<R>): Op<T, T | R> {
      return timeout<T, In<R>>({ first, with: w });
    }
  `
  project(t, toSrc, {}, cfg)('check', 0)
  // Negative: wrong type arg on explicit overloaded call (number is not assignable to In<any>) must fail
  project(t, toSrc.replace('timeout<T, In<R>>', 'timeout<T, number>'), {}, cfg)('check', 2)
})

test('wave2 ky Math.min with conditional first argument does not leak speculative Math decline', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    export class K {
      #timeout: number | false = 100;
      eff(remaining: number): number | undefined {
        const m = Math.min(this.#timeout === false ? Number.POSITIVE_INFINITY : this.#timeout, remaining);
        return m === Number.POSITIVE_INFINITY ? undefined : m;
      }
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: non-numeric argument to Math.min must still fail with TS2345
  const bad = project(t, src.replace('remaining)', "'bad')"), {}, cfg)('check', 1, '--json')
  assert.equal(bad.reports[0].code, 2345)
})

test('wave2 relate union arm_unknown does not leak from losing arm into winning recursive proof', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Hook { (opts: Opts): boolean | void; }
    interface Opts {
      a?: boolean | Hook;
      b?: string | (() => void);
      next?: Opts;
      hooks?: { init?: Hook[] };
    }
    type PartialOpts = {
      a?: boolean | Hook;
      b?: string | (() => void);
      next?: PartialOpts;
      hooks?: { init?: ((opts: PartialOpts) => boolean | void)[] };
    };
    export function wrap(f: (o: Opts) => void): (o: PartialOpts) => void {
      return f;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: incompatible recursive return type must still be rejected
  project(t, src.replace('boolean | void;', 'number;'), {}, cfg)('check', 2)
  // Negative: incompatible union callback return type must not pass
  project(t, "export function f(x: boolean | (() => number)): boolean | (() => string) { return x; }", {}, cfg)('check', 2)
  // Adjacent: union source with a failing arm must still reject even when another arm matches
  const badUnion = `
    export function f(x: string | number): string { return x; }
  `
  const r = project(t, badUnion, {}, cfg)('check', 1, '--json')
  assert.equal(r.reports[0].code, 2322)
})

test('wave2 operators batch1: Map.forEach fn var, T|T[] Iterable inference, and [...Mapped<T>, Trailing] rest tuple', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // 1. Map.forEach with callback variable (positive + negative)
  const mapOk = `
    interface Obs<T> { next(v: T): void; }
    interface Subj<T> extends Obs<T> {}
    export function f<K>(groups: Map<K, Subj<any>>, sub: Obs<any>) {
      const notify = (cb: (g: Obs<any>) => void) => { groups.forEach(cb); cb(sub); };
      return notify;
    }
  `
  project(t, mapOk, {}, cfg)('check', 0)
  const mapBad = `
    export function f(m: Map<string, number>) {
      const cb = (v: string) => { void v; };
      m.forEach(cb);
    }
  `
  project(t, mapBad, {}, cfg)('check', 2)

  // 2. T | T[] with Iterable<any> infers T = any (positive), Iterable<string> does not pass non-string (negative)
  const clOk = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    declare function ci(sources: In<any>[]): (sub: any) => void;
    export function f<T>(source: O<T>, args: (In<any> | ((...v: any[]) => any))[], subscriber: any) {
      ci([source, ...argsOrArgArray(args)])(subscriber);
    }
  `
  project(t, clOk, {}, cfg)('check', 0)
  const clBad = `
    class O<T> { value!: T; }
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    export function f(args: (O<number> | Iterable<string> | ((...v: any[]) => any))[]): string[] {
      return argsOrArgArray(args);
    }
  `
  project(t, clBad, {}, cfg)('check', 2)

  // 3. [...Mapped<T>, Trailing] and [...Mapped<T>] with array argument D[] (positive + negative)
  const swOk = `
    class O<T> { subscribe(s: any): any { return s; } }
    type In<T> = O<T> | Iterable<T>;
    type InTup<T> = { [K in keyof T]: In<T[K]> };
    interface Sched { now(): number; }
    declare function concat<T extends readonly unknown[]>(...args: [...InTup<T>, Sched]): O<T[number]>;
    declare function concat<T extends readonly unknown[]>(...args: [...InTup<T>]): O<T[number]>;
    export function f<T, D>(values: D[], source: O<T>, scheduler: Sched | undefined, subscriber: any) {
      (scheduler ? concat(values, source, scheduler) : concat(values, source)).subscribe(subscriber);
    }
  `
  project(t, swOk, {}, cfg)('check', 0)
  const swBad = `
    class O<T> { subscribe(s: any): any { return s; } }
    type In<T> = O<T> | Iterable<T>;
    type InTup<T> = { [K in keyof T]: In<T[K]> };
    interface Sched { now(): number; }
    declare function concat<T extends readonly unknown[]>(...args: [...InTup<T>, Sched]): O<T[number]>;
    export function f<T>(source: O<T>, notSched: number) {
      return concat(source, notSched);
    }
  `
  project(t, swBad, {}, cfg)('check', 2)
})

test('wave2 operators batch2: ObservedValueOf<In<any>> constraint and self-referential const new generic class', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // 1. ObservedValueOf<O2> where O2 extends In<any> resolves to any (positive)
  const valOk = `
    class Sub {}
    interface Obs<T> { next(v: T): void; error(e: any): void; complete(): void; }
    class Sbr<T> extends Sub implements Obs<T> { next(v: T): void {} error(e: any): void {} complete(): void {} }
    class O<T> {
      subscribe(observer?: Partial<Obs<T>> | ((v: T) => void)): Sub;
      subscribe(next?: ((v: T) => void) | null): Sub;
      subscribe(a?: any): Sub { return new Sub(); }
    }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    declare function innerFrom<O2 extends In<any>>(input: O2): O<Val<O2>>;
    export function f<T, O2 extends In<any>>(project: (v: T, i: number) => O2, v: T, i: number, innerSub: Sbr<T>) {
      innerFrom(project(v, i)).subscribe(innerSub);
    }
  `
  project(t, valOk, {}, cfg)('check', 0)
  // Negative: In<number> must NOT collapse to any
  const valBadNum = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    export function f<O2 extends In<number>>(x: Val<O2>): string { return x; }
  `
  project(t, valBadNum, {}, cfg)('check', 2)
  // Negative: In<unknown> must NOT collapse to any
  const valBadUnk = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    export function f<O2 extends In<unknown>>(x: Val<O2>): number { return x; }
  `
  project(t, valBadUnk, {}, cfg)('check', 2)

  // 2. Self-referential const initialized with new GenericClass(...) (positive + negative)
  const selfOk = `
    class Sub { add(s: Sub): void {} unsubscribe(): void {} }
    class OpSub<T> extends Sub {
      constructor(dest: Sub, onNext?: (v: T) => void) { super(); }
    }
    export function f<T>(dest: Sub) {
      const s = new OpSub(dest, (v: T) => { s.add(new Sub()); });
      return s;
    }
  `
  project(t, selfOk, {}, cfg)('check', 0)
  const selfBad = `
    class Sub { add(s: Sub): void {} }
    class OpSub<T> extends Sub {
      constructor(dest: Sub, onNext?: (v: T) => void) { super(); }
    }
    export function f<T>(dest: Sub) {
      const s = new OpSub(dest, (v: T) => { s.nonexistent(); });
      return s;
    }
  `
  project(t, selfBad, {}, cfg)('check', 2)
  // Direct nonexistent method on generic class instance must be rejected
  project(t, "class Sub {} class OpSub<T> extends Sub {} export function f(s: OpSub<number>) { s.nonexistent(); }", {}, cfg)('check', 2)
})

test('wave2 operators batch3: zipAll rest-tuple overload arg, expand unknown widening, and multicast connector/isFn/ObservedValueOf', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // 1. zipAll: overloaded rest-tuple generic function passed to joinAllInternals (positive + negative)
  const zipOk = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type InTup<T> = { [K in keyof T]: In<T[K]> };
    type Op<T, R> = (s: O<T>) => O<R>;
    declare function joinAll<T, R>(joinFn: (sources: In<T>[]) => O<T>, project?: (...args: any[]) => R): Op<T, R>;
    declare function zip<A extends readonly unknown[]>(sources: [...InTup<A>]): O<A>;
    declare function zip<A extends readonly unknown[]>(...sources: [...InTup<A>]): O<A>;
    export function zipAll<T, R>(project?: (...values: T[]) => R) {
      return joinAll(zip, project);
    }
  `
  project(t, zipOk, {}, cfg)('check', 0)
  const zipBad = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    declare function joinAll<T>(joinFn: (sources: In<T>[]) => O<T>): O<T>;
    declare function badZip(sources: string[]): O<number>;
    export function f() { return joinAll(badZip); }
  `
  project(t, zipBad, {}, cfg)('check', 2)

  // 2. expand: mergeInternals widens R from ObservedValueOf<O2> to unknown when O2 extends In<unknown> (positive + negative)
  const expOk = `
    class O<T> { value!: T; }
    class Sbr<T> { next(v: T): void {} }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    type Op<T, R> = (s: O<T>) => O<R>;
    declare function operate<T, R>(init: (source: O<T>, sub: Sbr<R>) => (() => void) | void): Op<T, R>;
    declare function mergeInternals<T, R>(source: O<T>, sub: Sbr<R>, project: (v: T, i: number) => In<R>): void;
    export function expand<T, O2 extends In<unknown>>(project: (v: T, i: number) => O2): Op<T, Val<O2>> {
      return operate((source, subscriber) => mergeInternals(source, subscriber, project));
    }
  `
  project(t, expOk, {}, cfg)('check', 0)
  const expBad = `
    class O<T> { value!: T; }
    class Sbr<T> { next(v: T): void {} }
    type In<T> = O<T> | Iterable<T>;
    declare function mergeInternals<T, R>(source: O<T>, sub: Sbr<R>, project: (v: T, i: number) => In<R>): void;
    export function bad<T>(source: O<T>, sub: Sbr<string>, project: (v: T, i: number) => In<number>) {
      mergeInternals(source, sub, project);
    }
  `
  project(t, expBad, {}, cfg)('check', 2)

  // 3. multicast: isFn predicate narrowing, SubjectLike<T> connector instantiation, and Op<T, Val<O<R>>> -> Op<T, R>
  const mcOk = `
    class Sub {}
    interface Obs<T> { next(v: T): void; error(e: any): void; complete(): void; }
    interface Subbable<T> { subscribe(o: Partial<Obs<T>>): Sub; }
    interface SubLike<T> extends Obs<T>, Subbable<T> {}
    class O<T> implements Subbable<T> {
      subscribe(o?: Partial<Obs<T>> | ((v: T) => void)): Sub;
      subscribe(n?: ((v: T) => void) | null): Sub;
      subscribe(a?: any): Sub { return new Sub(); }
    }
    class S<T> extends O<T> { next(v: T): void {} error(e: any): void {} complete(): void {} }
    interface Unary<T, R> { (source: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    interface Cfg<T> { connector: () => SubLike<T>; }
    declare function connect<T, O2 extends In<unknown>>(sel: (shared: O<T>) => O2, cfg?: Cfg<T>): Op<T, Val<O2>>;
    declare function isFn(x: any): x is (...args: any[]) => any;
    export function multicast<T, R>(s: S<T> | (() => S<T>), sel?: (src: O<T>) => O<R>): Op<T, R> {
      const sf = isFn(s) ? s : () => s;
      if (isFn(sel)) return connect(sel, { connector: sf });
      return (x: O<T>) => x as any;
    }
  `
  project(t, mcOk, {}, cfg)('check', 0)
  const mcBad = `
    class O<T> { value!: T; }
    interface Cfg<T> { connector: () => { next(v: T): void }; }
    declare function connect<T>(sel: (shared: O<T>) => O<T>, cfg: Cfg<T>): void;
    export function bad<T>(sel: (src: O<T>) => O<T>) {
      connect(sel, { connector: () => 42 });
    }
  `
  project(t, mcBad, {}, cfg)('check', 2)
})

test('wave2 operators batch4: publish callable-union conditional, publishReplay isFunction/heritage/overload', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // 1. publish: conditional returning union of callable interfaces + callable TYPE_RECORD passed to generic fn
  const pubOk = `
    class O<T> { value!: T; }
    class S<T> extends O<T> {}
    interface Unary<T, R> { (source: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    declare function connect<T, O2 extends In<unknown>>(sel: (shared: O<T>) => O2): Op<T, Val<O2>>;
    declare function multicast<T>(s: S<T>): Op<T, T>;
    export function publish<T, R>(selector?: Op<T, R>): Mono<T> | Op<T, R> {
      return selector ? (source) => connect(selector)(source) : (source) => multicast(new S<T>())(source);
    }
  `
  project(t, pubOk, {}, cfg)('check', 0)
  const pubBad = `
    class O<T> { value!: T; }
    interface Unary<T, R> { (source: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    declare function connect<T>(sel: (shared: O<T>) => O<T>): Op<T, T>;
    export function bad(): Op<string, number> {
      return (source: O<string>) => source;
    }
  `
  project(t, pubBad, {}, cfg)('check', 2)

  // 2. publishReplay: isFunction narrows callable TYPE_RECORD, heritage .instance reconstruction, and overload return rename
  const prOk = `
    class O<T> { value!: T; }
    class S<T> extends O<T> {}
    class RS<T> extends S<T> {}
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    interface Unary<T, R> { (source: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    interface TP { now(): number; }
    declare function isFn(x: any): x is (...args: any[]) => any;
    declare function mc<T, R>(s: S<T> | (() => S<T>), sel?: (src: O<T>) => O<R>): Op<T, R>;
    export function pr<T>(bs?: number, wt?: number, tp?: TP): Mono<T>;
    export function pr<T, O2 extends In<any>>(bs: number | undefined, wt: number | undefined, sel: (s: O<T>) => O2, tp?: TP): Op<T, Val<O2>>;
    export function pr<T, R>(bs?: number, wt?: number, sos?: TP | Op<T, R>, tp?: TP) {
      if (sos && !isFn(sos)) tp = sos;
      const sel = isFn(sos) ? sos : undefined;
      return (source: O<T>) => mc(new RS<T>(), sel!)(source);
    }
  `
  project(t, prOk, {}, cfg)('check', 0)
  // Negative: incompatible subclass generic parameter must still fail
  const prBad = `
    class O<T> { value!: T; }
    class S<T> extends O<T> {}
    class RS<T> extends S<T> {}
    declare function mc<T>(s: S<T>, sel: (src: O<T>) => void): T;
    export function bad(s: RS<string>, sel: (src: O<number>) => void) {
      return mc(s, sel);
    }
  `
  project(t, prBad, {}, cfg)('check', 2)
  // Negative: incompatible overload return must still fail
  const prBadRet = `
    export function f(x: number): string;
    export function f(x: number) { return x; }
  `
  project(t, prBadRet, {}, cfg)('check', 2)

  // Regression: speculative callable-union arrow trial must not leak TS2322 reports from non-matching arms
  const pubNoLeak = `
    class O<T> { value!: T; }
    class S<T> extends O<T> {}
    interface Unary<T, R> { (source: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    declare function mc<T>(s: S<T>): O<T>;
    export function f<T, R>(selector?: Op<T, R>): Mono<T> | Op<T, R> {
      return selector ? (source) => selector(source) : (source) => mc(new S<T>());
    }
  `
  const noLeak = project(t, pubNoLeak, {}, cfg)('check', 0, '--json')
  assert.equal(noLeak.reports.length, 0)
})

test('wave2 ajax.ts XHR addEventListener/open/props, ProgressEvent.type, as-const template union, and fresh literal relate', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    type Dir = 'upload' | 'download';
    type EvT = 'loadstart' | 'progress' | 'load';
    type RespT = \`\${Dir}_\${EvT}\`;
    const UPLOAD = 'upload';
    export function run(xhr: XMLHttpRequest, target: any, url: string, password?: string): RespT {
      let out: RespT = \`\${UPLOAD}_load\` as const;
      xhr.addEventListener('timeout', () => {});
      xhr.addEventListener('load', (e) => {
        const t = e.type as EvT;
        out = \`\${UPLOAD}_\${t}\` as const;
      });
      target.addEventListener('load', (e: ProgressEvent) => { const _t: string = e.type; });
      xhr.open('GET', url, true, url, password);
      xhr.timeout = 100;
      xhr.responseType = 'json';
      xhr.withCredentials = true;
      return out;
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong type written to xhr.timeout must fail
  project(t, src.replace('xhr.timeout = 100;', "xhr.timeout = 'bad';"), {}, cfg)('check', 1)
  // Negative: mismatched template literal union must fail with TS2322
  const badTpl = `
    type Dir = 'upload' | 'download';
    type RespT = 'other_load';
    const UPLOAD = 'upload';
    export function bad(d: Dir): RespT { return \`\${UPLOAD}_load\` as const; }
  `
  const r = project(t, badTpl, {}, cfg)('check', 1, '--json')
  assert.equal(r.reports[0].code, 2322)
  // Negative: different fresh string literal must still fail with TS2345
  const badLit = `
    type Dir = 'upload' | 'download';
    const BAD = 'sideways';
    declare function f(d: Dir): void;
    f(BAD);
  `
  const r2 = project(t, badLit, {}, cfg)('check', 1, '--json')
  assert.equal(r2.reports[0].code, 2345)
  // Negative: non-ProgressEvent callback on XHR 'load' listener or invalid arg type must fail
  project(t, src.replace("xhr.addEventListener('timeout', () => {});", "xhr.addEventListener(42, () => {});"), {}, cfg)('check', 2)
})

test('wave2 ajax.ts object spread with extra source keys and multiple trailing explicit overrides', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    interface Cfg { url: string; headers?: Readonly<Record<string, any>>; queryParams?: string; }
    interface Req { url: string; headers: Readonly<Record<string, any>>; }
    export function f(cfg: Cfg, url: string, headers: Record<string, any>): Readonly<Req> {
      return { ...cfg, url, headers };
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: wrong type on trailing override must still fail
  project(t, src.replace('url: string, headers:', 'url: number, headers:'), {}, cfg)('check', 2)
  // Negative: unknown explicit trailing property must still fail
  project(t, src.replace('{ ...cfg, url, headers }', '{ ...cfg, url, headers, bogus: 1 }'), {}, cfg)('check', 2)
})

test('wave2 TestScheduler static field write and groupBy overload callback return relation', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const staticWrite = `
    export class TS {
      static frameTimeFactor = 10;
      run() { TS.frameTimeFactor = 1; }
    }
  `
  project(t, staticWrite, {}, cfg)('check', 0)
  // Negative: wrong type written to static field must fail
  const badWrite = project(t, staticWrite.replace('TS.frameTimeFactor = 1;', "TS.frameTimeFactor = 'bad';"), {}, cfg)('check', 1, '--json')
  assert.equal(badWrite.reports[0].code, 2322)
  // Negative: writing to non-existent static field must fail
  project(t, staticWrite.replace('TS.frameTimeFactor = 1;', 'TS.missing = 1;'), {}, cfg)('check', 2)
  // Overload parameter function returning subtype of interface
  const gbSrc = `
    interface Observer<T> { next(v: T): void; }
    interface Subscribable<T> { subscribe(o?: Partial<Observer<T>>): void; }
    interface SubjLike<T> extends Observer<T>, Subscribable<T> {}
    class Obs<T> { subscribe(o?: Partial<Observer<T>>): void {} }
    class Subj<T> extends Obs<T> { private cur: any = null; next(v: T) {} }
    export function g<T, R>(fn?: () => Subj<R>): void;
    export function g<T, R>(fn?: () => SubjLike<any>): void {}
  `
  project(t, gbSrc, {}, cfg)('check', 0)
  // Negative: incompatible callback return type on overload parameter must fail
  project(t, gbSrc.replace('fn?: () => Subj<R>', 'fn?: () => number'), {}, cfg)('check', 2)
})

test('wave2 ajax.ts optional-chain document.cookie match/pop and TestScheduler string spread, static this, and Map.set contextual object', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const cookieSrc = `export function f() { return document?.cookie.match(/x/)?.pop() ?? ''; }`
  project(t, cookieSrc, {}, cfg)('check', 0)
  // Negative: invalid match argument after optional chain must still fail
  project(t, cookieSrc.replace('/x/', '42'), {}, cfg)('check', 2)
  // String spread in array literal
  const strSpread = `export function parse(s: string) { const chars = [...s]; return chars.length; }`
  project(t, strSpread, {}, cfg)('check', 0)
  project(t, strSpread.replace('s: string', 's: number'), {}, cfg)('check', 2)
  // Static method arrow reading static field via this and private static via class name
  const staticSrc = `
    export class TS {
      static factor = 10;
      private static secret = new TS();
      static create() { return TS.secret; }
      static calc(n: number) {
        const adv = (c: number) => c * this.factor;
        return adv(n);
      }
    }
  `
  project(t, staticSrc, {}, cfg)('check', 0)
  // Negative: external access to private static field must still emit TS2341
  const staticBad = project(t, staticSrc + `\nexport const bad = TS.secret;`, {}, cfg)('check', 2, '--json')
  assert.equal(staticBad.reports[0].code, 2341)
  // Map.set contextual object literal
  const mapSrc = `
    type Entry = { due: number; handler: () => void; type: 'immediate' | 'timeout'; };
    export function run() {
      const m = new Map<number, Entry>();
      m.set(1, { due: 0, handler: () => {}, type: 'immediate' });
    }
  `
  project(t, mapSrc, {}, cfg)('check', 0)
  // Negative: invalid literal union member in Map.set object literal must fail
  const mapBad = project(t, mapSrc.replace("'immediate'", "'bogus'"), {}, cfg)('check', 1, '--json')
  assert.equal(mapBad.reports[0].code, 2322)
})

test('wave2 ajax.ts hasOwnProperty on Readonly<Record> and TestScheduler instanceof on unbounded type parameter', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const hop = `
    export function f(h?: Readonly<Record<string, any>>) {
      const headers: Record<string, any> = {};
      if (h) {
        for (const key in h) {
          if (h.hasOwnProperty(key)) headers[key] = h[key];
        }
      }
      return headers;
    }
  `
  project(t, hop, {}, cfg)('check', 0)
  // Negative: non-key argument to hasOwnProperty must still fail
  project(t, hop.replace('h.hasOwnProperty(key)', 'h.hasOwnProperty(true)'), {}, cfg)('check', 2)
  const inst = `
    class O<T> { value!: T; }
    export function check<T>(x: T): boolean { return x instanceof O; }
  `
  project(t, inst, {}, cfg)('check', 0)
  // Negative: instanceof against non-constructor value must still fail
  project(t, inst.replace('x instanceof O', 'x instanceof 42'), {}, cfg)('check', 2)
})

test('wave2 ajax.ts overloaded callable interface with expando properties and T|T[] union inference with zero arrays', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const ajaxSrc = `
    interface Cfg { url?: string; }
    interface Resp<T> { response: T; }
    class O<T> { value!: T; }
    interface AjaxCreate {
      <T>(config: Cfg): O<Resp<T>>;
      <T>(url: string): O<Resp<T>>;
      get<T>(url: string): O<Resp<T>>;
    }
    declare function fromAjax<T>(init: Cfg): O<Resp<T>>;
    declare function ajaxGet<T>(url: string): O<Resp<T>>;
    export const ajax: AjaxCreate = (() => {
      const create = <T>(urlOrConfig: string | Cfg) => {
        const config: Cfg = typeof urlOrConfig === 'string' ? { url: urlOrConfig } : urlOrConfig;
        return fromAjax<T>(config);
      };
      create.get = ajaxGet;
      return create;
    })();
  `
  project(t, ajaxSrc, {}, cfg)('check', 0)
  // Negative: missing required expando property on callable interface must still fail
  project(t, ajaxSrc.replace('create.get = ajaxGet;', ''), {}, cfg)('check', 2)
  // Negative: incompatible expando property type must still fail
  project(t, ajaxSrc.replace('create.get = ajaxGet;', 'create.get = 42;'), {}, cfg)('check', 2)
  // T | T[] union inference when actual union has zero array arms
  const arrSrc = `
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    export function f(args: (number | string)[]) { return argsOrArgArray(args); }
  `
  project(t, arrSrc, {}, cfg)('check', 0)
  // Negative: constrained T | T[] still rejects incompatible element types
  project(t, arrSrc.replace('<T>', '<T extends number>'), {}, cfg)('check', 2)
})

test('wave2 combineLatestAll overloaded function argument and non-any array spread into rest tuple / multi-param rest', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const ovArg = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type Op<T, R> = (s: O<T>) => O<R>;
    declare function joinAll<T, R>(joinFn: (sources: In<T>[]) => O<T>, project?: (...args: any[]) => R): Op<In<T>, R>;
    declare function combine<T>(sources: In<T>[]): O<T>;
    declare function combine<T, R>(sources: In<T>[], project: (v: T) => R): O<R>;
    export function combineAll<R>(project?: (...values: any[]) => R) {
      return joinAll(combine, project);
    }
  `
  project(t, ovArg, {}, cfg)('check', 0)
  // Negative: incompatible overloaded function argument must still fail
  const ovArgBad = ovArg
    .replace('declare function combine<T>(sources: In<T>[]): O<T>;', 'declare function combine(x: number): O<string>;')
    .replace('declare function combine<T, R>(sources: In<T>[], project: (v: T) => R): O<R>;', 'declare function combine(x: boolean): O<boolean>;')
  project(t, ovArgBad, {}, cfg)('check', 2)
  // Multi-type-param rest array spread (operators/combineLatest-style)
  const spreadSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type Op<T, R> = (s: O<T>) => O<R>;
    declare function cl<T, R>(...args: (In<any> | ((...v: any[]) => R))[]): Op<T, unknown>;
    export function wrap<T, R>(args: Array<In<any>>): Op<T, unknown> {
      return cl(...args);
    }
  `
  project(t, spreadSrc, {}, cfg)('check', 0)
  // Negative: incompatible array element spread into rest parameter must still fail
  project(t, spreadSrc.replace('args: Array<In<any>>', 'args: number[]'), {}, cfg)('check', 2)
})

test('wave2 publishBehavior/publishLast nominal heritage with generic method and private field via .instance', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class Obs<T> { lift<R>(op: (s: Obs<T>) => Obs<R>): Obs<R> { return this as any; } }
    class Subj<T> extends Obs<T> { private cur: any = null; value!: T; }
    class BSubj<T> extends Subj<T> { constructor(v: T) { super(); } }
    class Conn<T> extends Obs<T> { constructor(public source: Obs<T>, protected factory: () => Subj<T>) { super(); } }
    export function pub<T>(s: Obs<T>, init: T) {
      const subject = new BSubj<T>(init);
      return new Conn(s, () => subject);
    }
    export function direct<T>(b: BSubj<T>): Subj<T> { return b; }
  `
  project(t, src, {}, cfg)('check', 0)
  // Negative: mismatched type argument on derived generic class must still fail with TS2322
  const badArg = project(t, src.replace('direct<T>(b: BSubj<T>): Subj<T>', 'direct(b: BSubj<number>): Subj<string>'), {}, cfg)('check', 1, '--json')
  assert.equal(badArg.reports[0].code, 2322)
  // Negative: unrelated class with same shape but different private field must still fail
  const unrelated = `
    class Obs<T> { lift<R>(op: (s: Obs<T>) => Obs<R>): Obs<R> { return this as any; } }
    class Subj<T> extends Obs<T> { private cur: any = null; value!: T; }
    class Other<T> extends Obs<T> { private cur: any = null; value!: T; }
    export function bad<T>(o: Other<T>): Subj<T> { return o; }
  `
  const badUnrelated = project(t, unrelated, {}, cfg)('check', 1, '--json')
  assert.equal(badUnrelated.reports[0].code, 2322)
})

test('wave2 pairs.ts overload return relation with unwrapped record applications and strict reverse v2_relate', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  const src = `
    class O<T> { value!: T; }
    declare function from2(): O<[string, any]>;
    export function pairs<T>(arr: readonly T[], s?: any): O<[string, T]>;
    export function pairs(n: number | bigint | boolean | ((...a: any[]) => any) | symbol, s?: any): O<[never, never]>;
    export function pairs(obj: any, s?: any) {
      return from2();
    }
  `
  project(t, src, {}, cfg)('check', 0)
  // Adjacent positive: reverse v2_relate allows narrower implementation return than overload return
  const narrowImpl = `
    class O<T> { value!: T; }
    declare function narrow(): O<string>;
    export function f(x: number): O<string | number>;
    export function f(x: any) { return narrow(); }
  `
  project(t, narrowImpl, {}, cfg)('check', 0)
  // Negative: incompatible tuple element type in overload return must still fail
  project(t, src.replace('O<[never, never]>', 'O<[boolean, boolean]>'), {}, cfg)('check', 2)
  // Negative: incompatible non-tuple generic argument must still fail
  project(t, narrowImpl.replace('O<string | number>', 'O<number>'), {}, cfg)('check', 2)
  // Negative: conditional overload return type mismatch must not be falsely accepted
  const condBad = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    declare function from<I extends In<any>>(x: I, s?: any): O<Val<I>>;
    export function pairs(n: number): O<[boolean, boolean]>;
    export function pairs(obj: any, s?: any) { return from(Object.entries(obj), s as any); }
  `
  project(t, condBad, {}, cfg)('check', 2)
})

test('wave2 optional callback conditional context, nested sync generator, and Generator->Iterable union-fn cast', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // combineLatest-style optional callback parameter receiving conditional arrow
  const clSrc = `
    declare function ci(o: any[], s?: any, vt?: (v: any[]) => any): any;
    declare function co(k: string[], v: any[]): any;
    export function f(o: any[], s: any, k: string[] | null) {
      return ci(o, s, k ? (values) => co(k, values) : (x: any) => x);
    }
  `
  project(t, clSrc, {}, cfg)('check', 0)

  // generate-style nested sync generator + Iterable inference + union-of-functions cast
  const genSrc = `
    class O<T> { value!: T; }
    type In<T> = O<T> | Iterable<T>;
    declare function si<T>(it: Iterable<T>, s: any): O<T>;
    declare function defer<R extends In<any>>(f: () => R): O<any>;
    export function f<T>(xs: T[], s?: any) {
      function* gen() { for (const x of xs) yield x; }
      return defer((s ? () => si(gen(), s!) : gen) as () => In<T>);
    }
  `
  project(t, genSrc, {}, cfg)('check', 0)
  // Negative: incompatible element type from nested sync generator
  const genBad = `
    class O<T> { value!: T; }
    declare function si<T>(it: Iterable<T>, s: any): O<T>;
    export function f(xs: number[], s: any): () => O<string> {
      function* gen() { for (const x of xs) yield x; }
      return () => si(gen(), s);
    }
  `
  project(t, genBad, {}, cfg)('check', 1)
  // Negative: union of functions with incompatible return types cannot cast to () => boolean
  project(t, "export function f(b: boolean) { return (b ? () => 1 : () => 'x') as () => boolean; }", {}, cfg)('check', 2)
})

test('wave2 operators batch5: overloaded SchedulerLike schedule and this_type callback checks', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }
  // Positive: AsyncScheduler (non-overloaded schedule) accepted where SchedulerLike (overloaded schedule) is required
  const schedOk = `
    interface Sub { closed: boolean; }
    interface Action<T> extends Sub { schedule(state?: T, delay?: number): Sub; }
    interface SchedLike {
      schedule<T>(work: (this: Action<T>, state: T) => void, delay: number, state: T): Sub;
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay: number, state?: T): Sub;
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay?: number, state?: T): Sub;
    }
    class AsyncSched implements SchedLike {
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay: number = 0, state?: T): Sub {
        return { closed: false };
      }
    }
    declare function exec(s: SchedLike, work: () => void, delay?: number): Sub;
    export function f(s: SchedLike | AsyncSched) {
      return exec(s, () => {}, 10);
    }
  `
  project(t, schedOk, {}, cfg)('check', 0)

  // Negative: incompatible return type on overloaded generic method is still rejected
  const schedBadRet = `
    interface Sub { closed: boolean; }
    interface Action<T> { x: T; }
    interface SchedLike {
      schedule<T>(work: (this: Action<T>, state: T) => void, delay: number, state: T): Sub;
      schedule<T>(work: (this: Action<T>, state?: T) => void, delay?: number, state?: T): Sub;
    }
    declare function exec(s: SchedLike): void;
    declare const bad: { schedule<T>(work: (this: Action<T>, state?: T) => void, delay?: number, state?: T): string };
    export function f() { exec(bad); }
  `
  project(t, schedBadRet, {}, cfg)('check', 2)

  // Negative: incompatible callback return type rejected even with this_type
  const cbBadRet = `
    interface A { x: number; }
    declare function exec(s: (work: (this: A, state: number) => number) => void): void;
    declare const bad: (work: (this: A, state: number) => string) => void;
    export function f() { exec(bad); }
  `
  project(t, cbBadRet, {}, cfg)('check', 2)

  // Negative: non-overloaded callback with this_type rejects incompatible state optionality
  const cbOptBad = `
    interface A { x: number; }
    declare function exec(s: (work: (this: A, state: number) => void) => void): void;
    declare const bad: (work: (this: A, state?: number) => void) => void;
    export function f() { exec(bad); }
  `
  project(t, cbOptBad, {}, cfg)('check', 2)

  // Negative: overloaded method with incompatible parameter types is rejected
  const ovlDiffBad = `
    interface SchedLike {
      schedule(work: (state: number) => void): void;
      schedule(work: (state: string) => void): void;
    }
    declare function exec(s: SchedLike): void;
    declare const bad: { schedule(work: (state: number) => void): void };
    export function f() { exec(bad); }
  `
  project(t, ovlDiffBad, {}, cfg)('check', 2)
})

test('wave2 operators batch6: combineLatestWith, onErrorResumeNextWith, share, shareReplay, switchScan', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }

  // 1. combineLatestWith: Cons<X, Y> conditional rest tuple + unused overload type param
  const clwOk = `
    interface O<T> { value: T; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | Iterable<T>;
    type InTup<T> = { [K in keyof T]: In<T[K]> };
    type Cons<X, Y extends readonly any[]> = ((arg: X, ...rest: Y) => any) extends (...args: infer U) => any ? U : never;
    declare function cl<T, A extends readonly unknown[], R>(s: [...InTup<A>], p: (...v: [T, ...A]) => R): Op<T, R>;
    declare function cl<T, A extends readonly unknown[], R>(...s: [...InTup<A>]): Op<T, [T, ...A]>;
    export function clw<T, A extends readonly unknown[]>(...otherSources: [...InTup<A>]): Op<T, Cons<T, A>> {
      return cl(...otherSources);
    }
  `
  project(t, clwOk, {}, cfg)('check', 0)

  const consBad = `
    type Cons<X, Y extends readonly any[]> = ((arg: X, ...rest: Y) => any) extends (...args: infer U) => any ? U : never;
    export function f<A extends readonly unknown[]>(x: [number, ...A]): Cons<string, A> { return x; }
  `
  project(t, consBad, {}, cfg)('check', 2)

  // 2. onErrorResumeNextWith: overloaded return context via concrete_record + union rest tuple
  const oernOk = `
    interface O<T> { value: T; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    type In<T> = O<T> | Iterable<T>;
    type InTup<T> = { [K in keyof T]: In<T[K]> };
    declare function oern<A extends readonly unknown[]>(...sources: [[...InTup<A>]] | [...InTup<A>]): O<A[number]>;
    declare function argsOrArgArray<T>(args: (T | T[])[]): T[];
    export function oernWith<T, A extends readonly unknown[]>(sources: [...InTup<A>]): Op<T, T | A[number]>;
    export function oernWith<T, A extends readonly unknown[]>(...sources: [...InTup<A>]): Op<T, T | A[number]>;
    export function oernWith<T, A extends readonly unknown[]>(...sources: [[...InTup<A>]] | [...InTup<A>]): Op<T, T | A[number]> {
      const nextSources = argsOrArgArray(sources) as unknown as InTup<A>;
      return (source) => oern(source, ...nextSources);
    }
  `
  project(t, oernOk, {}, cfg)('check', 0)

  // 3. share: handleReset boolean === true/false narrowing + rest tuple + SafeSubscriber self_temp + object literal context
  const shareOk = `
    interface O<T> { subscribe(s: any): any; }
    interface Observer<T> { next: (value: T) => void; error: (err: any) => void; complete: () => void; }
    interface SubLike<T> { next(v: T): void; error(e: any): void; complete(): void; }
    type In<T> = O<T> | Iterable<T>;
    declare class Sub { unsubscribe(): void; }
    declare class SafeSubscriber<T> extends Sub {
      constructor(observerOrNext?: Partial<Observer<T>> | ((value: T) => void) | null, error?: ((e?: any) => void) | null, complete?: (() => void) | null);
    }
    declare function innerFrom<T>(input: In<T>): O<T>;
    function handleReset<T extends unknown[] = never[]>(reset: () => void, on: boolean | ((...args: T) => In<any>), ...args: T): Sub | undefined {
      if (on === true) { reset(); return; }
      if (on === false) { return; }
      const onSubscriber = new SafeSubscriber({ next: () => { onSubscriber.unsubscribe(); reset(); } });
      return innerFrom(on(...args)).subscribe(onSubscriber);
    }
    export function useShare<T>(dest: SubLike<T>, on0: boolean | (() => In<any>), on1: boolean | ((e: any) => In<any>), err: any) {
      let connection: SafeSubscriber<T> | undefined;
      connection = new SafeSubscriber({ next: (value) => dest.next(value), error: (e) => dest.error(e), complete: () => dest.complete() });
      handleReset(() => {}, on0);
      handleReset(() => {}, on1, err);
      return connection;
    }
  `
  project(t, shareOk, {}, cfg)('check', 0)

  // Negative: handleReset rejects mismatched rest argument arity
  const shareBadArity = `
    interface O<T> { subscribe(s: any): any; }
    type In<T> = O<T> | Iterable<T>;
    declare function handleReset<T extends unknown[] = never[]>(reset: () => void, on: boolean | ((...args: T) => In<any>), ...args: T): void;
    export function f(on: boolean | ((e: number) => In<any>)) { handleReset(() => {}, on); }
  `
  project(t, shareBadArity, {}, cfg)('check', 2)

  // Negative: direct self-reference inside non-callback object literal property is not enabled by self_temp
  const selfDirectBad = `
    declare class Box<T> { constructor(o: { v: T }); }
    export function f() { const b = new Box({ v: b }); return b; }
  `
  project(t, selfDirectBad, {}, cfg)('check', 2)

  // Negative: boolean narrowing keeps remaining false literal and rejects non-matching branch
  const boolNarrowBad = `
    export function f(x: boolean | number): number {
      if (x === true) return 1;
      return x;
    }
  `
  project(t, boolNarrowBad, {}, cfg)('check', 1)

  // 4. shareReplay: explicit generic arg object-literal context + zero-arg arrow returning new ReplaySubject
  const srOk = `
    interface O<T> { value: T; }
    interface SubjectLike<T> { next(v: T): void; error(e: any): void; complete(): void; subscribe(o: any): any; }
    declare class Subject<T> implements SubjectLike<T> { next(v: T): void; error(e: any): void; complete(): void; subscribe(o: any): any; }
    declare class ReplaySubject<T> extends Subject<T> { constructor(_bufferSize?: number, _windowTime?: number, _tp?: any); }
    interface ShareConfig<T> { connector?: () => SubjectLike<T>; resetOnError?: boolean; resetOnComplete?: boolean; resetOnRefCountZero?: boolean; }
    interface Unary<T, R> { (s: T): R; }
    interface Op<T, R> extends Unary<O<T>, O<R>> {}
    interface Mono<T> extends Op<T, T> {}
    declare function share<T>(): Mono<T>;
    declare function share<T>(options: ShareConfig<T>): Mono<T>;
    export function shareReplay<T>(bufferSize: number, windowTime?: number, scheduler?: any): Mono<T> {
      let refCount = false;
      return share<T>({ connector: () => new ReplaySubject(bufferSize, windowTime, scheduler), resetOnError: true, resetOnComplete: false, resetOnRefCountZero: refCount });
    }
  `
  project(t, srOk, {}, cfg)('check', 0)

  // Negative: wrong connector return class still rejected
  const srBad = `
    interface SubjectLike<T> { next(v: T): void; }
    declare class Wrong { foo(): void; }
    interface ShareConfig<T> { connector?: () => SubjectLike<T>; }
    declare function share<T>(options: ShareConfig<T>): T;
    export function f<T>() { return share<T>({ connector: () => new Wrong() }); }
  `
  project(t, srBad, {}, cfg)('check', 1)

  // 5. switchScan: mixed annotated/unannotated arrow parameters inside generic overload inference
  const ssOk = `
    interface O<T> { subscribe(s: any): any; }
    interface Sub<T> { next(v: T): void; }
    type In<T> = O<T> | Iterable<T>;
    type ObsVal<O> = O extends In<infer T> ? T : never;
    type Op<T, R> = (source: O<T>) => O<R>;
    declare function operate<T, R>(init: (liftedSource: O<T>, subscriber: Sub<R>) => (() => void) | void): Op<T, R>;
    declare function switchMap<T, O extends In<any>>(project: (value: T, index: number) => O): Op<T, ObsVal<O>>;
    declare function switchMap<T, R, O extends In<any>>(project: (value: T, index: number) => O, resultSelector: (outerValue: T, innerValue: ObsVal<O>, outerIndex: number, innerIndex: number) => R): Op<T, R>;
    export function switchScan<T, R, O extends In<any>>(accumulator: (acc: R, value: T, index: number) => O, seed: R): Op<T, ObsVal<O>> {
      return operate((source, subscriber) => {
        let state = seed;
        switchMap(
          (value: T, index) => accumulator(state, value, index),
          (_, innerValue) => ((state = innerValue), innerValue)
        )(source).subscribe(subscriber);
        return () => { state = null!; };
      });
    }
  `
  project(t, ssOk, {}, cfg)('check', 0)

  // Negative: incompatible annotated arrow parameter type rejected
  const ssBad = `
    declare function run<T>(f: (v: T, i: number) => T): T;
    export function f() { return run((v: number, i) => v + i.length); }
  `
  project(t, ssBad, {}, cfg)('check', 2)
})

test('wave2 review fixes: soundness regressions from 2-model audit', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['src/**/*.ts'] }

  // Astra MF-1 + Neon MF-5: Derived<T> extends Base<string> must not match typeof Base
  const derivedBaseBad = `
    class Base<T> { x!: T; constructor(v: T) {} }
    class Derived<T> extends Base<string> { constructor(v: string) { super(v); } }
    declare function take(C: typeof Base): void;
    export function f() { take(Derived); }
  `
  project(t, derivedBaseBad, {}, cfg)('check', 2)

  // Neon MF-6: intersection target with optional property must reject conflicting property on source
  project(t, 'type T = { a: number } & { opt?: number }; export const x: T = { a: 1, opt: "bad" };', {}, cfg)('check', 1)
  // Adjacent positive: matching optional property or undefined passes
  project(t, 'type T = { a: number } & { opt?: number }; declare const s: { a: number; opt?: number }; export const x: T = s;', {}, cfg)('check', 0)

  // Astra MF-2: ObservedValueOf<O> where O extends In<any> widens on read, NOT on write
  const obsReadOk = `
    interface O<T> { v: T; }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    export function f<T extends In<any>>(x: Val<T>): string { return x; }
  `
  project(t, obsReadOk, {}, cfg)('check', 0)
  const obsWriteBad = `
    interface O<T> { v: T; }
    type In<T> = O<T> | Iterable<T>;
    type Val<T> = T extends In<infer V> ? V : never;
    export function f<T extends In<any>>(x: number): Val<T> { return x; }
  `
  project(t, obsWriteBad, {}, cfg)('check', 2)

  // Neon MF-3: conditional rest-parameter extraction requires compatible result types
  const condRestBad = `
    type Bad<X, Y extends readonly any[]> = ((arg: X, ...rest: Y) => number) extends (...args: infer U) => string ? U : never;
    export function f<T, A extends readonly unknown[]>(x: [T, ...A]): Bad<T, A> { return x; }
  `
  project(t, condRestBad, {}, cfg)('check', 2)

  // Astra MF-3: non-distributive conditional [T] extends [string] must not distribute unions
  const nonDistBad = `
    type Box<T> = [T] extends [string] ? "yes" : "no";
    export function f(x: Box<string | number>): "yes" { return x; }
  `
  project(t, nonDistBad, {}, cfg)('check', 2)

  // Neon MF-7: { ...x, a: "bad" } must not silently satisfy generic T extends { a: number }
  const spreadBad = `
    export function f<T extends { a: number }>(x: T): T { return { ...x, a: "bad" }; }
  `
  project(t, spreadBad, {}, cfg)('check', 2)

  // Neon SF-3: direct self-reference inside spread or computed property name is not enabled by self_temp
  project(t, 'declare class Box<T> { constructor(o: any); } export function f() { const b = new Box({ ...b }); return b; }', {}, cfg)('check', 2)
  project(t, 'declare class Box<T> { constructor(o: any); } export function f() { const b = new Box({ [b]: () => {} }); return b; }', {}, cfg)('check', 2)

  // SF-6: without/guard narrows literal true out of true | "x"
  project(t, 'export function f(x: true | "ok"): "ok" { if (x === true) return "ok"; return x; }', {}, cfg)('check', 0)
  project(t, 'export function f(x: true | "ok"): true { if (x === true) return true; return x; }', {}, cfg)('check', 1)

  // LiteralUnion<T, string> = T | (string & { _?: never }) accepts string while rejecting conflicting object property
  project(t, 'type LU = "a" | (string & { _?: never }); export function f(s: string): LU { return s; }', {}, cfg)('check', 0)
  project(t, 'type T = { a: number } & { _?: never }; export const x: T = { a: 1, _: "bad" };', {}, cfg)('check', 1)
})

test('wave2 jose and immer narrowing fixes', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true } }

  // jose: if (iv) { use(iv); } else { iv = gen(); } use(iv);
  project(t, 'function use(x: Uint8Array) {} function gen(): Uint8Array { return new Uint8Array(1); } export function f(iv: Uint8Array | undefined) { if (iv) { use(iv); } else { iv = gen(); } use(iv); }', {}, cfg)('check', 0)
  // negative: when else does not assign iv, iv remains possibly undefined
  project(t, 'function use(x: Uint8Array) {} export function f(iv: Uint8Array | undefined) { if (iv) { use(iv); } else { console.log("skip"); } use(iv); }', {}, cfg)('check', 1)
  // negative: when then reassigns iv back to undefined, exit types do not agree
  project(t, 'function use(x: Uint8Array) {} function gen(): Uint8Array { return new Uint8Array(1); } export function f(iv: Uint8Array | undefined) { if (iv) { iv = undefined; } else { iv = gen(); } use(iv); }', {}, cfg)('check', 1)

  // jose: (m && !m.has(alg)) || (!m && alg.startsWith("P"))
  project(t, 'export function g(alg: string, m?: Set<string>) { if ((m && !m.has(alg)) || (!m && alg.startsWith("P"))) return true; return false; }', {}, cfg)('check', 0)
  // negative: calling m.has(alg) without guarding m must fail closed (rc=2)
  project(t, 'export function g(alg: string, m?: Set<string>) { if (!m.has(alg)) return true; return false; }', {}, cfg)('check', 2)

  // immer: predicate on optional chain narrows non-null property access
  project(t, 'const isBool = (x: any): x is boolean => typeof x === "boolean"; class C { set(v: boolean) {} constructor(cfg?: { autoFreeze?: boolean }) { if (isBool(cfg?.autoFreeze)) this.set(cfg!.autoFreeze); } }', {}, cfg)('check', 0)
  // negative: predicate on broader union narrows to predicate type only (boolean, not boolean | string)
  project(t, 'const isBool = (x: any): x is boolean => typeof x === "boolean"; class C { set(v: boolean) {} constructor(cfg?: { autoFreeze?: boolean | string }) { if (isBool(cfg?.autoFreeze)) this.set(cfg!.autoFreeze); } }', {}, cfg)('check', 0)
  project(t, 'const isBool = (x: any): x is boolean => typeof x === "boolean"; class C { set(v: number) {} constructor(cfg?: { autoFreeze?: boolean | string }) { if (isBool(cfg?.autoFreeze)) this.set(cfg!.autoFreeze); } }', {}, cfg)('check', 1)

  // immer: Array[PROTOTYPE].slice.call(arr) for both any and any[]
  project(t, 'const PROTOTYPE = "prototype"; export function f(base: any) { if (Array.isArray(base)) return Array[PROTOTYPE].slice.call(base); }', {}, cfg)('check', 0)
  project(t, 'const PROTOTYPE = "prototype"; export function f(base: any[]) { return Array[PROTOTYPE].slice.call(base); }', {}, cfg)('check', 0)

  // immer: unique symbol index lookup inside intersection record
  project(t, 'const S: unique symbol = Symbol.for("s"); type D<B, T = { flag: boolean }> = { [S]: T } & B; export function f<T extends object>(p: D<T>) { p[S].flag = true; }', {}, cfg)('check', 0)
  project(t, 'const S: unique symbol = Symbol.for("s"); type D<B, T = { flag: boolean }> = { [S]: T } & B; export function f<T extends object>(p: D<T>) { p[S].flag = "bad"; }', {}, cfg)('check', 1)
})

test('intersection with all-optional record still rejects conflicting properties', t => {
  project(t, 'type T = { a: number } & { x?: number }; const ok1: T = { a: 1 }; const ok2: T = { a: 1, x: 2 };')('check', 0, '--v2')
  const bad = project(t, 'type T = { a: number } & { x?: number }; const bad: T = { a: 1, x: "bad" };')('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])
})

test('shadowed undefined does not narrow optional-chain inequality guard', t => {
  const src = 'function f(x: { p: number } | undefined, undefined: number) { if (x?.p !== undefined) return x.p; }'
  const res = project(t, src)('check', 1, '--v2', '--json')
  assert.ok(res.reports.length >= 1)
})

test('function is rejected for all-optional weak record without common properties', t => {
  const res = project(t, 'declare const f: () => void; const x: { tag?: string } = f;')('check', 1, '--v2', '--json')
  assert.deepEqual(res.reports.map(r => r.code), [2559])
  const arrow = project(t, 'const x: { tag?: string } = () => {};')('check', 1, '--v2', '--json')
  assert.deepEqual(arrow.reports.map(r => r.code), [2559])
})

test('lint preserves custom intersection members on URLSearchParams', t => {
  const domConfig = { compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, types: [] } }
  const floating = project(t, 'declare const p: URLSearchParams & { flush(): Promise<void> }; p.flush();', {}, domConfig)('lint', 1, '--json')
  assert.equal(floating.stats.Unsupported, 0)
  assert.deepEqual(floating.reports.map(r => r.ruleId), ['no-floating-promises'])
  const clean = project(t, 'declare const p: URLSearchParams & { flush(): Promise<void> }; p.append("a", "b");', {}, domConfig)('lint', 0, '--json')
  assert.equal(clean.stats.Unsupported, 0)
})

test('Parameters rejects non-integer numeric literal index', t => {
  const src = 'type P = Parameters<(a: string, b: number) => void>[1.5]; const x: P = 42;'
  const res = project(t, src)('check', 2, '--v2', '--json')
  assert.equal(res.stats.Unsupported, 1)
})

test('class static optional property is not assignable to required record property', t => {
  const res = project(t, 'class C { static x?: number; } const r: { x: number } = C;')('check', 2, '--v2', '--json')
  assert.equal(res.stats.Unsupported, 1)
})

test('deferred local async function without return infers Promise<void>', t => {
  const src = [
    'declare function useResource(dispose: () => Promise<void>): number;',
    'function make() {',
    '  async function dispose() { await Promise.resolve(); }',
    '  return useResource(dispose);',
    '}',
  ].join('\n')
  assert.equal(project(t, src)('check', 0, '--v2', '--json').stats.Independent, 1)
  const syncSrc = [
    'function make() {',
    '  function dispose() { const x = 1; }',
    '  const p: Promise<void> = dispose();',
    '  return p;',
    '}',
  ].join('\n')
  assert.deepEqual(project(t, syncSrc)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('async IIFE in generic PromiseLike constructor inherits awaited contextual type', t => {
  const src = [
    'class Box<T> { value: T; constructor(value: T) { this.value = value; } }',
    'class BoxAsync<T> implements PromiseLike<Box<T>> {',
    '  private _promise: Promise<Box<T>>;',
    '  constructor(res: Promise<Box<T>>) { this._promise = res; }',
    '  then<A, B>(ok?: (res: Box<T>) => A | PromiseLike<A>, bad?: (reason: unknown) => B | PromiseLike<B>): PromiseLike<A | B> {',
    '    return this._promise.then(ok, bad);',
    '  }',
    '  static wrap<R>(fn: () => Promise<R>): () => BoxAsync<R> {',
    '    return () => new BoxAsync((async () => { return new Box(await fn()); })());',
    '  }',
    '}',
  ].join('\n')
  assert.equal(project(t, src)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('generic class inheritance preserves instanceof narrowing and constructor parameter identity', t => {
  const src = [
    'export type BaseAny = Base<any, any>;',
    'export abstract class Base<A = any, B = any> { readonly _a: A; constructor(a: A) { this._a = a; } }',
    'export class Sub<S = any> extends Base<S, any> { get shape(): S { return this._a; } }',
    'function inspect(x: BaseAny): any {',
    '  if (x instanceof Sub) { return x.shape; }',
    '  return x;',
    '}',
  ].join('\n')
  assert.equal(project(t, src)('check', 0, '--v2', '--json').stats.Independent, 1)

  const ctorImpl = [
    'type ErrCtor = new (msg: string) => Error;',
    'interface Opts { errCtor?: ErrCtor }',
    'interface Query<T> { run(opt?: Opts | Opts["errCtor"]): Promise<T>; }',
    'class QueryImpl<T> implements Query<T> {',
    '  async run(opt?: Opts | Opts["errCtor"]): Promise<T> { return undefined as any; }',
    '}',
  ].join('\n')
  assert.equal(project(t, ctorImpl)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('mapped types over literal unions preserve open indexed access and optional handler callbacks', t => {
  const honoPattern = [
    'type Keys = "json" | "query" | "body";',
    'type Targets = { [K in Keys]: unknown };',
    'type Validated<T extends Targets> = { [K in Keys]: [T[K]] extends [never] ? never : K }[Keys];',
    'type Wrap<X> = { raw: X };',
    'export type Mapped<T extends Targets> = {',
    '  [K in Validated<T>]: K extends "json" | "body" ? Wrap<T[K]> : Wrap<T[K]>;',
    '};',
  ].join('\n')
  assert.equal(project(t, honoPattern)('check', 0, '--v2', '--json').stats.Independent, 1)

  const visitPattern = [
    'interface ObjNode { _def: { type: "object" }; partial(): ObjNode; }',
    'interface StrNode { _def: { type: "string" }; }',
    'type AnyNode = ObjNode | StrNode;',
    'type Kind = "object" | "string";',
    'type NodeOf<K extends Kind> = [Extract<AnyNode, { _def: { type: K } }>] extends [never] ? AnyNode : Extract<AnyNode, { _def: { type: K } }>;',
    'export type Handlers = { [K in Kind]?: (node: NodeOf<K>, rewritten: boolean) => AnyNode };',
  ].join('\n')
  assert.equal(project(t, visitPattern)('check', 0, '--v2', '--json').stats.Independent, 1)
})

test('wave2 merge: zod narrowing, spread, switch never, Pick, construct, and pipe/union inference', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'bundler', noEmit: true } }

  // json.items = { anyOf: prefixItems }; json.items.anyOf!.push(rest);
  const itemsOk = [
    'type JSONSchema = { anyOf?: JSONSchema[]; items?: boolean | JSONSchema | JSONSchema[]; };',
    'export function f(json: JSONSchema, prefixItems: JSONSchema[], rest: JSONSchema) {',
    '  json.items = { anyOf: prefixItems };',
    '  json.items.anyOf!.push(rest);',
    '}',
  ].join('\n')
  project(t, itemsOk, {}, cfg)('check', 0, '--v2')
  project(t, itemsOk.replace('json.items = { anyOf: prefixItems };', ''), {}, cfg)('check', 2, '--v2')
  project(t, itemsOk.replace('json.items = { anyOf: prefixItems };', 'json.items = true;'), {}, cfg)('check', 2, '--v2')

  // [...x] after truthiness narrowing on union containing TYPE_INDEXED with Set<T> | undefined default_type
  const spreadUnionOk = [
    'interface A { _zod: { values?: Set<string> } }',
    'interface B { _zod: { values?: Set<number> } }',
    'type U = A | B;',
    'export function f(x: U) {',
    '  const kv = x._zod.values;',
    '  if (kv) { const arr = [...kv]; return arr; }',
    '  return [];',
    '}',
  ].join('\n')
  project(t, spreadUnionOk, {}, cfg)('check', 0, '--v2')
  project(t, spreadUnionOk.replace('if (kv) { const arr = [...kv]; return arr; }', 'const arr = [...kv]; return arr;'), {}, cfg)('check', 2, '--v2')

  // Exhaustive discriminated union switch default narrows to never
  const switchOk = [
    'type Check = { check: "a"; a: string } | { check: "b"; b: number };',
    'export function f(def: Check): string {',
    '  switch (def.check) {',
    '    case "a": return def.a;',
    '    case "b": return String(def.b);',
    '    default: { void (def satisfies never); return ""; }',
    '  }',
    '}',
  ].join('\n')
  project(t, switchOk, {}, cfg)('check', 0, '--v2')
  project(t, switchOk.replace('    case "b": return String(def.b);\n', ''), {}, cfg)('check', 2, '--v2')

  // Pick<T, U[number]> where U extends readonly (keyof T)[]
  const pickTuple = 'export function pickKeys<T extends object, U extends readonly (keyof T)[]>(obj: Pick<T, U[number]>): Pick<T, U[number]> { return obj; }'
  project(t, pickTuple, {}, cfg)('check', 0, '--v2')
  project(t, pickTuple.replace('readonly (keyof T)[]', 'readonly string[]'), {}, cfg)('check', 2, '--v2')

  // Construct inference: SchemaClass<T> = { new (def: T["_zod"]["def"]): T }
  const ctorOk = [
    'interface Def { type: "str" }',
    'interface S { _zod: { def: Def } }',
    'type Ctor<T extends S> = { new (def: T["_zod"]["def"]): T };',
    'declare function make<T extends S>(C: Ctor<T>, def: T["_zod"]["def"]): T;',
    'interface StrSchema extends S { _zod: { def: Def } }',
    'declare const StrSchema: { new (def: Def): StrSchema };',
    'export const s: StrSchema = make(StrSchema, { type: "str" });',
  ].join('\n')
  project(t, ctorOk, {}, cfg)('check', 0, '--v2')
  project(t, ctorOk.replace('declare const StrSchema: { new (def: Def): StrSchema };', 'declare const StrSchema: { new (def: number): StrSchema };'), {}, cfg)('check', 2, '--v2')

  // Fresh object literal against 2-arg deferred alias
  const deferredObj = [
    'type Opts<A, B = string> = { a: A; b?: B } & { extra?: boolean };',
    'declare function take(o: Opts<number, string>): void;',
    'export function f() { take({ a: 1, b: "ok", extra: true }); }',
  ].join('\n')
  project(t, deferredObj, {}, cfg)('check', 0, '--v2')
  project(t, deferredObj.replace('a: 1', 'a: "bad"'), {}, cfg)('check', 1, '--v2')

  // union([this, arg]) tuple-vs-array contextual check
  const unionPair = [
    'interface Base { kind: string }',
    'declare function union<T extends readonly Base[]>(items: T): T;',
    'export function pair<A extends Base, B extends Base>(a: A, b: B) { return union([a, b]); }',
  ].join('\n')
  project(t, unionPair, {}, cfg)('check', 0, '--v2')
  project(t, unionPair.replace('union([a, b])', 'union([a, 123])'), {}, cfg)('check', 1, '--v2')

  // Negative without(): undefined | "a" | "b" | "c" is not assignable to "a" | "b" | "c"
  project(t, 'type U = "a" | "b" | "c"; export function f(x: U | undefined): U { return x; }', {}, cfg)('check', 1, '--v2')
})

test('wave2 merge: Hono coinductive variance independence keeps leaf parameter checks sound', t => {
  const cfg = { compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true } }

  // Positive: recursive-only references to BP/CP allow Hono<E, S, BP> -> Hono<E>
  const honoOk = [
    'interface Env { Variables?: Record<string, unknown> }',
    'interface Schema {}',
    'interface HandlerInterface<E extends Env, M extends string, S extends Schema, BP extends string, CP extends string> {',
    '  <P extends string = CP>(h: (e: E) => void): HonoBase<E, S, BP, CP>;',
    '}',
    'class HonoBase<E extends Env = Env, S extends Schema = {}, BP extends string = "/", CP extends string = BP> {',
    '  get!: HandlerInterface<E, "get", S, BP, CP>;',
    '  notFound = (h: (e: E) => void): HonoBase<E, S, BP, CP> => this as any;',
    '  basePath = <Sub extends string>(p: Sub): HonoBase<E, S, `${BP}${Sub}`, `${BP}${Sub}`> => this as any;',
    '}',
    'class Hono<E extends Env = Env, S extends Schema = {}, BP extends string = "/"> extends HonoBase<E, S, BP> {}',
    'declare function f<E extends Env>(h: Hono<E>): void;',
    'export function g<E extends Env, S extends Schema, BP extends string = "/">(app: Hono<E, S, BP>) { f(app); }',
  ].join('\n')
  project(t, honoOk, {}, cfg)('check', 0, '--v2')

  // Negative: leaf field `readonly path!: BP` breaks independence and must NOT be accepted
  const honoBadField = honoOk.replace(
    '  basePath = <Sub extends string>(p: Sub): HonoBase<E, S, `${BP}${Sub}`, `${BP}${Sub}`> => this as any;',
    '  readonly path!: BP;',
  )
  assert.notEqual(project(t, honoBadField, {}, cfg)('check', 2, '--v2', '--json').stats.Unsupported, 0)

  // Negative: non-generic parameter mentioning BP directly breaks independence
  const honoBadParam = honoOk.replace(
    '  basePath = <Sub extends string>(p: Sub): HonoBase<E, S, `${BP}${Sub}`, `${BP}${Sub}`> => this as any;',
    '  param!: (k: BP) => string;',
  )
  assert.notEqual(project(t, honoBadParam, {}, cfg)('check', 2, '--v2', '--json').stats.Unsupported, 0)
})

test('v2 resolves compilerOptions.types via package.json exports, DT scoped mangling, and blocks traversal', t => {
  const baseOpts = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true }

  // 1. Direct subpath file (e.g. node_modules/vite/client.d.ts)
  project(t, 'export const x: string = VITE_CLIENT_ENV;', {
    'node_modules/vite/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 0, '--v2')

  // 2. package.json exports object { types }
  project(t, 'export const x: string = VITE_CLIENT_ENV;', {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': { types: './types/client.d.ts' } } }),
    'node_modules/vite/types/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 0, '--v2')

  // 3. package.json exports string target
  project(t, 'export const x: string = VITE_CLIENT_ENV;', {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': './types/client.d.ts' } }),
    'node_modules/vite/types/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 0, '--v2')

  // 4. package.json exports nested import.types condition
  project(t, 'export const x: string = VITE_CLIENT_ENV;', {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': { import: { types: './types/client.d.ts' } } } }),
    'node_modules/vite/types/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 0, '--v2')

  // 4b. root conditional exports without "." key
  project(t, 'export const x: string = ROOT_COND_ENV;', {
    'node_modules/root-cond/package.json': JSON.stringify({ name: 'root-cond', exports: { types: './dist/index.d.ts', import: './dist/index.js' } }),
    'node_modules/root-cond/dist/index.d.ts': 'declare const ROOT_COND_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['root-cond'] } })('check', 0, '--v2')

  // 4c. root string exports
  project(t, 'export const x: string = ROOT_STR_ENV;', {
    'node_modules/root-str/package.json': JSON.stringify({ name: 'root-str', exports: './index.d.ts' }),
    'node_modules/root-str/index.d.ts': 'declare const ROOT_STR_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['root-str'] } })('check', 0, '--v2')

  // 4d. exports takes precedence over direct file
  project(t, 'export const x: number = EXPORTED_NUM;', {
    'node_modules/prio/package.json': JSON.stringify({ name: 'prio', exports: { './sub': { types: './dist/sub.d.ts' } } }),
    'node_modules/prio/sub.d.ts': 'declare const EXPORTED_NUM: string;',
    'node_modules/prio/dist/sub.d.ts': 'declare const EXPORTED_NUM: number;',
  }, { compilerOptions: { ...baseOpts, types: ['prio/sub'] } })('check', 0, '--v2')

  // 4e. conditional exports respect JSON declaration order (require before import)
  project(t, 'export const x: number = COND_ORDER_VAL;', {
    'node_modules/cond-order/package.json': JSON.stringify({
      name: 'cond-order',
      exports: {
        '.': {
          require: { types: './cjs.d.ts' },
          import: { types: './esm.d.ts' },
        },
      },
    }),
    'node_modules/cond-order/cjs.d.ts': 'declare const COND_ORDER_VAL: number;',
    'node_modules/cond-order/esm.d.ts': 'declare const COND_ORDER_VAL: string;',
  }, { compilerOptions: { ...baseOpts, types: ['cond-order'] } })('check', 0, '--v2')

  // 5. Negative: type error against resolved exports declaration is still caught (TS2322)
  const bad = project(t, 'export const x: number = VITE_CLIENT_ENV;', {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': { types: './types/client.d.ts' } } }),
    'node_modules/vite/types/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 1, '--v2', '--json')
  assert.deepEqual(bad.reports.map(r => r.code), [2322])

  // 6. Negative: path traversal in package.json exports is rejected
  const traversal = project(t, 'export const x: number = 1;', {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': { types: '../escape.d.ts' } } }),
    'node_modules/escape.d.ts': 'declare const ESCAPED: string;',
  }, { compilerOptions: { ...baseOpts, types: ['vite/client'] } })('check', 2, '--v2', '--json')
  assert.equal(traversal.stats.Unsupported, 1)
  assert.match(traversal.stats.DeclineReasons.join(' '), /unresolved compilerOptions\.types entry 'vite\/client'/)

  // 7. Scoped package resolved via DefinitelyTyped mangling (@types/testing-library__jest-dom)
  project(t, 'export const x: string = JEST_DOM_FLAG;', {
    'node_modules/@types/testing-library__jest-dom/index.d.ts': 'declare const JEST_DOM_FLAG: string;',
  }, { compilerOptions: { ...baseOpts, types: ['@testing-library/jest-dom'] } })('check', 0, '--v2')

  // 8. Combined Solid/Vite compilerOptions with .tsx + node + vite/client + DT scoped package
  const solidCfg = {
    compilerOptions: {
      ...baseOpts,
      skipLibCheck: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      jsx: 'preserve',
      jsxImportSource: 'solid-js',
      types: ['node', 'vite/client', '@testing-library/jest-dom'],
    },
    include: ['src/**/*'],
  }
  const solidFiles = {
    'node_modules/@types/node/index.d.ts': '/// <reference path="async_hooks.d.ts" />\n',
    'node_modules/@types/node/async_hooks.d.ts': `declare module "async_hooks" {
  class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
  }
}
declare module "node:async_hooks" { export * from "async_hooks"; }`,
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', exports: { './client': { types: './types/client.d.ts' } } }),
    'node_modules/vite/types/client.d.ts': 'declare const VITE_CLIENT_ENV: string;',
    'node_modules/@types/testing-library__jest-dom/index.d.ts': 'declare const JEST_DOM_FLAG: string;',
    'src/App.tsx': 'export const label: string = VITE_CLIENT_ENV + JEST_DOM_FLAG;',
  }
  const mainSrc = [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'const storage = new AsyncLocalStorage<string>();',
    'const xs: number[] = [1, 2];',
    'const first: number | undefined = xs[0];',
    'export const ok = [storage.getStore(), first, VITE_CLIENT_ENV, JEST_DOM_FLAG];',
  ].join('\n')
  project(t, mainSrc, solidFiles, solidCfg)('check', 0, '--v2')
})

/* 行番号の索引は改行だけを飛び飛びに探し、256バイトの窓で進む。改行の種類と
   窓の境界をまたいでも、行と桁が素朴な数え方と一致することを確かめる。 */
for (const row of readFileSync(join(import.meta.dirname, 'lines.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [newline, padding, bom, order, wide, files] = row.split('\t')
  test(`diagnostic positions ${row}`, t => {
    const breaks = { lf: ['\n'], crlf: ['\r\n'], cr: ['\r'], mixed: ['\n', '\r\n', '\r'] }[newline]
    const widths = { short: [0, 3, 1], window: [252, 253, 254, 255, 256, 257, 508, 509], long: [700, 1, 1300] }[padding]
    let used = 0
    const end = () => breaks[used++ % breaks.length]
    const filler = () => widths.map(n => (n < 2 ? ' '.repeat(n) : '/'.repeat(n)) + end()).join('')
    const lead = wide === 'astral' ? '/*𝒳é*/ ' : ''
    const late = order === 'backward'
    let source = 'export {}' + end() + filler()
    if (late) source += lead + 'const v: Late = { a: "x" };' + end() + filler() + 'interface Late { a: number }' + end()
    source += filler() + lead + 'const e: number = "x";' + end() + filler() + lead + 'const f: string = 1;' + end()
    const offsets = [late ? source.indexOf('a: "x"') : -1, source.indexOf('e: number ='), source.indexOf('f: string =')]
      .filter(offset => offset >= 0)
    const expected = offsets.map(offset => {
      const lines = source.slice(0, offset).split(/\r\n|\r|\n/)
      return `${lines.length}:${lines.at(-1).length + 1}`
    })
    const others = {}
    if (files === 'pooled')
      for (let i = 0; i < 12; i++) others[`src/other${i}.ts`] = `export const n${i}: number = [${i}].length;`
    const run = cliProject(t, (bom === 'present' ? '\ufeff' : '') + source, others)
    const { reports, stats } = run('check', 1, '--json')
    assert.equal(stats.Unsupported, 0)
    assert.deepEqual(reports.map(r => `${r.line}:${r.column}`).sort(), expected.sort())
  })
}

/* unionの重複除去は id mod 4096 のビット表で線形探索を省き、リテラルの基底型の
   検索は1回にまとめる。重複や基底型を含んでも受理する値は変わらない。 */
test('large literal unions keep their members after deduplication', t => {
  const names = Array.from({ length: 200 }, (_, i) => `'k${i}'`)
  const source = `type A = ${names.join(' | ')};
type B = A | ${names.slice(0, 70).join(' | ')} | A;
type W = B | string;
const first: B = 'k0';
const last: B = 'k199';
const open: W = 'anything';
const bad: B = 'k200';
const wrong: W = 1;
export {};`
  const { reports, stats } = cliProject(t, source)('check', 1, '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => `${r.line}:${r.code}`), ['7:2322', '8:2322'])
})

/* ビット表は id mod 4096 なので、別の型でもビットが一致すれば線形探索で確かめる
   必要がある。間に4000個のリテラルを置き、ビットが衝突するunionを作る。 */
test('union members whose ids collide in the dedup filter are all kept', t => {
  const literals = (prefix, count) => Array.from({ length: count }, (_, i) => `'${prefix}${i}'`).join(' | ')
  const reads = Array.from({ length: 100 }, (_, i) => `export const a${i}: C = 'a${i}'; export const b${i}: C = 'b${i}';`)
  const source = [`export type A = ${literals('a', 100)};`, `export type F = ${literals('f', 4000)};`,
    `export type B = ${literals('b', 100)};`, 'type C = A | B;', ...reads, "export const bad: C = 'f0';"].join('\n')
  const { reports, stats } = cliProject(t, source)('check', 1, '--json')
  assert.equal(stats.Unsupported, 0)
  assert.deepEqual(reports.map(r => `${r.line}:${r.code}`), [`${source.split('\n').length}:2322`])
})

/* wave2の回帰。wave2.casesの期待値はすべてtscの出力と突き合わせて作った。`//// 表/名前 ! 行:桁:コード,… {compilerOptions}`の形で、
   `!`がなければ診断なし、`// @file`で複数ファイルに分かれる。辞退も失敗として扱う。
   `?`はtscが診断を出すケースで、判定できずに辞退してもよいが、合格や別の診断にしてはならない。 */
{
  const tables = new Map()
  for (const entry of readFileSync(join(import.meta.dirname, 'wave2.cases'), 'utf8').split(/^\/\/\/\/ /m).slice(1)) {
    const [, name, mark, want = '', options = '{}'] = /^(\S+)(?: ([!?]) (\S+))?(?: (\{.*\}))?\r?\n/.exec(entry)
    const files = {}
    let current = 'src/main.ts'
    for (const line of entry.slice(entry.indexOf('\n') + 1).split(/\r?\n/)) {
      const file = /^\/\/ @file (\S+)/.exec(line)
      if (file) current = file[1]
      else files[current] = (files[current] ?? '') + line + '\n'
    }
    const table = name.split('/')[0]
    if (!tables.has(table)) tables.set(table, [])
    tables.get(table).push({ name, mayDecline: mark === '?', want: want.split(',').filter(Boolean), options: JSON.parse(options), files })
  }
  for (const [table, cases] of tables)
    test(`wave2 cases agree with tsc: ${table}`, t => {
      for (const { name, mayDecline, want, options, files } of cases) {
        const compilerOptions = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [], noEmit: true, skipLibCheck: true, ...options }
        const { 'src/main.ts': source = '', ...others } = files
        const dir = projectDirectory(t, source, others, { compilerOptions, include: ['src'] })
        const result = spawnSync(bin, ['check', '-p', dir, '--json'], { encoding: 'utf8' })
        if (mayDecline && result.status === 2) continue
        assert.equal(result.status, want.length ? 1 : 0, `${name}: ${result.stderr}${result.stdout}`)
        assert.deepEqual(JSON.parse(result.stdout).map(r => `${r.line}:${r.column}:TS${r.code}`).sort(), want, name)
      }
    })
}

/* setTimeoutの戻り値は、型の位置（ReturnType<typeof setTimeout>）と呼び出しで同じ型になる。
   DOMと@types/nodeの有無の組み合わせで、期待値はtscと同じ。 */
{
  const modules = join(import.meta.dirname, '../../../../node_modules')
  const skip = !existsSync(join(modules, '@types/node')) && '@types/node is not installed'
  const timers = 'let t: ReturnType<typeof setTimeout> | undefined;\nt = setTimeout(() => {}, 1);\nclearTimeout(t);\n'
  const rows = [
    ['node', ['ES2022'], timers + 'export const n: NodeJS.Timeout = setTimeout(() => {}, 1);', []],
    ['node', ['ES2022', 'DOM'], timers + 'export const n: NodeJS.Timeout = setTimeout(() => {}, 1);', []],
    ['node', ['ES2022'], timers + 'export const n: number = setTimeout(() => {}, 1);', ['4:2322']],
    ['node', ['ES2022', 'DOM'], timers + 'export const n: number = setTimeout(() => {}, 1);', ['4:2322']],
    ['dom', ['ES2022', 'DOM'], timers + 'export const n: number = setTimeout(() => {}, 1);', []],
    ['dom', ['ES2022', 'DOM'], timers + 'export const n: string = setTimeout(() => {}, 1);', ['4:2322']],
  ]
  for (const [host, lib, source, want] of rows)
    test(`timer handles with ${host} types and ${lib.join('+')} ${want.join() || 'clean'}`, { skip: host === 'node' && skip }, t => {
      const compilerOptions = { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', lib, types: host === 'node' ? ['node'] : [], noEmit: true, skipLibCheck: true }
      const dir = projectDirectory(t, source, {}, { compilerOptions, include: ['src'] })
      if (host === 'node') {
        mkdirSync(join(dir, 'node_modules/@types'), { recursive: true })
        symlinkSync(join(modules, '@types/node'), join(dir, 'node_modules/@types/node'), 'junction')
        if (existsSync(join(modules, 'undici-types')))
          symlinkSync(join(modules, 'undici-types'), join(dir, 'node_modules/undici-types'), 'junction')
      }
      const result = spawnSync(bin, ['check', '-p', dir, '--json'], { encoding: 'utf8' })
      assert.equal(result.status, want.length ? 1 : 0, `${result.stderr}${result.stdout}`)
      assert.deepEqual(JSON.parse(result.stdout).map(r => `${r.line}:${r.code}`), want)
    })
}

/* 呼び出しの連鎖は、受け手の型を1回だけ求める。段ごとに2回求めると、24段で2の24乗回になって終わらない。 */
test('wave2 long call chains are checked in linear time', t => {
  const chain = (links, result) => `export class B { a(): this { return this } n(): number { return 1 } }\ndeclare const b: B;\nexport const r: ${result} = b${'.a()'.repeat(links)}.n();\n`
  for (const [links, result, want] of [[24, 'number', []], [24, 'string', ['3:2322']], [60, 'number', []]]) {
    const dir = projectDirectory(t, chain(links, result), {}, { compilerOptions: { strict: true, target: 'ES2022', types: [], noEmit: true }, include: ['src'] })
    const { status, signal, stdout, stderr } = spawnSync(bin, ['check', '-p', dir, '--json'], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(signal, null, `${links} links did not finish`)
    assert.equal(status, want.length ? 1 : 0, stderr + stdout)
    assert.deepEqual(JSON.parse(stdout).map(r => `${r.line}:${r.code}`), want)
  }
})

/* includeとexcludeのワイルドカードは、パスの要素ごとに照合する。各行は誤りのあるファイルのうち検査されるもの。 */
test('wave2 include and exclude patterns match whole path components', t => {
  const paths = ['src/a.ts', 'src/x/b.ts', 'src/[id]/c.ts', 'src/i/d.ts', 'packages/p/src/e.ts', 'packages/p/src/x/f.ts', 'packages/p/q/src/g.ts', 'src/__tests__/h.ts', 'src/x/__tests__/y/i.ts', 'mysrc/j.ts']
  const rows = [
    [['packages/*/src/**/*.ts'], [], ['packages/p/src/e.ts', 'packages/p/src/x/f.ts']],
    [['**/src/**/*.ts'], ['**/__tests__/**/*'], ['packages/p/q/src/g.ts', 'packages/p/src/e.ts', 'packages/p/src/x/f.ts', 'src/[id]/c.ts', 'src/a.ts', 'src/i/d.ts', 'src/x/b.ts']],
    [['src/[id]/*.ts'], [], ['src/[id]/c.ts']],
    [['src'], ['**/__tests__/**/*', 'src/x'], ['src/[id]/c.ts', 'src/a.ts', 'src/i/d.ts']],
    [['src/?/*.ts'], [], ['src/i/d.ts', 'src/x/b.ts']],
  ]
  for (const [include, exclude, want] of rows) {
    const dir = mkdtempSync(join(tmpdir(), 'pulsec-globs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    for (const path of paths) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), 'export const bad: number = "x";\n')
    }
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', types: [], noEmit: true }, include, exclude }))
    const { stdout, stderr } = spawnSync(bin, ['check', '-p', dir, '--json'], { encoding: 'utf8' })
    const found = JSON.parse(stdout || '[]').map(r => relative(realpathSync(dir), realpathSync(r.fileName)).replaceAll('\\', '/')).sort()
    assert.deepEqual(found, [...want].sort(), `${include} - ${exclude}: ${stderr}`)
  }
})

test('configDir paths cannot silently narrow a project with explicit files', t => {
  // A literal directory must not turn the template into a successful lookup.
  const files = { 'extra/bad.ts': 'const bad: number = "x";', '${configDir}/src/main.ts': 'export {};' }
  for (const override of [
    { include: ['${configDir}/extra/**/*.ts'] },
    { exclude: ['${configDir}/generated'] },
    { files: ['${configDir}/src/main.ts'] },
    { compilerOptions: { paths: { lib: ['${configDir}/lib'] } } },
    ...['baseUrl', 'outDir', 'rootDir'].map(key => ({ compilerOptions: { [key]: '${configDir}/src' } })),
  ]) cliProject(t, '', files, { files: ['src/main.ts'], ...override })('check', 2, '--v2')
})

test('explicit empty exclude overrides the default outDir exclusion', t => {
  const files = { 'src/out/bad.ts': 'const bad: number = "x";' }
  const compilerOptions = { strict: true, types: [], outDir: 'src/out' }
  cliProject(t, '', files, { compilerOptions })('check', 0, '--v2')
  const run = cliProject(t, '', files, { compilerOptions, exclude: [] })
  assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('Node resolution requires a matching module format in both directions', t => {
  for (const mode of ['Node16', 'NodeNext']) {
    for (const [module, moduleResolution] of [[mode, 'Bundler'], ['ESNext', mode]])
      cliProject(t, 'export {};', {}, { compilerOptions: { module, moduleResolution, types: [] } })('check', 2, '--v2')
  }
})

test('NodeNext resolves explicit file extensions and respects package boundaries', t => {
  const compilerOptions = { strict: true, target: 'ES2022', types: [], module: 'NodeNext', moduleResolution: 'NodeNext' }
  const config = { compilerOptions }
  const esm = { 'package.json': '{"type":"module"}' }
  const source = spec => 'import { x } from "' + spec + '"; export const y: number = x;'
  const good = 'export const x = 1;'
  cliProject(t, source('./lib.js'), { ...esm, 'src/lib/index.ts': good }, config)('check', 2, '--v2')
  for (const [js, ts] of [['mjs', 'mts'], ['cjs', 'cts']])
    cliProject(t, source('./lib.' + js), { ...esm, ['src/lib.' + ts]: good }, config)('check', 0, '--v2')

  const pkg = {
    'node_modules/pkg/package.json': JSON.stringify({ exports: {
      '.': { require: { types: './cjs.d.ts' }, import: { types: './esm.d.ts' } },
    } }),
    'node_modules/pkg/cjs.d.ts': 'export declare const x: string;',
    'node_modules/pkg/esm.d.ts': 'export declare const x: number;',
    'node_modules/pkg/private.d.ts': 'export declare const x: number;',
  }
  cliProject(t, source('pkg'), { ...esm, ...pkg }, config)('check', 0, '--v2')
  const cjs = cliProject(t, source('pkg'), { ...pkg, 'package.json': '{"type":"commonjs"}' }, config)
  assert.deepEqual(cjs('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  const bundler = { compilerOptions: { ...compilerOptions, module: 'ESNext', moduleResolution: 'Bundler' } }
  cliProject(t, source('pkg'), pkg, bundler)('check', 0, '--v2')
  for (const options of [config, bundler])
    cliProject(t, source('pkg/private'), { ...esm, ...pkg }, options)('check', 2, '--v2')

  for (const name of ['src/main.ts', 'src/main.mts', 'src/main.cts']) {
    const run = cliProject(t, '', { ...esm, [name]: 'const unused = 1;' }, {
      compilerOptions: { ...compilerOptions, noUnusedLocals: true }, files: [name], include: [],
    })
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [6133])
  }
})

test('jsx substitution prefers tsx before ts and never probes jsx.ts first', t => {
  for (const include of [['src/**/*'], ['src/main.ts']]) {
    cliProject(t, 'import { x } from "./dep.jsx"; export const y: number = x;', {
      'src/dep.jsx.ts': 'export const x = "wrong";',
      'src/dep.ts': 'export const x = "wrong";',
      'src/dep.tsx': 'export const x = 1;',
    }, { include, compilerOptions: { strict: true, types: [], jsx: 'preserve' } })('check', 0, '--v2')
  }
})

test('implicit Bundler uses require without node for CommonJS and probes declaration entries', t => {
  const source = 'import { x } from "pkg"; export const y: number = x;'
  const compilerOptions = { strict: true, target: 'ES2022', module: 'CommonJS', types: [] }
  for (const manifest of [
    { exports: { node: './index.d.ts', import: './index.d.ts', require: './dist/api.d.ts' } },
    { types: './dist/api' },
    { typings: './dist/nested' },
  ]) {
    const run = cliProject(t, source, {
      'node_modules/pkg/package.json': JSON.stringify(manifest),
      'node_modules/pkg/index.d.ts': 'export declare const x: number;',
      'node_modules/pkg/dist/api.d.ts': 'export declare const x: string;',
      'node_modules/pkg/dist/nested/index.d.ts': 'export declare const x: string;',
    }, { compilerOptions })
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  }
})

test('implicit Bundler honors exports, package type precedence and relative paths', t => {
  const compilerOptions = { strict: true, target: 'ES2022', module: 'ESNext', types: [] }
  const source = spec => 'import { x } from "' + spec + '"; export const y: number = x;'
  const pkg = {
    'node_modules/pkg/old.d.ts': 'export declare const x: number;',
    'node_modules/pkg/new.d.ts': 'export declare const x: string;',
  }
  const run = (manifest, spec = 'pkg') => cliProject(t, source(spec), {
    ...pkg, 'node_modules/pkg/package.json': JSON.stringify(manifest),
  }, { compilerOptions })
  const exports = { '.': { require: './old.d.ts', import: './new.d.ts' } }
  for (const manifest of [{ exports }, { types: 'old.d.ts', typings: 'new.d.ts' }])
    assert.deepEqual(run(manifest)('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  run({ exports }, 'pkg/old')('check', 2, '--v2')
  run({ types: 'old.d.ts', typesVersions: { '*': { '*': ['new.d.ts'] } } })('check', 2, '--v2')
  const relative = cliProject(t, source('./lib'), {
    'src/lib.ts': 'export const x = "wrong";', 'src/shim.ts': 'export const x = 1;',
  }, { compilerOptions: { ...compilerOptions, paths: { './lib': ['./src/shim.ts'] } } })
  assert.deepEqual(relative('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('explicit TypeScript extensions distinguish type-only and value imports', t => {
  for (const [module, moduleResolution, ext] of [['ESNext', 'Bundler', 'ts'], ['NodeNext', 'NodeNext', 'd.ts']]) {
    const compilerOptions = { strict: true, target: 'ES2022', types: [], module, moduleResolution, noEmit: true }
    const files = { 'package.json': '{"type":"module"}', ['src/lib.' + ext]: 'export type T = number; export declare const x: number;' }
    const value = 'import { x } from "./lib.' + ext + '"; export const y = x;'
    cliProject(t, value, files, { compilerOptions })('check', 2, '--v2')
    cliProject(t, value, files, { compilerOptions: { ...compilerOptions, allowImportingTsExtensions: true } })('check', ext === 'ts' ? 0 : 2, '--v2')
    cliProject(t, 'import type { T } from "./lib.' + ext + '"; export const y: T = 1;', files, { compilerOptions })('check', 0, '--v2')
  }
})

test('implicit module detection applies to typed extensions and Node defaults', t => {
  for (const [module, ext] of [['ESNext', 'mts'], ['ESNext', 'cts'], ['NodeNext', 'ts'], ['Node16', 'ts']]) {
    const name = 'src/main.' + ext
    const run = cliProject(t, '', { [name]: 'const unused = 1;' }, {
      compilerOptions: { strict: true, target: 'ES2022', types: [], module, moduleResolution: module === 'ESNext' ? 'Bundler' : module, noUnusedLocals: true },
      files: [name], include: [],
    })
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [6133])
  }
})

test('wildcard extension priority preserves explicit roots and imported siblings', t => {
  const config = { compilerOptions: { strict: true, types: [], jsx: 'preserve' }, include: ['src/**/*'] }
  const files = { 'src/a.tsx': 'export const bad: number = "wrong";', 'src/a.ts': 'export const good = 1;' }
  cliProject(t, '', files, config)('check', 0, '--v2')
  cliProject(t, '', {
    'src/b.d.ts': 'export type Bad = Missing;', 'src/b.tsx': 'export const good = 1;',
    'src/c.d.mts': 'export type Bad = Missing;', 'src/c.mts': 'export const good = 1;',
    'src/d.d.cts': 'export type Bad = Missing;', 'src/d.cts': 'export const good = 1;',
  }, config)('check', 0, '--v2')
  for (const run of [
    cliProject(t, '', files, { ...config, files: ['src/a.tsx'] }),
    cliProject(t, 'import { bad } from "./a.jsx"; export const x = bad;', files, config),
    cliProject(t, '', files, { ...config, include: ['src/**/*.tsx'] }),
  ]) assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
})

test('CommonJS with default resolution respects the importing extension', t => {
  for (const ext of ['mts', 'cts', 'ts']) {
    const main = 'src/main.' + ext
    const run = cliProject(t, '', {
      [main]: 'import { x } from "pkg"; export const y: number = x;',
      'node_modules/pkg/package.json': '{"exports":{".":{"require":"./c.d.ts","import":"./e.d.ts"}}}',
      'node_modules/pkg/c.d.ts': 'export declare const x: number;',
      'node_modules/pkg/e.d.ts': 'export declare const x: string;',
    }, { compilerOptions: { strict: true, types: [], target: 'ES2022', module: 'CommonJS' }, files: [main], include: [] })
    const esm = ext === 'mts'
    assert.deepEqual(run('check', esm ? 1 : 0, '--v2', '--json').reports.map(r => r.code), esm ? [2322] : [])
  }
})

test('Node ESM skips implicit types extensions before root index lookup', t => {
  for (const module of ['NodeNext', 'Node16']) {
    const run = cliProject(t, '', {
      'src/main.mts': 'import { x } from "pkg"; export const y: number = x;',
      'node_modules/pkg/package.json': '{"type":"module","types":"./dist/api"}',
      'node_modules/pkg/dist/api.d.ts': 'export declare const x: number;',
      'node_modules/pkg/index.d.ts': 'export declare const x: string;',
    }, { compilerOptions: { strict: true, types: [], target: 'ES2022', module, moduleResolution: module }, files: ['src/main.mts'], include: [] })
    assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
  }
})

test('type-only declaration specifiers prefer implementations even with loaded declarations', t => {
  for (const ext of ['ts', 'tsx', 'mts', 'cts']) {
    const decl = 'lib.d.' + (ext === 'tsx' ? 'ts' : ext)
    for (const [module, files] of [['ESNext', ['src/main.ts']], ['NodeNext', ['src/' + decl, 'src/main.ts']]]) {
      const run = cliProject(t, `import type { T } from "./${decl}"; export const y: T = 1;`, {
        'package.json': '{"type":"module"}',
        ['src/' + decl]: 'export type T = number;',
        ['src/lib.' + ext]: 'export type T = string;',
      }, { compilerOptions: { strict: true, types: [], module, target: 'ES2022', jsx: 'preserve', noEmit: true }, files, include: [] })
      assert.deepEqual(run('check', 1, '--v2', '--json').reports.map(r => r.code), [2322])
    }
  }
})

test('declaration targets distinguish explicit and captured suffixes', t => {
  const compilerOptions = { strict: true, types: [], module: 'ESNext', moduleResolution: 'Bundler',
    paths: { alias: ['./src/api.d.ts'], 'lib/*': ['./src/*'] } }
  const files = {
    'src/api.ts': 'export type T = number;',
    'src/api.d.ts': 'export type T = string;',
    'node_modules/pkg/api.ts': 'export type T = number;',
    'node_modules/pkg/api.d.ts': 'export type T = string;',
  }
  for (const [spec, type] of [['pkg', 'string'], ['alias', 'string'], ['lib/api.d.ts', 'number'], ['./api.d.ts', 'number'], ['pkg/api.d.ts', 'number']]) {
    cliProject(t, `import type { T } from "${spec}"; export const y: T = ${type === 'string' ? '"s"' : '1'};`, {
      ...files, 'node_modules/pkg/package.json': spec === 'pkg' ? '{"exports":"./api.d.ts"}' : '{}',
    }, { compilerOptions })('check', 0, '--v2')
  }
  cliProject(t, 'import type { T } from "pkg"; export const y: T = "s";', {
    ...files, 'node_modules/pkg/package.json': '{"main":"./api.d.ts"}',
  }, { compilerOptions })('check', 0, '--v2')
})

test('Bundler project TS imports ignore the root CommonJS package type', t => {
  cliProject(t, 'import { x } from "pkg"; export const y: string = x;', {
    'package.json': '{"type":"commonjs"}',
    'node_modules/pkg/package.json': '{"exports":{"import":"./i.d.ts","require":"./r.d.ts"}}',
    'node_modules/pkg/i.d.ts': 'export declare const x: string;',
    'node_modules/pkg/r.d.ts': 'export declare const x: number;',
  }, { compilerOptions: { strict: true, types: [], module: 'ESNext', moduleResolution: 'Bundler' } })('check', 0, '--v2')
})

test('exports tries later types before @types when JS lacks a sibling declaration', t => {
  for (const [entry, sibling] of [['./run.js', false], ['./run.js', true], [{ default: './run.js' }, false]]) {
    cliProject(t, `import { x } from "pkg"; export const y: ${sibling ? 'boolean' : 'string'} = x;`, {
      'node_modules/pkg/package.json': JSON.stringify({ exports: { import: entry, types: './api.d.ts' } }),
      'node_modules/pkg/run.js': 'export const x = true;',
      ...(sibling && { 'node_modules/pkg/run.d.ts': 'export declare const x: boolean;' }),
      'node_modules/pkg/api.d.ts': 'export declare const x: string;',
      'node_modules/@types/pkg/index.d.ts': 'export declare const x: number;',
    }, { compilerOptions: { strict: true, types: [], module: 'ESNext', moduleResolution: 'Bundler' } })('check', 0, '--v2')
  }
})

test('NodeNext ESM skips implicit main extensions and directories', t => {
  for (const suffix of ['.d.ts', '/index.d.ts']) {
    cliProject(t, '', {
      'src/main.mts': 'import { x } from "pkg"; export const y: number = x;',
      'node_modules/pkg/package.json': '{"type":"module","main":"./dist/api"}',
      ['node_modules/pkg/dist/api' + suffix]: 'export declare const x: string;',
      'node_modules/pkg/index.d.ts': 'export declare const x: number;',
    }, { compilerOptions: { strict: true, types: [], target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
      files: ['src/main.mts'], include: [] })('check', 0, '--v2')
  }
})

test('Bundler resolves conditional exports from the declaring package', t => {
  for (const [type, expected] of [['commonjs', 'number'], ['module', 'string']]) {
    cliProject(t, `import { x } from "a"; export const y: ${expected} = x;`, {
      'node_modules/a/package.json': JSON.stringify({ type }),
      'node_modules/a/index.d.ts': 'export { x } from "b";',
      'node_modules/b/package.json': '{"exports":{"import":"./i.d.ts","require":"./r.d.ts"}}',
      'node_modules/b/i.d.ts': 'export declare const x: string;',
      'node_modules/b/r.d.ts': 'export declare const x: number;',
    }, { compilerOptions: { strict: true, types: [], module: 'ESNext', moduleResolution: 'Bundler' } })('check', 0, '--v2')
  }
})
