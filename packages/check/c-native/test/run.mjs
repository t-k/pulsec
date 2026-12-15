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
