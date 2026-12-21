import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  awaitThenable,
  builtinRuleNames,
  noMisusedPromises,
  switchExhaustivenessCheck,
  noUnnecessaryCondition,
  noFloatingPromises,
  noDebugger,
  recommended,
  strict,
} from '../dist/engine.mjs'
import * as api from '../dist/index.mjs'
import { lintFiles, lintText, RuleTester } from '../dist/index.mjs'
import { tryNativeLintC } from '../dist/native-lint.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const rules = [awaitThenable, noMisusedPromises]
const boolean = 'Expected non-Promise value in a boolean conditional.'
const needless = 'Unexpected `await` of a non-Promise (non-"Thenable") value.'

function project(t: import('node:test').TestContext, source: string, compilerOptions: object = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-type-rules-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  const tsconfig = join(dir, 'tsconfig.json')
  writeFileSync(
    tsconfig,
    JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', types: [], ...compilerOptions }, include: ['src/**/*.ts'] }),
  )
  const file = join(dir, 'src/a.ts')
  writeFileSync(file, source + '\n')
  return { dir, tsconfig, file }
}

const key = (d: { ruleId: string; line: number; column: number }) => `${d.ruleId}:${d.line}:${d.column}`

/** nativeはTSと同じ指摘を返すか、exit 2で判定を断る。 */
function native(tsconfig: string, names = 'await-thenable,no-misused-promises') {
  const result = spawnSync(bin, ['lint', '-p', tsconfig, '--json', '--rule', names], { encoding: 'utf8' })
  if (result.status === 2) return null
  assert.ok(result.status === 0 || result.status === 1, result.stderr)
  return (JSON.parse(result.stdout || '[]') as { ruleId: string; line: number; column: number }[]).map(key).sort()
}

function compare(t: import('node:test').TestContext, source: string, expected: number, handled: boolean, options: object = {}) {
  const { tsconfig, file } = project(t, source, options)
  const ts = lintFiles([file], { rules, tsconfig })
  assert.equal(ts.length, expected, source + ' ' + JSON.stringify(ts))
  if (skip) return
  const actual = native(tsconfig)
  if (handled) assert.notEqual(actual, null, 'native declined: ' + source)
  if (actual !== null) assert.deepEqual(actual, ts.map(key).sort(), source)
}

const types: Record<string, string> = {
  promise: 'Promise<void>',
  'promise-or-undefined': 'Promise<void> | undefined',
  'promise-or-null': 'Promise<void> | null',
  thenable: '{ then(cb: (v: number) => void): void }',
  number: 'number',
  'number-or-promise': 'number | Promise<void>',
  any: 'any',
  unknown: 'unknown',
  generic: 'T',
}
const expressions: Record<string, (x: string) => string> = {
  if: (x) => `if (${x}) {}`,
  while: (x) => `while (${x}) {}`,
  do: (x) => `do {} while (${x});`,
  for: (x) => `for (; ${x}; ) {}`,
  ternary: (x) => `const r = ${x} ? 1 : 2;`,
  not: (x) => `const r = !${x};`,
  and: (x) => `const r = ${x} && 1;`,
  or: (x) => `const r = ${x} || 1;`,
  nullish: (x) => `const r = ${x} ?? 1;`,
  await: (x) => `const r = await ${x};`,
}
const conditionals = ['if', 'while', 'do', 'for', 'ternary', 'not', 'and', 'or']

// PICTで作った組み合わせ(type-rules.pict、必須の組み合わせはtype-rules.seed.tsv)
for (const row of readFileSync(join(import.meta.dirname, 'type-rules.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)) {
  const [context, type, form] = row.split('\t')
  test('type rules: ' + row.replaceAll('\t', ' '), (t) => {
    const x = form === 'call' ? 'f()' : 'v'
    const declaration = form === 'call' ? `f: () => ${types[type]}` : `v: ${types[type]}`
    const generic = type === 'generic' ? '<T>' : ''
    const source = `export async function g${generic}(${declaration}) { ${expressions[context](x)} }`
    const expected =
      context === 'await'
        ? Number(type === 'number')
        : Number(conditionals.includes(context) && (type === 'promise' || type === 'thenable'))
    // 型が単一で確定する組み合わせは、nativeも自分で判定する。
    compare(t, source, expected, type === 'promise' || type === 'number')
  })
}

test('await-thenable flags literals, empty objects and synchronous calls', (t) => {
  for (const operand of ['1', '"s"', 'true', 'null', 'undefined', '{}'])
    compare(t, `export async function g() { await ${operand} }`, 1, true)
  for (const result of ['number', 'string', 'void', 'boolean', '{ a: number }'])
    compare(t, `declare function f(): ${result}; export async function g() { await f() }`, 1, true)
  compare(t, 'export async function g<T extends number>(v: T) { await v }', 1, false)
})

test('await-thenable accepts anything that can be a thenable', (t) => {
  for (const type of ['PromiseLike<number>', 'number | PromiseLike<number>', '{ then: string }', 'never'])
    compare(t, `export async function g(v: ${type}) { await v }`, 0, false)
})

test('no-misused-promises follows the always-thenable rule of typescript-eslint', (t) => {
  const p = 'declare const p: Promise<void>; '
  compare(t, p + 'if (p) {} else {}', 1, true)
  compare(t, p + 'const r = !!p;', 1, true)
  // `if`の走査と`&&`の走査が同じ左辺を見ても、指摘は1件。
  compare(t, p + 'declare const n: number; if (p && n) {}', 1, true)
  compare(t, p + 'declare const n: number; if (n && p) {}', 1, false)
  compare(t, p + 'declare const n: number; const r = n && p;', 0, true)
  compare(t, p + 'declare const n: number; const r = n && p && 1;', 1, false)
  compare(t, p + 'declare const n: number; const r = n || p || 1;', 1, false)
  compare(t, p + 'p && p;', 1, false)
  compare(t, 'declare function f(): Promise<void> | undefined; if (f()) {}', 0, true)
  compare(t, 'declare const t: { then?: (cb: () => void) => void }; if (t) {}', 0, false)
  compare(t, 'declare const t: { then(): void }; if (t) {}', 0, false)
})

test('native declines rather than guessing at narrowed, shadowed or incomplete types', (t) => {
  const p = 'declare const p: Promise<number>; const x = 1; '
  for (const [source, expected] of [
    ['export function g(v: Promise<number> | undefined) { if (!v) return; if (v) {} }', 1],
    ['export async function g(v: object) { if (v instanceof Promise) await v }', 0],
    ['export async function g() { let v: Promise<number> | number = 1; await v }', 1],
    ['export function g({ a }: { a?: Promise<number> }) { if (a) {} }', 0],
    ['declare const m: Map<string, Promise<number>>; const v = m.get("a"); if (v) {}', 0],
    [p + 'export const r = [p].map((x) => !x);', 1],
    [p + 'export const r = [p].map(x => { !x });', 1],
    [p + 'export async function g() { try {} catch (x) { await x } }', 0],
    [p + 'export function g([x]: [Promise<number>]) { if (x) {} }', 1],
    [p + 'export function g({ a: { x } }: { a: { x: Promise<number> } }) { if (x) {} }', 1],
    [p + 'export function g() { for (let x = p; x; ) {} }', 1],
    [p + 'export class C { constructor(private x: Promise<number>) { !x } }', 1],
    [p + 'export function g() { function h() { if (x) {} } const x = p; h() }', 1],
    ['export async function g(b: boolean) { await !b }', 1],
    ['export async function g(b: boolean) { await !!b }', 1],
    ['export function g(p: Promise<number>) { return !(p).then }', 0],
    ['export function g(o: { p: Promise<number> }) { return !(o).p }', 1],
    ['export async function g(p: Promise<number>) { await p\n  .then }', 1],
    ['export async function g(p: Promise<number>) { await p\n  .then(x => x) }', 0],
    ['export function g(p: Promise<number>) { return !p\n  .then }', 0],
    ['declare function tag(s: TemplateStringsArray): Promise<number>; export async function g() { await tag\n  `value` }', 0],
    ['declare function tag(s: TemplateStringsArray): Promise<number>; export function g() { return !tag\n  `value` }', 1],
  ] as const)
    compare(t, source, expected, false)
})

test('without strictNullChecks a nullable promise is flagged and native does not report it clean', (t) => {
  compare(t, 'declare function f(): Promise<void> | undefined; if (f()) {}', 1, false, { strict: false })
  compare(t, 'declare function f(): Promise<void> | undefined; if (f()) {}', 1, false, { strictNullChecks: false })
})

test('native keeps both diagnostics that share a token', { skip }, (t) => {
  const { tsconfig } = project(t, 'declare const p: Promise<void>; declare function f(): void; p && f();')
  assert.deepEqual(native(tsconfig, 'no-floating-promises,no-misused-promises')?.map((k) => k.split(':')[0]), [
    'no-floating-promises',
    'no-misused-promises',
  ])
})

test('CLI --rule accepts repeated and comma-separated names', { skip }, (t) => {
  const { tsconfig } = project(t, 'declare const p: Promise<void>; export async function g() { await 1; if (p) {} debugger }')
  const run = (...args: string[]) => spawnSync(bin, ['lint', '-p', tsconfig, '--json', ...args], { encoding: 'utf8' })
  const ids = (...args: string[]) => (JSON.parse(run(...args).stdout) as { ruleId: string }[]).map((d) => d.ruleId)
  const all = ['await-thenable', 'no-misused-promises', 'no-debugger']
  assert.deepEqual(ids('--rule', 'await-thenable', '--rule', 'no-misused-promises', '--rule', 'no-debugger'), all)
  assert.deepEqual(ids('--rule=await-thenable,no-misused-promises,no-debugger'), all)
  assert.deepEqual(ids(), ['no-debugger'])
  for (const bad of ['unknown', 'await-thenable,', ''])
    assert.equal(run('--rule', bad).status, 2, bad)
})

test('strict preset runs all six rules and recommended is unchanged', { skip }, (t) => {
  assert.deepEqual(recommended, [noDebugger, noFloatingPromises])
  assert.deepEqual(strict, [
    noDebugger,
    noFloatingPromises,
    awaitThenable,
    noMisusedPromises,
    switchExhaustivenessCheck,
    noUnnecessaryCondition,
  ])
  assert.equal(api.strict, strict)
  assert.equal(api.awaitThenable, awaitThenable)
  assert.equal(api.noMisusedPromises, noMisusedPromises)
  assert.equal(api.switchExhaustivenessCheck, switchExhaustivenessCheck)
  assert.equal(api.noUnnecessaryCondition, noUnnecessaryCondition)
  const names = builtinRuleNames(strict)!
  assert.deepEqual(names, [
    'no-debugger',
    'no-floating-promises',
    'await-thenable',
    'no-misused-promises',
    'switch-exhaustiveness-check',
    'no-unnecessary-condition',
  ])
  const { tsconfig, file } = project(
    t,
    'declare const p: Promise<void>; export async function g() {\n  debugger\n  p\n  await 1\n  if (p) {}\n}',
  )
  const ts = lintFiles([file], { rules: strict, tsconfig }).map(key).sort()
  assert.equal(ts.length, 5)
  // 親ディレクトリの@pulsec/checkに解決される配置でも、このツリーのバイナリを使う。
  const previous = process.env.PULSEC_CHECK_C_BIN
  process.env.PULSEC_CHECK_C_BIN = bin
  t.after(() => {
    if (previous === undefined) delete process.env.PULSEC_CHECK_C_BIN
    else process.env.PULSEC_CHECK_C_BIN = previous
  })
  const result = tryNativeLintC([file], { tsconfig, builtinRuleNames: names })
  assert.notEqual(result, null)
  assert.deepEqual(result!.map(key).sort(), ts)
})

test('RuleTester runs the exported rules', () => {
  const tester = new RuleTester()
  tester.run(awaitThenable, {
    valid: ['export async function g(p: Promise<number>) { await p }'],
    invalid: [{ code: 'export async function g() { await 1 }', errors: 1 }],
  })
  tester.run(noMisusedPromises, {
    valid: ['export function g(p?: Promise<number>) { if (p) {} }'],
    invalid: [{ code: 'export function g(p: Promise<number>) { if (p) {} }', errors: 1 }],
  })
  assert.equal(lintText('export async function g() { await 1 }', { rules: [awaitThenable] })[0].message, needless)
  assert.equal(lintText('export function g(p: Promise<void>) { !p }', { rules: [noMisusedPromises] })[0].message, boolean)
})
