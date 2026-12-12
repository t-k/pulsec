import { createRequire } from 'node:module'
import { isUint32Array, isSharedArrayBuffer } from 'node:util/types'

let binding
try {
  binding = createRequire(import.meta.url)('../build/matcher.node')
} catch (error) {
  if (!['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error.code)) throw error
}
export const nativeAvailable = !!binding

function uint32(value) {
  if ((value >>> 0) !== value) throw new RangeError('Expected a uint32 pattern field')
  return value
}

function jsMatcher(rules) {
  const byKind = new Map()
  for (const rule of rules) {
    const group = byKind.get(rule.kind)
    if (group) group.push(rule)
    else byKind.set(rule.kind, [rule])
  }
  return batch => {
    const out = []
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
export function compileMatcher(patterns, { native = nativeAvailable } = {}) {
  const rules = patterns.map(({kind, required = 0, forbidden = 0}, index) => ({
    kind: uint32(kind), required: uint32(required), forbidden: uint32(forbidden), index,
  }))
  const match = native ? binding.bind(null, new Uint32Array(
    rules.sort((a, b) => a.kind - b.kind).flatMap(r => [r.kind, r.required, r.forbidden, r.index])
  )) : jsMatcher(rules)
  return batch => {
    if (!isUint32Array(batch) || batch.length % 2 || isSharedArrayBuffer(batch.buffer)) {
      throw new TypeError('Expected a non-shared Uint32Array of kind/flags pairs')
    }
    return match(batch)
  }
}
