import type { PulsecWasm } from '../index.js'

type Core = {
  memory: WebAssembly.Memory
  wasm_module_start: WebAssembly.Global
  wasm_reset(): void
  wasm_alloc(n: number): number
  wasm_length(): number
} & Record<'wasm_strip' | 'wasm_dts' | 'wasm_minify' | 'wasm_analyze', (ptr: number, n: number, flags: number) => number>

export async function init(source: BufferSource | WebAssembly.Module | Response | URL = new URL('./pulsec.wasm', import.meta.url)): Promise<PulsecWasm> {
  if (source instanceof URL) {
    if (source.protocol === 'file:') {
      const fs = 'node:fs/promises'
      source = await (await import(fs)).readFile(source)
    } else source = await fetch(source)
  }
  if (typeof Response !== 'undefined' && source instanceof Response) {
    if (!source.ok) throw Error('WASM fetch failed: ' + source.status)
    source = await source.arrayBuffer()
  }
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source as BufferSource)
  let instance = await WebAssembly.instantiate(module)
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

  function run(op: 'strip' | 'dts' | 'minify' | 'analyze', code: string, flags: number) {
    if (!code.isWellFormed()) throw new RangeError('Input contains lone UTF-16 surrogate')
    const input = encoder.encode(code.startsWith('\ufeff') ? code.slice(1) : code)
    if (input.length >= 0xffffffff) throw new RangeError('WASM input too large')
    const core = instance.exports as unknown as Core
    let out: number, length: number
    try {
      core.wasm_reset()
      const ptr = core.wasm_alloc(input.length + 1)
      if (!ptr) throw RangeError('WASM input allocation failed')
      const memory = new Uint8Array(core.memory.buffer)
      memory.set(input, ptr)
      memory[ptr + input.length] = 0
      out = core[`wasm_${op}`](ptr, input.length, flags)
      length = out > 0 ? core.wasm_length() : 0
    } catch (error) {
      // A trap bypasses the LLVM shadow stack epilogue.
      instance = new WebAssembly.Instance(module)
      throw error
    }
    if (out === -2) throw new RangeError(op + ': allocation failed')
    if (out <= 0) throw new SyntaxError(op + ': invalid or unsupported input')
    const moduleStart = op === 'strip' ? new DataView(core.memory.buffer).getUint32(core.wasm_module_start.value, true) : 0
    return { input, moduleStart, output: new Uint8Array(core.memory.buffer, out, length) }
  }

  function strip(code: string, { tsx = false } = {}) {
    const marker = '\nexport {};'
    let result: string
    try {
      const stripped = run('strip', code, +tsx)
      result = decoder.decode(stripped.output)
      if (stripped.moduleStart < stripped.input.length) return { code: result }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      const marked = run('strip', code + marker, +tsx)
      result = decoder.decode(marked.output)
      if (!result.endsWith(marker)) throw error
      return { code: marked.moduleStart < marked.input.length - marker.length ? result : result.slice(0, -marker.length) }
    }
    // An explicit marker suppresses synthesis and preserves any original export.
    if (result.endsWith('export {};\n')) {
      const marked = decoder.decode(run('strip', code + marker, +tsx).output)
      if (marked.endsWith(marker)) result = marked.slice(0, -marker.length)
    }
    return { code: result }
  }
  return {
    strip,
    dts(code, { tsx = false } = {}) {
      return { code: decoder.decode(run('dts', code, +tsx).output) }
    },
    minify(code, { typescript = false, tsx = false, identifiers = false } = {}) {
      if (typescript || tsx) code = strip(code, { tsx }).code
      return { code: decoder.decode(run('minify', code, identifiers ? 7 : 3).output) }
    },
    analyze(code, { tsx = false, cjs = true } = {}) {
      const { input, output } = run('analyze', code, +tsx | (cjs ? 4 : 0))
      const records = new DataView(output.buffer, output.byteOffset, output.length)
      const imports: string[] = [], exports: string[] = []
      for (let i = 0; i < output.length; i += 32) {
        const word = (n: number) => records.getUint32(i + n * 4, true)
        const kind = word(0) & 255
        const start = kind === 5 ? 5 : 3
        const name = decoder.decode(input.subarray(word(start), word(start + 1)))
        if ([1, 4, 6, 7].includes(kind) && word(3) !== 0xffffffff) imports.push(name)
        if (kind === 3 || kind === 5 || kind === 8) exports.push((kind === 3 && (word(0) & 1024)) || word(start) === 0xffffffff ? 'default' : name)
      }
      return { imports, exports }
    }
  }
}
