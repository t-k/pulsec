import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { lintFiles, strict } from '../dist/engine.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

function makeProject(t: test.TestContext, files: Record<string, string>, compilerOptions: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-v2-lint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tsconfig = join(dir, 'tsconfig.json')
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        types: [],
        ...compilerOptions,
      },
      include: ['src/**/*.ts'],
    }),
  )
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return { dir, tsconfig }
}

function runV2(tsconfig: string, rules: string, extraArgs: string[] = []) {
  const res = spawnSync(bin, ['lint', '--v2', '-p', tsconfig, '--rule', rules, '--json', ...extraArgs], {
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    encoding: 'utf8',
  })
  assert.doesNotMatch(res.stderr, /Sanitizer|runtime error:/)
  const stats = JSON.parse(res.stderr.trim())
  const reports = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : []
  return { status: res.status, stats, reports }
}

test('v2 lint handles all 6 strict rules natively with zero unsupported files', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/lib.ts': [
      'export async function fetchValue(): Promise<number> { return 1; }',
      'export type Mode = "fast" | "safe";',
      'export function runCb(cb: () => void): void { cb(); }',
    ].join('\n'),
    'src/main.ts': [
      'import { fetchValue, type Mode, runCb } from "./lib";',
      'export async function demo(m: Mode, obj: { id: string }) {',
      '  debugger;',
      '  fetchValue();',
      '  await 42;',
      '  if (fetchValue()) {}',
      '  runCb(async () => {});',
      '  switch (m) { case "fast": break; }',
      '  if (obj) {}',
      '}',
    ].join('\n'),
  })

  const all6 =
    'no-debugger,no-floating-promises,await-thenable,no-misused-promises,switch-exhaustiveness-check,no-unnecessary-condition'
  const res = runV2(tsconfig, all6)
  assert.equal(res.status, 1)
  assert.equal(res.stats.Unsupported, 0)
  assert.equal(res.stats.Independent, 2)

  const nativeKeys = res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`).sort()
  const tsDiags = lintFiles([join(dirname(tsconfig), 'src/main.ts')], {
    tsconfig,
    rules: strict,
  })
  const tsKeys = tsDiags.map((d) => `${d.ruleId}:${d.line}`).sort()
  assert.deepEqual(nativeKeys, tsKeys)
  assert.ok(nativeKeys.includes('no-debugger:3'))
  assert.ok(nativeKeys.includes('no-floating-promises:4'))
  assert.ok(nativeKeys.includes('await-thenable:5'))
  assert.ok(nativeKeys.includes('no-misused-promises:6'))
  assert.ok(nativeKeys.includes('no-misused-promises:7'))
  assert.ok(nativeKeys.includes('switch-exhaustiveness-check:8'))
  assert.ok(nativeKeys.includes('no-unnecessary-condition:9'))
})

test('v2 lint reports clean exit 0 on well-typed cross-module strict code', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/lib.ts': [
      'export async function work(): Promise<void> {}',
      'export type Kind = "a" | "b";',
    ].join('\n'),
    'src/main.ts': [
      'import { work, type Kind } from "./lib";',
      'export async function ok(k: Kind, maybe?: { id: number }) {',
      '  await work();',
      '  void work();',
      '  work().catch(() => {});',
      '  switch (k) { case "a": break; case "b": break; }',
      '  if (maybe?.id) {}',
      '  while (true) { break; }',
      '}',
    ].join('\n'),
  })
  const all6 =
    'no-debugger,no-floating-promises,await-thenable,no-misused-promises,switch-exhaustiveness-check,no-unnecessary-condition'
  const res = runV2(tsconfig, all6)
  assert.equal(res.status, 0)
  assert.equal(res.stats.Unsupported, 0)
  assert.deepEqual(res.reports, [])
})

test('v2 lint declines soundly when strictNullChecks is disabled', { skip }, (t) => {
  const { tsconfig } = makeProject(
    t,
    { 'src/main.ts': 'declare function f(): Promise<void> | undefined; if (f()) {}' },
    { strictNullChecks: false },
  )
  const res = runV2(tsconfig, 'no-misused-promises')
  assert.equal(res.status, 2)
  assert.equal(res.stats.Unsupported, 1)
})

test('v2 lint handles narrowed union and generic constraints accurately', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/main.ts': [
      'export async function genericTask<T extends Promise<void>>(p: T) {',
      '  p;',
      '  await p;',
      '}',
      'export function narrowed(x: "a" | "b" | null) {',
      '  if (!x) return;',
      '  switch (x) { case "a": break; }',
      '}',
    ].join('\n'),
  })
  const res = runV2(tsconfig, 'no-floating-promises,await-thenable,switch-exhaustiveness-check')
  assert.equal(res.status, 1)
  assert.equal(res.stats.Unsupported, 0)
  assert.deepEqual(
    res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`),
    ['no-floating-promises:2', 'switch-exhaustiveness-check:7'],
  )
})

test('syntax-only no-debugger stays on fast syntax-only path by default', { skip }, (t) => {
  const { tsconfig } = makeProject(t, { 'src/main.ts': 'debugger;' })
  const res = spawnSync(bin, ['lint', '-p', tsconfig, '--rule', 'no-debugger', '--json'], {
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    encoding: 'utf8',
  })
  assert.equal(res.status, 1)
  const stats = JSON.parse(res.stderr.trim())
  assert.equal(stats.SyntaxOnly, 1)
  assert.equal(stats.TypedLint, 0)
  assert.equal(stats.Unsupported, 0)
})

test('R1 regressions: cache separation between auto-v2 fallback and explicit --v2', { skip }, (t) => {
  const { dir, tsconfig } = makeProject(t, {
    'src/main.ts': 'export async function g(f: () => Promise<void>) { for (; f(); ) {} }',
  })
  const cacheDir = join(dir, '.cache')
  // 1. Explicit --v2 declines (status 2) on 2-child `for (; f(); ) {}`
  const before = runV2(tsconfig, 'no-misused-promises', ['--cache-dir', cacheDir])
  assert.equal(before.status, 2)
  // 2. Default auto-v2 falls back to legacy and succeeds (status 1)
  const autoRes = spawnSync(
    bin,
    ['lint', '-p', tsconfig, '--rule', 'no-misused-promises', '--json', '--cache-dir', cacheDir],
    { encoding: 'utf8' },
  )
  assert.equal(autoRes.status, 1)
  // 3. Explicit --v2 with the SAME cacheDir must STILL return status 2 (never poisoned by fallback cache)
  const after = runV2(tsconfig, 'no-misused-promises', ['--cache-dir', cacheDir])
  assert.equal(after.status, 2)
  // 4. PULSEC_C_V2=1 must also return status 2
  const envV2 = spawnSync(
    bin,
    ['lint', '-p', tsconfig, '--rule', 'no-misused-promises', '--json', '--cache-dir', cacheDir],
    { env: { ...process.env, PULSEC_C_V2: '1' }, encoding: 'utf8' },
  )
  assert.equal(envV2.status, 2)
})

test('R1 regressions: Record<string, Promise<void>>, { then: number }, mixed spread, zero literals, compound unchecked index', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/main.ts': [
      'export async function checks(',
      '  values: Record<string, Promise<void>>,',
      '  a: { id: number }[],',
      '  b: { id: number }[],',
      '  flag: boolean,',
      '  pl: PromiseLike<number>,',
      ') {',
      '  values;',
      '  if (values) {}',
      '  if (0.0) {}',
      '  if (0x0) {}',
      '  if (0x0n) {}',
      '  if (flag ? a[0] : b[0]) {}',
      '  await pl;',
      '}',
    ].join('\n'),
  })
  const rules = 'no-floating-promises,await-thenable,no-misused-promises,no-unnecessary-condition'
  // Check Record<string, Promise<void>> + PromiseLike under --v2
  const res = runV2(tsconfig, 'no-floating-promises,await-thenable,no-misused-promises')
  assert.equal(res.status, 0)
  assert.equal(res.stats.Unsupported, 0)
  assert.deepEqual(res.reports, [])

  // Check { then: number } under await-thenable: never false-positives (declines to TS -> clean)
  const { tsconfig: thenNumCfg } = makeProject(t, {
    'src/main.ts': 'export async function tn(x: { then: number }) { await x; }',
  })
  const tnV2 = runV2(thenNumCfg, 'await-thenable')
  assert.notEqual(tnV2.status, 1)
  const tnDiags = lintFiles([join(dirname(thenNumCfg), 'src/main.ts')], {
    tsconfig: thenNumCfg,
    rules: strict.filter((r) => r.name === 'await-thenable'),
  })
  assert.deepEqual(tnDiags, [])

  // Check zero literals (0.0, 0x0, 0x0n) report always falsy
  const { tsconfig: zeroCfg } = makeProject(t, {
    'src/main.ts': 'export function z() { if (0.0) {} if (0x0) {} if (0x0n) {} }',
  })
  const zRes = runV2(zeroCfg, 'no-unnecessary-condition')
  assert.equal(zRes.status, 1)
  assert.equal(zRes.stats.Unsupported, 0)
  assert.equal(zRes.reports.length, 3)
  assert.ok(zRes.reports.every((r: { message: string }) => r.message.includes('always falsy')))

  // Check compound unchecked index access and mixed spread match TS (clean, zero false positive)
  const tsDiags = lintFiles([join(dirname(tsconfig), 'src/main.ts')], {
    tsconfig,
    rules: strict.filter((r) => rules.split(',').includes(r.name)),
  })
  assert.equal(
    tsDiags.filter((d) => d.line === 13).length,
    0,
  )
  const { tsconfig: spreadCfg } = makeProject(t, {
    'src/main.ts': 'export function sp(mixed: Promise<void> | { id: number }) { return { ...mixed }; }',
  })
  const spDiags = lintFiles([join(dirname(spreadCfg), 'src/main.ts')], {
    tsconfig: spreadCfg,
    rules: strict.filter((r) => r.name === 'no-misused-promises'),
  })
  assert.deepEqual(spDiags, [])
})

test('R1 regressions: default auto-v2 mode runs directly on strict multi-file project', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/lib.ts': 'export async function go(): Promise<void> {}',
    'src/main.ts': 'import { go } from "./lib"; go();',
  })
  const res = spawnSync(bin, ['lint', '-p', tsconfig, '--rule', 'no-floating-promises', '--json'], {
    env: { ...process.env, PULSEC_NATIVE_STATS: '1' },
    encoding: 'utf8',
  })
  assert.equal(res.status, 1)
  const reports = JSON.parse(res.stdout.trim())
  assert.equal(reports.length, 1)
  assert.equal(reports[0].ruleId, 'no-floating-promises')
})

test('R2 regressions: mixed then union, interface extends Promise, !xs[0], 1e-400/5e-324, Record union dot-access', { skip }, (t) => {
  // 1. Mixed `then` union (`number | ((cb: () => void) => void)`) must NOT trigger no-misused-promises
  const { tsconfig: thenUnionCfg } = makeProject(t, {
    'src/main.ts': 'export function f(x: { then: number | ((cb: () => void) => void) }) { if (x) {} }',
  })
  const tuRes = runV2(thenUnionCfg, 'no-misused-promises')
  assert.equal(tuRes.status, 0)
  assert.deepEqual(tuRes.reports, [])

  // 2. `interface Task extends Promise<number>` must be recognized as thenable
  const { tsconfig: heritageCfg } = makeProject(t, {
    'src/main.ts': [
      'interface Task extends Promise<number> { cancel(): void }',
      'export async function run(task: Task) {',
      '  task;',
      '  await task;',
      '}',
    ].join('\n'),
  })
  const hRes = runV2(heritageCfg, 'no-floating-promises,await-thenable')
  assert.equal(hRes.status, 1)
  assert.equal(hRes.stats.Unsupported, 0)
  assert.deepEqual(
    hRes.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`),
    ['no-floating-promises:3'],
  )

  // 3. `!xs[0]`, `!(flag ? xs[0] : ys[0])`, and `Record union .missing` each decline cleanly under --v2 (zero false positive)
  for (const snippet of [
    'export function g(xs: { id: number }[]) { if (!xs[0]) return; }',
    'export function g(xs: { id: number }[], ys: { id: number }[], flag: boolean) { if (!(flag ? xs[0] : ys[0])) return; }',
    'export function g(rec: Record<string, { a: number }> | Record<string, { b: number }>) { if (rec.missing) return; }',
  ]) {
    const { tsconfig: negIdxCfg } = makeProject(t, { 'src/main.ts': snippet })
    const niRes = runV2(negIdxCfg, 'no-unnecessary-condition')
    assert.equal(niRes.status, 2)
    assert.equal(niRes.stats.Unsupported, 1)
    assert.deepEqual(niRes.reports, [])
  }

  // 4. `1e-400` underflows to 0 (always falsy), `5e-324` is non-zero (always truthy)
  const { tsconfig: expCfg } = makeProject(t, {
    'src/main.ts': 'export function e() { if (1e-400) {} if (5e-324) {} }',
  })
  const eRes = runV2(expCfg, 'no-unnecessary-condition')
  assert.equal(eRes.status, 1)
  assert.equal(eRes.stats.Unsupported, 0)
  assert.equal(eRes.reports.length, 2)
  assert.match(eRes.reports[0].message, /always falsy/)
  assert.match(eRes.reports[1].message, /always truthy/)
})

test('v2 lint types an optional conditional callback whose mismatch is hidden by @ts-ignore', { skip }, (t) => {
  // Same shape as the `validate` option in kysely's mssql-driver.ts. Type errors never matter to lint,
  // so the result must not depend on the directive.
  const source = (directive: string, result: string) =>
    [
      'interface Resource { ok(): Promise<boolean> }',
      `interface Options { size?: number; validate?(resource: Resource): ${result} }`,
      'declare function work(): Promise<void>;',
      'export function make(base: { size?: number }, enabled: boolean): Options {',
      '  work();',
      '  const options: Options = {',
      '    ...base,',
      `    ${directive}`,
      '    validate: enabled ? undefined : (resource) => resource.ok(),',
      '  };',
      '  return options;',
      '}',
    ].join('\n')
  for (const directive of ['// @ts-ignore', '// no directive']) {
    const { tsconfig } = makeProject(t, { 'src/main.ts': source(directive, 'boolean') })
    const res = runV2(tsconfig, 'no-debugger,no-floating-promises')
    assert.equal(res.status, 1, JSON.stringify(res.stats))
    assert.equal(res.stats.Unsupported, 0)
    assert.deepEqual(
      res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`),
      ['no-floating-promises:5'],
    )
  }

  // A promise-returning callback where void is expected must be reported or declined, never accepted.
  const { tsconfig: voidCfg } = makeProject(t, { 'src/main.ts': source('// no directive', 'void') })
  assert.notEqual(runV2(voidCfg, 'no-misused-promises').status, 0)
})

test('v2 lint does not decline on declaration errors that only the checker reports', { skip }, (t) => {
  // `in T` is wrong here (TS2636). Lint reads the declared types and must still find the floating promise.
  const { tsconfig } = makeProject(t, {
    'src/main.ts': [
      'export interface Sink<in T> { value: T }',
      'declare function work(): Promise<void>;',
      'export function run(sink: Sink<string>): void {',
      '  work();',
      '}',
    ].join('\n'),
  })
  const res = runV2(tsconfig, 'no-debugger,no-floating-promises')
  assert.equal(res.status, 1, JSON.stringify(res.stats))
  assert.equal(res.stats.Unsupported, 0)
  assert.deepEqual(
    res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`),
    ['no-floating-promises:4'],
  )

  // The checker must keep rejecting or declining the same project.
  const check = spawnSync(bin, ['check', '--v2', '-p', tsconfig, '--json'], { encoding: 'utf8' })
  assert.notEqual(check.status, 0)
})

test('v2 lint finds statements nested below typed declarations and childless siblings', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/main.ts': [
      'declare function work(): Promise<void>;',
      'export class Job {',
      '  run(input: { id: string } | undefined, list: string[]): void {',
      '    if (input) { debugger; work(); }',
      '    for (const item of list) { ; debugger; }',
      '  }',
      '}',
    ].join('\n'),
  })
  const res = runV2(tsconfig, 'no-debugger,no-floating-promises')
  assert.equal(res.status, 1, JSON.stringify(res.stats))
  assert.equal(res.stats.Unsupported, 0)
  assert.deepEqual(
    res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`),
    ['no-debugger:4', 'no-floating-promises:4', 'no-debugger:5'],
  )
})

test('v2 lint preserves unresolved import specifier in decline reason', { skip }, (t) => {
  const { tsconfig } = makeProject(t, {
    'src/main.ts': 'import { x } from "missing-pkg-v2"; void x;',
  })
  const res = runV2(tsconfig, 'no-floating-promises')
  assert.equal(res.status, 2)
  assert.ok(
    Array.isArray(res.stats.DeclineReasons) &&
      res.stats.DeclineReasons.some((r: string) => r.includes("unresolved import 'missing-pkg-v2'")),
    JSON.stringify(res.stats),
  )
})
