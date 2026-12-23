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

/** v2 may decline `source`, but a verdict must match the TypeScript engine, which must report `expected`. */
function declinesOrAgrees(t: test.TestContext, source: string, expected: string[], rules = demandRules) {
  const { dir, tsconfig } = makeProject(t, { 'src/main.ts': source })
  const ts = lintFiles([join(dir, 'src/main.ts')], { tsconfig, rules: strict.filter((r) => rules.split(',').includes(r.name)) })
  assert.deepEqual(ts.map((d) => `${d.ruleId}:${d.line}`).sort(), expected, `TypeScript engine: ${source}`)
  const res = runV2(tsconfig, rules)
  if (res.stats.Unsupported) {
    assert.equal(res.status, 2, source)
    return
  }
  assert.deepEqual(res.reports.map((r: { ruleId: string; line: number }) => `${r.ruleId}:${r.line}`).sort(), expected, source)
}

const awaitRules = `${demandRules},await-thenable`
const floats = (...lines: number[]) => lines.map((line) => `no-floating-promises:${line}`)
const awaits = (...lines: number[]) => lines.map((line) => `await-thenable:${line}`)

test('a result bound before the method body is checked does not hide shadowing', { skip }, (t) => {
  const shared = 'interface R { a: number }\ndeclare const shared: R;'
  const cases: [string, string[]][] = [
    [`${shared}\nexport class A {\n  go(): void { this.m(); }\n  m() { const shared = Promise.resolve(1); return shared; }\n}`, floats(4)],
    [`${shared}\nexport class A {\n  go(): void { this.m(Promise.resolve(1)); }\n  m(shared: Promise<number>) { return shared; }\n}`, floats(4)],
    [`${shared}\nexport class A {\n  go(): void { this.m({ shared: Promise.resolve(1) }); }\n  m({ shared }: { shared: Promise<number> }) { return shared; }\n}`, floats(4)],
    [`${shared}\nexport class A {\n  m() { const shared = Promise.resolve(1); return shared; }\n}\nnew A().m();`, floats(6)],
    ['export class A {\n  go(): void { this.m(Promise); }\n  m(A: PromiseConstructor) { return new A<void>((r) => { r(); }); }\n}', floats(2)],
    // Shadowing in an inner block ends before the return.
    [`${shared}\nexport class A {\n  go(): void { this.m(); }\n  m() { { const shared = 1; void shared; } return shared; }\n}`, []],
    [`${shared}\nexport class A {\n  go(): void { this.m(); this.n(); }\n  m() { return shared; }\n  n() { return new A(); }\n}`, []],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected)
})

test('a written void result is kept, only a provisional one is resolved again', { skip }, (t) => {
  agrees(t, 'function id<T>(x: T): T { return x; }\ndeclare const v: Promise<void> | void;\nid<Promise<void> | void>(v);\nid(v);\nexport {};', floats(3, 4))
  agrees(t, 'export function id<T>(x: Promise<void> | void): Promise<void> | void { return x; }\nexport function f(p: Promise<void>): void {\n  id<string>(p);\n}', floats(3))
  agrees(t, 'function id<T>(x: T): T { return x; }\nexport function f(x: void): void {\n  id<void>(x);\n}', [])
})

test('awaiting a call checked before its result was inferred still finds an array of promises', { skip }, (t) => {
  const jobs = 'async jobs() { return [Promise.resolve(1)]; }'
  const cases: [string, string[]][] = [
    [`export class A {\n  async go(): Promise<void> {\n    await this.jobs();\n  }\n  ${jobs}\n}`, floats(3)],
    [`export class A {\n  async go(o?: A): Promise<void> {\n    await o?.jobs();\n  }\n  ${jobs}\n}`, floats(3)],
    [`export class A {\n  ${jobs}\n  async go(): Promise<void> {\n    await this.jobs();\n  }\n}`, floats(4)],
    [`export async function go(): Promise<void> {\n  await jobs();\n  await (jobs());\n}\nasync function jobs() { return [Promise.resolve(1)]; }`, floats(2, 3)],
    ['export class A {\n  async go(): Promise<void> {\n    await this.jobs();\n  }\n  async jobs() { return [1]; }\n}', []],
    ['export async function go(): Promise<void> {\n  later();\n  await later();\n  async function later() { return [Promise.resolve(1)]; }\n}', floats(2, 3)],
    ['export async function go(): Promise<void> {\n  const rec = async (n: number) => { if (n) {\n    rec(n - 1);\n    await rec(n - 1); } };\n  await rec(1);\n}', floats(3)],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected, { rules: awaitRules })
})

test('async generators return a generator, not a promise', { skip }, (t) => {
  const go = 'async go(o?: A): Promise<void> {\n    this.w();\n    await this.w();\n    o?.w();\n    await o?.w();\n  }'
  const cases: [string, string[]][] = [
    [`export class A {\n  ${go}\n  async *w() { yield 1; }\n}`, awaits(4, 6)],
    [`export class A {\n  async *w() { yield 1; }\n  ${go}\n}`, awaits(5, 7)],
    ['export async function go(): Promise<void> {\n  w();\n  await w();\n}\nasync function* w() { yield 1; }', awaits(3)],
    ['async function* w() { yield 1; }\nexport async function go(): Promise<void> {\n  w();\n  await w();\n}', awaits(4)],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected, { rules: awaitRules })
  agrees(
    t,
    'declare function run(cb: () => void): void;\nasync function* g() { yield 1; }\nasync function h() { return 1; }\nrun(g);\nrun(h);\nrun(async function* () { yield 1; });\nrun(async function () {});\nexport {};',
    ['no-misused-promises:5', 'no-misused-promises:7'],
    { rules: 'no-misused-promises' },
  )
})

test('await-thenable leaves types it cannot see into alone', { skip }, (t) => {
  const over = (params: string, type: string, head = '') =>
    `${head}\nexport async function f<${params}>(v: ${type}): Promise<void> {\n  await v;\n}`
  const cases: [string, string[]][] = [
    ['\nexport async function f<T>(v: T, k: keyof T): Promise<void> {\n  await v[k];\n}', []],
    ['\nexport async function f<T, K extends keyof T>(v: T, k: K): Promise<void> {\n  await v[k];\n}', []],
    [over('T', 'T'), []],
    [over('T, U extends T', 'U'), []],
    [over('T', 'T | Promise<T>'), []],
    [over('T', 'Id<T>', 'type Id<T> = T;'), []],
    [over('T', 'V<T>', 'type V<T> = T[keyof T];'), []],
    ['\nexport async function f<T>(p: T | number): Promise<void> { const v = p;\n  await v;\n}', []],
    // TypeScript looks `then` up as a property of these, and finds none.
    [over('T extends number', 'T'), awaits(3)],
    [over('T', 'T & { a: number }'), awaits(3)],
    [over('T', 'And<T>', 'type And<T> = T & { a: number };'), awaits(3)],
    [over('T', 'Box<T>', 'type Box<T> = { v: T };'), awaits(3)],
    [over('T', 'Partial<T>'), awaits(3)],
    [over('T', 'Readonly<T>'), awaits(3)],
    [over('T', 'Partial<T> & { a: 1 }'), awaits(3)],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected, { rules: awaitRules })
  // The operand may be narrowed, or its constraint may bring a `then`.
  declinesOrAgrees(t, over('T', 'T | number'), [], awaitRules)
  declinesOrAgrees(t, over('T', 'T & { then: number }'), [], awaitRules)
  declinesOrAgrees(t, over('T extends { then: 1 }', 'T & { a: 1 }'), [], awaitRules)
  declinesOrAgrees(t, over('T extends { then: 1 }', 'Partial<T>'), [], awaitRules)
  declinesOrAgrees(t, over('T extends { a: number }', 'T[keyof T]'), [], awaitRules)
})

test('yield is any only without an annotation, a delegate or explicit type arguments', { skip }, (t) => {
  agrees(t, 'function* inner(): Generator<number, Promise<void>> { yield 1; return Promise.resolve(); }\nexport function* g() {\n  yield* inner();\n}', floats(3))
  agrees(t, 'export function* g(a: number, { b }: { b: number }) {\n  yield a + b;\n}\nexport function* h<T>() {\n  yield 1;\n}', [])
  agrees(t, 'function run<T>(f: T): void { void f; }\nrun(function* () {\n  yield 1;\n});\nexport {};', [])
  const next = 'Generator<number, void, Promise<void>>'
  declinesOrAgrees(t, 'export function* g(d: { h(): Generator<number, Promise<void>> }) {\n  yield* d.h();\n}', floats(2))
  declinesOrAgrees(t, `type M = { g: ${next} };\nexport function* g(): M["g"] {\n  yield 1;\n}`, floats(3))
  declinesOrAgrees(t, `declare function run<T>(f: T): void;\nrun<() => ${next}>(function* () {\n  yield 1;\n});\nexport {};`, floats(3))
  declinesOrAgrees(t, 'declare const run: undefined | (<T>(f: T) => void);\nrun?.(function* () {\n  yield 1;\n});\nexport {};', [])
})

test('shadowing is found through nested patterns, spacing, catch clauses and imports', { skip }, (t) => {
  const dom = { options: { lib: ['ES2022', 'DOM'] } }
  const object = '{ setPrototypeOf(a: unknown, b: unknown): Promise<unknown> }'
  const timer = '(n: number) => Promise<void>'
  const cases: [string, string[]][] = [
    [`export function f({ a: { Object } }: { a: { Object: ${object} } }): void {\n  Object.setPrototypeOf(1, 2);\n}`, floats(2)],
    [`declare const x: { a: { Object: ${object} } };\nconst { a: { Object } } = x;\nObject.setPrototypeOf(1, 2);\nexport {};`, floats(3)],
    [`declare const x: { a: ${timer} };\nconst { a : clearTimeout } = x;\nclearTimeout(1);\nexport {};`, floats(3)],
    [`declare const x: { a: ${timer} };\nconst { a /* = */ : clearTimeout } = x;\nclearTimeout(1);\nexport {};`, floats(3)],
    ['export function f(): void {\n  try { f(); } catch (clearTimeout: any) {\n    clearTimeout(1);\n  }\n}', []],
    ['export const f = function clearTimeout(n: number): Promise<void> {\n  if (n) clearTimeout(n - 1);\n  return Promise.resolve();\n};', floats(2)],
    ['export function f(x: any): void {\n  const { a : cb } = x;\n  cb();\n}', []],
    ['export function f(x: any): void {\n  const { a: { cb } } = x;\n  cb();\n}', []],
  ]
  for (const [source, expected] of cases) agrees(t, source, expected, dom)
  agrees(t, 'import { stop as clearTimeout } from "./dep";\nclearTimeout(1);', floats(2), {
    ...dom,
    files: { 'src/dep.ts': 'export function stop(n: number): Promise<number> { return Promise.resolve(n); }' },
  })
  // A default value widens the binding, so the annotation of the source no longer decides its type.
  const { tsconfig } = makeProject(t, {
    'src/main.ts': 'declare const x: any; declare const fallback: () => Promise<void>;\nexport function f(): void {\n  const { cb = fallback } = x;\n  cb();\n}',
  })
  assert.equal(runV2(tsconfig, demandRules).stats.Unsupported, 1)
})

test('only a leading `this` parameter annotates `this`', { skip }, (t) => {
  agrees(t, 'export function f(this: any): void {\n  const cb = this.x;\n  cb();\n}', [])
  declinesOrAgrees(t, 'export function f(thisArg: number): void {\n  // @ts-ignore\n  this.go();\n  void thisArg;\n}', [])
  const { tsconfig } = makeProject(t, {
    'src/main.ts': 'export class A {\n  x: any;\n  m(thisArg: any): void { const cb = this.x;\n    cb(); void thisArg; }\n}',
  })
  assert.equal(runV2(tsconfig, demandRules).stats.Unsupported, 1)
})

test('switch over an alias of typeof is not taken for a plain string', { skip }, (t) => {
  const rules = 'switch-exhaustiveness-check'
  const over = (params: string, setup: string, name: string) =>
    `export function f(${params}): number {\n  let n = 0; ${setup}\n  switch (${name}) { case "string": n = 1; }\n  return n;\n}`
  const missing = [`${rules}:3`]
  declinesOrAgrees(t, over('x: unknown', 'const kind = typeof x; const alias = kind;', 'alias'), missing, rules)
  declinesOrAgrees(t, over('x: unknown', 'const a = typeof x; const b = (a); const c = b;', '(c)'), missing, rules)
  declinesOrAgrees(t, over('x: unknown, k = typeof x', '', 'k'), missing, rules)
  declinesOrAgrees(t, over('x: unknown, k = typeof x', 'const alias = k;', 'alias'), missing, rules)
  const chain = Array.from({ length: 12 }, (_, k) => `const k${k + 1} = k${k};`).join(' ')
  declinesOrAgrees(t, over('x: unknown', `const k0 = typeof x; ${chain}`, 'k12'), missing, rules)
  agrees(t, over('x: string', 'const alias = x; const other = alias;', 'other'), [], { rules })
})

test('the result cache notices when @types/node goes away', { skip }, (t) => {
  const { dir, tsconfig } = makeProject(t, {
    'src/main.ts': 'import { AsyncLocalStorage } from "node:async_hooks";\nexport const store = AsyncLocalStorage;',
    'node_modules/@types/node/package.json': '{ "name": "@types/node", "version": "24.0.0", "types": "index.d.ts" }',
    'node_modules/@types/node/index.d.ts': 'declare module "node:async_hooks" { export class AsyncLocalStorage<T> { getStore(): T | undefined; } }',
  })
  const args = ['--cache-dir', join(dir, 'cache')]
  const first = runV2(tsconfig, demandRules, args)
  assert.equal(first.status, 0, JSON.stringify(first.stats))
  assert.equal(runV2(tsconfig, demandRules, args).stats.Reused, 1)
  rmSync(join(dir, 'node_modules'), { recursive: true })
  const fresh = runV2(tsconfig, demandRules)
  const cached = runV2(tsconfig, demandRules, args)
  assert.equal(cached.stats.Reused, 0)
  assert.equal(cached.status, fresh.status)
})

test('v2 lint reports debugger-only bodies without typing them', { skip }, (t) => {
  // The body cannot be typed (missing name), so a decision proves that typing was skipped.
  const wrap: Record<string, (body: string) => string> = {
    function: (b) => `export function f(): number {${b}}`,
    arrow: (b) => `export const f = (): number => {${b}};`,
    method: (b) => `export class C { m(): number {${b}} }`,
    constructor: (b) => `export class C { constructor() {${b}} }`,
    field: (b) => `export class C { f = (): number => {${b}}; }`,
    nested: (b) => `export function outer(): void { function inner(): number {${b}} }`,
  }
  for (const [name, make] of Object.entries(wrap)) {
    const tail = name === 'constructor' ? 'const v = missing;' : 'return missing;'
    for (const rules of ['no-debugger,no-floating-promises', 'no-debugger,await-thenable', `${demandRules},await-thenable`]) {
      const { tsconfig } = makeProject(t, { 'src/main.ts': make(`\n  debugger;\n  if (1) { debugger; }\n  ${tail}\n`) })
      const res = runV2(tsconfig, rules)
      assert.equal(res.stats.Unsupported, 0, `${name} ${rules} ${JSON.stringify(res.stats)}`)
      assert.deepEqual(
        res.reports.map((r: { ruleId: string; line: number; column: number }) => `${r.ruleId}:${r.line}`),
        ['no-debugger:2', 'no-debugger:3'],
        `${name} ${rules}`,
      )
    }
    // One site that needs a type brings the whole body back.
    neverClean(t, `${job}\n${make(`\n  debugger;\n  job();\n  ${tail}\n`)}`)
  }
})

test('debugger next to a site that needs types keeps both reports in source order', { skip }, (t) => {
  agrees(t, `${job}\nexport function f(): void {\n  debugger;\n  job();\n  debugger;\n}`, [
    'no-debugger:3', 'no-floating-promises:4', 'no-debugger:5',
  ])
  // The site sits in a nested function, a class member or a parenthesized call.
  agrees(t, `${job}\nexport function f(): void {\n  debugger;\n  function g(): void { (job()); }\n  void g;\n}`, [
    'no-debugger:3', 'no-floating-promises:4',
  ])
  agrees(t, `export async function f(): Promise<void> {\n  debugger;\n  await 1;\n}`, ['no-debugger:2', 'await-thenable:3'], {
    rules: `${demandRules},await-thenable`,
  })
  // An await is not a site while await-thenable is off.
  agrees(t, 'export async function f(): Promise<void> {\n  debugger;\n  const v = await 1;\n  void v;\n}', ['no-debugger:2'])
})

test('a debugger statement does not hide a function whose result is inferred', { skip }, (t) => {
  agrees(t, `${job}\nexport function f() {\n  debugger;\n  return job();\n}\nf();`, ['no-debugger:3', 'no-floating-promises:6'])
  agrees(t, `${job}\nexport const f = () => {\n  debugger;\n  return job();\n};\nf();`, ['no-debugger:3', 'no-floating-promises:6'])
  agrees(t, `${job}\nexport class C {\n  m() {\n    debugger;\n    return job();\n  }\n}\nnew C().m();`, ['no-debugger:4', 'no-floating-promises:8'])
})

test('interface lookups keep declaration order across namespaces and large members', { skip }, (t) => {
  const check = (source: string) => {
    const { tsconfig } = makeProject(t, { 'src/main.ts': source })
    const res = spawnSync(bin, ['check', '-p', tsconfig, '--json'], { encoding: 'utf8' })
    assert.doesNotMatch(res.stderr, /Sanitizer|runtime error:/)
    return { status: res.status, codes: res.stdout.trim() ? JSON.parse(res.stdout).map((r: { code: number }) => r.code) : [] }
  }
  // A namespace block numbers its statements on its own. The references after it must not be taken for declarations.
  const scoped = (pad: number, own: boolean, value: string) =>
    [
      ...Array.from({ length: pad }, (_, k) => `export type P${k} = ${k};`),
      'export interface B { x: number }',
      'export interface First<T> extends B { t: T }',
      `export namespace N { export interface D<T> extends B { y: T } ${own ? 'export interface B { x: number }' : ''} }`,
      `export type Refs = [${Array(80).fill('B').join(', ')}];`,
      `export const u: N.D<string> = { x: ${value}, y: '' };`,
    ].join('\n')
  for (const own of [true, false]) {
    for (const pad of [20, 100]) assert.deepEqual(check(scoped(pad, own, '1')), { status: 0, codes: [] }, `${pad} ${own}`)
    assert.deepEqual(check(scoped(20, own, '"no"')), { status: 1, codes: [2322] })
  }

  // Both sides of the size where members become indexed. "Aa" and "BB" share a hash.
  for (const size of [3, 14, 15, 16, 17, 40, 200]) {
    const fields = ['Aa: string', 'BB: number', ...Array.from({ length: size - 2 }, (_, k) => `m${k}: number`)]
    const source = (extra: string, own: string) =>
      `export interface Base { ${fields.join('; ')}${extra} }\nexport interface Derived extends Base { ${own} }\n` +
      'export function read(d: Derived): [string, number, number] { return [d.Aa, d.BB, d.m0]; }'
    assert.deepEqual(check(source('', 'own: 1')), { status: 0, codes: [] }, `inherited ${size}`)
    assert.deepEqual(check(source('', 'm0: 1')), { status: 0, codes: [] }, `override ${size}`)
    assert.notEqual(check(source('', 'm0: string')).status, 0, `incompatible override ${size}`)
    assert.notEqual(check(source('; m0: number', 'own: 1')).status, 0, `duplicate member ${size}`)
  }
})

// ---- Statement-level demand-driven typing and the resolved-signature fast path ----

const helpers = [
  job,
  'declare function log(...xs: unknown[]): void;',
  'declare function identity<T>(x: T): T;',
  'declare function flag(n: number): boolean;',
].join('\n')
/** Unrelated statements, so that the surrounding body is worth slicing. */
const padding = 'const pad = [1, 2, 3].map((v) => v * 2); log(pad);'
const from = helpers.split('\n').length
/** Wraps `lines` in a function. The first line of `lines` is line 1 of `expected`. */
const inBody = (params: string, lines: string[]) => `${helpers}\nexport async function f(${params}): Promise<void> { ${padding}\n${lines.join('\n')}\n}`
function body(t: test.TestContext, params: string, lines: string[], floating: number[], debuggers: number[] = [], more: { rules?: string } = {}) {
  const at = (rule: string, list: number[]) => list.map((l) => ({ line: l + from + 1, key: `${rule}:${l + from + 1}` }))
  const expected = [...at('no-floating-promises', floating), ...at('no-debugger', debuggers)].sort((a, b) => a.line - b.line)
  agrees(
    t,
    inBody(params, lines),
    expected.map((e) => e.key),
    more,
  )
}

test('calls with only primitive results are decided from their signatures', { skip }, (t) => {
  for (const type of ['void', 'undefined', 'null', 'boolean', 'number', 'string', 'symbol', 'bigint', '"a" | 1', 'void | undefined']) {
    body(t, `g: (n: number) => ${type}`, ['g(pad.length);', 'job();'], [2])
  }
  // Every overload counts, not only the one that is picked.
  body(t, 'g: { (n: number): void; (s: string): number }', ['g(1);', 'g("a");'], [])
  body(t, 'g: { (n: number): void; (s: string): Promise<void> }', ['g(1);', 'g("a");'], [2])
  body(t, 'xs: number[]', ['xs.push(1, 2);', 'xs.forEach((x) => { log(x); });'], [])
})

test('results that can hold a promise are never taken for a primitive', { skip }, (t) => {
  body(t, 'g: (n: number) => Promise<void>[]', ['g(1);'], [1])
  body(t, 'g: (n: number) => Promise<void> | undefined', ['g(1);'], [1])
  body(t, 'g: (n: number) => void | Promise<void>', ['g(1);'], [1])
  body(t, 'g: (n: number) => PromiseLike<void>', ['g(1);'], [1])
  body(t, 'g: ((n: number) => void) | ((n: number) => Promise<void>)', ['g(1);'], [1])
  body(t, 'g: (n: number) => any, h: (n: number) => unknown, k: (n: number) => object', ['g(1);', 'h(1);', 'k(1);'], [])
  body(t, 'p: Promise<void>', ['identity<Promise<void>>(p);', 'identity(p);', 'identity(1);', 'identity([p]);'], [1, 2, 4])
  body(t, 'xs: number[]', ['xs.map(async (x) => { log(x); });'], [1])
})

test('nested sites in the arguments of a void call are still reported', { skip }, (t) => {
  body(t, 'g: (cb: () => void) => void', ['g(() => { Promise.resolve(1); });'], [1])
  body(t, 'g: (cb: () => void) => void', ['g(() => { debugger; });'], [], [1])
  body(t, 'g: (cb: () => void) => void', ['g(() => { job(); debugger; });'], [1], [1])
  body(t, 'g: (cb: (p: Promise<void>) => void) => void', ['g((p) => { p; });'], [1])
  body(t, 'g: (cb: (h: () => Promise<void>) => void) => void', ['g((h) => { h(); });', 'g((h) => { log(h); });'], [1])
  body(t, 'g: (cb: () => void) => void', ['g(function () { job(); });'], [1])
  body(t, 'g: (o: object) => void', ['g({ m() { job(); }, get x() { job(); return 1; } });'], [1, 1])
  body(t, 'g: (n: unknown) => void', ['g((() => { job(); })());'], [1])
})

test('assertion signatures keep their effect on later statements', { skip }, (t) => {
  const asserts = (more: string) => `${job}\ndeclare function log(...xs: unknown[]): void;\ndeclare function isString(x: unknown): asserts x is string;\ndeclare function ok(x: unknown): asserts x;\ndeclare function identity<T>(x: T): T;\n${more}`
  const run = (params: string, lines: string[], floating: number[]) =>
    agrees(t, asserts(`export function f(${params}): void { ${padding}\n${lines.join('\n')}\n}`), floating.map((l) => `no-floating-promises:${l + 6}`))
  run('x: string | Promise<void>', ['isString(x);', 'identity(x);'], [])
  run('x: string | Promise<void>', ['identity(x);', 'isString(x);'], [1])
  run('x: string | Promise<void>, n: number', ['if (n > 1) { isString(x); }', 'else { return; }', 'identity(x);'], [])
  run('x: Promise<void> | string', ['log(x);', 'x;'], [2])
  // The asserted name is not read again, so only the last statement matters.
  run('x: string | Promise<void>, y: Promise<void>', ['isString(x);', 'y;'], [2])
  run('x: { a: string | Promise<void> }', ['const y = x.a;', 'isString(y);', 'identity(y);', 'identity(x.a);'], [4])
  // In a method whose assertion is about `this`.
  agrees(
    t,
    `${job}\nexport class C {\n  v: string | Promise<void> = "";\n  check(n: number): asserts this is { v: string } { if (n) throw n; }\n  run(): void { ${padding.replace('log(pad);', '')}\n    this.check(1);\n    job();\n  }\n}`,
    ['no-floating-promises:7'],
  )
})

test('calls that never return end the statement list', { skip }, (t) => {
  body(t, 'fail: () => never, n: number', ['if (n > 1) { fail(); }', 'job();'], [2])
  body(t, 'x: string | Promise<void>, fail: (m: string) => never', ['if (typeof x !== "string") { fail("no"); }', 'job();'], [2])
  agrees(
    t,
    `${helpers}\ndeclare function fail(m: string): never;\nexport function f(x: string | Promise<void>): void { ${padding}\nif (typeof x !== "string") fail("no");\nidentity(x);\n}`,
    [],
  )
})

test('an argument is typed with the narrowing that surrounds it', { skip }, (t) => {
  // The first plan skips the check of `x`. The generic call then needs its type, so the plan has to be made again.
  body(t, 'x: string | Promise<void>', ['if (typeof x !== "string") return;', 'log(pad);', 'identity(x);'], [])
  body(t, 'x: string | Promise<void>', ['if (typeof x === "string") return;', 'log(pad);', 'identity(x);'], [3])
  body(t, 'x: string | Promise<void>, n: number', ['while (n > 0) { if (typeof x !== "string") return; identity(x); n--; }', 'identity(x);'], [2])
  body(t, 'x: { k: "a"; v: string } | { k: "b"; v: Promise<void> }', ['if (x.k === "b") return;', 'log(pad);', 'identity(x.v);'], [])
  body(t, 'x: { k: "a"; v: string } | { k: "b"; v: Promise<void> }', ['if (x.k === "a") return;', 'log(pad);', 'identity(x.v);'], [3])
  body(t, 'x: string | Promise<void>, n: number', ['switch (typeof x) { case "string": return; }', 'identity(x);'], [2])
})

test('a skipped initializer is typed again when a later site needs it', { skip }, (t) => {
  body(t, 'q: { run(): Promise<number[]> }', ['const rows = await q.run();', 'log(rows);', 'const done = rows.map((r) => r + 1);', 'log(done);'], [])
  body(t, 'q: { run(): Promise<{ go(): Promise<void> }[]> }', ['const rows = await q.run();', 'const first = rows[0]!;', 'first.go();'], [3])
  body(t, 'q: { run(): Promise<{ go(): Promise<void> }[]> }', ['const [first] = await q.run();', 'first!.go();'], [2])
  body(t, 'q: { run(): Promise<{ go(): Promise<void> }[]> }', ['for (const row of await q.run()) { row.go(); }'], [1])
  body(t, 'q: { run(): Promise<{ go(): Promise<void> }[]> }', ['const rows = await q.run();', 'rows.forEach((r) => { r.go(); });'], [2])
  body(t, 'p: Promise<void>', ['const { a } = { a: p };', 'const b = a;', 'log(b);', 'b;'], [4])
  body(t, 'p: Promise<void>', ['const a = { p };', '{ const a = 1; log(a); }', 'a.p;'], [3])
  body(t, 'p: Promise<void>', ['const later = () => { q(); };', 'const q = () => p;', 'later();'], [1])
  body(t, 'p: Promise<void>', ['const a = [p];', 'type T = typeof a;', 'const b = a as T;', 'b;'], [4])
})

test('reassignment is followed across await, loops and branches', { skip }, (t) => {
  body(t, 'p: Promise<void>, n: number', ['let x: number | Promise<void> = 1;', 'await job();', 'x = p;', 'x;'], [4])
  body(t, 'p: Promise<void>, n: number', ['let x: number | Promise<void> = 1;', 'for (let i = 0; i < n; i++) {', 'x;', 'x = p;', '}'], [3])
  body(t, 'p: Promise<void>, n: number', ['let x: number | Promise<void> = 1;', 'if (n > 1) { x = p; }', 'x;'], [3])
  body(t, 'p: Promise<void>, n: number', ['let x: number | Promise<void> = 1;', 'try { x = p; log(n); } catch { log(n); }', 'x;'], [3])
  body(t, 'p: Promise<void>, o: { v: number | Promise<void> }', ['o.v = p;', 'log(pad);', 'o.v;'], [3])
  body(t, 'p: Promise<void>, o: { v: number | Promise<void>; w: number }', ['o.v = 1;', 'o = { v: p, w: 1 };', 'o.w = 2;', 'o.v;'], [4])
  body(t, 'p: Promise<void>, n: number', ['let x: number | Promise<void> = p;', 'log(() => { x = n; });', 'x;'], [3])
  // Statements after a closure do not narrow what the closure reads.
  body(t, 'x: string | Promise<void>, n: number', ['const later = () => { const k = n; log(k); x; };', 'log(later);', 'if (typeof x !== "string") { return; }'], [1])
})

test('a call that needed its arguments keeps the result it would have had', { skip }, (t) => {
  // The callee was typed once on its own. Nothing recorded then may survive into the real check of the call.
  for (const pad of ['', 'const pad = [1, 2].map((v) => v * 2); console.log(pad);']) {
    agrees(t, `export class A {\n  go(o?: A): void { ${pad}\n    o?.w({ a: "" });\n    o?.y();\n  }\n  async w(m: { a: string }) { console.log(m); }\n  y() { return 1; }\n}`, ['no-floating-promises:3'], { options: { lib: ['ES2022', 'DOM'] } })
  }
})

test('a table entry keeps the narrowing of its assignment', { skip }, (t) => {
  const table = 'interface R { items: string[]; go(): void }\ninterface Q { items: string[]; go(): Promise<void> }'
  for (const [use, floats] of [['t.items.push(k);', false], ['t.items.push(k); tbl[k]!.go();', true]] as const) {
    const { tsconfig } = makeProject(t, {
      'src/main.ts': `${table}\ndeclare function log(x: unknown): void;\nexport function f(tbl: Record<string, R | Q>, ks: string[], r: Q): void { ${padding}\nfor (const k of ks) { const t = (tbl[k] = tbl[k] || r); ${use} }\nlog(Object.values(tbl));\n}`,
    })
    const res = runV2(tsconfig, demandRules)
    assert.equal(res.stats.Unsupported, 0)
    assert.equal(res.reports.length, floats ? 1 : 0, use)
  }
})

test('await is a site of its own only when await-thenable is on', { skip }, (t) => {
  const rules = 'no-debugger,no-floating-promises,await-thenable'
  const source = inBody('n: number', ['const x = await n;', 'log(x);', 'job();'])
  agrees(t, source, [`no-floating-promises:${from + 4}`])
  agrees(t, source, [`await-thenable:${from + 2}`, `no-floating-promises:${from + 4}`], { rules })
  agrees(t, inBody('', ['log(() => { void 0; });', 'log(await job());', 'job();']), [`no-floating-promises:${from + 4}`], { rules })
})

test('@ts-ignore is read on demand and still covers only its own line', { skip }, (t) => {
  // A wrong variance annotation is an error that the comment hides. Without it the interface does not check.
  const variance = (comment: string) => `${job}\nexport interface Box<\n${comment}\nout T,\n> { set: (v: T) => void }\ndeclare const box: Box<string>;\nbox.set("a");\njob();`
  for (const comment of ['  // @ts-ignore', '  /** @ts-ignore Cast variance */', '  // @ts-ignore\n  // more\n', '  /*\n   * @ts-ignore */']) {
    const at = variance(comment).split('\n').lastIndexOf('job();') + 1
    agrees(t, variance(comment), [`no-floating-promises:${at}`])
  }
  neverClean(t, variance('  // nothing to see here'))
  neverClean(t, variance('  // @ts-ignore\n  /* a block comment ends the directive */'))
  agrees(t, 'export function f(d: { value: unknown }): void {\n  const s = "// @ts-ignore";\n\n  // @ts-ignore\n\n  // note\n  d.value.push(s);\n}', [])
})

/** The rules under which skipping can go wrong in different ways: each alone, and both. */
const siteRules = ['no-floating-promises', 'await-thenable', 'no-floating-promises,await-thenable']

test('a table entry read behind || stands in only for its own binding', { skip }, (t) => {
  const plain = '{ [k: string]: { a: { go(): void } } }', floating = '{ a: { go(): Promise<void> } }'
  // The names in each pair share a hash key. Only the text tells them apart.
  for (const [local, param] of [['b', 'c'], ['Aa', 'BB']]) {
    agrees(t, `export function f(${param}: ${floating}, t: ${plain}): void {\n  const ${local} = t["x"] || t["y"];\n  ${param}.a.go();\n}`, floats(3))
  }
  const outer = 'declare const x: { items: { push(v: number): Promise<void> } };\ndeclare function run(cb: () => void): void;'
  const table = 'table: Record<string, { items: number[] }>'
  const inner = 'const x = table["a"] || (table["a"] = { items: [] });'
  for (const scope of [`if (cond) { ${inner} }`, `{ ${inner} }`, `run(() => { ${inner} });`, `while (cond) { ${inner} }`, `try { ${inner} } catch { cond; }`]) {
    agrees(t, `${outer}\nexport function f(cond: boolean, ${table}): void {\n  ${scope}\n  x.items.push(1);\n}`, floats(5))
  }
  // The binding is still in scope, but the site has a closer one, or the table means something else there.
  const tables = `t: { [k: string]: ${floating} }, u: ${plain}`
  agrees(t, `declare function run(cb: (b: ${floating}) => void): void;\nexport function f(t: ${plain}): void {\n  const b = t["x"] || t["y"];\n  run((b) => { b.a.go(); });\n}`, floats(4))
  agrees(t, `export function f(${tables}): void {\n  const b = t["x"] || t["y"];\n  { const t = u; b.a.go(); }\n}`, floats(3))
  agrees(t, `export function f(${tables}): void {\n  const b = u["x"] || u["y"];\n  { const u = t; b.a.go(); u["x"]!.a.go(); }\n}`, floats(3))
})

test('with await-thenable, a skipped call may still narrow or end the flow', { skip }, (t) => {
  const asserts = 'declare function assertNumber(x: unknown): asserts x is number;'
  for (const rules of siteRules) {
    const only = (lines: string[]) => lines.filter((l) => rules.split(',').includes(l.split(':')[0]!))
    agrees(t, `${asserts}\nexport async function f(x: unknown): Promise<void> {\n  assertNumber(x);\n  await x;\n}`, only(awaits(4)), { rules })
    agrees(t, `${asserts}\nexport async function f(x: unknown, y: unknown): Promise<void> {\n  assertNumber(y);\n  await x;\n  await y;\n}`, only(awaits(5)), { rules })
    const never = 'declare function fail(m: string): never;'
    agrees(t, `${never}\nexport async function f(x: number | Promise<void>): Promise<void> {\n  if (typeof x !== "number") { fail("no"); }\n  await x;\n}`, only(awaits(4)), { rules })
    agrees(t, `${never}\nexport async function f(x: number | Promise<void>): Promise<void> {\n  if (typeof x === "number") fail("no");\n  await x;\n}`, [], { rules })
  }
})

test('a closure that reads a later declaration of its block does not see the outer one', { skip }, (t) => {
  const forward = (params: string, body: string[], result = '() => void') => `export function f(${params}): ${result} {\n{\n${body.join('\n')}\nreturn later;\n}\n}`
  agrees(t, forward('x: number, p: Promise<void>', ['const later = () => { x; };', 'const x = p;']), floats(3))
  agrees(t, forward('x: Promise<void>, p: number', ['const later = () => { x; };', 'const x = p;']), [])
  agrees(t, forward('go: () => void, p: () => Promise<void>', ['const later = () => { go(); };', 'const go = p;']), floats(3))
  agrees(t, forward('x: number, p: { x: Promise<void> }', ['const later = () => { x; };', 'const { x } = p;']), floats(3))
  const later = forward('x: Promise<void>, p: number', ['const later = async () => { await x; };', 'const x = p;'], '() => Promise<void>')
  for (const rules of ['await-thenable', awaitRules]) agrees(t, later, awaits(3), { rules })
})

test('a long property chain neither crashes nor hides a report', { skip }, (t) => {
  // The TypeScript engine recurses too, so the longest chain is only checked natively.
  for (const length of [2000, 100_000]) {
    const chain = '.a'.repeat(length)
    const sources = [
      `${job}\nexport async function f(x: any): Promise<void> {\n  const v = (await x)${chain};\n  v;\n  job();\n}`,
      `${job}\ndeclare function g(cb: () => void): any;\nexport function f(): void {\n  const v = g(() => { job(); })${chain};\n  void v;\n}`,
    ]
    for (const source of sources) for (const rules of siteRules) {
      const { tsconfig } = makeProject(t, { 'src/main.ts': source })
      const res = runV2(tsconfig, rules)
      assert.ok(res.status !== null, `${length}: crashed`)
      if (rules.includes('no-floating-promises')) assert.notEqual(res.status, 0, `${length}: missed`)
    }
  }
})

test('planning a body again starts from the outer bindings it had', { skip }, (t) => {
  // Reading identity(q) needs q, which was skipped, so the body is planned again after x = b was applied.
  const types = 'type A = { k: "a"; go(): Promise<void> };\ntype B = { k: "b"; go(): void };\ndeclare function run(cb: () => void): void;\ndeclare function identity<T>(v: T): T;'
  const inner = ['const p1 = 1 + 2;', 'const p2 = [p1].length;', 'x.go();', 'x = b;', 'const q = 5;', 'identity(q);'].join('\n')
  const early = 'if (x.k === "b") return;'
  for (const [open, close] of [['run(() => {', '});'], ['const h = (): void => {', '}; h();']]) {
    agrees(t, `${types}\nexport function f(x: A | B, b: B): void {\n${early}\n${open}\n${inner}\n${close}\n}`, floats(10))
  }
  agrees(t, `${types}\ndeclare const b: B;\nlet x: A | B = b;\nexport function f(): void {\n${inner}\n}\nx = b;`, floats(10))
  agrees(t, `${types}\nexport function f(a: A, b: B): void {\nlet x: A | B = a;\nrun(() => {\n${inner}\n});\nx.go();\n}`, floats(10, 15))
})

test('an assignment in one closure undoes the narrowing that the next one sees', { skip }, (t) => {
  // The first closure does not read what it assigns, but the next one does.
  const types = `${job}\ntype A = { k: "a"; go(): Promise<void> };\ntype B = { k: "b"; go(): void };\ndeclare function run(cb: () => void): void;`
  const early = 'if (x.k === "a") return;'
  const next = 'run(() => { x.go(); });'
  for (const params of ['x: A | B, v: A | B', 'x: A | B, v: A']) {
    agrees(t, `${types}\nexport function f(${params}): void {\n${early}\nrun(() => { job(); x = v; });\n${next}\n}`, floats(7, 8))
    agrees(t, `${types}\nexport function f(${params}): void {\n${early}\nrun(() => { job(); if (v.k) { x = v; } });\n${next}\n}`, floats(7, 8))
  }
  agrees(t, `${types}\nexport function f(x: A | B): void {\n${early}\nrun(() => { job(); });\n${next}\n}`, floats(7))
})

test('a condition kept in a const outside the body still narrows inside it', { skip }, (t) => {
  const outer = 'declare function get(): string | Promise<void>;\ndeclare function identity<T>(v: T): T;\nconst x = get();\nconst isText = typeof x === "string";'
  const f = (line: string) => `${outer}\nexport async function f(n: number): Promise<void> {\nconst pad = n + 1;\n${line}\n}`
  agrees(t, f('if (isText) { identity(x); }'), [])
  agrees(t, f('if (isText) { identity(x); } else { identity(x); }'), floats(7))
  agrees(t, f('if (isText && n > 1) { identity(x); }'), [])
  for (const rules of ['await-thenable', awaitRules]) {
    agrees(t, f('if (isText) { await x; }'), awaits(7), { rules })
    agrees(t, f('if (isText) { await x; } else { await x; }'), awaits(7), { rules })
  }
  const enclosing = 'declare function get(): string | Promise<void>;\ndeclare function identity<T>(v: T): T;\ndeclare function run(cb: () => void): void;\nexport function g(): void {\nconst x = get();\nconst isText = typeof x === "string";\nrun(() => {\nconst pad = 1 + 2;\nif (isText) { identity(x); }\nif (!isText) { identity(x); }\n});\n}'
  agrees(t, enclosing, floats(10))
  // A const of the body that repeats the alias narrows too, so its declaration has to run.
  agrees(t, f('const same = isText && n > 1;\nif (same) { identity(x); }'), [])
  neverClean(t, 'type R = { ok: true; v: string } | { ok: false; v: Promise<void> };\ndeclare function get(): R;\ndeclare function identity<T>(v: T): T;\nconst { ok, v } = get();\nexport function f(n: number): void {\nconst pad = n + 1;\nif (!ok) { identity(v); }\n}')
})

test('a block comment between @ts-ignore and a line is read the way TypeScript reads it', { skip }, (t) => {
  // TypeScript looks at the last line of a comment only, and stops at a block comment. So none of these hides the error on push.
  const f = (comment: string) => `${job}\nexport function f(d: { value: unknown }): void {\n${comment}\nd.value.push(1);\n}\nexport function g(): void { job(); }`
  for (const comment of ['/* @ts-ignore\n * reason\n */', '// @ts-ignore\n/* note */', '// @ts-expect-error\n/* note\n more */', '/* plain */', '/**\n * plain\n */', '// @ts-ignore\n/* one */ /* two */']) {
    neverClean(t, f(comment).replace('job(); }', '}'))
  }
  // And these do.
  for (const comment of ['/*\n * reason\n * @ts-ignore */', '/* note */\n// @ts-ignore', '/* note\n more */\n/* @ts-ignore */', '/** @ts-ignore why */\n\n// note', '/* a */ /* @ts-ignore */', '/* a */ // @ts-ignore']) {
    const source = f(comment)
    agrees(t, source, floats(source.split('\n').length))
  }
})

test('an interface merged into the standard library elsewhere is never called safe', { skip }, (t) => {
  const main = (type: string, call: string) => `export function f(v: ${type}): void {\n  const pad = 1 + 2;\n  v.${call};\n}`
  const cases = [
    ['number[]', 'push(1)', 'export {};\ndeclare global { interface Array<T> { push(x: 1): Promise<void> } }'],
    ['Set<number>', 'clear()', 'interface Set<T> { clear(): Promise<void> }'],
    ['Map<string, number>', 'clear()', 'export {};\ndeclare global { interface Map<K, V> { clear(): Promise<void> } }'],
  ]
  for (const [type, call, extra] of cases) {
    const { tsconfig } = makeProject(t, { 'src/main.ts': main(type!, call!), 'src/zz.ts': extra! })
    const res = runV2(tsconfig, demandRules)
    assert.notEqual(res.status, 0, extra)
  }
  // Another name leaves the fast path alone.
  agrees(t, main('number[]', 'push(1)'), [], { files: { 'src/zz.ts': 'export {};\ndeclare global { interface Unrelated { go(): Promise<void> } }' } })
})
