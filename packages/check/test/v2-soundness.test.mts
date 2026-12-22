/**
 * 既定エンジン（v2）の健全性ゲート。tscを判定基準にして、
 * 「tscはエラーを報告するのに、ネイティブは終了コード0」が1件もないことを確かめる。
 * ネイティブは、エラーを報告する（1）か、辞退してtscに任せる（2）かのどちらかでよい。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const bin = resolve(import.meta.dirname, '../build/pulsec-check-c')
const cli = resolve(import.meta.dirname, '../dist/bin/pulsec-check.mjs')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

type Options = Record<string, unknown>
type Case = { name: string; source: string; code?: number; options?: Options }

const baseOptions: Options = {
  strict: true,
  target: 'ES2022',
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: true,
  lib: ['ES2023'],
  types: [],
}

function makeProject(t: { after(fn: () => void): void }, source: string, options: Options = {}): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pulsec-check-soundness-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = { compilerOptions: { ...baseOptions, ...options }, include: ['*.ts'] }
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(config))
  writeFileSync(join(dir, 'main.ts'), source)
  return dir
}

// 標準ライブラリの構文木は使い回し、1件ごとの解析を対象ファイルだけにする。
const libraryFiles = new Map<string, ts.SourceFile | undefined>()

/** tscが報告するエラーコード。 */
function tscCodes(dir: string): number[] {
  const configPath = join(dir, 'tsconfig.json')
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dir)
  assert.deepEqual(parsed.errors, [])
  const host = ts.createCompilerHost(parsed.options)
  const load = host.getSourceFile.bind(host)
  host.getSourceFile = (fileName, ...rest) => {
    if (fileName.startsWith(dir)) return load(fileName, ...rest)
    if (!libraryFiles.has(fileName)) libraryFiles.set(fileName, load(fileName, ...rest))
    return libraryFiles.get(fileName)
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options, host)
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => d.code)
}

/** 引数なしの既定エンジンで検査する。 */
function native(dir: string): { status: number | null; codes: number[]; output: string } {
  const res = spawnSync(bin, ['check', '-p', join(dir, 'tsconfig.json'), '--json'], { encoding: 'utf8' })
  const output = `${res.stdout}${res.stderr}`
  assert.ok(res.status === 0 || res.status === 1 || res.status === 2, `unexpected status ${res.status}: ${output}`)
  const codes = res.status === 1 ? (JSON.parse(res.stdout) as { code: number }[]).map((d) => d.code) : []
  return { status: res.status, codes, output }
}

/** tscが拒否するソースをネイティブが受理しないことを確かめる。 */
function assertRejected(dir: string, source: string, code?: number): void {
  const expected = tscCodes(dir)
  if (code === undefined) assert.notEqual(expected.length, 0, `tsc must reject:\n${source}`)
  else assert.ok(expected.includes(code), `tsc must report TS${code}, got [${expected}]:\n${source}`)
  const actual = native(dir)
  assert.notEqual(actual.status, 0, `soundness hole: tsc reports [${expected}] but native exits 0:\n${source}`)
  if (actual.status === 1) {
    assert.notEqual(actual.codes.length, 0)
    for (const reported of actual.codes)
      assert.ok(expected.includes(reported), `native TS${reported} is not in tsc [${expected}]:\n${source}`)
  }
}

const rejected: Case[] = [
  // TS2564: 初期化されないプロパティ
  { name: 'number field', code: 2564, source: 'export class Q { x: number }' },
  { name: 'string field', code: 2564, source: 'export class Q { x: string }' },
  { name: 'boolean field', code: 2564, source: 'export class Q { x: boolean }' },
  { name: 'union field', code: 2564, source: 'export class Q { x: number | string }' },
  { name: 'tuple field', code: 2564, source: 'export class Q { x: [number, string] }' },
  { name: 'readonly array field', code: 2564, source: 'export class Q { x: readonly number[] }' },
  { name: 'constructor type field', code: 2564, source: 'export class Q { x: new () => object }' },
  { name: 'private and readonly fields', code: 2564, source: 'export class Q { private a: number; readonly b: number; f(): number { return this.a + this.b } }' },
  { name: 'field left out of the constructor', code: 2564, source: 'export class Q { x: number; y: number; constructor(x: number) { this.x = x } }' },
  { name: 'field assigned on one branch only', code: 2564, source: 'export class Q { x: number; constructor(b: boolean) { if (b) { this.x = 1 } } }' },
  { name: 'field of a derived class', code: 2564, source: 'class B { a = 1 } export class Q extends B { x: number }' },
  { name: 'only strictPropertyInitialization on', code: 2564, source: 'export class Q { x: number }', options: { strictPropertyInitialization: true } },

  // TS2454: 代入前の使用
  { name: 'one-armed if', code: 2454, source: 'export function f(b: boolean): string { let r: string; if (b) { r = "x" } return r }' },
  { name: 'no assignment at all', code: 2454, source: 'export function f(): number { let r: number; return r }' },
  { name: 'module level', code: 2454, source: 'let r: number; export const s: number = r;' },
  { name: 'var declaration', code: 2454, source: 'export function f(): number { var r: number; return r }' },
  { name: 'assignment inside a loop', code: 2454, source: 'export function f(xs: number[]): number { let r: number; for (const x of xs) { r = x } return r }' },
  { name: 'assignment inside while', code: 2454, source: 'export function f(b: boolean): number { let r: number; while (b) { r = 1; break } return r }' },
  { name: 'switch without default', code: 2454, source: 'export function f(k: string): number { let r: number; switch (k) { case "a": r = 1; break } return r }' },
  { name: 'self-referencing assignment', code: 2454, source: 'export function f(): number { let r: number; r = r + 1; return r }' },
  { name: 'compound assignment', code: 2454, source: 'export function f(): number { let r: number; r += 1; return r }' },
  { name: 'later declarator in the same list', code: 2454, source: 'export function f(): number { let a: number, b: number = a; return b }' },
  { name: 'read inside the assigning branch', code: 2454, source: 'export function f(b: boolean): number { let r: number; if (b) { r = 1 } else { r = r } return r }' },
  { name: 'try block', code: 2454, source: 'export function f(g: () => number): number { let r: number; try { r = g() } catch { } return r }' },
  { name: 'catch that returns on one branch only', code: 2454, source: 'export function f(g: () => number, b: boolean): number { let r: number; try { r = g() } catch { if (b) { return 0 } } return r }' },
  { name: 'direct read after a nested assignment', code: 2454, source: 'export function f(): number { let r: number; const g = (): void => { r = 1 }; g(); return r }' },
  { name: 'read in an immediately invoked arrow', code: 2454, source: 'export function f(): number { let r: number; const g = (): void => { r = 1 }; g(); return (() => r)() }' },
  { name: 'break before the assignment in a case', code: 2454, source: 'export function f(k: string, b: boolean): number { let r: number; switch (k) { case "a": if (b) { break } r = 1; break; default: r = 2 } return r }' },
  { name: 'last clause without an assignment', code: 2454, source: 'export function f(k: string): number { let r: number; switch (k) { default: r = 1; break; case "a": } return r }' },
  { name: 'labeled break before the assignment', code: 2454, source: 'export function f(b: boolean): number { let r: number; done: { if (b) { break done } r = 1 } return r }' },
  { name: 'continue before the assignment in do-while', code: 2454, source: 'export function f(b: boolean): number { let r: number; do { if (b) { continue } r = 1 } while (b); return r }' },
  { name: 'break before the assignment in an endless loop', code: 2454, source: 'export function f(b: boolean): number { let r: number; while (true) { if (b) { break } r = 1; break } return r }' },
  { name: 'assignment behind a short circuit', code: 2454, source: 'export function f(b: boolean): number { let r: number; if (b && (r = 1)) { } return r }' },
  { name: 'assignment to a shadowing parameter only', code: 2454, source: 'export function f(): () => number { let r: number; const g = (r: number): number => { r = 1; return r }; g(1); return () => r }' },
  { name: 'closure read without any assignment', code: 2454, source: 'export function f(): () => number { let r: number; return () => r }' },
  { name: 'else branch calling a function that returns', code: 2454, source: 'function log(): void { } export function f(b: boolean): number { let r: number; if (b) { r = 1 } else { log() } return r }' },
  { name: 'else branch calling an inferred never arrow', code: 2454, source: 'const fail = () => { throw new Error() }; export function f(b: boolean): number { let r: number; if (b) { r = 1 } else { fail() } return r }' },
  { name: 'hoisted var read after a one-armed if', code: 2454, source: 'export function f(b: boolean): number { if (b) { var r: number; r = 1 } return r }' },

  // TS2322: 別名の適用時に、制約ではなく実引数で評価する
  { name: 'element of a guarded array argument', code: 2322, source: 'type V<T> = T extends readonly any[] ? T[number] : never; declare const a: V<readonly string[]>; export const n: number = a;' },
  { name: 'nested array of a guarded element', code: 2322, source: 'type V<T> = T extends readonly any[] ? T[number][] : never; declare const a: V<readonly string[]>; export const n: number[] = a;' },
  { name: 'property behind NonNullable', code: 2322, source: 'type V<T extends { meta?: { value: unknown } }> = NonNullable<T["meta"]>["value"]; export const s: V<{ meta: { value: string } }> = 42;' },

  // TS2449: 宣言前のクラスの使用
  { name: 'new before declaration', code: 2449, source: 'new C(); class C {} export {};' },
  { name: 'initializer before declaration', code: 2449, source: 'export const c = new C(); class C {}' },
  { name: 'extends before declaration', code: 2449, source: 'export class D extends C {} class C {}' },
  { name: 'inside a function body', code: 2449, source: 'export function f(): void { new C(); class C {} }' },
  { name: 'immediately invoked arrow', code: 2449, source: 'export const c = (() => new C())(); class C {}' },
  { name: 'static field initializer', code: 2449, source: 'export class D { static c = new C() } class C {}' },
  { name: 'static member access', code: 2449, source: 'export const n: number = C.n; class C { static n = 1 }' },

  // TS2729: 初期化前のプロパティの使用
  { name: 'later field', code: 2729, source: 'export class C { a = this.b; b = 1 }' },
  { name: 'later field inside an expression', code: 2729, source: 'export class C { a: number = this.b + 1; b: number = 1 }' },
  { name: 'later static field', code: 2729, source: 'export class C { static a = C.b; static b = 1 }' },
  { name: 'later private field', code: 2729, source: 'export class C { a = this.#b; #b = 1; f(): number { return this.#b } }' },
  { name: 'parameter property', code: 2729, source: 'export class C { a = this.b; constructor(private b: number) {} f(): number { return this.b } }' },

  // TS18013: クラス外からのprivate名
  { name: 'instance outside the class', code: 18013, source: 'class C { #x = 1; f(): number { return this.#x } } export const n = new C().#x;' },
  { name: 'inside an unrelated function', code: 18013, source: 'class C { #x = 1; f(): number { return this.#x } } export function g(c: C): number { return c.#x }' },
  { name: 'inside another class', code: 18013, source: 'class C { #x = 1; f(): number { return this.#x } } export class D { g(c: C): number { return c.#x } }' },
  { name: 'write outside the class', code: 18013, source: 'class C { #x = 1; f(): number { return this.#x } } export function g(c: C): void { c.#x = 2 }' },
  { name: 'private method', code: 18013, source: 'class C { #m(): number { return 1 } f(): number { return this.#m() } } export const n = new C().#m();' },

  // TS2542: 読み取り専用のindex signature
  { name: 'dot write', code: 2542, source: 'export function f(r: { readonly [k: string]: number }): void { r.foo = 1 }' },
  { name: 'bracket write', code: 2542, source: 'export function f(r: { readonly [k: string]: number }, k: string): void { r[k] = 1 }' },
  { name: 'interface', code: 2542, source: 'interface R { readonly [k: string]: number } export function f(r: R): void { r.foo = 1 }' },
  { name: 'generic interface', code: 2542, source: 'interface R<T> { readonly [k: string]: T } export function f(r: R<number>, k: string): void { r[k] = 1; r.foo = 2 }' },
  { name: 'Readonly record', code: 2542, source: 'export function f(r: Readonly<Record<string, number>>, k: string): void { r[k] = 1 }' },
  { name: 'Readonly record by dot', code: 2542, source: 'export function f(r: Readonly<Record<string, number>>): void { r.foo = 1 }' },
  { name: 'numeric index', code: 2542, source: 'export function f(r: { readonly [k: number]: number }): void { r[0] = 1 }' },
  { name: 'readonly array', code: 2542, source: 'export function f(r: readonly number[]): void { r[0] = 1 }' },
  { name: 'ReadonlyArray', code: 2542, source: 'export function f(r: ReadonlyArray<number>, i: number): void { r[i] = 1 }' },
  { name: 'compound write', code: 2542, source: 'export function f(r: { readonly [k: string]: number }): void { r.foo += 1 }' },
  { name: 'increment', code: 2542, source: 'export function f(r: { readonly [k: string]: number }, k: string): void { r[k]++ }' },
  { name: 'delete', code: 2542, source: 'export function f(r: { readonly [k: string]: number | undefined }, k: string): void { delete r[k] }' },
  { name: 'delete by dot', code: 2542, source: 'export function f(r: { readonly [k: string]: number | undefined }): void { delete r.foo }' },
  { name: 'union with a readonly arm', code: 2542, source: 'type R = { readonly [k: string]: number } | { [k: string]: number }; export function f(r: R, k: string): void { r[k] = 1 }' },

  // TS2310・TS2506: 自分自身を基底にする型
  { name: 'interface extends itself', code: 2310, source: 'export interface I extends I { x: number }' },
  { name: 'interface cycle', code: 2310, source: 'export interface A extends B { a: number } export interface B extends A { b: number }' },
  { name: 'interface extends its own Partial', code: 2310, source: 'export interface I extends Partial<I> { x?: number }' },
  { name: 'class extends itself', source: 'export class C extends C {}' },
  { name: 'class cycle', source: 'export class A extends B {} export class B extends A {}' },
]

for (const { name, code, source, options } of rejected)
  test(`rejects ${code ? `TS${code}` : 'recursive base'}: ${name}`, { skip }, (t) => {
    assertRejected(makeProject(t, source, options), source, code)
  })

// 代表例は、辞退後のフォールバックまで含めてCLIがTSエラーを報告することを確かめる。
for (const code of [2564, 2454, 2449, 2729, 18013, 2542, 2310])
  test(`pulsec-check reports TS${code} end to end`, { skip }, (t) => {
    const sample = rejected.find((c) => c.code === code)
    assert.ok(sample)
    const dir = makeProject(t, sample.source, sample.options)
    const res = spawnSync(process.execPath, [cli, '-p', join(dir, 'tsconfig.json'), '--json'], { cwd: dir, encoding: 'utf8' })
    assert.equal(res.status, 1, res.stdout + res.stderr)
    const codes = (JSON.parse(res.stdout) as { code: number }[]).map((d) => d.code)
    assert.ok(codes.includes(code), `expected TS${code}, got [${codes}]`)
  })

// 対になる正しいソース。辞退の条件が広がりすぎて、ネイティブの対応範囲が狭まることを防ぐ。
const accepted: Case[] = [
  { name: 'strictPropertyInitialization off', source: 'export class Q { x: number }', options: { strictPropertyInitialization: false } },
  { name: 'initialized field', source: 'export class Q { x: number = 1 }' },
  { name: 'optional field', source: 'export class Q { x?: number }' },
  { name: 'definite field', source: 'export class Q { x!: number }' },
  { name: 'field including undefined', source: 'export class Q { x: number | undefined }' },
  { name: 'field assigned in the constructor', source: 'export class Q { x: number; constructor(x: number) { this.x = x } }' },
  { name: 'variable assigned on both branches', source: 'export function f(b: boolean): string { let r: string; if (b) { r = "x" } else { r = "y" } return r }' },
  { name: 'variable assigned before use', source: 'export function f(): number { let r: number; r = 1; return r }' },
  { name: 'definite variable', source: 'export function f(): number { let r!: number; return r }' },
  { name: 'variable including undefined', source: 'export function f(): number | undefined { let r: number | undefined; return r }' },
  { name: 'variable assigned in try with a returning catch', source: 'export function f(g: () => number): number { let r: number; try { r = g() } catch { return 0 } return r }' },
  { name: 'captured variable assigned in the same function', source: 'let cached: number; export function get(): number { return cached ||= 1 }' },
  // 実プロジェクトで誤って辞退していた、正しい確定代入の形
  { name: 'switch with a default clause', source: 'export function f(k: string, b: boolean): string { let r: string; switch (k) { case "a": r = "x"; break; case "b": if (b) { r = "y" } else { r = "z" } break; default: r = "w" } return r }' },
  { name: 'switch with a throwing default clause', source: 'export function f(k: string): number { let r: number; switch (k) { case "a": r = 1; break; default: throw new Error("k") } return r }' },
  { name: 'closure read before a later assignment', source: 'export function f(): () => number { let r: number; const get = (): number => r; r = 1; return get }' },
  { name: 'closure read next to a type parameter of the same name', source: 'export function f(): () => number { let r: number; type G = (r: number) => void; const g: G = (n) => { n.toFixed() }; const get = (): number => r; r = 1; g(r); return get }' },
  { name: 'assignment inside an initializer', source: 'export function f(): number { let r: number; const get = (): number => r; const first = (r = 1); return first + get() }' },
  { name: 'early return before the assignment', source: 'export function f(b: boolean): number { let r: number; if (b) { return 0 } r = 1; return r }' },
  { name: 'else-if chain where every path assigns or throws', source: 'export function f(n: number): number { let r: number; if (n > 2) { r = 1 } else if (n > 1) { r = 2 } else { throw new Error("n") } return r }' },
  { name: 'non-null read after a callback assignment', source: 'export function f(): number { let r: number; const g = (): void => { r = 1 }; g(); return r! }' },
  { name: 'assignment in a for initializer', source: 'export function f(n: number): number { let i: number; for (i = n; i > 0; i--) { } return i }' },
  { name: 'else branch calling an explicit never function', source: 'function fail(): never { throw new Error() } export function f(b: boolean): number { let r: number; if (b) { r = 1 } else { fail() } return r }' },
  { name: 'variables returned by shorthand', source: 'export function f(b: boolean): { p: number; q: number } { let p: number; let q: number; if (b) { p = 1; q = 2 } else { p = 3; q = 4 } return { p, q } }' },
  { name: 'enum member named like a later class', source: 'export enum X { A } export class A { x = 1 }' },
  { name: 'class used after its declaration', source: 'class C {} export const c = new C();' },
  { name: 'class used as a type before its declaration', source: 'export function f(c: C): C { return c } class C {}' },
  { name: 'class used in a deferred body', source: 'export function f(): C { return new C() } class C {}' },
  { name: 'earlier field in an initializer', source: 'export class C { b = 1; a = this.b }' },
  { name: 'private name inside its class', source: 'export class C { #x = 1; f(): number { return this.#x } }' },
  { name: 'mutable index signature', source: 'export function f(r: { [k: string]: number }, k: string): void { r[k] = 1; r.foo = 2 }' },
  { name: 'mutable array', source: 'export function f(r: number[]): void { r[0] = 1 }' },
  { name: 'interface chain', source: 'export interface C extends B { c: number } export interface B extends A { b: number } export interface A { a: number }' },
  { name: 'class chain', source: 'class A { a = 1 } class B extends A { b = 2 } export class C extends B { c = 3 }' },
]

for (const { name, source, options } of accepted)
  test(`accepts ${name}`, { skip }, (t) => {
    const dir = makeProject(t, source, options)
    assert.deepEqual(tscCodes(dir), [], source)
    const actual = native(dir)
    assert.equal(actual.status, 0, `native must accept without falling back:\n${source}\n${actual.output}`)
  })

// strictNullChecksがオフならTS2454は存在しない。v2はこの設定を対象外として辞退するので、
// ネイティブが誤ってエラーを報告しないことと、フォールバックを含めたCLIが受理することを確かめる。
test('strictNullChecks off never reports TS2454', { skip }, (t) => {
  const source = 'export function f(): number { let r: number; return r }'
  const dir = makeProject(t, source, { strictNullChecks: false, strictPropertyInitialization: false })
  assert.deepEqual(tscCodes(dir), [], source)
  assert.notEqual(native(dir).status, 1)
  const res = spawnSync(process.execPath, [cli, '-p', join(dir, 'tsconfig.json'), '--json'], { cwd: dir, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stdout + res.stderr)
})

// 分割代入とfor-ofの代入先は、本体の検査が未対応で辞退することがある。確定代入の判定では辞退しないことだけを確かめる。
for (const source of [
  'export function f(): number { let a: number; let b: number; [a, b] = [1, 2]; return a + b }',
  'export function f(o: { a: number; b: number }): number { let a: number; let q: number; ({ a, b: q } = o); return a + q }',
  'export function f(xs: number[]): number { let s = 0; let x: number; for (x of xs) { s += x } return s }',
])
  test(`definite assignment sees the target: ${source}`, { skip }, (t) => {
    const dir = makeProject(t, source)
    assert.deepEqual(tscCodes(dir), [], source)
    const actual = native(dir)
    assert.notEqual(actual.status, 1, actual.output)
    assert.doesNotMatch(actual.output, /before being assigned|never assigned/)
  })

// 誤りを1つずつ埋め込んだ文を、文脈と組み合わせる。正しい文も混ぜ、誤検出がないことも確かめる。
const injected: Record<string, string> = {
  assignment: 'const v: number = "x"; v;',
  argument: 'const g = (n: number): number => n; g("x");',
  arity: 'const g = (n: number): number => n; g();',
  returned: 'const g = (): number => "x"; g();',
  missingProperty: 'const o: { a: number; b: string } = { a: 1 }; o;',
  excessProperty: 'const o: { a: number } = { a: 1, b: 2 }; o;',
  unknownProperty: 'const o = { a: 1 }; o.b;',
  unknownName: 'missingName;',
  constWrite: 'const k = 1; k = 2;',
  readonlyProperty: 'const o: { readonly a: number } = { a: 1 }; o.a = 2;',
  readonlyIndex: 'const o: { readonly [k: string]: number } = {}; o.a = 2;',
  readonlyArray: 'const o: readonly number[] = [1]; o[0] = 2;',
  readonlyPush: 'const o: readonly number[] = [1]; o.push(2);',
  nullableAccess: 'const g = (s: string | undefined): number => s.length; g("");',
  narrowedAway: 'const g = (s: string | number): number => { if (typeof s === "number") { return s } return s }; g(1);',
  unassigned: 'let v: number; v;',
  partlyAssigned: 'let v: number; if (Math.random() > 0.5) { v = 1 } v;',
  implicitAny: 'const g = (n) => n; g(1);',
  missingReturn: 'const g = (b: boolean): number => { if (b) { return 1 } }; g(true);',
  uninitializedField: 'class K { x: number } new K();',
  earlyClass: 'new K(); class K {}',
  earlyField: 'class K { a = this.b; b = 1 } new K();',
  privateName: 'class K { #x = 1; f(): number { return this.#x } } new K().#x;',
  privateMember: 'class K { private x = 1; f(): number { return this.x } } new K().x;',
  protectedMember: 'class K { protected x = 1 } new K().x;',
  abstractNew: 'abstract class K {} new K();',
  missingSuper: 'class A { a = 1 } class K extends A { constructor() { } } new K();',
  incompatibleOverride: 'class A { f(): number { return 1 } } class K extends A { f(): string { return "" } } new K();',
  missingImplementation: 'interface I { f(): void } class K implements I {} new K();',
  recursiveClass: 'class K extends K {} new K();',
  recursiveInterface: 'interface I extends I { x: number } const i: I | null = null; i;',
  genericConstraint: 'const g = <T extends string>(x: T): T => x; g(1);',
  tupleIndex: 'const o: [number, string] = [1, ""]; o[2];',
  operator: 'const v = 1 - "x"; v;',
  notCallable: 'const v = 1; v();',
  unionWrite: 'let v: "a" | "b" = "a"; v = "c";',
  // ここから下は正しい文
  validAssignment: 'const v: number = 1; v;',
  validBranches: 'let v: number; if (Math.random() > 0.5) { v = 1 } else { v = 2 } v;',
  validClass: 'class K { x = 1 } new K().x;',
  validIndex: 'const o: { [k: string]: number } = {}; o.a = 2;',
}
const contexts: Record<string, (body: string) => string> = {
  module: (body) => `export {};\n${body}\n`,
  function: (body) => `export function outer(): void {\n${body}\n}\n`,
  arrow: (body) => `export const outer = (): void => {\n${body}\n};\n`,
  method: (body) => `export class Outer {\nrun(): void {\n${body}\n}\n}\n`,
  branch: (body) => `export function outer(flag: boolean): void {\nif (flag) {\n${body}\n}\n}\n`,
}

for (const [context, wrap] of Object.entries(contexts))
  test(`error-injection matrix in ${context}`, { skip }, (t) => {
    const holes: string[] = []
    const falseAlarms: string[] = []
    let errors = 0
    for (const [name, body] of Object.entries(injected)) {
      const dir = makeProject(t, wrap(body))
      const expected = tscCodes(dir)
      const actual = native(dir)
      assert.equal(expected.length === 0, name.startsWith('valid'), `${name}: tsc reports [${expected}]`)
      if (expected.length) {
        errors++
        if (actual.status === 0) holes.push(`${name} [${expected}]`)
      }
      for (const code of actual.codes) if (!expected.includes(code)) falseAlarms.push(`${name} TS${code}`)
    }
    assert.deepEqual(holes, [], 'tsc reports an error but native exits 0')
    assert.deepEqual(falseAlarms, [], 'native reports an error that tsc does not')
    assert.equal(errors, Object.keys(injected).filter((name) => !name.startsWith('valid')).length)
  })

test('review regressions: TS2367 unrelated same-name write, TS2684 non-null call, TS2774 property-name collision & non-duplicate receiver diag', { skip }, (t) => {
  // TS2367: unrelated function writing to a variable with the same name must not defeat narrowing disjointness
  {
    const dir = makeProject(t, [
      'export function unrelated(a: number): void { a = 1 }',
      'export function f(a: "x" | "y"): boolean { if (a === "x") { return a === "y" } return false }',
    ].join('\n'))
    assert.ok(tscCodes(dir).includes(2367))
    assert.notEqual(native(dir).status, 0, 'TS2367 with unrelated write must not exit 0')
  }
  // TS2684: non-null assertion on function requiring explicit this
  {
    const dir = makeProject(t, [
      'function f(this: { a: number }): number { return this.a }',
      'export const n = f!()',
    ].join('\n'))
    assert.ok(tscCodes(dir).includes(2684))
    assert.notEqual(native(dir).status, 0, 'TS2684 with f!() must not exit 0')
  }
  // TS2774: property access o.g must not count as using function g
  {
    const dir = makeProject(t, [
      'const g = (): boolean => true',
      'export function f(o: { g: number }): number { if (g) { return o.g } return 0 }',
    ].join('\n'))
    assert.ok(tscCodes(dir).includes(2774))
    assert.notEqual(native(dir).status, 0, 'TS2774 with o.g must not exit 0')
  }
  // TS2774: receiver expression with type error must not emit duplicate diagnostics
  {
    const dir = makeProject(t, [
      'function getObj(n: number) { return { fn() {} } }',
      'export function f() { if (getObj("bad").fn) {} }',
    ].join('\n'))
    const res = native(dir)
    assert.notEqual(res.status, 0)
    const count = res.codes.filter((c) => c === 2345).length
    assert.ok(count <= 1, `expected at most 1 TS2345, got ${count}: ${res.output}`)
  }
})
