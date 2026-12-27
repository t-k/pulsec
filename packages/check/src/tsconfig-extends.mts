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

// These lower bounds hold for both supported compiler generations (6 and 7).
function matchesTypes(key: string): boolean {
  return /^types@>=\s*(?:[0-5](?:\.\d+){0,2}|6(?:\.0){0,2})$/.test(key)
}

// A null branch stops traversal, including fallbacks in enclosing conditions.
function target(value: unknown, files: string[], capture?: string): boolean {
  if (value === null) return true
  if (typeof value === 'string') {
    const file = capture === undefined ? value : value.replaceAll('*', () => capture)
    if (file.startsWith('./') && safePath(file.slice(2)) &&
        (file.endsWith('.json') || !file.slice(file.lastIndexOf('/') + 1).includes('.'))) files.push(file)
    return false
  }
  if (typeof value !== 'object') return false
  // TypeScript also enables types for config lookup. Manifest order determines priority.
  for (const [key, branch] of Object.entries(value)) {
    if (!Array.isArray(value) && !['require', 'types', 'node', 'default'].includes(key) && !matchesTypes(key)) continue
    if (target(branch, files, capture)) return true
  }
  return false
}

function matchExport(field: unknown, subpath: string, files: string[]): boolean {
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    const map = field as Record<string, unknown>
    const keys = Object.keys(map)
    if (keys.some(key => key.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) return target(map[subpath], files)
      const patterns = keys.filter(key => key.startsWith('./') && key.includes('*'))
      patterns.sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
      for (const pattern of patterns) {
        const [prefix, suffix, extra] = pattern.split('*')
        if (extra !== undefined || subpath.length < pattern.length) continue
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          return target(map[pattern], files, subpath.slice(prefix.length, subpath.length - suffix.length))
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

function hasUnsupportedCondition(value: unknown): boolean {
  return !!value && typeof value === 'object' && Object.entries(value).some(([key, branch]) =>
    (key.startsWith('types@') && !matchesTypes(key)) || hasUnsupportedCondition(branch))
}

type Manifest = { exports?: unknown, tsconfig?: unknown, main?: unknown }

function packageTsconfigCandidates(root: string, pkg: Manifest, requested: string): string[] {
  const subpath = configKey(requested)
  if (!subpath || !pkg || typeof pkg !== 'object') return []
  if (pkg.exports != null) {
    // An unresolved extends makes ts7-native mark its cache probes incomplete.
    if (hasUnsupportedCondition(pkg.exports)) return []
    return resolveConfigExport(pkg.exports, subpath, true).map(file => resolve(root, file.endsWith('.json') ? file : file + '.json'))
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
