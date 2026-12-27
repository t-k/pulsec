import { resolve } from 'node:path'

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

function comparatorMatches(token: string, compilerVersion: number[]): boolean | undefined {
  const match = /^(<=|>=|[<>=~^])?([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:\.([x*0]|[1-9]\d*)(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)?)?$/i.exec(token)
  if (!match) return undefined
  const [, op, major, minor, patch] = match
  const parts = [major, minor, patch].map(Number)
  if (parts.some(part => part >= 2147483648)) return undefined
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
  const range = key.slice(6)
  if (/[^\t\x20-\x7e]/.test(range)) return undefined
  if (!range || !compilerVersion) return undefined
  let matched = false
  for (const alternative of range.split('||')) {
    const terms = alternative.trim().split(/[ \t]+/)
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

// A null branch stops traversal, including fallbacks in enclosing conditions.
function target(value: unknown, files: string[], conditions: Set<string>, capture?: string): boolean {
  if (value === null) return true
  if (typeof value === 'string') {
    const file = capture === undefined ? value : value.replaceAll('*', () => capture)
    // TS loadModuleFromFileNoImplicitExtensions only probes JSON for these suffixes.
    const candidate = file.replace(/(?:\.d\.ts|\.ts|\.js)$/, '.json')
    if (file.startsWith('./') && candidate.endsWith('.json') && safePath(candidate.slice(2))) files.push(candidate)
    return false
  }
  if (typeof value !== 'object') return false
  // TypeScript also enables types for config lookup. Manifest order determines priority.
  for (const [key, branch] of Object.entries(value)) {
    if (!Array.isArray(value) && !conditions.has(key)) continue
    if (target(branch, files, conditions, capture)) return true
  }
  return false
}

function matchExport(field: unknown, subpath: string, files: string[], conditions: Set<string>): boolean {
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    const map = field as Record<string, unknown>
    const keys = Object.keys(map)
    if (keys.some(key => key.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) return target(map[subpath], files, conditions)
      const patterns = keys.filter(key => key.startsWith('./') && key.includes('*'))
      patterns.sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
      for (const pattern of patterns) {
        const [prefix, suffix, extra] = pattern.split('*')
        if (extra !== undefined || subpath.length < pattern.length) continue
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          return target(map[pattern], files, conditions, subpath.slice(prefix.length, subpath.length - suffix.length))
        }
      }
      return false
    }
  }
  return subpath === '.' && target(field, files, conditions)
}

function configKey(subpath: string): string | null {
  if (subpath === '.') return '.'
  const path = subpath.replace(/^\.\//, '')
  return safePath(path) ? './' + path : null
}

function resolveConfigExport(exportsField: unknown, subpath = '.', retryJson = false, compilerVersion?: string): string[] {
  const key = configKey(subpath)
  const files: string[] = []
  const conditions = new Set(['require', 'types', 'node', 'default'])
  const version = compilerVersion && /^\d+\.\d+\.\d+$/.test(compilerVersion) ? compilerVersion.split('.').map(Number) : undefined
  if (!key || hasUnsupportedCondition(exportsField, conditions, version)) return files
  const blocked = matchExport(exportsField, key, files, conditions)
  if (retryJson && !blocked && !files.length && key !== '.' && !key.endsWith('.json')) {
    matchExport(exportsField, key + '.json', files, conditions)
  }
  return files
}

// Validate even inactive branches before trusting the candidate list for caching.
function hasUnsupportedCondition(value: unknown, conditions: Set<string>, version?: number[]): boolean {
  if (!value || typeof value !== 'object') return false
  for (const [key, branch] of Object.entries(value)) {
    const matches = matchesTypes(key, version)
    if (matches === undefined || hasUnsupportedCondition(branch, conditions, version)) return true
    if (matches) conditions.add(key)
  }
  return false
}

type Manifest = { exports?: unknown, tsconfig?: unknown, main?: unknown }

function packageTsconfigCandidates(root: string, pkg: Manifest, requested: string, compilerVersion?: string): string[] {
  const subpath = configKey(requested)
  if (!subpath || !pkg || typeof pkg !== 'object') return []
  if (pkg.exports != null) {
    // An unresolved extends makes ts7-native mark its cache probes incomplete.
    return resolveConfigExport(pkg.exports, subpath, true, compilerVersion).map(file => resolve(root, file))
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

export { resolveConfigExport, packageTsconfigCandidates, splitPackageSpecifier }
