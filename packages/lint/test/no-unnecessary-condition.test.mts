import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { noUnnecessaryCondition } from '../dist/engine.mjs'
import { lintFiles, lintText, RuleTester } from '../dist/index.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const rules = [noUnnecessaryCondition]

function project(t: import('node:test').TestContext, source: string, compilerOptions: object = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-unnec-cond-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  const tsconfig = join(dir, 'tsconfig.json')
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', types: [], ...compilerOptions },
      include: ['src/**/*.ts'],
    }),
  )
  const file = join(dir, 'src/a.ts')
  writeFileSync(file, source + '\n')
  return { dir, tsconfig, file }
}

const key = (d: { ruleId: string; line: number; column: number }) => `${d.ruleId}:${d.line}:${d.column}`

function native(tsconfig: string) {
  const result = spawnSync(bin, ['lint', '-p', tsconfig, '--json', '--rule', 'no-unnecessary-condition'], {
    encoding: 'utf8',
  })
  if (result.status === 2) return null
  assert.ok(result.status === 0 || result.status === 1, result.stderr)
  return (JSON.parse(result.stdout || '[]') as { ruleId: string; line: number; column: number }[])
    .map(key)
    .sort()
}

function compare(
  t: import('node:test').TestContext,
  source: string,
  expected: number,
  handled: boolean,
  options: object = {},
) {
  const { tsconfig, file } = project(t, source, options)
  const tsDiags = lintFiles([file], { rules, tsconfig })
  assert.equal(tsDiags.length, expected, source + ' ' + JSON.stringify(tsDiags))
  if (skip) return
  const actual = native(tsconfig)
  if (handled) assert.notEqual(actual, null, 'native declined: ' + source)
  if (actual !== null) assert.deepEqual(actual, tsDiags.map(key).sort(), source)
}

const typeDecls: Record<string, string> = {
  boolean: 'boolean',
  'true-lit': 'true',
  'false-lit': 'false',
  object: '{ a: number }',
  'empty-object': '{}',
  string: 'string',
  number: 'number',
  'null-only': 'null',
  'undef-only': 'undefined',
  'obj-or-undef': '{ a: number } | undefined',
  any: 'any',
  unknown: 'unknown',
}

function buildCase(ctx: string, typ: string, form: string) {
  const x = form === 'call' ? 'f()' : 'v'
  const decl = form === 'call' ? `declare function f(): ${typeDecls[typ]};` : `declare const v: ${typeDecls[typ]};`
  let body = ''
  if (ctx === 'if') body = `if (${x}) {}`
  else if (ctx === 'while') body = `while (${x}) { break; }`
  else if (ctx === 'ternary') body = `const r = ${x} ? 1 : 2;`
  else if (ctx === 'and') body = `const r = ${x} && 1;`
  else if (ctx === 'or') body = `const r = ${x} || 1;`
  else if (ctx === 'nullish') body = `const r = ${x} ?? 1;`
  else body = `const r = ${x}?.a;`

  let expected = 0
  if (ctx === 'nullish') {
    if (['boolean', 'true-lit', 'false-lit', 'object', 'empty-object', 'string', 'number', 'null-only', 'undef-only'].includes(typ)) {
      expected = 1
    }
  } else if (ctx === 'opt-chain') {
    if (typ === 'object') expected = 1
  } else {
    if (['true-lit', 'false-lit', 'object', 'null-only', 'undef-only'].includes(typ)) {
      expected = 1
    }
  }

  const handled =
    (typ === 'object' || typ === 'null-only' || typ === 'undef-only') ||
    (form === 'call' && (typ === 'boolean' || typ === 'obj-or-undef'))
  return { source: `${decl} export function g() { ${body} }`, expected, handled }
}

// PICTで作った組み合わせ(no-unnecessary-condition.pict、必須の組み合わせはno-unnecessary-condition.seed.tsv)
for (const row of readFileSync(join(import.meta.dirname, 'no-unnecessary-condition.tsv'), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [ctx, typ, form] = row.split('\t')
  test('no-unnecessary-condition: ' + row.replaceAll('\t', ' '), (t) => {
    const { source, expected, handled } = buildCase(ctx, typ, form)
    compare(t, source, expected, handled)
  })
}

test('no-unnecessary-condition allows constant loops and handles literals, narrowing, optional calls/elements, and strictNullChecks: false', (t) => {
  // Constant loops allowed
  compare(t, 'export function g() { while (true) { break; } }', 0, true)
  compare(t, 'export function g() { for (; true; ) { break; } }', 0, true)
  compare(t, 'export function g() { do { break; } while (true); }', 0, true)
  // Always truthy / falsy literals
  compare(t, 'export function g() { if ("nonempty") {} }', 1, false)
  compare(t, 'export function g() { if ("") {} }', 1, false)
  compare(t, 'export function g() { if (0) {} }', 1, false)
  compare(t, 'export function g() { if (1) {} }', 1, false)
  compare(t, 'export function g() { if (0n) {} }', 1, false)
  compare(t, 'export function g() { if (1n) {} }', 1, false)
  compare(t, 'declare const s: unique symbol; export function g() { if (s) {} }', 1, false)
  // Narrowed before condition
  compare(t, 'export function g(x: { a: number } | undefined) { if (!x) return; if (x) {} }', 1, false)
  // Optional call and optional element access
  compare(t, 'export function g(fn: () => void) { fn?.(); }', 1, false)
  compare(t, 'export function g(fn?: () => void) { fn?.(); }', 0, false)
  compare(t, 'export function g(arr: number[]) { return arr?.[0]; }', 1, false)
  compare(t, 'export function g(arr?: number[]) { return arr?.[0]; }', 0, false)
  // strictNullChecks: false disables rule cleanly (including member expressions)
  compare(t, 'export function g(x: { a: number }) { if (x) {} return x?.a; }', 0, true, { strict: false })
  compare(t, 'export function g(x: { a: number }) { if (x.a) {} return x?.a; }', 0, true, { strictNullChecks: false })
  // R1 regressions: void return, structural/intersection types accepting falsy primitives, unchecked index access, chained &&/??, negated condition, literal {}, chained ?. vs (x?.a)?.b
  compare(t, 'declare function f(): void; export const x = f() ?? 1;', 0, false)
  compare(t, 'export function g(x: { length: number }) { if (x) {} }', 0, false)
  compare(t, 'export function g(x: { toString(): string }) { if (x) {} }', 0, false)
  compare(t, 'export function g(x: string & { readonly length: number }) { if (x) {} }', 0, false)
  compare(t, 'export function g(xs: { x: number }[], i: number) { const a = xs[i]?.x; const b = xs[i] ?? { x: 0 }; return [a, b]; }', 0, false)
  compare(t, 'declare function f(): boolean; export function g() { return f() && true && 1; }', 0, false)
  compare(t, 'export function g() { return true ?? null ?? false; }', 2, false)
  compare(t, 'export function g() { if (!false) {} }', 1, false)
  compare(t, 'export function g() { if ({}) {} }', 1, true)
  compare(t, 'export function g(x?: { a: { b: number } }) { return x?.a?.b; }', 1, false)
  compare(t, 'export function g(x?: { a: { b: number } }) { return (x?.a)?.b; }', 0, false)
  // R2 regressions: primitive method structural type, numeric index type, unchecked index in &&/??, symbol/dot index signature, chained call/tuple ?.
  compare(t, 'export function g(x: { charAt(i: number): string }) { if (x) {} }', 0, false)
  compare(t, 'export function g(x: { [i: number]: string }) { if (x) {} }', 0, false)
  compare(t, 'export function g(xs: { x: number }[], i: number) { if (xs[i] && true) {} return (xs[i] && 1) ?? 2; }', 0, false)
  compare(t, 'export function g(x: { [s: symbol]: { a: number } }, s: symbol) { return x[s]?.a; }', 0, false)
  compare(t, 'export function g(x: Record<string, { a: number }>) { return x.missing?.a; }', 0, false)
  compare(t, 'export function g(x?: { a(): { b: number } }) { return x?.a()?.b; }', 1, false)
  compare(t, 'export function g(x?: { a: [{ b: number }] }) { return x?.a[0]?.b; }', 1, false)
  // R3 regressions: template literal & union index keys, assignment/comma unchecked index, leading-rest tuple ?., weak record & constructor prop
  compare(t, 'export function g(x: { [k: `data${string}`]: { a: number } }) { return [x["dataMissing"]?.a, x.dataMissing?.a]; }', 0, false)
  compare(t, 'export function g(x: { [k: symbol]: { a: number }; foo: { a: number } }, k: symbol | "foo") { return x[k]?.a; }', 0, false)
  compare(t, 'export function g(xs: { a: number }[], x: { a: number }, i: number) { return [(x = xs[i])?.a, (0, xs[i])?.a]; }', 0, false)
  compare(t, 'export function g(x?: { a: [...{ b: number }[], undefined] }) { return x?.a[0]?.b; }', 0, false)
  compare(t, 'export function g(x: { toString?: unknown }) { if (x) {} }', 0, false)
  compare(t, 'export function g(x: { constructor: unknown }) { if (x) {} }', 0, false)
})

test('no-unnecessary-condition messages and RuleTester', () => {
  assert.equal(
    lintText('export function g(x: { a: number }) { if (x) {} }', { rules })[0]?.message,
    'Unnecessary conditional, value is always truthy.',
  )
  assert.equal(
    lintText('export function g(x: null) { if (x) {} }', { rules })[0]?.message,
    'Unnecessary conditional, value is always falsy.',
  )
  assert.equal(
    lintText('export function g(x: number) { return x ?? 1; }', { rules })[0]?.message,
    'Unnecessary conditional, expected left-hand side of `??` operator to be possibly null or undefined.',
  )
  assert.equal(
    lintText('export function g(x: undefined) { return x ?? 1; }', { rules })[0]?.message,
    'Unnecessary conditional, left-hand side of `??` operator is always null or undefined.',
  )
  assert.equal(
    lintText('export function g(x: { a: number }) { return x?.a; }', { rules })[0]?.message,
    'Unnecessary optional chain on a non-nullish value.',
  )

  const tester = new RuleTester()
  tester.run(noUnnecessaryCondition, {
    valid: ['export function g(x: boolean) { if (x) {} }'],
    invalid: [{ code: 'export function g(x: { a: number }) { if (x) {} }', errors: 1 }],
  })
})

// exactOptionalPropertyTypesでは、省略可能プロパティの型の表示からundefinedが落ちる。値は読み出すとundefinedになり得る。
test('no-unnecessary-condition keeps optional chains on optional properties under exactOptionalPropertyTypes', (t) => {
  for (const options of [{ exactOptionalPropertyTypes: true }, {}]) {
    const necessary = [
      'declare const p: { v?: { b?: string } } | undefined; export const a = p?.v?.b;',
      'declare const p: { v?: { b: string } }; export const a = p.v?.b;',
      'declare const p: { v?: { w?: { b: string } } } | undefined; export const a = p?.v?.w?.b;',
      'declare const p: { m?(): string } | undefined; export const a = p?.m?.();',
      'declare const p: { m(): { v?: { b: string } } } | undefined; export const a = p?.m().v?.b;',
      'declare const p: { v?: { b: string }[] } | undefined; export const a = p?.v?.[0];',
      'declare const p: { v?: { b: string } } | { v: { b: string } } | undefined; export const a = p?.v?.b;',
      'interface O { v?: { b: string } } declare const p: Partial<Readonly<O>> | null; export const a = p?.v?.b;',
      'declare const p: { v: { b: string } | undefined } | undefined; export const a = p?.v?.b;',
      'declare const p: { v: [x?: { b: string }] } | undefined; export const a = p?.v[0]?.b;',
      'export function g<T extends { v?: { b: string } }>(p: T | undefined) { return p?.v?.b; }',
    ]
    for (const source of necessary) compare(t, source, 0, false, options)
    const unnecessary = [
      'declare const p: { v: { b?: string } } | undefined; export const a = p?.v?.b;',
      'declare const p: { v?: { w: { b?: string } } } | undefined; export const a = p?.v?.w?.b;',
      'declare const p: { v: { b?: string } }; export const a = p.v?.b;',
      'declare const p: { m(): string } | undefined; export const a = p?.m?.();',
      'declare const p: Required<{ v?: { b: string } }> | undefined; export const a = p?.v?.b;',
    ]
    for (const source of unnecessary) compare(t, source, 1, false, options)
  }
})

test('no-unnecessary-condition points at each ?. token without duplicates', (t) => {
  const cases: [string, string[]][] = [
    // 連鎖しても、`?.`ごとに別の位置を1回ずつ指摘する。
    ['export const f = (x: { a: { b: { c: number } } }) => x?.a?.b?.c', ['1:55', '1:58', '1:61']],
    ['export const f = (x: { a: { b: number } }) =>\n  x\n    ?.a\n    ?.b', ['3:5', '4:5']],
    ['export const f = (x: { a(): number[] }) => x?.a?.()?.[0]', ['1:45', '1:48', '1:52']],
    // 前後に空白やコメントがあっても、`?.`そのものを指す。
    ['export const f = (x: { a: number }) => x /* ?. */ ?. a', ['1:51']],
    ['export const f = (x: { a: number }) => (x)?.a', ['1:43']],
    // nullishになり得る側の`?.`は指摘しない。
    ['export const f = (x?: { a: { b: number } }) => x?.a?.b', ['1:52']],
  ]
  for (const [source, positions] of cases) {
    const { tsconfig, file } = project(t, source)
    const found = lintFiles([file], { rules, tsconfig })
    assert.deepEqual(found.map((d) => `${d.line}:${d.column}`), positions, source)
    for (const d of found) assert.equal(source.slice(d.start, d.end), '?.', source)
    if (skip) continue
    const actual = native(tsconfig)
    if (actual !== null) assert.deepEqual(actual, found.map(key).sort(), source)
  }
})
