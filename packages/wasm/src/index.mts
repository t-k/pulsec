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
  let parse: typeof import('acorn').parse | undefined
  let acornError: unknown
  try {
    const bundledAcorn = './acorn.mjs'
    ;({ parse } = await import(bundledAcorn) as typeof import('acorn'))
  } catch (bundledErr) {
    try {
      ({ parse } = await import('acorn'))
    } catch (pkgErr) {
      // Allow dts(), analyze(), and JS-only minify() to initialize without acorn.
      acornError = new AggregateError([bundledErr, pkgErr], 'Failed to load acorn')
    }
  }
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

  // Reused until the linear memory grows (which detaches the old buffer) or the instance is replaced.
  let view = new Uint8Array(0)
  function heap(memory: WebAssembly.Memory) {
    if (view.buffer !== memory.buffer) view = new Uint8Array(memory.buffer)
    return view
  }

  function run(op: 'strip' | 'dts' | 'minify' | 'analyze', code: string, flags: number) {
    if (!code.isWellFormed()) throw new RangeError('Input contains lone UTF-16 surrogate')
    if (code.charCodeAt(0) === 0xfeff) code = code.slice(1)
    const units = code.length
    const core = instance.exports as unknown as Core
    let out: number, length: number, ptr: number, size: number
    const alloc = (n: number) => {
      core.wasm_reset()
      const p = core.wasm_alloc(n)
      if (!p) throw RangeError('WASM input allocation failed')
      return p
    }
    try {
      // Encode straight into linear memory, sized for ASCII first.
      ptr = alloc(units + 1)
      let { read, written } = encoder.encodeInto(code, heap(core.memory).subarray(ptr, ptr + units))
      if (read < units) {
        // The arena is a bump allocator: resetting and allocating again returns the same
        // address, so the bytes already written stay in place.
        ptr = alloc(written + (units - read) * 3 + 1)
        written += encoder.encodeInto(code.slice(read), heap(core.memory).subarray(ptr + written)).written
      }
      size = written
      heap(core.memory)[ptr + size] = 0
      out = core[`wasm_${op}`](ptr, size, flags)
      length = out > 0 ? core.wasm_length() : 0
    } catch (error) {
      // A trap bypasses the LLVM shadow stack epilogue.
      instance = new WebAssembly.Instance(module)
      throw error
    }
    if (out === -2) throw new RangeError(op + ': allocation failed')
    if (out <= 0) throw new SyntaxError(op + ': invalid or unsupported input')
    const moduleStart = op === 'strip' ? new DataView(core.memory.buffer).getUint32(core.wasm_module_start.value, true) : 0
    // Views are taken after the call because it may have grown the memory.
    const memory = heap(core.memory)
    return { code, size, moduleStart, input: memory.subarray(ptr, ptr + size), output: memory.subarray(out, out + length) }
  }

  function validated(code: string, isModule: boolean) {
    if (!parse) throw new Error('acorn is required to validate strip() output', acornError ? { cause: acornError } : undefined)
    // Validate the final output without executing it or requiring unsafe-eval.
    if (isModule) {
      parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
    } else {
      try {
        parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true })
      } catch (scriptErr) {
        try {
          // Files with top-level await or import.meta (without static import/export) are valid modules.
          parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
        } catch {
          throw scriptErr
        }
      }
    }
    return { code }
  }

  function strip(code: string, { tsx = false } = {}) {
    const marker = '\nexport {};'
    let result: string
    let isModule: boolean
    try {
      const stripped = run('strip', code, +tsx)
      result = decoder.decode(stripped.output)
      isModule = stripped.moduleStart < stripped.size
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      const marked = run('strip', code + marker, +tsx)
      result = decoder.decode(marked.output)
      if (!result.endsWith(marker)) throw error
      isModule = marked.moduleStart < marked.size - marker.length
      return validated(isModule ? result : result.slice(0, -marker.length), isModule)
    }
    // An explicit marker suppresses synthesis and preserves any original export.
    if (!isModule && result.endsWith('export {};\n')) {
      const marked = decoder.decode(run('strip', code + marker, +tsx).output)
      if (marked.endsWith(marker)) result = marked.slice(0, -marker.length)
    }
    return validated(result, isModule)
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
      const { code: source, size, input, output } = run('analyze', code, +tsx | (cjs ? 4 : 0))
      // In ASCII input, byte offsets are string offsets. Slices shorter than 13 characters are
      // copied by V8, so they cannot keep the whole source alive.
      const ascii = size === source.length
      const records = new DataView(output.buffer, output.byteOffset, output.length)
      const imports: string[] = [], exports: string[] = []
      for (let i = 0; i < output.length; i += 32) {
        const word = (n: number) => records.getUint32(i + n * 4, true)
        const kind = word(0) & 255
        const start = kind === 5 ? 5 : 3
        const from = word(start), to = word(start + 1)
        const name = ascii && from <= to && to <= size && to - from < 13
          ? source.slice(from, to)
          : decoder.decode(input.subarray(from, to))
        if ([1, 4, 6, 7].includes(kind) && word(3) !== 0xffffffff) imports.push(name)
        if (kind === 3 || kind === 5 || kind === 8) exports.push((kind === 3 && (word(0) & 1024)) || word(start) === 0xffffffff ? 'default' : name)
      }
      return { imports, exports }
    }
  }
}
