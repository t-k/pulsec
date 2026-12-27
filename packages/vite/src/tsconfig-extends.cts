const { resolve } = require('node:path') as typeof import('node:path')

// Keep this pure resolver in sync with check, vite and analyzer via tsconfig-extends-parity.
function validSegments(value: string, onUnsupported?: () => void): boolean {
  if (/[\\:\x00-\x1f\x7f]|%(?:2e|2f|5c)/i.test(value) ||
    value.split('/').some(part => part === '.' || part === '..' || part.toLowerCase() === 'node_modules')) {
    onUnsupported?.()
    return false
  }
  return true
}

function safePath(value: string, onUnsupported?: () => void): boolean {
  if (value.split('/').includes('')) {
    onUnsupported?.()
    return false
  }
  return validSegments(value, onUnsupported)
}

// Substitution can create dot segments even though literal ones are forbidden.
function normalizeTarget(expanded: string, onUnsupported?: () => void): string | null {
  if (!expanded.startsWith('./')) return null
  const stack: string[] = []
  for (const part of expanded.slice(2).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!stack.length) {
        // The compiler can read outside the package, so a fallback alone cannot validate a snapshot.
        onUnsupported?.()
        return null
      }
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  if (!stack.length) return null
  if (stack.some(part => part.toLowerCase() === 'node_modules')) {
    onUnsupported?.()
    return null
  }
  return './' + stack.join('/')
}

function splitPackageSpecifier(spec: string): { name: string, subpath: string } | null {
  if (!safePath(spec)) return null
  const parts = spec.split('/')
  const count = spec.startsWith('@') ? 2 : 1
  if (parts.length < count || parts[0] === '@' || parts[count - 1].startsWith('.')) return null
  return { name: parts.slice(0, count).join('/'), subpath: parts.length === count ? '.' : './' + parts.slice(count).join('/') }
}

function comparatorMatches(token: string, compilerVersion: number[]): boolean | undefined {
  const match = /^(<=|>=|[<>=~^])?([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)?)?$/i.exec(token)
  if (!match) return undefined
  const [, op, major, minor, patch] = match
  const parts = [major, minor, patch].map(Number)
  if (compilerVersion[0] >= 7 && parts.some(part => part > 0xffffffff)) return undefined
  const wildcard = parts.findIndex(Number.isNaN)
  if (wildcard === 0) return op !== '<' && op !== '>'
  const precision = wildcard < 0 ? 3 : wildcard
  // Partial comparisons operate on the specified prefix, so >6.0 starts at 6.1.
  function compare(length: number): number {
    for (let i = 0; i < length; i++) {
      const delta = compilerVersion[i] - parts[i]
      if (delta) return delta
    }
    // A stable release follows prereleases with the same numeric components.
    return length === 3 && token.split('+')[0].includes('-') ? 1 : 0
  }
  const delta = compare(precision)
  switch (op) {
    case '>=': return delta >= 0
    case '<=': return delta <= 0
    case '>': return delta > 0
    case '<': return delta < 0
    case '~': return delta >= 0 && compare(Math.min(precision, 2)) === 0
    case '^': return delta >= 0 && compare(Math.min(precision, parts[0] ? 1 : parts[1] ? 2 : 3)) === 0
    default: return delta === 0
  }
}

// Validate every alternative, even after a match, to distinguish invalid ranges.
function matchesTypes(key: string, compilerVersion?: number[]): boolean | undefined {
  if (!key.startsWith('types@')) return false
  if (!compilerVersion) return undefined
  // TS7 uses Go's Unicode TrimSpace but ASCII regexp whitespace between terms.
  const native = compilerVersion[0] >= 7
  function trim(value: string): string {
    if (!native) return value.trim()
    let start = 0
    let end = value.length
    while (start < end && /\p{White_Space}/u.test(value[start])) start++
    while (end > start && /\p{White_Space}/u.test(value[end - 1])) end--
    return value.slice(start, end)
  }
  const alternatives = trim(key.slice(6)).split('||').filter(Boolean)
  let matched = alternatives.length === 0
  for (const alternative of alternatives) {
    if (native && !trim(alternative)) continue
    const terms = trim(alternative).split(native ? /[ \t\n\r\f]+/ : /\s+/).map(trim)
    const tokens = terms.length === 3 && terms[1] === '-'
      ? ['>=' + terms[0], '<=' + terms[2]] : terms
    let satisfied = true
    for (const token of tokens) {
      const result = comparatorMatches(token, compilerVersion)
      if (result === undefined) return undefined
      if (!result) satisfied = false
    }
    if (satisfied) matched = true
  }
  return matched
}

type AddTarget = (expanded: string) => void

// A null branch stops traversal, including fallbacks in enclosing conditions.
function target(value: unknown, add: AddTarget, matches: (key: string) => boolean, onUnsupported?: () => void, expand?: (value: string) => string): boolean {
  if (value === null) return true
  if (typeof value === 'string') {
    if (!value.startsWith('./') || !validSegments(value.slice(2), onUnsupported)) return false
    add(expand ? expand(value) : value)
    return false
  }
  if (typeof value !== 'object') return false
  // TypeScript also enables types for config lookup. Manifest order determines priority.
  for (const [key, branch] of Object.entries(value)) {
    if (!Array.isArray(value) && !matches(key)) continue
    if (target(branch, add, matches, onUnsupported, expand)) return true
  }
  return false
}

function matchExport(field: unknown, subpath: string, add: AddTarget, matches: (key: string) => boolean, onUnsupported?: () => void): void {
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    const map = field as Record<string, unknown>
    const keys = Object.keys(map)
    if (keys.some(key => key.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) {
        target(map[subpath], add, matches, onUnsupported)
        return
      }
      const patterns = keys.filter(key => key.startsWith('./') &&
        (key.includes('*') || (key.endsWith('/') && subpath.startsWith(key))))
      const specificity = (key: string) => key.indexOf('*') + 1 || key.length
      patterns.sort((a, b) => specificity(b) - specificity(a) ||
        Number(b.includes('*')) - Number(a.includes('*')) || b.length - a.length)
      for (const pattern of patterns) {
        if (!pattern.includes('*')) {
          const rest = subpath.slice(pattern.length)
          target(map[pattern], add, matches, onUnsupported, value => value.endsWith('/') ? value + rest : '')
          return
        }
        const [prefix, suffix, extra] = pattern.split('*')
        if (extra !== undefined || subpath.length < pattern.length - 1) continue
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          const capture = subpath.slice(prefix.length, subpath.length - suffix.length)
          if (validSegments(capture, onUnsupported)) target(map[pattern], add, matches, onUnsupported, value => value.replaceAll('*', () => capture))
          return
        }
      }
      return
    }
  }
  if (subpath === '.') target(field, add, matches, onUnsupported)
}

function configKey(subpath: string, onUnsupported?: () => void): string | null {
  if (subpath === '.') return '.'
  const path = subpath.replace(/^\.\//, '')
  return safePath(path, onUnsupported) ? './' + path : null
}

function resolveConfigExport(exportsField: unknown, subpath = '.', compilerVersion?: string, onUnsupported?: () => void): string[] {
  const key = configKey(subpath, onUnsupported)
  const files: string[] = []
  const conditions = new Set(['require', 'types', 'node', 'default'])
  const version = compilerVersion && /^\d+\.\d+\.\d+$/.test(compilerVersion) ? compilerVersion.split('.').map(Number) : undefined
  if (!key) return files
  function matches(condition: string): boolean {
    if (conditions.has(condition)) return true
    // Discovery defaults to TS6. A missing version cannot validate a snapshot.
    if (!version && condition.startsWith('types@')) onUnsupported?.()
    const result = matchesTypes(condition, version ?? [6, 0, 3])
    // Keep candidate discovery permissive, but trust only simple bounded comparisons for caching.
    if (result === undefined || (condition.startsWith('types@') &&
      !/^types@(?:[<>]=?|=)?[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}$/.test(condition))) onUnsupported?.()
    return result === true
  }
  matchExport(exportsField, key, expanded => {
    const file = normalizeTarget(expanded, onUnsupported)
    if (!file) return
    // Native TS 7.1.2 treats a trailing slash as a directory and tries the next condition.
    if (expanded.endsWith('/')) {
      if (!version) onUnsupported?.()
      else if (version[0] > 7 || (version[0] === 7 && version[1] >= 1)) return
    }
    const candidate = file.replace(/(?:\.d\.ts|\.ts|\.js)$/, '.json')
    if (candidate.endsWith('.json') && safePath(candidate.slice(2), onUnsupported)) files.push(candidate)
  }, matches, onUnsupported)
  return files
}

type Manifest = { exports?: unknown, tsconfig?: unknown, main?: unknown, typesVersions?: unknown }

function packageTsconfigCandidates(root: string, pkg: Manifest, requested: string, compilerVersion?: string, onUnsupported?: () => void, probeNested?: (manifest: string) => void): string[] {
  const subpath = configKey(requested, onUnsupported)
  if (!subpath || !pkg || typeof pkg !== 'object') return []
  if (pkg.exports != null) {
    return resolveConfigExport(pkg.exports, subpath, compilerVersion, onUnsupported).map(file => resolve(root, file))
  }
  if (pkg.typesVersions && typeof pkg.typesVersions === 'object') onUnsupported?.()
  const candidates = new Set<string>()
  function add(file: string) {
    const substituted = file.replace(/(?:\.d\.ts|\.ts|\.js)$/, '.json')
    if (substituted !== file) candidates.add(resolve(root, substituted))
    const exact = resolve(root, file)
    const appended = resolve(root, file + '.json')
    const json = file.endsWith('.json')
    candidates.add(json ? exact : appended)
    candidates.add(json ? appended : exact)
  }
  function addDirectory(file: string) {
    probeNested?.(resolve(root, file, 'package.json'))
    // Implicit directory defaults are exact filenames, unlike explicit package paths.
    candidates.add(resolve(root, file, 'tsconfig.json'))
  }
  if (subpath === '.') {
    if (typeof pkg.tsconfig === 'string' && safePath(pkg.tsconfig.replace(/^\.\//, ''), onUnsupported)) {
      add(pkg.tsconfig)
      addDirectory(pkg.tsconfig)
    }
    candidates.add(resolve(root, 'tsconfig.json'))
    if (typeof pkg.main === 'string' && safePath(pkg.main.replace(/^\.\//, ''), onUnsupported) && pkg.main.endsWith('.json')) candidates.add(resolve(root, pkg.main))
  } else {
    add(subpath)
    addDirectory(subpath)
  }
  return [...candidates]
}

const helpers = { resolveConfigExport, packageTsconfigCandidates, splitPackageSpecifier }
export type ConfigHelpers = typeof helpers
module.exports = helpers
