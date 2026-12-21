import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { lintFiles, strict } from '../dist/engine.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')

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

test('v2 lint handles all 6 strict rules natively with zero unsupported files', (t) => {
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

test('v2 lint reports clean exit 0 on well-typed cross-module strict code', (t) => {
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

test('v2 lint declines soundly when strictNullChecks is disabled', (t) => {
  const { tsconfig } = makeProject(
    t,
    { 'src/main.ts': 'declare function f(): Promise<void> | undefined; if (f()) {}' },
    { strictNullChecks: false },
  )
  const res = runV2(tsconfig, 'no-misused-promises')
  assert.equal(res.status, 2)
  assert.equal(res.stats.Unsupported, 1)
})

test('v2 lint handles narrowed union and generic constraints accurately', (t) => {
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

test('syntax-only no-debugger stays on fast syntax-only path by default', (t) => {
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
