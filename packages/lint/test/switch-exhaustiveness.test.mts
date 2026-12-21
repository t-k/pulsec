import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { switchExhaustivenessCheck } from '../dist/engine.mjs'
import { lintFiles, lintText, RuleTester } from '../dist/index.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const rules = [switchExhaustivenessCheck]

function project(t: import('node:test').TestContext, source: string, compilerOptions: object = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-switch-ex-')))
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
  const result = spawnSync(bin, ['lint', '-p', tsconfig, '--json', '--rule', 'switch-exhaustiveness-check'], {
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

function buildCase(disc: string, cases: string, def: string, form: string) {
  const hasDefault = def === 'yes'
  const defClause = hasDefault ? ' default: break;' : ''
  const isUnion = !['non-union-string', 'any', 'unknown', 'never'].includes(disc)
  const expected = Number(isUnion && !hasDefault && cases !== 'all')

  let decl = ''
  let expr = form === 'call' ? 'f()' : 'v'
  let caseBody = ''

  if (disc === 'string-union') {
    decl = form === 'call' ? 'declare function f(): "a" | "b";' : 'declare const v: "a" | "b";'
    caseBody = cases === 'all' ? 'case "a": break; case "b": break;' : cases === 'missing-one' ? 'case "a": break;' : ''
  } else if (disc === 'number-union') {
    decl = form === 'call' ? 'declare function f(): 1 | 2;' : 'declare const v: 1 | 2;'
    caseBody = cases === 'all' ? 'case 1: break; case 2: break;' : cases === 'missing-one' ? 'case 1: break;' : ''
  } else if (disc === 'boolean') {
    decl = form === 'call' ? 'declare function f(): boolean;' : 'declare const v: boolean;'
    caseBody =
      cases === 'all' ? 'case true: break; case false: break;' : cases === 'missing-one' ? 'case true: break;' : ''
  } else if (disc === 'enum') {
    decl =
      'enum Color { Red, Green } ' +
      (form === 'call' ? 'declare function f(): Color;' : 'declare const v: Color;')
    caseBody =
      cases === 'all'
        ? 'case Color.Red: break; case Color.Green: break;'
        : cases === 'missing-one'
          ? 'case Color.Red: break;'
          : ''
  } else if (disc === 'discriminated-prop') {
    decl = 'type Shape = { kind: "circle"; r: number } | { kind: "square"; s: number }; declare const v: Shape;'
    expr = 'v.kind'
    caseBody =
      cases === 'all'
        ? 'case "circle": break; case "square": break;'
        : cases === 'missing-one'
          ? 'case "circle": break;'
          : ''
  } else if (disc === 'nullable-union') {
    decl = form === 'call' ? 'declare function f(): "a" | undefined;' : 'declare const v: "a" | undefined;'
    caseBody =
      cases === 'all'
        ? 'case "a": break; case undefined: break;'
        : cases === 'missing-one'
          ? 'case "a": break;'
          : ''
  } else {
    const typeName = disc === 'non-union-string' ? 'string' : disc
    decl = form === 'call' ? `declare function f(): ${typeName};` : `declare const v: ${typeName};`
    caseBody = cases === 'missing-one' ? 'case "a": break;' : ''
  }

  const source = `${decl} export function g() { switch (${expr}) { ${caseBody}${defClause} } }`
  const handled =
    hasDefault ||
    ((disc === 'string-union' || disc === 'boolean') && (cases === 'all' || form === 'call'))
  return { source, expected, handled }
}

// PICTで作った組み合わせ(switch-exhaustiveness.pict、必須の組み合わせはswitch-exhaustiveness.seed.tsv)
for (const row of readFileSync(join(import.meta.dirname, 'switch-exhaustiveness.tsv'), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [disc, cases, def, form] = row.split('\t')
  test('switch-exhaustiveness: ' + row.replaceAll('\t', ' '), (t) => {
    const { source, expected, handled } = buildCase(disc, cases, def, form)
    compare(t, source, expected, handled)
  })
}

test('switch-exhaustiveness-check handles narrowing, fallthrough, generics, const cases, bigint, symbols, and non-singleton cases', (t) => {
  // Narrowed before switch: remaining branch is covered
  compare(t, 'export function g(x: "a" | "b") { if (x === "a") return; switch (x) { case "b": break; } }', 0, false)
  // Fallthrough covers all branches
  compare(t, 'export function g(x: "a" | "b" | "c") { switch (x) { case "a": case "b": case "c": break; } }', 0, true)
  // Generic constrained to union
  compare(t, 'export function g<T extends "a" | "b">(x: T) { switch (x) { case "a": break; } }', 1, false)
  // Const variable in case clause
  compare(t, 'const A = "a"; export function g(x: "a" | "b") { switch (x) { case A: break; case "b": break; } }', 0, false)
  // Non-singleton string variable does NOT cover literal branches
  compare(t, 'declare const s: string; export function g(x: "a" | "b") { switch (x) { case s: break; } }', 1, false)
  // BigInt literal union
  compare(t, 'export function g(x: 1n | 2n) { switch (x) { case 1n: break; } }', 1, false)
  compare(t, 'export function g(x: 1n | 2n) { switch (x) { case 1n: break; case 2n: break; } }', 0, false)
  // Unique symbol union
  compare(
    t,
    'declare const s1: unique symbol; declare const s2: unique symbol; export function g(x: typeof s1 | typeof s2) { switch (x) { case s1: break; } }',
    1,
    false,
  )
  compare(
    t,
    'declare const s1: unique symbol; declare const s2: unique symbol; export function g(x: typeof s1 | typeof s2) { switch (x) { case s1: break; case s2: break; } }',
    0,
    false,
  )
  // String enum: raw string literal does not cover enum member
  compare(t, 'enum E { A = "a", B = "b" } export function g(x: E) { switch (x) { case E.A: break; } }', 1, false)
  compare(
    t,
    'enum E { A = "a", B = "b" } export function g(x: E) { switch (x) { case E.A: break; case E.B: break; } }',
    0,
    false,
  )
  // Null and undefined union
  compare(t, 'export function g(x: null | undefined) { switch (x) { case null: break; } }', 1, false)
  compare(t, 'export function g(x: null | undefined) { switch (x) { case null: break; case undefined: break; } }', 0, false)
  // R1 regressions: void is NOT covered by undefined, string enum matches literal value, computed enum, narrowed generic, branded intersection, hoisted fn, property named default, nested switch
  compare(
    t,
    'export function g(x: "a" | void) { switch (x) { case "a": break; case undefined: break; } }',
    1,
    false,
  )
  compare(
    t,
    'enum E { A = "a", B = "b" } export function g(x: E) { switch (x) { case "a": break; case "b": break; } }',
    0,
    false,
  )
  compare(
    t,
    'enum E { A = Math.random(), B = Math.random() } export function g(x: E) { switch (x) { case E.A: break; case E.B: break; } }',
    0,
    false,
  )
  compare(
    t,
    'enum E { A = Math.random(), B = Math.random() } export function g(x: E) { switch (x) { case E.A: break; } }',
    1,
    false,
  )
  compare(
    t,
    'declare function isAB(v: unknown): v is "a" | "b"; export function g<T extends "a" | "b" | "c">(x: T) { if (isAB(x)) { switch (x) { case "a": break; case "b": break; } } }',
    0,
    false,
  )
  compare(
    t,
    'declare function isA(v: unknown): v is "a"; export function g<T extends "a" | "b">(x: T) { if (isA(x)) { switch (x) { case "a": break; } } }',
    0,
    false,
  )
  compare(
    t,
    'export function g<T extends "a">(x: "a" | "b", k: T) { switch (x) { case k: break; case "b": break; } }',
    0,
    false,
  )
  compare(
    t,
    'export function g(x: ("a" & { __brand: 1 }) | "b") { switch (x) { case "a": break; case "b": break; } }',
    0,
    false,
  )
  compare(
    t,
    'declare function f(): "a" | "b"; export function g() { switch (f()) { case "a": break; case "b": break; } function f(): "a" | "b" | "c" { return "c"; } }',
    1,
    false,
  )
  compare(
    t,
    'declare function f(): "a" | "b"; declare const obj: { default: number }; export function g() { switch (f()) { case "a": true ? obj.default : 0; break; } }',
    1,
    false,
  )
  compare(
    t,
    'declare function f(): "a" | "b"; export function g(y: "x" | "y") { switch (f()) { case "a": switch (y) { case "x": break; } break; default: break; } }',
    1,
    false,
  )
  // R2 regressions: ASI before default, escaped string literal case, generic union member constraint
  compare(
    t,
    'declare function f(): "a" | "b"; export function g() { switch (f()) { case "a": break\ndefault: break; } }',
    0,
    true,
  )
  compare(
    t,
    'declare function f(): "a" | "b"; export function g() { switch (f()) { case "a": break; case "\\x62": break; } }',
    0,
    false,
  )
  compare(
    t,
    'export function g<T extends "a" | "c">(x: T | "b") { switch (x) { case "a": break; case "b": break; case "c": break; } }',
    0,
    false,
  )
  compare(
    t,
    'export function g<T extends "a" | "c">(x: T | "b") { switch (x) { case "a": break; case "b": break; } }',
    1,
    false,
  )
  // R3 regressions: branded generic intersection union & deduplicated missing branch names
  compare(
    t,
    'type Brand = { readonly brand: unique symbol }; export function g<T extends "a" | "b">(x: (T & Brand) | "c") { switch (x) { case "a": break; case "b": break; case "c": break; } }',
    0,
    false,
  )
  compare(
    t,
    'type Brand = { readonly brand: unique symbol }; export function g<T extends "a" | "b">(x: (T & Brand) | "c") { switch (x) { case "a": break; case "c": break; } }',
    1,
    false,
  )
})

test('switch-exhaustiveness-check message format and RuleTester', () => {
  const diags = lintText('export function g(x: "a" | "b" | "c") { switch (x) { case "a": break; } }', { rules })
  assert.equal(diags.length, 1)
  assert.equal(diags[0].ruleId, 'switch-exhaustiveness-check')
  assert.equal(diags[0].message, 'Switch is not exhaustive. Cases not matched: "b" | "c"')
  const dedup = lintText(
    'export function g<T extends "a" | "b", U extends "b" | "c">(x: T | U) { switch (x) { case "a": break; } }',
    { rules },
  )
  assert.equal(dedup[0].message, 'Switch is not exhaustive. Cases not matched: "b" | "c"')

  const tester = new RuleTester()
  tester.run(switchExhaustivenessCheck, {
    valid: ['export function g(x: "a" | "b") { switch (x) { case "a": break; case "b": break; } }'],
    invalid: [{ code: 'export function g(x: "a" | "b") { switch (x) { case "a": break; } }', errors: 1 }],
  })
})
