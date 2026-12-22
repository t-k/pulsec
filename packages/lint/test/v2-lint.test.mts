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

const demandRules = 'no-debugger,no-floating-promises'

/** v2 must decide `source` on its own, and agree with both `expected` and the TypeScript engine. */
function agrees(
  t: test.TestContext,
  source: string,
  expected: string[],
  { rules = demandRules, options = {}, files = {} }: { rules?: string; options?: Record<string, unknown>; files?: Record<string, string> } = {},
) {
  const { dir, tsconfig } = makeProject(t, { 'src/main.ts': source, ...files }, options)
  const res = runV2(tsconfig, rules)
  assert.equal(res.stats.Unsupported, 0, `${source}\n${JSON.stringify(res.stats)}`)
  const native = res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`)
  assert.deepEqual(native, expected, source)
  assert.equal(res.status, expected.length ? 1 : 0, source)
  const roots = ['src/main.ts', ...Object.keys(files)].filter((f) => f.startsWith('src/')).map((f) => join(dir, f))
  const ts = lintFiles(roots, { tsconfig, rules: strict.filter((r) => rules.split(',').includes(r.name)) })
  assert.deepEqual(ts.map((d) => `${d.ruleId}:${d.line}`).sort(), [...expected].sort(), `TypeScript engine: ${source}`)
}

/** v2 may decline, but it must never call `source` clean. */
function neverClean(t: test.TestContext, source: string, options: Record<string, unknown> = {}) {
  const { tsconfig } = makeProject(t, { 'src/main.ts': source }, options)
  const res = runV2(tsconfig, demandRules)
  assert.notEqual(res.status, 0, source)
}

const job = 'declare function job(): Promise<void>;'

test('lint reports survive @ts-ignore, @ts-expect-error and @ts-nocheck', { skip }, (t) => {
  for (const pragma of ['// @ts-ignore', '// @ts-expect-error', '/* @ts-expect-error */']) {
    agrees(t, `${job}\n${pragma}\njob();\n${pragma}\ndebugger;`, ['no-floating-promises:3', 'no-debugger:5'])
  }
  agrees(t, `// @ts-nocheck\n${job}\njob();`, ['no-floating-promises:3'])
})

test('type errors behind @ts-expect-error leave an error type, not a missing one', { skip }, (t) => {
  agrees(t, 'export function f(d: { value: unknown }): void {\n  // @ts-expect-error\n  d.value.push(1);\n}', [])
  agrees(t, 'export function f(d: { issues?: undefined }): void {\n  // @ts-expect-error\n  d.issues?.push(1);\n}', [])
  // Reading on through an error type must not stop the rest of the body from being checked.
  for (const tail of ['.c', '.c(1)', '.c.e()']) {
    agrees(t, `${job}\nexport function f(d: { a: number }): void {\n  // @ts-expect-error\n  const v = d.b${tail};\n  job();\n}`, ['no-floating-promises:5'])
  }
  // A bad argument keeps the declared return type, so the promise still floats.
  neverClean(t, 'declare const api: { send(n: number): Promise<void> };\n// @ts-expect-error\napi.send("x");')
})

test('bodies without a lint site are skipped, and nested sites are not missed', { skip }, (t) => {
  agrees(t, `${job}\nexport function f(a: number): number { const b = a + 1; return b; }\nexport class C {\n  m(a: number): number { return a; }\n  n(): void { job(); }\n  get g(): number { return 1; }\n  constructor(readonly z: number) {}\n}`, ['no-floating-promises:5'])
  const nested = [
    'export function f(): void { const g = () => { job(); }; g(); }',
    'export function f(): number { class K { m(): void { job(); } } return new K() ? 1 : 0; }',
    'export function f(xs: number[]): number[] { return xs.map((x) => { job(); return x; }); }',
    'export const f = (): number => { [1].forEach(() => { job(); }); return 1; };',
    'export const f: () => void = () => { if (1 > 0) { job(); } };',
    'export class C { p: () => void = () => { job(); }; }',
    'export class C { constructor() { job(); } }',
    'export class C { get s(): number { return 1; } set s(v: number) { job(); } }',
    'export function f(cb: () => void = () => { job(); }): void { cb(); }',
    'export const o = { m(): number { job(); return 1; } };',
  ]
  for (const line of nested) {
    agrees(t, `${job}\n${line.replace('job();', 'job(); debugger;')}`, ['no-floating-promises:2', 'no-debugger:2'])
  }
})

test('a skipped callback does not pick another overload', { skip }, (t) => {
  agrees(
    t,
    [
      'declare function pick(cb: () => string): void;',
      'declare function pick(cb: () => number): Promise<void>;',
      'pick(() => 1);',
      'pick(() => "a");',
      'pick((): number => { return 1; });',
    ].join('\n'),
    ['no-floating-promises:3', 'no-floating-promises:5'],
  )
})

test('leaf modules without a site are skipped, imported and declining ones are not', { skip }, (t) => {
  agrees(t, 'import { run } from "./dep";\nrun();', ['no-floating-promises:2'], {
    files: {
      'src/dep.ts': 'export const run = () => Promise.resolve(1);',
      'src/leaf.ts': 'import { run } from "./dep";\nexport const x: Promise<number> = run();\nexport default x;',
    },
  })
  const { tsconfig } = makeProject(t, { 'src/main.ts': 'export const x = 1;' }, { strict: false })
  assert.equal(runV2(tsconfig, demandRules).status, 2)
})

test('await-thenable treats a body without await as skippable only for its own rule', { skip }, (t) => {
  agrees(t, `${job}\nexport async function f(): Promise<void> { job(); }\nexport async function g(): Promise<void> { await 1; }`, ['await-thenable:3'], { rules: 'await-thenable' })
  agrees(t, 'export function f(o: { a: number }): number { if (o) { return 1; } return 2; }', ['no-unnecessary-condition:1'], { rules: 'no-debugger,no-unnecessary-condition' })
})

test('known non-thenable calls are decided without a decline', { skip }, (t) => {
  const dom = { lib: ['ES2022', 'DOM', 'DOM.Iterable'] }
  const clean = [
    'let id: ReturnType<typeof setTimeout> | undefined; clearTimeout(id);',
    'queueMicrotask(() => {});',
    'export class E extends Error { constructor() { super("x"); Object.setPrototypeOf(this, E.prototype); } }',
    'export function f(a: { x: number }, b: { y: number }): void { Object.assign(a, b); }',
    'export function f(it: Iterator<number>): void { it.return?.(); }',
    'export function f<T>(v: T): T[keyof T] { return v[Object.keys(v as object)[0] as keyof T]; } export function g<T>(v: T): void { f(v); }',
    'export function f(head: HTMLElement, el: HTMLElement): void { head.appendChild(el); head.insertBefore(el, null); }',
    'export const f = (({ cb }: any) => { const r: any = {}; r.x = () => { cb?.(); return 1; }; return r; }) as any;',
    'export function f(o: any): void { const { list } = o; for (const fn of list) { fn(); } }',
    'export function f(): void { let r: (() => void) | undefined; r = () => {}; r!(); }',
    'export class R<T> { list: T[] = []; add(v: T): this { this.list.push(v); return this; } } export function f(r: R<string>): void { r.add("a"); }',
  ]
  for (const line of clean) agrees(t, line, [], { options: dom })
})

test('look-alikes of the known calls still report or decline', { skip }, (t) => {
  const promised = [
    'function clearTimeout(n: number): Promise<number> { return Promise.resolve(n); }\nclearTimeout(1);\nexport {};',
    'const Object = { setPrototypeOf(a: unknown, b: unknown): Promise<unknown> { return Promise.resolve([a, b]); } };\nObject.setPrototypeOf(1, 2);\nexport {};',
    'export function f(p: Promise<void>, b: { y: number }): void {\n  Object.assign(p, b); }',
    'export function f(it: AsyncIterator<number>): void {\n  it.return?.(); }',
    'export function f<T extends { k: Promise<void> }>(v: T): void {\n  v.k; }',
    'export function f(m: { get(): (() => Promise<void>) | undefined }): void { let x: (() => Promise<void>) | undefined; x = m.get();\n  x!(); }',
    'type Maybe<T> = T | Promise<T>; declare function m(): Maybe<void>;\nm();\nexport {};',
    'export class R<T> { then(cb: (v: T) => void): void { cb(undefined as T); } add(): this { return this; } } export function f(r: R<string>): void {\n  r.add(); }',
  ]
  for (const source of promised) neverClean(t, source, { lib: ['ES2022', 'DOM'] })
  // An evolving `any` binding is not a declared one.
  neverClean(t, 'export function f(): void { let g; g = () => Promise.resolve(1);\n  g(); }')
})

test('discarded calls use the return type inferred later, not a provisional void', { skip }, (t) => {
  const members = 'async w(m: { a: string }) { }\n  x() { return this.w({ a: "" }); }\n  y() { return 1; }\n  z(s: string) { s.trim(); }'
  const rules = `${demandRules},await-thenable`
  const cases: [string, string[]][] = [
    [`export class A {\n  go(): void {\n    this.w({ a: "" });\n    this.x();\n    this.y();\n    this.z("");\n  }\n  ${members}\n}`, ['no-floating-promises:3', 'no-floating-promises:4']],
    [`export class A {\n  go(o?: A): void {\n    o?.w({ a: "" });\n    o?.y();\n  }\n  ${members}\n}`, ['no-floating-promises:3']],
    [`export class A {\n  async go(o?: A): Promise<void> {\n    await this.w({ a: "" });\n    await this.x();\n    await o?.w({ a: "" });\n    await this.y();\n  }\n  ${members}\n}`, ['await-thenable:6']],
    ['export const rec = async (n: number) => {\n  if (n) {\n    rec(n - 1);\n    await rec(n - 1);\n  }\n};', ['no-floating-promises:3']],
    ['export async function rec(n: number) {\n  if (n) {\n    rec(n - 1);\n    await rec(n - 1);\n  }\n}', ['no-floating-promises:3']],
    ['export function first(): void {\n  later(1);\n  viaLater();\n  plain();\n}\nasync function later(n: number) { return n; }\nfunction viaLater() { return later(1); }\nfunction plain() { return 1; }', ['no-floating-promises:2', 'no-floating-promises:3']],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected, { rules })
})

test('switch over typeof covers all eight type names', { skip }, (t) => {
  const rules = 'switch-exhaustiveness-check'
  const all = ['string', 'number', 'bigint', 'boolean', 'symbol', 'undefined', 'object', 'function']
  const over = (names: string[], tail = '') =>
    `export function f(x: unknown): number {\n  let n = 0;\n  switch (typeof x) { ${names.map((v) => `case "${v}": n = 1; break;`).join(' ')} ${tail} }\n  return n;\n}`
  agrees(t, over(all), [], { rules })
  agrees(t, over(['string'], 'default: n = 2;'), [], { rules })
  for (const gone of all) agrees(t, over(all.filter((v) => v !== gone)), ['switch-exhaustiveness-check:3'], { rules })
  agrees(t, 'export function f(x: string): number { let n = 0; switch (x) { case "string": n = 1; } return n; }', [], { rules })
  // Through a variable the union may have been narrowed, so v2 leaves it to a fallback.
  const { tsconfig } = makeProject(t, { 'src/main.ts': 'export function f(x: unknown): number { const k = typeof x; let n = 0; switch (k) { case "string": n = 1; } return n; }' })
  assert.notEqual(runV2(tsconfig, rules).status, 0)
})
