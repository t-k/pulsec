import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { noMisusedPromises } from '../dist/engine.mjs'
import { lintFiles, lintText } from '../dist/index.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'
const rules = [noMisusedPromises]

function project(
  t: import('node:test').TestContext,
  source: string,
  compilerOptions: object = {},
  ext = 'ts',
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-misused-ext-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  const tsconfig = join(dir, 'tsconfig.json')
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', types: [], ...compilerOptions },
      include: ['src/**/*'],
    }),
  )
  const file = join(dir, `src/a.${ext}`)
  writeFileSync(file, source + '\n')
  return { dir, tsconfig, file }
}

const key = (d: { ruleId: string; line: number; column: number }) => `${d.ruleId}:${d.line}:${d.column}`

function native(tsconfig: string) {
  const result = spawnSync(bin, ['lint', '-p', tsconfig, '--json', '--rule', 'no-misused-promises'], {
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
  ext = 'ts',
) {
  const { tsconfig, file } = project(t, source, options, ext)
  const tsDiags = lintFiles([file], { rules, tsconfig })
  assert.equal(tsDiags.length, expected, source + ' ' + JSON.stringify(tsDiags))
  if (skip) return
  const actual = native(tsconfig)
  if (handled) assert.notEqual(actual, null, 'native declined: ' + source)
  if (actual !== null) assert.deepEqual(actual, tsDiags.map(key).sort(), source)
}

const expectedTypes: Record<string, string> = {
  'void-fn': '() => void',
  'promise-fn': '() => Promise<void>',
  'void-or-promise-fn': '() => void | Promise<void>',
  'any-fn': '() => any',
  'unknown-fn': '() => unknown',
  'number-fn': '() => number',
}

const preamble =
  'declare const p: Promise<number>; declare const pu: Promise<number> | undefined; declare const o: { a: number }; ' +
  'declare function asyncFn(): Promise<void>; declare function unionFn(): Promise<void> | void; '

function buildCase(site: string, expected: string, actual: string): { source: string; errors: number; handled: boolean } {
  if (site === 'spread-obj' || site === 'spread-arr') {
    const val = actual === 'promise-val' ? 'p' : actual === 'promise-or-undef-val' ? 'pu' : 'o'
    if (site === 'spread-obj') {
      const source = `${preamble}export const x = { ...${val} };`
      const errors = Number(actual === 'promise-val')
      const handled = actual === 'promise-val'
      return { source, errors, handled }
    }
    const source = `${preamble}declare const arr: number[]; export const x = [...${actual === 'promise-val' ? '[p]' : 'arr'}];`
    return { source, errors: 0, handled: false }
  }

  const exp = expectedTypes[expected]
  const expr =
    actual === 'async-arrow'
      ? 'async () => {}'
      : actual === 'async-fn-ref'
        ? 'asyncFn'
        : actual === 'sync-promise-arrow'
          ? '() => p'
          : actual === 'sync-void-arrow'
            ? '() => {}'
            : 'unionFn'

  const isPromiseReturning = actual !== 'sync-void-arrow'
  const isVoidExpected = expected === 'void-fn'
  const errors = Number(isVoidExpected && isPromiseReturning)

  let source: string
  if (site === 'call-arg') {
    source = `${preamble}declare function run(cb: ${exp}): void; run(${expr});`
  } else if (site === 'var-init') {
    source = `${preamble}export const cb: ${exp} = ${expr};`
  } else if (site === 'assign') {
    source = `${preamble}let cb: ${exp}; cb = ${expr};`
  } else if (site === 'return') {
    source = `${preamble}export function make(): ${exp} { return ${expr}; }`
  } else if (site === 'obj-prop') {
    source = `${preamble}export const h: { cb: ${exp} } = { cb: ${expr} };`
  } else {
    // obj-method
    const method =
      actual === 'async-arrow'
        ? 'async cb() {}'
        : actual === 'sync-promise-arrow'
          ? 'cb() { return p; }'
          : 'cb() {}'
    source = `${preamble}export const h: { cb: ${exp} } = { ${method} };`
  }
  const handled =
    (site === 'call-arg' || site === 'var-init') &&
    actual === 'async-fn-ref' &&
    (expected === 'void-fn' || expected === 'promise-fn' || expected === 'number-fn')
  return { source, errors, handled }
}

// PICTで作った組み合わせ(misused-promises-ext.pict、必須の組み合わせはmisused-promises-ext.seed.tsv)
for (const row of readFileSync(join(import.meta.dirname, 'misused-promises-ext.tsv'), 'utf8')
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const [site, expected, actual] = row.split('\t')
  test('misused-promises-ext: ' + row.replaceAll('\t', ' '), (t) => {
    const { source, errors, handled } = buildCase(site, expected, actual)
    compare(t, source, errors, handled)
  })
}

test('no-misused-promises checksVoidReturn messages match each site', () => {
  assert.equal(
    lintText('declare function run(cb: () => void): void; run(async () => {});', { rules })[0]?.message,
    'Promise-returning function provided to argument where a void return was expected.',
  )
  assert.equal(
    lintText('const cb: () => void = async () => {};', { rules })[0]?.message,
    'Promise-returning function provided to variable where a void return was expected.',
  )
  assert.equal(
    lintText('function make(): () => void { return async () => {}; }', { rules })[0]?.message,
    'Promise-returning function provided to return value where a void return was expected.',
  )
  assert.equal(
    lintText('const h: { cb: () => void } = { cb: async () => {} };', { rules })[0]?.message,
    'Promise-returning function provided to property where a void return was expected.',
  )
  assert.equal(
    lintText('declare const p: Promise<number>; const x = { ...p };', { rules })[0]?.message,
    'Expected a non-Promise value to be spread in an object.',
  )
})

test('no-misused-promises handles overloads, unions, shorthand, new, and JSX attributes', (t) => {
  // オーバーロードでPromise返しが選ばれる場合は許容
  compare(
    t,
    'declare function run(cb: () => Promise<void>): void; declare function run(cb: () => void): void; run(async () => {});',
    0,
    false,
  )
  // 関数型のunionにPromise返しがあれば許容
  compare(
    t,
    'declare function run(cb: (() => void) | (() => Promise<void>)): void; run(async () => {});',
    0,
    false,
  )
  // ShorthandPropertyAssignment
  compare(
    t,
    'async function onClick() {} export const h: { onClick: () => void } = { onClick };',
    1,
    false,
  )
  // NewExpression
  compare(
    t,
    'declare class Runner { constructor(cb: () => void); } new Runner(async () => {});',
    1,
    false,
  )
  // Rest parameter
  compare(
    t,
    'declare function runAll(...cbs: (() => void)[]): void; runAll(() => {}, async () => {});',
    1,
    false,
  )
  // Array.prototype.forEach
  compare(t, '[1, 2].forEach(async (x) => { await Promise.resolve(x); });', 1, false)
  // Object spread with strictNullChecks: false
  compare(
    t,
    'declare const pu: Promise<number> | undefined; export const x = { ...pu };',
    1,
    false,
    { strict: false },
  )
  // JSX attribute
  compare(
    t,
    'declare global { namespace JSX { interface IntrinsicElements { button: { onClick: () => void }; } } } export const el = <button onClick={async () => {}} />;',
    1,
    false,
    { jsx: 'preserve' },
    'tsx',
  )
  // Native fast-path for non-narrowable spread call results
  compare(t, 'declare function f(): Promise<number> | undefined; export const x = { ...f() };', 0, true)
  compare(t, 'declare function f(): { a: number }; export const x = { ...f() };', 0, true)
})

test('review regressions: member calls, overloads, assignments, spread casts, conditionals, arrow returns, computed keys, tuple spreads', (t) => {
  // Member call vs local function of same name
  compare(
    t,
    'declare function run(cb: () => void): void; declare const obj: { run(cb: () => Promise<void>): void }; declare function f(): Promise<void>; obj.run(f);',
    0,
    false,
  )
  // Array.prototype.push with Promise-returning callback into (() => void)[]
  compare(
    t,
    'declare const xs: Array<() => void>; declare function f(): Promise<void>; xs.push(f);',
    1,
    false,
  )
  // Overloaded function with same void return: first overload selected
  compare(
    t,
    'function run(cb: () => void): void; function run(cb: () => Promise<void>): void; function run(cb: () => void): void {} declare function f(): Promise<void>; run(f);',
    1,
    false,
  )
  // Member assignment & indexed assignment
  compare(
    t,
    'declare const obj: { cb: () => void }; declare function f(): Promise<void>; obj.cb = f;',
    1,
    false,
  )
  compare(
    t,
    'declare const obj: { cb: () => void }; declare function f(): Promise<void>; obj["cb"] = f;',
    1,
    false,
  )
  // Object spread with type assertion `as object`
  compare(
    t,
    'declare function f(): Promise<void>; export const x = { ...f() as object };',
    0,
    false,
  )
  // Callable overload where only uncallable overload returns Promise
  compare(
    t,
    'declare function f(x: 1): void; declare function f(x: 2): Promise<void>; export const g: (x: 1) => void = f;',
    0,
    false,
  )
  // Conditional expression returning Promise in one branch
  compare(
    t,
    'declare const b: boolean; declare function f(): Promise<void>; export const cb: () => void = b ? f : () => {};',
    1,
    false,
  )
  // Concise arrow returning async arrow where () => () => void is expected
  compare(
    t,
    'export const make: () => () => void = () => async () => {};',
    1,
    false,
  )
  // Async function returning Promise<() => Promise<void>> where Promise<() => void> is expected
  compare(
    t,
    'declare function f(): Promise<() => Promise<void>>; export async function make(): Promise<() => void> { return f(); }',
    1,
    false,
  )
  // Discriminated union object literal method
  compare(
    t,
    'type U = { kind: "a"; cb: () => void } | { kind: "b"; cb: () => Promise<void> }; export const u: U = { kind: "a", async cb() {} };',
    1,
    false,
  )
  // Computed property name method
  compare(
    t,
    'const key = "cb"; export const h: { cb: () => void } = { async [key]() {} };',
    1,
    false,
  )
  // Tuple argument spread
  compare(
    t,
    'declare function register(cb: () => void): void; declare const args: [() => Promise<void>]; register(...args);',
    1,
    false,
  )
  compare(
    t,
    'declare function register(cb: () => void): void; declare const args: [() => void]; register(...args);',
    0,
    false,
  )
  // R2 regressions: arity/union overload, tuple rest param spread, shorthand/paren discriminant, logical assignment, unique symbol key
  compare(
    t,
    'declare function f(): void; declare function f(x: number): Promise<void>; export const g: () => void = f;',
    0,
    false,
  )
  compare(
    t,
    'declare function f(x: "a"): void; declare function f(x: "b" | "c"): Promise<void>; export const g: (x: "a") => void = f;',
    0,
    false,
  )
  compare(
    t,
    'declare function run(...args: [number, () => void, () => Promise<void>]): void; declare const args: [number, () => Promise<void>, () => Promise<void>]; run(...args);',
    1,
    false,
  )
  compare(
    t,
    'declare function run(...args: [() => void, () => void]): void; declare const args: [() => Promise<void>, () => Promise<void>]; run(...args);',
    1,
    false,
  )
  compare(
    t,
    'type U = { kind: "a"; cb: () => void } | { kind: "b"; cb: () => Promise<void> }; const kind = "a"; export const u: U = { kind, async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'type U = { kind: "a"; cb: () => void } | { kind: "b"; cb: () => Promise<void> }; export const u: U = { kind: ("a"), async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'let cb: (() => void) | undefined = undefined; cb ??= async () => {};',
    1,
    false,
  )
  compare(
    t,
    'declare const cb: unique symbol; export const u: { [cb]: () => void } = { async [cb]() {} };',
    1,
    false,
  )
  // R3 regressions: tuple-rest overload arity, disjoint object overload, variadic/leading-rest tuple spreads, union/symbol discriminants, Record index signatures, ||= &&=
  compare(
    t,
    'declare function f(): void; declare function f(...args: [number]): Promise<void>; export const g: () => void = f;',
    0,
    false,
  )
  compare(
    t,
    'declare function f(x: { kind: "a" }): void; declare function f(x: { kind: "b" } | { kind: "c" }): Promise<void>; export const g: (x: { kind: "a" }) => void = f;',
    0,
    false,
  )
  compare(
    t,
    'declare function f(...args: [string, ...(() => void)[]]): void; declare const args: [string, () => Promise<void>]; f(...args);',
    1,
    false,
  )
  compare(
    t,
    'declare function f(...args: [string, ...(() => void)[]]): void; declare const args: [string, ...(() => Promise<void>)[]]; f(...args);',
    1,
    false,
  )
  compare(
    t,
    'declare function run(...args: [...number[], () => void]): void; declare const args: [() => Promise<void>]; run(...args);',
    1,
    false,
  )
  compare(
    t,
    'declare function run(...args: [...number[], () => void]): void; declare const args: [number, number, () => Promise<void>]; run(...args);',
    1,
    false,
  )
  compare(
    t,
    'type U = { kind: "a" | "b"; cb: () => void } | { kind: "c" | "d"; cb: () => Promise<void> }; export const u: U = { kind: "a", async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'declare const k: unique symbol; type U = { [k]: "a"; cb: () => void } | { [k]: "b"; cb: () => Promise<void> }; export const u: U = { [k]: "a", async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'export const handlers: Record<string, () => void> = { async click() {} };',
    1,
    false,
  )
  compare(
    t,
    'async function click() {} export const handlers: Record<string, () => void> = { click };',
    1,
    false,
  )
  compare(
    t,
    'let cb: (() => void) | undefined = undefined; cb ||= async () => {};',
    1,
    false,
  )
  compare(
    t,
    'let cb: (() => void) | undefined = undefined; cb &&= async () => {};',
    1,
    false,
  )
  // R4 regressions: variadic leading-rest spread suffix, tuple-rest/symbol overload, multi-member discriminant, symbol value discriminant, Record<number|symbol>
  compare(
    t,
    'declare function run(...args: [...number[], () => void]): void; declare const xs: [...number[], () => Promise<void>]; run(...xs);',
    1,
    false,
  )
  compare(
    t,
    'declare function run(...args: [...(() => void)[], () => Promise<void>]): void; declare const xs: [...(() => void)[], () => Promise<void>]; run(...xs);',
    0,
    false,
  )
  compare(
    t,
    'declare function f(...args: ["a"]): void; declare function f(...args: ["b"]): Promise<void>; export const g: (x: "a") => void = f;',
    0,
    false,
  )
  compare(
    t,
    'declare const k: unique symbol; declare function f(x: { [k]: "a" }): void; declare function f(x: { [k]: "b" }): Promise<void>; export const g: (x: { [k]: "a" }) => void = f;',
    0,
    false,
  )
  compare(
    t,
    'type U = { kind: "a" | "b"; cb: () => void } | { kind: "a" | "c"; cb: () => void } | { kind: "d"; cb: () => Promise<void> }; export const u: U = { kind: "a", async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'declare const s1: unique symbol; declare const s2: unique symbol; type U = { kind: typeof s1; cb: () => void } | { kind: typeof s2; cb: () => Promise<void> }; export const u: U = { kind: s1, async cb() {} };',
    1,
    false,
  )
  compare(
    t,
    'const k = 0; export const handlers: Record<number, () => void> = { async [k]() {} };',
    1,
    false,
  )
  compare(
    t,
    'export const handlers: Record<number, () => void> = { async "1"() {} };',
    1,
    false,
  )
  compare(
    t,
    'declare const s: unique symbol; export const handlers: Record<symbol, () => void> = { async [s]() {} };',
    1,
    false,
  )
})
