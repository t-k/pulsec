import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const skip = existsSync(bin) || (process.env.CI && process.platform !== 'win32') ? false : 'pulsec-check-c binary not built'

function project(t: import('node:test').TestContext, source: string, compilerOptions: object = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pulsec-check-stats-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', types: [], ...compilerOptions }, include: ['*.ts'] }),
  )
  writeFileSync(join(cwd, 'a.ts'), source)
  const base: NodeJS.ProcessEnv = { ...process.env }
  for (const name of ['PULSEC_NATIVE_STATS', 'PULSEC_CHECK_NO_NATIVE', 'PULSEC_TS_PATH', 'PULSEC_CHECK_C_BIN']) delete base[name]
  const run = (args: string[], env: object = {}) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...base, ...env } })
  return { cwd, run, base }
}

const nativeLine = /^pulsec-check: backend: pulsec-check-c \(native\), elapsed: \d+\.\d ms$/m
const fallbackLine = /^pulsec-check: backend: tsc \d+\.\d+\.\S+.*, elapsed: \d+\.\d ms$/m

test('--stats names the native backend and leaves stdout and the exit code alone', { skip }, (t) => {
  const { run } = project(t, 'export const x: number = "bad"\n')
  const plain = run(['--json'])
  const stats = run(['--json', '--stats'])
  assert.equal(plain.stderr, '')
  assert.equal(stats.status, 1)
  assert.equal(stats.stdout, plain.stdout)
  assert.match(stats.stderr, nativeLine)
  assert.doesNotMatch(stats.stderr, /declined|native stats/)
  const verbose = run(['--verbose'])
  assert.match(verbose.stderr, nativeLine)
  assert.ok(verbose.stderr.includes('backend path: ' + bin))
  assert.match(verbose.stderr, /native stats: \{.*"Diagnostics":1/)
})

test('--stats explains a native decline', { skip }, (t) => {
  const { run } = project(t, 'export const x = 1\n', { noPropertyAccessFromIndexSignature: true })
  const res = run(['--stats'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stderr, fallbackLine)
  assert.match(res.stderr, /^pulsec-check: native declined: .*noPropertyAccessFromIndexSignature/m)
  assert.ok(run(['--verbose']).stderr.includes('native binary: ' + bin))
})

test('--stats explains why the native checker was not tried', (t) => {
  const { cwd, run } = project(t, 'export const x = 1\n')
  const cases: [string[], object, RegExp][] = [
    [[], { PULSEC_CHECK_NO_NATIVE: '1' }, /PULSEC_CHECK_NO_NATIVE=1/],
    [[], { PULSEC_CHECK_C_BIN: join(cwd, 'missing') }, /binary not found/],
    [['a.ts'], {}, /explicit file arguments/],
  ]
  for (const [args, env, reason] of cases) {
    const res = run(['--stats', ...args], env)
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stderr, fallbackLine)
    assert.match(res.stderr, reason)
  }
})

test('--stats still reports when the fallback fails', (t) => {
  const { run } = project(t, 'export const x = 1\n')
  const res = run(['--stats'], { PULSEC_TS_PATH: './no-such-typescript' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /backend: none \(TypeScript unavailable\)/)
  assert.match(res.stderr, /native declined: PULSEC_TS_PATH/)
  assert.match(res.stderr, /no-such-typescript/)
})

test('--watch --stats prints once per change', { timeout: 20000 }, async (t) => {
  const { cwd, base } = project(t, 'export const x: number = 1\n')
  const child = spawn(process.execPath, [cli, '--watch', '--json', '--stats'], {
    cwd,
    env: base,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopChild = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000)
        timer.unref()
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
  try {
    let out = '', err = ''
    child.stderr.on('data', (d) => (err += d))
    const seen = (count: number) =>
      new Promise<void>((done) => {
        const check = () => out.split('\n').length > count && (child.stdout.off('data', check), done())
        child.stdout.on('data', check)
        check()
      })
    child.stdout.on('data', (d) => (out += d))
    await seen(1)
    await new Promise((r) => setTimeout(r, 700))
    writeFileSync(join(cwd, 'a.ts'), 'export const x: number = "bad"\n')
    await seen(2)
    assert.equal(err.match(/backend: tsc/g)?.length, 2, err)
    assert.match(err, /--watch uses the TypeScript session/)
  } finally {
    await stopChild()
  }
})

test('--help documents --stats and --verbose', () => {
  const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(res.status, 0)
  assert.match(res.stdout, /--stats/)
  assert.match(res.stdout, /--verbose/)
})

test('fallback notice is visible by default and optional', { skip }, t => {
  const { run } = project(t, 'export const x = 1', { noPropertyAccessFromIndexSignature: true })
  assert.match(run([]).stderr, /^pulsec-check: .*noPropertyAccessFromIndexSignature.*falling back to tsc\n$/)
  for (const arg of ['--quiet', '--json']) assert.equal(run([arg]).stderr, '')
})

test('single edits agree with tsc on both clean and erroneous lines', { skip }, t => {
  const pairs = [
    ['typeof x === "string"', 'typeof x === "strng"'],
    ['"symbol" != typeof x', '"symbl" != typeof x'],
    ['if (b) return 1; return 2', 'if (b) return 1;'],
    ['switch(b){case true:return 1;default:return 2}', 'switch(b){case true:return 1;}'],
    ['try{return 1}catch{return 2}', 'try{return 1}catch{}'],
    ['throw new Error(r.message)', 'throw new Error(1)'],
    ['throw new TypeError(undefined)', 'throw new TypeError(false)'],
    ['throw new Error("x", {cause:x})', 'throw new Error(1, {cause:x})'],
    ['throw new Error()', 'throw new Error({})'],
  ]
  for (const side of [0, 1]) {
    const snippets = pairs.map((pair, i) =>
      `export function f${i}(x: unknown, b: boolean, r: {message?: string}): ${i < 2 ? 'boolean' : 'number'} { ${i < 2 ? 'return ' : ''}${pair[side]} }`
    )
    const { run } = project(t, snippets.join('\n'))
    const oracle = run(['--json'], { PULSEC_CHECK_NO_NATIVE: '1' })
    assert.equal(oracle.status, side, oracle.stderr)
    const errors: { line: number }[] = JSON.parse(oracle.stdout)
    // Isolate each edit so one fallback cannot conceal another missed error.
    for (const [index, source] of snippets.entries()) {
      const res = project(t, source).run(['--json'])
      const expected = errors.filter(d => d.line === index + 1).length
      assert.equal(expected, side, source)
      assert.equal(res.status, side, source + res.stderr + res.stdout)
      assert.equal(JSON.parse(res.stdout).length, expected, source)
    }
  }
})

test('typeof comparison matrix agrees with tsc for every operator and operand order', { skip }, t => {
  const rows = readFileSync(new URL('./typeof.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1)
  const source = rows.map((row, i) => {
    const [op, order, tag] = row.split('\t')
    const args = ['typeof x', JSON.stringify(tag)]
    if (order === 'right') args.reverse()
    return `export function f${i}(x: unknown) { return ${args.join(' ' + op + ' ')} }`
  }).join('\n')
  const { run } = project(t, source)
  const oracle = run(['--json'], { PULSEC_CHECK_NO_NATIVE: '1' })
  const actual = run(['--json', '--stats'])
  assert.match(actual.stderr, nativeLine)
  const diagnostics = (json: string) => JSON.parse(json).map(({ line, code }: { line: number, code: number }) => [line, code])
  assert.equal(diagnostics(oracle.stdout).length, 4)
  assert.deepEqual(diagnostics(actual.stdout), diagnostics(oracle.stdout))
})

test('typeof variable, switch, and no-substitution template literal comparisons agree with tsc', { skip }, t => {
  const source = [
    'export function viaVar(x: unknown) { const t = typeof x; return t === "strng"; }',
    'export function viaSwitch(x: unknown) { const t = typeof x; switch (t) { case "strng": return 1; default: return 0; } }',
    'export function viaTemplate(x: unknown) { return typeof x === `strng`; }',
    'export function validTemplate(x: unknown) { return typeof x === `string`; }',
    'export function validSwitch(x: unknown) { const t = typeof x; switch (t) { case "string": return 1; default: return 0; } }',
    'export function widenedNullOrTypeof(x: unknown) { let t = x === null ? "null" : typeof x; if (Array.isArray(x)) t = "array"; return t; }',
    'export function widenedDefault(x: unknown, t = x === null ? "null" : typeof x) { t = "array"; return t; }',
    'export function widenedObjProp(x: unknown) { const o = { t: x === null ? "null" : typeof x }; o.t = "array"; return o.t; }',
    'export function widenedArrElem(x: unknown) { const a = [x === null ? "null" : typeof x]; a[0] = "array"; return a[0]; }',
    'export function widenedConstRef(x: unknown) { const NULL = "null"; let t = x === null ? NULL : typeof x; t = "array"; return t; }',
    'export function invalidNumOrTypeof(x: unknown, b: boolean) { let t = b ? 1 : typeof x; t = "array"; return t; }',
  ].join('\n')
  const { run } = project(t, source)
  const oracle = run(['--json'], { PULSEC_CHECK_NO_NATIVE: '1' })
  const actual = run(['--json', '--stats'])
  const diagnostics = (json: string) => JSON.parse(json).map(({ line, code }: { line: number, code: number }) => [line, code])
  assert.equal(diagnostics(oracle.stdout).length, 4)
  assert.deepEqual(diagnostics(actual.stdout), diagnostics(oracle.stdout))
})

test('native checker handles typeof-mixed widening and const literal defaults without declining', { skip }, t => {
  const cases: Array<[string, string, number]> = [
    ['array-or-typeof', 'export function f(x: unknown) { let t = Array.isArray(x) ? "array" : typeof x; if (x === null) t = "null"; return t; }', 0],
    ['const-null-or-typeof', 'const NULL = "null"; export function f(x: unknown) { let t = x === null ? NULL : typeof x; t = "array"; return t; }', 0],
    ['num-or-typeof-err', 'export function f(x: unknown, b: boolean) { let t = b ? 1 : typeof x; t = "array"; return t; }', 1],
    ['const-default-ok', 'const D = "light"; function apply(t: "light" | "dark") { return t; } export function f(u?: "light" | "dark") { let m = u ?? D; return apply(m); }', 0],
    ['const-default-err', 'const D = "light"; export function f(u?: "light" | "dark") { let m = u ?? D; m = "blue"; return m; }', 1],
    ['const-default-mixed-literal', 'const D = "light"; export function f(u: "light" | "dark" | undefined, a: boolean, s: string) { let m = a ? "auto" : u ?? D; m = s; return m; }', 0],
    ['typeof-overlapping-literal-ok', 'type K = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; export function f(x: unknown) { let t = Array.isArray(x) ? "object" : typeof x; const r: K = t; return r; }', 0],
    ['typeof-overlapping-literal-err', 'export function f(x: unknown) { let t = Array.isArray(x) ? "object" : typeof x; t = "array"; return t; }', 1],
    ['typeof-narrowed-operand-ok', 'export function f(x: { foo: string } | null) { const t = x ? typeof x.foo : "none"; return t; }', 0],
    ['typeof-narrowed-and-ok', 'export function f(err?: { code: string | number }) { const kind = err && typeof err.code; return kind; }', 0],
    ['typeof-instanceof-overlap-ok', 'type K = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; export function f(x: unknown) { let t = x instanceof Error ? typeof x.message : "undefined"; const r: K = t; return r; }', 0],
    ['typeof-instanceof-mixed-err', 'export function f(x: unknown) { let t = x instanceof Error ? typeof x.message : 0; t = "array"; return t; }', 1],
    ['typeof-operand-error-once', 'declare const b: boolean; declare const o: { a: string }; export const t = b ? "x" : typeof o.missing;', 1],
    ['negative-literal-widening-ok', 'export function f(a: number[]) { let idx = a.length ? 0 : -1; for (let i = 0; i < a.length; i++) if (a[i]) idx = i; return idx; }', 0],
    ['and-negative-let-ok', 'export function f(b: boolean) { let v = b && -1; const r: number | false = v; return r; }', 0],
    ['or-negative-let-ok', 'export function f(b: boolean) { let v = b || -1; const r: number | true = v; return r; }', 0],
    ['and-negative-prop-ok', 'export function f(b: boolean) { const o = { tabIndex: b && -1 }; const p: { tabIndex: number | false } = o; return p; }', 0],
    ['and-negative-string-ok', 'export function f(s: string) { let v = s && -1; const r: number | "" = v; return r; }', 0],
    ['and-negative-assign-err', 'export function f(b: boolean) { let v = b && -1; v = true; return v; }', 1],
    ['typeof-var-switch-no-default', 'export function f(data: unknown): string { const t = typeof data; switch (t) { case "number": { return Number.isNaN(data) ? "nan" : "number"; } case "object": { if (data === null) { return "null"; } if (Array.isArray(data)) { return "array"; } } } return t; }', 0],
    ['typeof-var-switch-post-narrow', 'export function f(data: unknown): "function" { const t = typeof data; switch (t) { case "string": case "number": case "bigint": case "boolean": case "symbol": case "undefined": case "object": return "function"; } return t; }', 0],
    ['negative-bigint-widening-ok', 'export function f(b: boolean) { let v = b ? 0n : -1n; v = 5n; return v; }', 0],
    ['negative-literal-annotated-err', 'type Sign = -1 | 0 | 1; export function sign(n: number): Sign { let r = n < 0 ? -1 : n > 0 ? 1 : 0; return r; }', 1],
    ['return-union-not-widened-ok', 'type T = "light" | "dark"; function pick(u: T | undefined, c: boolean, d: boolean) { if (d) return c ? u : "light"; return null; } export function g(u: T | undefined) { let p = pick(u, true, false); const r: T | null | undefined = p; return r; }', 0],
    ['return-union-not-widened-err', 'type T = "light" | "dark"; function pick(u: T | undefined, c: boolean, d: boolean) { if (d) return c ? u : "light"; return null; } export function h(u: T | undefined) { let p = pick(u, true, false); p = "blue"; return p; }', 1],
    ['const-union-with-null-ok', 'type T = "light" | "dark"; export function f(u: T | undefined, c: boolean, d: boolean) { const m = c ? u : "light"; let w = d ? m : null; const r: T | undefined | null = w; return r; }', 0],
    ['typeof-switch-default-fallthrough-err', 'type K = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; export function f(v: unknown): Exclude<K, "object"> { const t = typeof v; switch (t) { case "string": return "string"; case "object": default: return t; } }', 1],
    ['typeof-switch-break-post-narrow-ok', 'type K = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; export function k(v: unknown): Exclude<K, "function"> | null { const t = typeof v; switch (t) { case "function": return null; case "object": if (v === null) return null; break; } return t; }', 0],
    ['switch-cond-break-fallthrough-err', 'export function f(s: string | undefined, c: boolean): number { switch (s) { case undefined: if (c) break; case "x": return s.length; } return 0; }', 1],
    ['switch-cond-break-typeof-err', 'export function f(v: unknown): "function" | null { const t = typeof v; switch (t) { case "object": if (v === null) break; case "function": return t; } return null; }', 1],
    ['switch-cond-break-default-err', 'enum S { A, B, C, D } export function f(s: S, c: boolean): S.B | S.C | S.D | null { switch (s) { case S.A: if (c) break; default: return s; } return null; }', 1],
    ['switch-assign-before-break-err', 'export function f(s: string | undefined): number { switch (s) { case undefined: return 0; case "x": s = undefined; break; } return s.length; }', 1],
    ['switch-assign-enum-before-break-err', 'enum S { A, B, C, D } export function f(s: S): S.A | S.C | S.D { switch (s) { case S.A: s = S.B; break; case S.B: return S.A; } return s; }', 1],
    ['switch-non-exit-fallthrough-post-narrow-ok', 'export function f(s: string | undefined): number { let n = 0; switch (s) { case undefined: n = 1; case "": return n; } return s.length; }', 0],
    ['switch-write-in-returning-case-ok', 'export function f(s: string | undefined): number { switch (s) { case undefined: s = "x"; return s.length; case "y": break; } return s.length; }', 0],
    ['switch-last-case-fallout-err', 'enum S { A, B, C, D } export function f(s: S): S.C | S.D { let n = 0; switch (s) { case S.A: return S.C; case S.B: n = 1; } return s; }', 1],
    ['switch-for-of-write-before-break-err', 'export function f(s: string | undefined, a: (string | undefined)[]): number { let n = 0; switch (s) { case undefined: return 0; case "x": for (s of a) n++; break; } return s.length + n; }', 1],
    ['switch-read-not-write-ok', 'export function f(s: string | undefined): number { let u: string | undefined; switch (s) { case undefined: return 0; case "x": u = s; break; } return s.length + (u ? 1 : 0); }', 0],
  ]
  const diagnostics = (json: string) => JSON.parse(json).map(({ line, code }: { line: number, code: number }) => [line, code])
  for (const [name, source, expectedCount] of cases) {
    const { run } = project(t, source)
    const oracle = run(['--json'], { PULSEC_CHECK_NO_NATIVE: '1' })
    const actual = run(['--json', '--stats'])
    assert.match(actual.stderr, nativeLine, `${name} must stay on native backend: ${actual.stderr}`)
    assert.equal(diagnostics(oracle.stdout).length, expectedCount, name)
    assert.deepEqual(diagnostics(actual.stdout), diagnostics(oracle.stdout), name)
  }
})

test('check agrees with tsc on short-circuit widening and typeof switch edge cases (fallback allowed)', { skip }, t => {
  const cases: Array<[string, string, number]> = [
    ['nullish-false-ok', 'export function a(v: string | undefined): string | false { return v ?? false; }', 0],
    ['and-number-literal-ok', 'export function b(n: number): 0 | "some" { return n && "some"; }', 0],
    ['typeof-switch-leading-default-ok', 'type K = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; export function f(v: unknown): Exclude<K, "string"> { const t = typeof v; switch (t) { default: return t; case "string": return "object"; } }', 0],
    ['typeof-switch-after-break-disjoint-err', 'export function f(v: unknown) { const t = typeof v; let n = 0; switch (t) { case "string": return 1; case "number": n = 2; break; } return t === "string" ? n : 0; }', 1],
    ['switch-assign-fallthrough-default-ok', 'export function f(s: string | undefined): number { switch (s) { case undefined: s = "x"; default: return s.length; } }', 0],
    ['switch-assign-fallthrough-empty-case-ok', 'enum M { Auto, Light, Dark } function apply(m: M.Light | M.Dark) { return m; } export function f(m: M) { switch (m) { case M.Auto: m = M.Light; case M.Dark: default: return apply(m); } }', 0],
    ['switch-case-undefined-not-in-type-default-ok', 'enum S { A, B, C } export function f(m: Record<string, S>, k: string): S { const s = m[k]; switch (s) { case S.A: return S.B; case undefined: default: return s; } }', 0],
    ['switch-case-undefined-not-in-type-break-ok', 'enum S { A, B, C } export function f(m: Record<string, S>, k: string): S { const s = m[k]; switch (s) { case S.A: return S.B; case undefined: break; } return s; }', 0],
    ['switch-case-null-undefined-default-ok', 'declare function g(s: string | null): number; export function f(s: string | null): number { switch (s) { case "a": return 1; case null: case undefined: default: return g(s); } }', 0],
    ['switch-narrowed-write-before-break-err', 'export function f(m?: string): number { if (!m) return 0; switch (m) { case "auto": m = undefined; break; case "on": m = "true"; break; } return m.length; }', 1],
    ['switch-compound-assign-fallthrough-err', 'export function f(s: string): "x" | "y" | null { switch (s) { case "x": s += "!"; case "y": return s; } return null; }', 1],
  ]
  const diagnostics = (json: string) => JSON.parse(json).map(({ line, code }: { line: number, code: number }) => [line, code])
  for (const [name, source, expectedCount] of cases) {
    const { run } = project(t, source)
    const oracle = run(['--json'], { PULSEC_CHECK_NO_NATIVE: '1' })
    const actual = run(['--json', '--stats'])
    assert.equal(diagnostics(oracle.stdout).length, expectedCount, name)
    assert.deepEqual(diagnostics(actual.stdout), diagnostics(oracle.stdout), name)
  }
})
