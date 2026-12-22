import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { noUnnecessaryCondition } from '../dist/engine.mjs'
import { lintFiles } from '../dist/index.mjs'

const bin = resolve(import.meta.dirname, '../../check/build/pulsec-check-c')
const skip = existsSync(bin) ? false : 'pulsec-check-c binary not built'

const prelude = 'declare function read(): Promise<void>; declare function on(f: () => void): void; type O = { a: number };\n'

/** 1ケース1ファイルのプロジェクトをまとめて検査し、ファイルごとの指摘位置を返す。 */
function lintBoth(t: import('node:test').TestContext, sources: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pulsec-stale-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'src'))
  const tsconfig = join(dir, 'tsconfig.json')
  writeFileSync(
    tsconfig,
    JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', types: [] }, include: ['src/**/*.ts'] }),
  )
  const files = sources.map((source, i) => {
    const file = join(dir, 'src', `case${i}.ts`)
    writeFileSync(file, prelude + source + '\nexport {}\n')
    return file
  })
  const group = (items: { fileName: string; message: string; line: number; column: number }[]) => {
    const found: string[][] = sources.map(() => [])
    for (const d of items) found[Number(/\d+/.exec(basename(d.fileName))![0])].push(`${d.line}:${d.column} ${d.message}`)
    return found.map((f) => f.sort())
  }
  const ts = group(lintFiles(files, { rules: [noUnnecessaryCondition], tsconfig }))
  if (skip) return { ts, native: null, declined: new Set<number>() }
  const res = spawnSync(bin, ['lint', '--v2', '-p', tsconfig, '--json', '--rule', 'no-unnecessary-condition'], {
    encoding: 'utf8',
    env: { ...process.env, PULSEC_NATIVE_STATS: '0' },
  })
  assert.doesNotMatch(res.stderr, /Sanitizer|runtime error:/)
  const declined = new Set([...res.stderr.matchAll(/case(\d+)\.ts: unsupported/g)].map((m) => Number(m[1])))
  return { ts, native: group(JSON.parse(res.stdout || '[]')), declined }
}

const stale = [
  // fireemu/uiで報告された3例
  'export async function f() { let active = true; const cancel = () => { active = false; }; on(cancel); await read(); if (!active) return; }',
  'export async function f() { let pending = false; const onEvent = () => { pending = true; }; on(onEvent); await read(); if (pending) { on(onEvent); } }',
  'export async function f(b: boolean) { let active = true; on(() => { active = false; }); await read(); if (!active && b) return; if (!active || b) return; }',
  'let active: boolean = true; export function stop() { active = false; } await read(); if (active) { stop(); }',
  'export async function f() { let o: O | undefined = undefined; on(() => { o = { a: 1 }; }); await read(); if (o) {} }',
  'export async function f(n: 0 | 1) { n = 0; on(() => { n++; }); await read(); if (n) {} }',
  'export async function f(o: O | null) { o = { a: 1 }; class C { p = (o = null); } await read(); if (o) { new C(); } }',
  'export async function f(o: O | null, b: boolean) { o = { a: 1 }; on(() => { o = null; }); await read(); if ((b ? o : o)) {} if (o!) {} }',
  'type S = { ok: true } | { ok: false }; export async function f(s: S, t: S) { s = { ok: true }; on(() => { s = t; }); await read(); if (s.ok) {} }',
  // 宣言側が同名の別変数に隠されていても、内側の変数で判定する
  'export async function f(v: O) { if (v.a) { let v: O | null = null; v = { a: 1 }; on(() => { v = null; }); await read(); if (v) {} } }',
  // 分割代入のキー`o`は変数を宣言しない
  'export async function f(o: O | null, h: { o: O | null }) { o = { a: 1 }; on(() => { const { o: p } = h; o = null; on(() => { p; }); }); await read(); if (o) {} }',
]

const genuine = [
  'const flag = false; if (flag) {}',
  'export function f() { let x = false; if (x) {} }',
  'export async function f() { let x = false; await read(); if (x) {} }',
  'export async function f(o: O | null) { o = { a: 1 }; await read(); if (o) {} }',
  // 宣言時の型でも常に真なので、クロージャからの代入があっても報告する
  'export async function f(o: O) { on(() => { o = { a: 2 }; }); await read(); if (o) {} }',
  'export async function f(h: { o: O }) { on(() => { h = { o: { a: 2 } }; }); await read(); if (h.o) {} }',
  // クロージャが代入するのは、後ろで宣言された外側の同名変数
  'export async function f() { { let v: O | null = null; v = { a: 1 }; await read(); if (v) {} } let v: O | null = null; on(() => { v = null; }); return v; }',
  // クロージャは読むだけ
  'export async function f(o: O | null) { o = { a: 1 }; on(() => { console(o); }); await read(); if (o) {} } declare function console(x: unknown): void;',
  // クロージャが代入するのは、同名の引数・ローカル変数・プロパティ・分割代入のキー
  'export async function f(o: O | null) { o = { a: 1 }; const g = (o: O | null) => { o = null; }; g(null); await read(); if (o) {} }',
  'export async function f(o: O | null) { o = { a: 1 }; on(() => { let o: O | null = { a: 1 }; o = null; }); await read(); if (o) {} }',
  'export async function f(o: O | null, h: { o: O | null }) { o = { a: 1 }; on(() => { h.o = null; }); await read(); if (o) {} }',
  'export async function f(o: O | null, h: { o: O | null }) { o = { a: 1 }; on(() => { let p: O | null; ({ o: p } = h); }); await read(); if (o) {} }',
  // オブジェクトリテラルの条件はクロージャに関係しない
  'export async function f() { let x = 1; on(() => { x = 2; }); await read(); if ({ x }) {} }',
]

test('conditions on closure-assigned variables are not reported', (t) => {
  const { ts, native } = lintBoth(t, stale)
  stale.forEach((source, i) => {
    assert.deepEqual(ts[i], [], 'ts: ' + source)
    if (native) assert.deepEqual(native[i], [], 'native: ' + source)
  })
})

test('genuinely constant conditions are still reported', (t) => {
  const { ts, native, declined } = lintBoth(t, genuine)
  genuine.forEach((source, i) => {
    assert.equal(ts[i].length, 1, 'ts: ' + source + ts[i])
    // ネイティブ側は`let x = false`の初期化子による絞り込みを追わず、booleanとして扱う。
    const untracked = /let x = false/.test(source)
    if (native && !declined.has(i)) assert.deepEqual(native[i], untracked ? [] : ts[i], 'native: ' + source)
  })
  if (native) assert.ok(declined.size <= 1, 'native declined: ' + [...declined].map((i) => genuine[i]).join('\n'))
})

// PICTで作った組み合わせ(stale-narrowing.pict、必須の組み合わせはstale-narrowing.seed.tsv)
function buildCase(row: string) {
  const [binding, write, writer, read, timing] = row.split('\t')
  const writes: Record<string, string> = {
    assign: 'v = other;',
    logical: 'v &&= other;',
    'array-pattern': '[v] = [other];',
    'object-pattern': '({ k: v } = { k: other });',
    shorthand: '({ v } = { v: other });',
    'for-of': 'for (v of [other]) {}',
  }
  const w = writes[write]
  const writers: Record<string, string> = {
    arrow: `const w = () => { ${w} };`,
    'function-decl': `function w() { ${w} }`,
    'function-expr': `const w = function () { ${w} };`,
    method: `const w = { m() { ${w} } }.m;`,
    'same-function': `const w = () => {}; ${w}`,
    shadowed: `const w = () => { let v: O | null = null; ${w} };`,
  }
  const reads: Record<string, string> = {
    if: 'if (v) {}',
    not: 'if (!v) {}',
    while: 'while (v) { break; }',
    ternary: 'const r = v ? 1 : 2; on(() => r);',
    and: 'const r = v && 1; on(() => r);',
    nullish: 'const r = v ?? 1; on(() => r);',
    'opt-chain': 'const r = v?.a; on(() => r);',
    member: 'if (v.a) {}',
  }
  const head =
    binding === 'param' ? 'export async function f(other: O | null, v: O | null) {'
    : `export async function f(other: O | null) { ${binding} v: O | null = null;`
  const wait = timing === 'await' ? 'await read();' : 'w();'
  const source = `${head} ${writers[writer]} on(w); v = { a: 1 }; ${wait} ${reads[read]} }`
  const captured = writer !== 'same-function' && writer !== 'shadowed'
  return { source, expected: captured || read === 'member' ? 0 : 1 }
}

test('closure assignment forms agree between the engines', (t) => {
  const rows = readFileSync(join(import.meta.dirname, 'stale-narrowing.tsv'), 'utf8').trim().split(/\r?\n/).slice(1)
  const cases = rows.map(buildCase)
  const { ts, native, declined } = lintBoth(t, cases.map((c) => c.source))
  cases.forEach(({ source, expected }, i) => {
    assert.equal(ts[i].length, expected, rows[i] + ' ts: ' + source + ts[i])
    if (native && !declined.has(i)) assert.deepEqual(native[i], ts[i], rows[i] + ' native: ' + source)
  })
  if (native) {
    const handled = cases.filter((c, i) => !declined.has(i))
    assert.ok(handled.some((c) => c.expected === 1) && handled.some((c) => c.expected === 0))
    t.diagnostic(`native handled ${handled.length} of ${cases.length}`)
  }
})
