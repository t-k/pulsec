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

// Undefined permits another branch. An explicit null blocks all fallbacks.
type Target = string | null | undefined
function target(value: unknown, capture?: string): Target {
  if (value === null) return null
  if (typeof value === 'string') {
    const file = capture === undefined ? value : value.replaceAll('*', () => capture)
    return file.startsWith('./') && safePath(file.slice(2)) ? file : undefined
  }
  if (typeof value !== 'object') return undefined
  // TypeScript also enables types for config lookup. Manifest order determines priority.
  for (const [key, branch] of Object.entries(value)) {
    if (!Array.isArray(value) && !['require', 'types', 'node', 'default'].includes(key)) continue
    const result = target(branch, capture)
    if (result !== undefined) return result
  }
  return undefined
}

function matchExport(field: unknown, subpath: string): Target {
  if (field && typeof field === 'object' && !Array.isArray(field)) {
    const map = field as Record<string, unknown>
    const keys = Object.keys(map)
    if (keys.some(key => key.startsWith('.'))) {
      if (Object.hasOwn(map, subpath)) return target(map[subpath])
      const patterns = keys.filter(key => key.startsWith('./') && key.includes('*'))
      patterns.sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
      for (const pattern of patterns) {
        const [prefix, suffix, extra] = pattern.split('*')
        if (extra !== undefined || subpath.length < pattern.length) continue
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
          return target(map[pattern], subpath.slice(prefix.length, subpath.length - suffix.length))
        }
      }
      return undefined
    }
  }
  return subpath === '.' ? target(field) : undefined
}

function configKey(subpath: string): string | null {
  if (subpath === '.') return '.'
  const path = subpath.replace(/^\.\//, '')
  return safePath(path) ? './' + path : null
}

function resolveConfigExport(exportsField: unknown, subpath = '.'): string | null {
  const key = configKey(subpath)
  return key ? matchExport(exportsField, key) ?? null : null
}

type Manifest = { exports?: unknown, tsconfig?: unknown, main?: unknown }

function packageTsconfigCandidates(root: string, pkg: Manifest, requested: string): string[] {
  const subpath = configKey(requested)
  if (!subpath || !pkg || typeof pkg !== 'object') return []
  if (pkg.exports != null) {
    let file = matchExport(pkg.exports, subpath)
    if (file === undefined && subpath !== '.' && !subpath.endsWith('.json')) {
      file = resolveConfigExport(pkg.exports, subpath + '.json')
    }
    return file ? [resolve(root, file)] : []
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
