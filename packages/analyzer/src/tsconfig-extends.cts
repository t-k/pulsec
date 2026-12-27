const { resolve } = require('node:path') as typeof import('node:path')

// Keep this pure resolver in sync with check, vite and analyzer via tsconfig-extends-parity.
function safePath(value: string): boolean {
  return !/[\\:\x00-\x1f\x7f]|%(?:2e|2f|5c)/i.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== 'node_modules')
}

function splitPackageSpecifier(spec: string): { name: string, subpath: string } | null {
  if (!safePath(spec)) return null
  const parts = spec.split('/')
  const count = spec.startsWith('@') ? 2 : 1
  if (parts.length < count || parts[0] === '@' || parts[count - 1].startsWith('.')) return null
  return { name: parts.slice(0, count).join('/'), subpath: parts.length === count ? '.' : './' + parts.slice(count).join('/') }
}

// Keep the compiler baseline independent of optional TypeScript installations.
const compilerVersion = [6, 0, 3]

function comparatorMatches(token: string): boolean | undefined {
  const match = /^(<=|>=|[<>=~^])?([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)?)?$/i.exec(token)
  if (!match) return undefined
  const [, op, major, minor, patch] = match
  const parts = [major, minor, patch].map(Number)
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
function matchesTypes(key: string): boolean | undefined {
  if (!key.startsWith('types@')) return false
  const alternatives = key.slice(6).trim().split('||').filter(Boolean)
  let matched = alternatives.length === 0
  for (const alternative of alternatives) {
    const terms = alternative.trim().split(/\s+/)
    const tokens = terms.length === 3 && terms[1] === '-'
      ? ['>=' + terms[0], '<=' + terms[2]] : terms
    let satisfied = true
    for (const token of tokens) {
      const result = comparatorMatches(token)
      if (result === undefined) return undefined
      if (!result) satisfied = false
    }
    if (satisfied) matched = true
  }
  return matched
}

// A null branch stops traversal, including fallbacks in enclosing conditions.
function target(value: unknown, files: string[], expand?: (value: string) => string): boolean {
  if (value === null) return true
  if (typeof value === 'string') {
    // TypeScript rejects literal dot segments but normalizes dots created by substitution.
    if (!value.startsWith('./') || value.slice(2).split('/').includes('.')) return false
    const expanded = expand ? expand(value) : value
    const file = expanded.replace(/\/+/g, '/').replace(/\/(?:\.\/)+/g, '/')
    // TS loadModuleFromFileNoImplicitExtensions only probes JSON for these suffixes.
    const candidate = file.replace(/(?:\.d\.ts|\.ts|\.js)$/, '.json')
    if (file.startsWith('./') && candidate.endsWith('.json') && safePath(candidate.slice(2))) files.push(candidate)
    return false
  }
  if (typeof value !== 'object') return false
  // TypeScript also enables types for config lookup. Manifest order determines priority.
  for (const [key, branch] of Object.entries(value)) {
    if (!Array.isArray(value) && !['require', 'types', 'node', 'default'].includes(key) && !matchesTypes(key)) continue
    if (target(branch, files, expand)) return true
  }
  return false
}

function matchExport(field: unknown, subpath: string, files: string[]): boolean {
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    const map = field as Record<string, unknown>
    const keys = Object.keys(map)
    if (keys.some(key => key.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) return target(map[subpath], files)
      const patterns = keys.filter(key => key.startsWith('./') &&
        (key.includes('*') || (key.endsWith('/') && subpath.startsWith(key))))
      const specificity = (key: string) => key.indexOf('*') + 1 || key.length
      patterns.sort((a, b) => specificity(b) - specificity(a) ||
        Number(b.includes('*')) - Number(a.includes('*')) || b.length - a.length)
      for (const pattern of patterns) {
        if (!pattern.includes('*')) {
          const rest = subpath.slice(pattern.length)
          target(map[pattern], files, value => value.endsWith('/') ? value + rest : '')
          return true // A directory match consumes the subpath without a .json retry.
        }
        const [prefix, suffix, extra] = pattern.split('*')
        if (extra !== undefined || subpath.length < pattern.length - 1) continue
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          const capture = subpath.slice(prefix.length, subpath.length - suffix.length)
          return target(map[pattern], files, value => value.replaceAll('*', () => capture))
        }
      }
      return false
    }
  }
  return subpath === '.' && target(field, files)
}

function configKey(subpath: string): string | null {
  if (subpath === '.') return '.'
  const path = subpath.replace(/^\.\//, '')
  return safePath(path) ? './' + path : null
}

function resolveConfigExport(exportsField: unknown, subpath = '.', retryJson = false): string[] {
  const key = configKey(subpath)
  const files: string[] = []
  if (!key) return files
  const blocked = matchExport(exportsField, key, files)
  if (retryJson && !blocked && !files.length && key !== '.' && !key.endsWith('.json')) {
    matchExport(exportsField, key + '.json', files)
  }
  return files
}

type Manifest = { exports?: unknown, tsconfig?: unknown, main?: unknown }

function packageTsconfigCandidates(root: string, pkg: Manifest, requested: string): string[] {
  const subpath = configKey(requested)
  if (!subpath || !pkg || typeof pkg !== 'object') return []
  if (pkg.exports != null) {
    return resolveConfigExport(pkg.exports, subpath, true).map(file => resolve(root, file))
  }
  const candidates = new Set<string>()
  function add(file: string) {
    if (!file.endsWith('.json')) candidates.add(resolve(root, file + '.json'))
    candidates.add(resolve(root, file))
  }
  if (subpath === '.') {
    if (typeof pkg.tsconfig === 'string' && safePath(pkg.tsconfig.replace(/^\.\//, ''))) add(pkg.tsconfig)
    add('tsconfig.json')
    if (typeof pkg.main === 'string' && pkg.main.endsWith('.json') && safePath(pkg.main.replace(/^\.\//, ''))) add(pkg.main)
  } else {
    add(subpath)
    add(subpath + '/tsconfig.json')
  }
  return [...candidates]
}

const helpers = { resolveConfigExport, packageTsconfigCandidates, splitPackageSpecifier }
export type ConfigHelpers = typeof helpers
module.exports = helpers
