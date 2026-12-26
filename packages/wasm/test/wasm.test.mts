import { hasLinker } from '../native/toolchain.mts'
import { Script } from 'node:vm'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const file = new URL('../dist/pulsec.wasm', import.meta.url)
const clang = process.env.CLANG || (existsSync('/opt/homebrew/opt/llvm@22/bin/clang') ? '/opt/homebrew/opt/llvm@22/bin/clang' : 'clang')
if (!existsSync(file) && (!hasLinker || spawnSync(clang, ['--version']).status !== 0)) {
  test('unbuilt WASM', { skip: 'clang or wasm-ld unavailable' }, () => {})
} else {
  if (!existsSync(file)) execFileSync(process.execPath, ['../native/build.mts'], { cwd: import.meta.dirname })
  const { init } = await import('@pulsec/wasm')
  const bytes = new Uint8Array(readFileSync(file))
  const module = await WebAssembly.compile(bytes)
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  const source = 'export const x: string = "日本🌱";'
  for (const [name, load] of Object.entries({
    node: () => init(),
    bytes: () => init(bytes),
    buffer: () => init(bytes.buffer),
    module: () => init(module),
    response: () => init(new Response(bytes)),
    url: () => init(file),
    cjs: () => createRequire(import.meta.url)('@pulsec/wasm').init(),
  })) {
    test(name, async () => {
      const api = await load()
      assert.match(api.strip(source).code, /const x\s*= "日本🌱"/)
      assert.equal(api.dts(source).code.trim(), 'export declare const x: string;')
      assert.equal(api.minify(source, { typescript: true }).code, 'export const x="日本🌱";')
      assert.deepEqual(api.analyze('import "日本"; export {a as b} from "m"; exports.foo=require("n");'), {
        imports: ['日本', 'm', 'n'], exports: ['b', 'foo'],
      })
    })
  }
  test('strip rejects invalid JavaScript after erasure or lowering', async () => {
    const api = await init(module)
    assert.throws(() => api.strip('export const a: number = ;'), SyntaxError)
    for (const source of [
      'enum E { A }', 'namespace N { export const x = 1 }',
      'class C { constructor(public x: number) {} }', '@dec class C {}',
      'const f = <T,>(x: T): T => x as T', 'const a: number = ;',
    ]) {
      let code: string
      try { code = api.strip(source).code }
      catch (error) { assert.ok(error instanceof SyntaxError); continue }
      new Script(code)
    }
  })
  test('scripts, empty input and rejected syntax', async () => {
    const api = await init(bytes)
    for (const fn of [api.strip, api.dts, api.minify]) assert.equal(fn('').code, '')
    assert.deepEqual(api.analyze(''), { imports: [], exports: [] })
    for (const fn of [api.strip, api.dts]) assert.throws(() => fn('export const x: = ;'), SyntaxError)
    assert.equal(api.minify('const a: number = 1;', { typescript: true }).code, 'const a=1;')
    assert.match(api.strip('export enum Color { Red, Blue }').code, /"Blue"\]=1/)
    assert.deepEqual(api.analyze('require("x")', { cjs: false }).imports, [])
  })
  test('reused JSX scratch and arena after memory growth', async () => {
    const api = await init(module)
    const code = 'export const el = <div key="k"/>;'
    for (let i = 0; i < 100; i++) {
      assert.match(api.strip(code, { tsx: true }).code, /_jsx\("div", \{\}, "k"\)/)
      assert.deepEqual(api.analyze(source).exports, ['x'])
    }
    const { exports: core } = await WebAssembly.instantiate(module)
    core.wasm_reset()
    const first = core.wasm_alloc(8 << 20)
    assert.ok(first)
    const size = core.memory.buffer.byteLength
    for (let i = 0; i < 100; i++) {
      core.wasm_reset()
      assert.equal(core.wasm_alloc(8 << 20), first)
      assert.equal(core.memory.buffer.byteLength, size)
    }
    assert.equal(core.wasm_alloc(0xffffffff), 0)
  })
  test('classic scripts and explicit module markers', async () => {
    const api = await init(module)
    for (const transform of [api.strip, (code: string) => api.minify(code, { typescript: true })]) {
      for (const code of ['interface X{}\nconst a=1', 'enum E{A}', 'type T = import("x").T; const a = 1;', '/* import type { X } from "x" */\n"export type A = 1";\ninterface X {}\nconst a = 1;']) {
        const result = transform(code).code
        assert.ok(result.trim())
        new Script(result)
      }
      for (const code of [
        'import type { X } from "x";\nconst a: number = 1;',
        'export type A = 1;\nconst b = 2;',
        'export type { X } from "y";',
        'export interface X {}',
        'export type {};',
        'export type {}; type T = import("a").X;',
        'import type { X } from "x"; await 1;',
      ]) {
        assert.match(transform(code).code, /export\s*\{\s*\}/, code)
      }
      assert.match(transform('interface X{}\nexport {};\n').code, /export\s*\{\}/)
      assert.match(transform('\ufeffconst a: number = 1').code, /const a\s*=\s*1/)
    }
  })
  test('invalid UTF-16 is rejected before encoding', async () => {
    const api = await init(module)
    for (const fn of [api.strip, api.minify, api.dts, api.analyze])
      assert.throws(() => fn('"\ud800"'), RangeError)
  })
  test('output allocation failure is distinct from syntax errors', async () => {
    const limited = bytes.slice()
    // Set the memory maximum to its initial page count using padded LEB128.
    const core = new WebAssembly.Instance(module).exports
    const pages = core.memory.buffer.byteLength / 65536
    const available = pages * 65536 - core.wasm_alloc(1)
    const section = Buffer.from(limited.buffer).indexOf(Buffer.from([5, 5, 1, 1, pages, 128, 64]))
    assert.ok(section >= 0)
    limited.set([pages | 128, 0], section + 5)
    const api = await init(limited)
    assert.throws(() => api.strip(' '.repeat(Math.floor(available * 0.75))), /RangeError: strip: allocation failed/)
    assert.equal(core.wasm_strip(0, 0xffffffff, 0), -2)
  })
  test('recovery after repeated deeply nested declarations', async () => {
    const api = await init(module)
    const nested = 'export interface X {' + 'a:{'.repeat(12000) + 'a:number' + '}'.repeat(12001)
    for (let i = 0; i < 60; i++)
      // The nesting limit of the emitter answers before the stack runs out.
      assert.throws(() => api.dts(nested), { name: 'SyntaxError', message: 'dts: invalid or unsupported input' })
    assert.match(api.strip(source).code, /const x/)
    assert.equal(api.dts(source).code.trim(), 'export declare const x: string;')
    assert.deepEqual(api.analyze(source).exports, ['x'])
    assert.equal(api.minify(source, { typescript: true }).code, 'export const x="日本🌱";')
  })
  test('strip accepts top-level return (CJS), top-level await, and import.meta without static import/export', async () => {
    const api = await init(module)
    assert.match(api.strip('const x: number = 1;\nif (!x) return;\n').code, /return;/)
    assert.match(api.strip('const x: number = await Promise.resolve(1);\n').code, /await Promise\.resolve/)
    assert.match(api.strip('const u: string = import.meta.url;\n').code, /import\.meta\.url/)
  })
  test('standalone dist works without node_modules/acorn (browser/import-map-free, ESM and CJS)', async () => {
    const { copyFileSync, mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const isolated = mkdtempSync(join(tmpdir(), 'pulsec-wasm-isolated-'))
    try {
      for (const name of ['index.mjs', 'index.cjs', 'acorn.mjs', 'pulsec.wasm']) {
        copyFileSync(new URL(`../dist/${name}`, import.meta.url), join(isolated, name))
      }
      const mod = await import(pathToFileURL(join(isolated, 'index.mjs')).href)
      const api = await mod.init()
      assert.match(api.strip('export const n: number = 42;\n').code, /const n\s*=\s*42/)
      const cjsApi = await createRequire(import.meta.url)(join(isolated, 'index.cjs')).init()
      assert.match(cjsApi.strip('export const n: number = 42;\n').code, /const n\s*=\s*42/)
    } finally {
      rmSync(isolated, { recursive: true, force: true })
    }
  })
}
