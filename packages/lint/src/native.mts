import { createRequire } from 'node:module'
import { isUint32Array, isSharedArrayBuffer } from 'node:util/types'

export interface MatcherPattern {
  kind: number
  required?: number
  forbidden?: number
}

interface CompiledRule {
  kind: number
  required: number
  forbidden: number
  index: number
}

type NativeMatcherBinding = (patterns: Uint32Array, batch: Uint32Array) => Uint32Array
export type MatcherFn = (batch: Uint32Array) => Uint32Array

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

let binding: NativeMatcherBinding | undefined
try {
  binding = createRequire(import.meta.url)('../build/matcher.node') as NativeMatcherBinding
} catch (error: unknown) {
  const code = getErrorCode(error)
  if (!code || !['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(code)) throw error
}
export const nativeAvailable = !!binding

function uint32(value: number): number {
  if ((value >>> 0) !== value) throw new RangeError('Expected a uint32 pattern field')
  return value
}

function jsMatcher(rules: CompiledRule[]): MatcherFn {
  const byKind = new Map<number, CompiledRule[]>()
  for (const rule of rules) {
    const group = byKind.get(rule.kind)
    if (group) group.push(rule)
    else byKind.set(rule.kind, [rule])
  }
  return (batch: Uint32Array): Uint32Array => {
    const out: number[] = []
    for (let i = 0; i < batch.length; i += 2) {
      const group = byKind.get(batch[i])
      if (!group) continue
      const flags = batch[i + 1]
      for (const rule of group) {
        if (((flags & rule.required) >>> 0) === rule.required && !(flags & rule.forbidden)) {
          out.push(i / 2, rule.index)
        }
      }
    }
    return new Uint32Array(out)
  }
}

// Stable kind ordering preserves declaration order within each candidate.
export function compileMatcher(
  patterns: readonly MatcherPattern[],
  { native = nativeAvailable }: { native?: boolean } = {},
): MatcherFn {
  const rules: CompiledRule[] = patterns.map(({ kind, required = 0, forbidden = 0 }, index) => ({
    kind: uint32(kind),
    required: uint32(required),
    forbidden: uint32(forbidden),
    index,
  }))
  const match: MatcherFn =
    native && binding
      ? binding.bind(
          null,
          new Uint32Array(
            rules
              .sort((a, b) => a.kind - b.kind)
              .flatMap((r) => [r.kind, r.required, r.forbidden, r.index]),
          ),
        )
      : jsMatcher(rules)
  return (batch: Uint32Array): Uint32Array => {
    if (!isUint32Array(batch) || batch.length % 2 || isSharedArrayBuffer(batch.buffer)) {
      throw new TypeError('Expected a non-shared Uint32Array of kind/flags pairs')
    }
    return match(batch)
  }
}
