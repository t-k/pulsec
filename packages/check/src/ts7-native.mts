import { packageTsconfigCandidates, splitPackageSpecifier } from './tsconfig-extends.mjs'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const digest = (data: string | Uint8Array): string => hash('sha256', data, 'hex')
const keyOf = (value: unknown): string => digest(JSON.stringify(value))
export const PREBUILT_RELEASE_VERSION = '0.13.11'

const SNAPSHOT_FILE_RE = /^\.pulsec-[0-9a-f]{64}\.snapshot(?:\.[0-9a-f-]+)?$/
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|json)$/i
const IGNORED_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.worktree', '.claude'])
function matchesIgnoredDir(part: string): boolean {
  if (part === '**' || part === '*') return false
  if (!/[*?]/.test(part)) return IGNORED_DIRS.has(part.toLowerCase())
  const pattern = part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')
  const re = new RegExp('^' + pattern + '$', 'i')
  return [...IGNORED_DIRS].some(name => (!name.startsWith('.') || part.startsWith('.')) && re.test(name))
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const CMD_OR_BAT_RE = /\.(?:cmd|bat)$/i
const JS_EXT_RE = /\.[cm]?js$/i

export type DiagnosticCategory = 'error' | 'warning' | 'suggestion' | 'message'

export interface Diagnostic {
  code: number
  category: DiagnosticCategory
  message: string
  fileName?: string
  line?: number
  column?: number
  start?: number
  length?: number
  related?: Diagnostic[]
}

export interface Ts7Options {
  tsconfig?: string
  cacheDir?: string
}

export interface Ts7Info {
  version: string
  tscPath: string
  packageDir: string
  packageJsonPath: string
}

export type ProbeEntry = [kind: string, target: string, value: string | boolean]

export interface CollectProbesResult {
  probes: ProbeEntry[]
  complete: boolean
}

export interface RunTs7Result {
  diagnostics: Diagnostic[]
  listedFiles: string[]
  listFailed: boolean
}

export interface ResolveNativeCheckCBinOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  localBinPath?: string | null
  platform?: NodeJS.Platform | string
  arch?: string
  isMusl?: boolean | null
  resolvePackageJson?: ((specifier: string) => string | null | undefined) | null
}

interface DirEntries {
  files: string[]
  directories: string[]
  symlinks?: string[]
}

interface ExcludeMatcher {
  matchDir(absPath: string): boolean
  matchFile(absPath: string): boolean
}

interface EffectiveTsconfig {
  rootDirs?: unknown[]
  paths?: { value: unknown; baseDir: string }
  baseUrl?: { value: string; baseDir: string }
  files?: { value: unknown[]; baseDir: string }
  include?: { value: unknown[]; baseDir: string }
  exclude?: { value: unknown[]; baseDir: string }
  outDir?: { value: string; baseDir: string }
}

interface CmdCandidate {
  path: string
  realBases: string[]
}

interface PackageJsonShape {
  version?: unknown
  bin?: unknown
  optionalDependencies?: Record<string, string>
}

interface TsconfigJsonShape {
  references?: unknown
  extends?: unknown
  files?: unknown
  include?: unknown
  exclude?: unknown
  compilerOptions?: {
    rootDirs?: unknown
    moduleSuffixes?: unknown
    typeRoots?: unknown
    types?: unknown
    paths?: unknown
    baseUrl?: unknown
    outDir?: unknown
  }
}

let cachedExpectedPrebuiltVersions: Record<string, string> | undefined
function getExpectedPrebuiltVersions(): Record<string, string> {
  if (cachedExpectedPrebuiltVersions !== undefined) return cachedExpectedPrebuiltVersions
  try {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
    ) as PackageJsonShape
    cachedExpectedPrebuiltVersions =
      pkg && typeof pkg.optionalDependencies === 'object' && pkg.optionalDependencies
        ? pkg.optionalDependencies
        : {}
  } catch {
    cachedExpectedPrebuiltVersions = {}
  }
  return cachedExpectedPrebuiltVersions
}

const FILE_DIAG_RE =
  /^(.+?)\((\d+),(\d+)\):\s+(error|warning|suggestion|message)\s+TS(\d+):\s*(.*)$/
const GLOBAL_DIAG_RE = /^(error|warning|suggestion|message)\s+TS(\d+):\s*(.*)$/

function parseMajorVersion(version: unknown): number | null {
  if (typeof version !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return m ? Number(m[1]) : null
}

function isFile(p: string, onError?: () => void): boolean {
  try {
    return !!statSync(p, { throwIfNoEntry: false })?.isFile()
  } catch {
    onError?.()
    return false
  }
}

function isDirectory(p: string, onError?: () => void): boolean {
  try {
    return !!statSync(p, { throwIfNoEntry: false })?.isDirectory()
  } catch {
    onError?.()
    return false
  }
}

export function resolveTsconfigPath(tsconfig?: string, cwd = process.cwd()): string | null {
  if (!tsconfig) return null
  let full = resolve(cwd, tsconfig)
  if (isDirectory(full)) full = join(full, 'tsconfig.json')
  return full
}

const TS7_ALIAS_PACKAGES = ['typescript-native', 'typescript-7']

function isWithinDir(target: string, baseDir: string): boolean {
  const relTarget = resolve(target)
  const relBase = resolve(baseDir)
  if (relTarget === relBase) return true
  const prefix = relBase.endsWith(sep) ? relBase : relBase + sep
  return relTarget.startsWith(prefix)
}

function isRealpathWithinAny(target: string, baseDirs: readonly (string | null | undefined)[]): boolean {
  try {
    const realTarget = realpathSync(target)
    for (const base of baseDirs) {
      if (!base) continue
      try {
        if (isWithinDir(realTarget, realpathSync(base))) return true
      } catch {}
    }
  } catch {}
  return false
}

function isSafeBarePackageSpecifier(spec: string): boolean {
  if (typeof spec !== 'string' || !spec || CONTROL_CHAR_RE.test(spec)) return false
  if (spec.includes('\\') || spec.startsWith('/')) return false
  const parts = spec.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return false
  return true
}

function resolveCmdShimTarget(cmdPath: string, allowedBaseDirs: string[] | null = null): string | null {
  let text = ''
  try {
    const st = statSync(cmdPath, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size > 64 * 1024) return null
    text = readFileSync(cmdPath, 'utf8')
  } catch {
    return null
  }
  const cmdDir = dirname(cmdPath)
  const bases =
    Array.isArray(allowedBaseDirs) && allowedBaseDirs.length > 0
      ? allowedBaseDirs
      : [cmdDir, resolve(cmdDir, '..')]
  const re = /"%(?:~dp0|dp0%)[\\/]([^"\r\n]+)"/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const relRaw = m[1]
    if (!relRaw || CONTROL_CHAR_RE.test(relRaw)) continue
    const target = resolve(cmdDir, relRaw.replace(/\\/g, '/'))
    if (CMD_OR_BAT_RE.test(target)) continue
    if (!isFile(target)) continue
    if (!isRealpathWithinAny(target, bases)) continue
    if (JS_EXT_RE.test(target) || isNodeScript(target) || /\.exe$/i.test(target)) {
      return target
    }
  }
  return null
}

function inspectTs7PackageDir(
  tsDir: string,
  { nmDir = null, isPrimaryTypescript = false }: { nmDir?: string | null; isPrimaryTypescript?: boolean } = {},
): Ts7Info | null {
  const pkgPath = join(tsDir, 'package.json')
  if (!isFile(pkgPath)) return null
  let pkg: PackageJsonShape | null = null
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJsonShape
  } catch {
    return null
  }
  const version = typeof pkg?.version === 'string' ? pkg.version : ''
  const major = parseMajorVersion(version)
  if (major === null || major < 7) return null

  const directJsCandidates: string[] = []
  const directNativeCandidates: string[] = []
  const cmdCandidates: CmdCandidate[] = []

  function pushCandidate(candidate: string, lexicalBase: string, realBases: string[]): void {
    if (!isWithinDir(candidate, lexicalBase)) return
    if (!isFile(candidate)) return
    if (!isRealpathWithinAny(candidate, realBases)) return
    if (CMD_OR_BAT_RE.test(candidate)) {
      cmdCandidates.push({ path: candidate, realBases })
    } else if (JS_EXT_RE.test(candidate) || isNodeScript(candidate)) {
      directJsCandidates.push(candidate)
    } else {
      directNativeCandidates.push(candidate)
    }
  }

  const rawBin =
    typeof pkg.bin === 'string'
      ? pkg.bin
      : pkg.bin && typeof pkg.bin === 'object' && 'tsc' in pkg.bin && typeof pkg.bin.tsc === 'string'
        ? pkg.bin.tsc
        : ''
  if (rawBin && !CONTROL_CHAR_RE.test(rawBin) && !isAbsolute(rawBin)) {
    pushCandidate(resolve(tsDir, rawBin), tsDir, [tsDir])
  }

  if (process.platform === 'win32') {
    pushCandidate(join(tsDir, 'bin', 'tsc.exe'), tsDir, [tsDir])
  }
  pushCandidate(join(tsDir, 'bin', 'tsc.js'), tsDir, [tsDir])
  pushCandidate(join(tsDir, 'bin', 'tsc'), tsDir, [tsDir])
  if (process.platform === 'win32') {
    pushCandidate(join(tsDir, 'bin', 'tsc.cmd'), tsDir, [tsDir])
  }

  if (isPrimaryTypescript && nmDir) {
    if (process.platform === 'win32') {
      pushCandidate(join(nmDir, '.bin', 'tsc.exe'), nmDir, [tsDir, nmDir])
    }
    pushCandidate(join(nmDir, '.bin', 'tsc'), nmDir, [tsDir, nmDir])
    if (process.platform === 'win32') {
      pushCandidate(join(nmDir, '.bin', 'tsc.cmd'), nmDir, [tsDir, nmDir])
    }
  }

  const direct = directJsCandidates[0] || directNativeCandidates[0]
  if (direct) {
    return {
      version,
      tscPath: direct,
      packageDir: tsDir,
      packageJsonPath: pkgPath,
    }
  }

  for (const { path: cmdPath, realBases } of cmdCandidates) {
    const resolvedTarget = resolveCmdShimTarget(cmdPath, realBases)
    if (resolvedTarget) {
      return {
        version,
        tscPath: resolvedTarget,
        packageDir: tsDir,
        packageJsonPath: pkgPath,
      }
    }
  }

  return null
}

function findPackageDirUp(startDir: string, maxLevels = 4): string | null {
  let dir = resolve(startDir)
  for (let i = 0; i <= maxLevels; i++) {
    if (isFile(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function resolveExplicitTs7Path(envPath: string, searchRoots: string[], cwd: string): Ts7Info | null {
  if (!envPath || CONTROL_CHAR_RE.test(envPath)) return null
  const absCandidate = resolve(cwd, envPath)
  const isExplicitPath =
    isAbsolute(envPath) || envPath.startsWith('.') || isFile(absCandidate) || isDirectory(absCandidate)

  if (isExplicitPath) {
    let pkgDir: string | null = null
    if (isDirectory(absCandidate)) {
      pkgDir = findPackageDirUp(absCandidate, 3)
    } else if (isFile(absCandidate)) {
      pkgDir = findPackageDirUp(dirname(absCandidate), 4)
    } else {
      try {
        const req = createRequire(import.meta.url)
        const resolved = req.resolve(absCandidate)
        pkgDir = findPackageDirUp(dirname(resolved), 4)
      } catch {
        return null
      }
    }
    if (!pkgDir) return null
    const parentDir = dirname(pkgDir)
    const isPrimary = pkgDir === join(parentDir, 'typescript') && parentDir.endsWith(`${sep}node_modules`)
    return inspectTs7PackageDir(pkgDir, {
      nmDir: isPrimary ? parentDir : null,
      isPrimaryTypescript: isPrimary,
    })
  }

  if (!isSafeBarePackageSpecifier(envPath)) return null

  for (const root of searchRoots) {
    let dir = resolve(root)
    for (;;) {
      const nmDir = join(dir, 'node_modules')
      const tsDir = resolve(nmDir, envPath)
      if (!isWithinDir(tsDir, nmDir) || tsDir === resolve(nmDir)) return null
      const pkgPath = join(tsDir, 'package.json')
      if (isFile(pkgPath)) {
        return inspectTs7PackageDir(tsDir, {
          nmDir,
          isPrimaryTypescript: envPath === 'typescript',
        })
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  const req = createRequire(import.meta.url)
  try {
    const pkgPath = req.resolve(`${envPath}/package.json`, { paths: searchRoots })
    const tsDir = dirname(pkgPath)
    return inspectTs7PackageDir(tsDir, {
      nmDir: dirname(tsDir),
      isPrimaryTypescript: envPath === 'typescript',
    })
  } catch {}
  try {
    const entryPath = req.resolve(envPath, { paths: searchRoots })
    const pkgDir = findPackageDirUp(dirname(entryPath), 4)
    if (!pkgDir) return null
    return inspectTs7PackageDir(pkgDir, {
      nmDir: dirname(pkgDir),
      isPrimaryTypescript: envPath === 'typescript',
    })
  } catch {}

  return null
}

function findTs7PackageInRoot(startDir: string, pkgName: string): Ts7Info | null {
  let dir = resolve(startDir)
  for (;;) {
    const nmDir = join(dir, 'node_modules')
    const tsDir = join(nmDir, pkgName)
    const pkgPath = join(tsDir, 'package.json')
    if (isFile(pkgPath)) {
      // If the nearest installed package for this name is < 7 or lacks a tsc binary,
      // do not skip past it to an ancestor installation of the same package name.
      return inspectTs7PackageDir(tsDir, {
        nmDir,
        isPrimaryTypescript: pkgName === 'typescript',
      })
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export function detectTs7Native(
  options: Ts7Options = {},
  files: readonly string[] = [],
  cwd = process.cwd(),
): Ts7Info | null {
  const resolvedCwd = resolve(cwd)
  const untrustedCwd = process.env.PULSEC_TS_UNTRUSTED_CWD === '1'
  const trustExternal = !untrustedCwd && process.env.PULSEC_CHECK_TRUST_PROJECT_TSC === '1'
  const envPath = process.env.PULSEC_TS_PATH || ''
  if (envPath) {
    if (CONTROL_CHAR_RE.test(envPath)) return null
    const searchRoots: string[] = []
    if (!untrustedCwd) {
      if (options.tsconfig) {
        const cfgPath = resolveTsconfigPath(options.tsconfig, cwd)!
        const cfgDir = isDirectory(resolve(cwd, options.tsconfig))
          ? resolve(cwd, options.tsconfig)
          : dirname(cfgPath)
        if (trustExternal || isWithinDir(cfgDir, resolvedCwd)) searchRoots.push(cfgDir)
      }
      if (Array.isArray(files) && files.length > 0) {
        const fileDir = dirname(resolve(cwd, files[0]))
        if ((trustExternal || isWithinDir(fileDir, resolvedCwd)) && !searchRoots.includes(fileDir)) {
          searchRoots.push(fileDir)
        }
      }
      if (!searchRoots.includes(resolvedCwd)) searchRoots.push(resolvedCwd)
    }
    if (!searchRoots.includes(import.meta.dirname)) searchRoots.push(import.meta.dirname)
    const explicitBase = untrustedCwd && !envPath.startsWith('.') ? import.meta.dirname : resolvedCwd
    return resolveExplicitTs7Path(envPath, searchRoots, explicitBase)
  }

  const roots: string[] = []
  if (!untrustedCwd) {
    if (options.tsconfig) {
      const cfgPath = resolveTsconfigPath(options.tsconfig, cwd)!
      const cfgDir = isDirectory(resolve(cwd, options.tsconfig))
        ? resolve(cwd, options.tsconfig)
        : dirname(cfgPath)
      if (trustExternal || isWithinDir(cfgDir, resolvedCwd)) roots.push(cfgDir)
    }
    if (Array.isArray(files) && files.length > 0) {
      const fileDir = dirname(resolve(cwd, files[0]))
      if ((trustExternal || isWithinDir(fileDir, resolvedCwd)) && !roots.includes(fileDir)) {
        roots.push(fileDir)
      }
    }
    if (!roots.includes(resolvedCwd)) roots.push(resolvedCwd)
  } else {
    roots.push(import.meta.dirname)
  }

  for (const root of roots) {
    const found = findTs7PackageInRoot(root, 'typescript')
    if (found) return found
  }
  for (const alias of TS7_ALIAS_PACKAGES) {
    for (const root of roots) {
      const found = findTs7PackageInRoot(root, alias)
      if (found) return found
    }
  }
  return null
}

function stripJsonc(text: string): string {
  let out = ''
  let comma = -1
  let inString = false
  let escaped = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      comma = -1
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (!/\s/.test(ch)) {
      if (comma >= 0 && (ch === ']' || ch === '}')) out = out.slice(0, comma)
      comma = ch === ',' ? out.length : -1
    }
    out += ch
    i++
  }
  return out
}

function parseJsoncFile(filePath: string): TsconfigJsonShape | null {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(stripJsonc(raw)) as TsconfigJsonShape
  } catch {
    return null
  }
}

function resolveExtendsPath(fromFile: string, spec: unknown, probes: ProbeEntry[], seen: Set<string>, version: string | undefined, onUnsupported: () => void): string | null {
  if (typeof spec !== 'string' || !spec) return null
  const baseDir = dirname(fromFile)
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || isAbsolute(spec)) {
    const cand = resolve(baseDir, spec)
    const candidates = [cand]
    if (!cand.endsWith('.json')) candidates.push(cand + '.json')
    candidates.push(join(cand, 'tsconfig.json'))
    for (const file of candidates) {
      if (probeReadFile(probes, seen, file)) return file
    }
    return cand
  }
  const parsed = splitPackageSpecifier(spec)
  // Dotted package roots can resolve through extension substitution before JSON fallback.
  if (!parsed || (parsed.subpath === '.' && parsed.name.includes('.'))) {
    onUnsupported()
    return null
  }
  try {
    for (let ancestor = baseDir; !ancestor.endsWith(sep + 'node_modules'); ancestor = dirname(ancestor)) {
      const ancestorPkg = join(ancestor, 'package.json')
      probeReadFile(probes, seen, ancestorPkg)
      if (isFile(ancestorPkg) && JSON.parse(readFileSync(ancestorPkg, 'utf8')).name === parsed.name) {
        onUnsupported()
        return null
      }
      if (ancestor === dirname(ancestor)) break
    }
    for (const dir of createRequire(fromFile).resolve.paths(spec) ?? []) {
      const root = join(dir, parsed.name)
      const manifest = join(root, 'package.json')
      probeReadFile(probes, seen, manifest)
      const present = isFile(manifest)
      const pkg = present ? JSON.parse(readFileSync(manifest, 'utf8')) : {}
      if (parsed.subpath === '.' && pkg.exports == null) {
        const directJson = join(dir, parsed.name + '.json')
        probeReadFile(probes, seen, directJson)
        if (isFile(directJson)) return directJson
      }
      const candidates = packageTsconfigCandidates(root, pkg, parsed.subpath, version, onUnsupported, nested => {
        probeReadFile(probes, seen, nested)
        if (isFile(nested)) onUnsupported()
      })
      for (const file of candidates) {
        probeReadFile(probes, seen, file)
        if (isFile(file)) {
          if (!file.endsWith('.json')) onUnsupported()
          return file
        }
        // Discovery also considers main after the default, but TS7 ignores it.
        if (pkg.exports == null && parsed.subpath === '.' && file === join(root, 'tsconfig.json') &&
          typeof pkg.main === 'string' && pkg.main.trim() !== '') {
          onUnsupported()
          return null
        }
      }
      if (present) break
    }
  } catch {
    onUnsupported()
  }
  return null
}

function listEntries(dirPath: string): DirEntries {
  const files: string[] = []
  const directories: string[] = []
  const symlinks: string[] = []
  for (const entry of readdirSync(dirPath || '.', { withFileTypes: true })) {
    const full = join(dirPath, entry.name)
    const linked = entry.isSymbolicLink()
    if (linked) symlinks.push(entry.name)
    const info = linked ? statSync(full, { throwIfNoEntry: false }) : entry
    if (info?.isFile() && !SNAPSHOT_FILE_RE.test(entry.name)) files.push(entry.name)
    if (info?.isDirectory()) directories.push(entry.name)
  }
  return { files: files.sort(), directories: directories.sort(), symlinks: symlinks.length ? symlinks.sort() : undefined }
}

function probeReadFile(probes: ProbeEntry[], seen: Set<string>, filePath: string): boolean {
  const key = 'readFile\0' + filePath
  const present = isFile(filePath)
  if (seen.has(key)) return present
  seen.add(key)
  probes.push(['fileExists', filePath, present])
  if (!present) return false
  try {
    probes.push(['readFile', filePath, digest(readFileSync(filePath))])
  } catch {
    probes.push(['readFile', filePath, false])
  }
  // A byte-identical symlink replacement can change relative config resolution.
  try {
    probes.push(['realpath', filePath, keyOf([realpathSync.native(filePath)])])
  } catch {
    // An unresolved path must never match a replayed realpath fingerprint.
    probes.push(['realpath', filePath, false])
  }
  return true
}

function probeEntries(probes: ProbeEntry[], entries: Map<string, DirEntries>, dirPath: string): DirEntries {
  const cached = entries.get(dirPath)
  if (cached) return cached
  let listing: DirEntries | null | false
  try {
    listing = listEntries(dirPath)
  } catch (error) {
    listing = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : false
  }
  const data = listing || { files: [], directories: [] }
  entries.set(dirPath, data)
  probes.push(['entries', dirPath, listing === false ? false : keyOf([listing])])
  return data
}

function normalizePosixRel(rel: string): string {
  let out = rel.replace(/\\/g, '/')
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/') && out.length > 1) out = out.slice(0, -1)
  return out
}

function compileExcludePattern(pattern: unknown, baseDir: string): ExcludeMatcher | null {
  if (typeof pattern !== 'string') return null
  const norm = normalizePosixRel(pattern.trim())
  if (!norm) return null
  const hasGlob = /[*?]/.test(norm)
  if (!hasGlob) {
    const abs = resolve(baseDir, norm)
    return {
      matchDir: (absPath) => isWithinDir(absPath, abs),
      matchFile: (absPath) => isWithinDir(absPath, abs),
    }
  }
  const escaped = norm.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (tok) => {
    if (tok === '**/') return '(?:.*/)?'
    if (tok === '**') return '.*'
    if (tok === '*') return '[^/]*'
    if (tok === '?') return '[^/]'
    return '\\' + tok
  })
  const exactRe = new RegExp(`^${escaped}$`)
  const prefixRe = new RegExp(`^${escaped}/`)
  return {
    matchDir: (absPath) => {
      if (!isWithinDir(absPath, baseDir)) return false
      const rel = normalizePosixRel(relative(baseDir, absPath))
      return exactRe.test(rel) || prefixRe.test(rel)
    },
    matchFile: (absPath) => {
      if (!isWithinDir(absPath, baseDir)) return false
      const rel = normalizePosixRel(relative(baseDir, absPath))
      return exactRe.test(rel) || prefixRe.test(rel)
    },
  }
}

function extractIncludeRoot(pattern: unknown, baseDir: string): { kind: 'dir' | 'path'; path: string } | null {
  if (typeof pattern !== 'string') return null
  const norm = normalizePosixRel(pattern.trim())
  if (!norm) return { kind: 'dir', path: baseDir }
  const parts = norm.split('/')
  const prefix: string[] = []
  let hasGlob = false
  for (const part of parts) {
    if (/[*?]/.test(part)) {
      hasGlob = true
      break
    }
    prefix.push(part)
  }
  if (prefix.length === 0) return { kind: 'dir', path: baseDir }
  const target = resolve(baseDir, prefix.join('/'))
  return { kind: hasGlob ? 'dir' : 'path', path: target }
}

// Keep the previous significant tokens across comments and whitespace.
function* moduleSpecifiers(source: string): Generator<string> {
  const relativeLiteral = /["'`](?:\.|\\)/
  const referenceDependency = /<reference\b[^>\r\n]*\b(?:path|types)\s*=/i
  const moduleStart = /\b(?:import|from|require)\b\s*(?:\(|["'`]|\/[/*])/
  const commentDirective = /@(?:ts-expect-error|ts-ignore|import\b)/
  if (!commentDirective.test(source) && !relativeLiteral.test(source) && !referenceDependency.test(source) && !moduleStart.test(source)) return
  function hasCommentDependency(comment: string): boolean {
    // A closing Markdown backtick followed by punctuation (e.g. `import.meta`.) is not a path.
    const commentLiteral = /["'](?:\.|\\)|`(?:\\|\.{1,2}[\/`\\])/
    // lib.dom.d.ts also mentions the CSS @import rule in prose.
    if (/@ts-(?:expect-error|ignore)/.test(comment)) return true
    if (/@import\b/.test(comment) && (/\bfrom\b/.test(comment) || /(^|\n|\/)\s*\**\s*@import\b/.test(comment))) return true
    return referenceDependency.test(comment) || /\bimport[\s*]*\([\s*]*["'`]/.test(comment) ||
      (commentLiteral.test(comment) && (/\bimport\b/.test(comment) || /<reference\b/i.test(comment)))
  }
  const word = /[\w$]+/y
  let previous = ''
  let current = ''
  for (let i = 0; i < source.length;) {
    const ch = source[i]
    if (/[\s\u0085\u200b]/.test(ch)) {
      i++
      continue
    }
    if (source.startsWith('//', i)) {
      const start = i
      while (i < source.length && !/[\r\n\u2028\u2029]/.test(source[i])) i++
      // JSX text such as https:// can hide code later on the same line.
      const line = source.slice(start, i)
      if (hasCommentDependency(line) || /\b(?:import|from|require)\b/.test(line)) throw new Error('Comment dependency')
      continue
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2)
      if (end < 0) throw new Error('Unterminated comment')
      if (hasCommentDependency(source.slice(i, end))) throw new Error('Comment dependency')
      i = end + 2
      continue
    }
    // Distinguishing division from a regex requires parser context. A regex
    // character class may otherwise turn the rest of a line into a comment.
    if (ch === '/') throw new Error('Ambiguous slash')
    let token = ch
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = ++i
      while (i < source.length && source[i] !== ch) {
        if (ch === '`' && source.startsWith('${', i)) {
          const end = source.indexOf('}', i + 2)
          if (end < 0 || !/^[\w$., <>]+$/.test(source.slice(i + 2, end))) throw new Error('Complex template')
          i = end + 1
          continue
        }
        if (source[i] === '\\') i++
        i++
      }
      if (i >= source.length) throw new Error('Unterminated literal')
      const value = source.slice(start, i++)
      if (current === 'from' || current === 'import' ||
          (current === '(' && (previous === 'require' || previous === 'import'))) {
        if (value.includes('\\')) throw new Error('Escaped module specifier')
        yield value
      }
    } else {
      word.lastIndex = i
      token = word.exec(source)?.[0] ?? ch
      i += token.length
    }
    previous = current
    current = token
  }
}

function loadEffectiveTsconfig(
  tsconfigPath: string,
  probes: ProbeEntry[],
  seen: Set<string>,
  version?: string,
): { effective: EffectiveTsconfig; complete: boolean } {
  const visiting = new Set<string>()
  const memo = new Map<string, EffectiveTsconfig>()
  let complete = true

  function visit(cfg: string): EffectiveTsconfig {
    const cached = memo.get(cfg)
    if (cached) return cached
    if (visiting.has(cfg)) {
      complete = false
      return {}
    }
    const parsed = probeReadFile(probes, seen, cfg) ? parseJsoncFile(cfg) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      complete = false
      return {}
    }

    visiting.add(cfg)
    const merged: EffectiveTsconfig = {}
    if (parsed.extends !== undefined) {
      const list = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends]
      for (const ext of list) {
        const onUnsupported = () => { complete = false }
        const target = resolveExtendsPath(cfg, ext, probes, seen, version, onUnsupported)
        if (target) {
          try {
            if (realpathSync(target) !== target) onUnsupported()
          } catch {
            onUnsupported()
          }
          Object.assign(merged, visit(target))
        } else {
          complete = false
        }
      }
    }

    const cfgDir = dirname(cfg)
    // References contribute dependencies, never inherited root file patterns.
    if (Array.isArray(parsed.references)) {
      for (const ref of parsed.references) {
        if (typeof ref?.path !== 'string' || !ref.path) {
          complete = false
          continue
        }
        const target = resolve(cfgDir, ref.path)
        const referenced = visit(target.endsWith('.json') ? target : join(target, 'tsconfig.json'))
        if (referenced.paths || referenced.rootDirs?.length) complete = false
      }
    } else if (parsed.references !== undefined) {
      complete = false
    }
    const types = parsed.compilerOptions?.types
    if (types !== undefined && (!Array.isArray(types) || types.length > 0)) complete = false
    if (parsed.compilerOptions?.moduleSuffixes !== undefined || parsed.compilerOptions?.typeRoots !== undefined) complete = false
    if (Array.isArray(parsed.compilerOptions?.rootDirs)) merged.rootDirs = parsed.compilerOptions.rootDirs
    else if (parsed.compilerOptions?.rootDirs !== undefined) complete = false
    if (parsed.compilerOptions?.paths !== undefined) {
      merged.paths = { value: parsed.compilerOptions.paths, baseDir: cfgDir }
    }
    if (typeof parsed.compilerOptions?.baseUrl === 'string') {
      merged.baseUrl = { value: parsed.compilerOptions.baseUrl, baseDir: cfgDir }
    }
    if (Array.isArray(parsed.files)) {
      merged.files = { value: parsed.files, baseDir: cfgDir }
    }
    if (Array.isArray(parsed.include)) {
      merged.include = { value: parsed.include, baseDir: cfgDir }
    }
    if (Array.isArray(parsed.exclude)) {
      merged.exclude = { value: parsed.exclude, baseDir: cfgDir }
    }
    if (typeof parsed.compilerOptions?.outDir === 'string' && parsed.compilerOptions.outDir.trim()) {
      merged.outDir = { value: parsed.compilerOptions.outDir.trim(), baseDir: cfgDir }
    }
    visiting.delete(cfg)
    memo.set(cfg, merged)
    return merged
  }

  const effective = visit(tsconfigPath)
  return { effective, complete }
}

export function collectTs7Probes(
  files: readonly string[],
  options: Ts7Options = {},
  ts7: Ts7Info | null,
  extraFiles: readonly (string | undefined)[] = [],
  cwd = process.cwd(),
  listedFiles: readonly string[] | null = null,
): CollectProbesResult {
  const probes: ProbeEntry[] = []
  const seen = new Set<string>()
  const entries = new Map<string, DirEntries>()
  let complete = true

  if (ts7?.packageJsonPath) {
    probeReadFile(probes, seen, ts7.packageJsonPath)
  }
  if (ts7?.tscPath) {
    probeReadFile(probes, seen, ts7.tscPath)
    try {
      const realTsc = realpathSync.native(ts7.tscPath)
      if (realTsc !== ts7.tscPath) probeReadFile(probes, seen, realTsc)
    } catch {}
  }

  const tsconfigPath = resolveTsconfigPath(options.tsconfig, cwd)
  const trackedDirs = new Set<string>()
  const projectDir = tsconfigPath ? dirname(tsconfigPath) : resolve(cwd)
  const scanned = new Set<string>()
  const pathAliases = new Map<string, string[]>()
  const packageLookups = new Map<string, { specifier: string, pkg: string, subpath: string, roots: Set<string> }>()
  function probeSource(file: string) {
    try {
      if (!probeReadFile(probes, seen, file)) {
        complete = false
        return
      }
    } catch {
      // statSync can reject invalid paths before the compiler reports them.
      complete = false
      return
    }
    if (scanned.has(file) || !SOURCE_FILE_RE.test(file) || file.endsWith('.json')) return
    scanned.add(file)
    try {
      const source = readFileSync(file, 'utf8')
      // JSX text can start a string or comment in the scanner and hide later imports.
      if ((JS_EXT_RE.test(file) || /\.[jt]sx$/i.test(file)) && source.includes('<')) {
        complete = false
        return
      }
      for (const specifier of moduleSpecifiers(source)) {
        if (!/^\.{1,2}(?:\/|$)/.test(specifier)) {
          const parsed = splitPackageSpecifier(specifier)
          if (!parsed) continue
          const pkg = join(...parsed.name.split('/'))
          const key = dirname(file) + '\0' + specifier
          if (packageLookups.has(key)) continue
          const lookups = new Set<string>()
          packageLookups.set(key, { specifier, pkg, subpath: parsed.subpath, roots: lookups })
          for (let dir = dirname(file); ; dir = dirname(dir)) {
            const root = join(dir, 'node_modules', pkg)
            if (!dir.endsWith(sep + 'node_modules')) {
              lookups.add(root)
              probeEntries(probes, entries, join(dir, 'node_modules', '@types'))
              if (parsed.subpath === '.') probeReadFile(probes, seen, join(root, 'package.json'))
            }
            if (dirname(dir) === dir) break
          }
          continue
        }
        const candidate = resolve(dirname(file), specifier)
        probeEntries(probes, entries, dirname(candidate))
        if (!isDirectory(candidate)) continue
        probeEntries(probes, entries, candidate)
        const manifest = join(candidate, 'package.json')
        probeReadFile(probes, seen, manifest)
        if (isFile(manifest)) complete = false
      }
    } catch {
      complete = false
    }
  }
  const markIncomplete = () => { complete = false }
  const manifests = new Map<string, ReturnType<typeof JSON.parse>>()
  function readPackageManifest(root: string, listing?: DirEntries) {
    if (manifests.has(root)) return manifests.get(root)
    let manifest = join(root, 'package.json')
    if (!isFile(manifest, markIncomplete)) {
      const name = listing?.files.find(file => file.toLowerCase() === 'package.json')
      if (!name) return undefined
      manifest = join(root, name)
    }
    probeReadFile(probes, seen, manifest)
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      if (pkg.typesVersions != null || [pkg.types, pkg.typings, pkg.main].some(entry =>
        typeof entry === 'string' && !isWithinDir(resolve(root, entry), root))) complete = false
      // Only package-root entry points have their targets tracked below.
      const marker = sep + 'node_modules' + sep
      const index = root.lastIndexOf(marker)
      if (index >= 0) {
        const parts = root.slice(index + marker.length).split(sep)
        const rootDepth = parts[0].startsWith('@') ? 2 : 1
        if (parts.length > rootDepth && ['types', 'typings', 'main', 'exports'].some(key => Object.hasOwn(pkg, key)))
          complete = false
      }
      manifests.set(root, pkg)
      return pkg
    } catch {
      complete = false
      return undefined
    }
  }
  function trackManifests(dir: string) {
    while (!trackedDirs.has(dir)) {
      trackedDirs.add(dir)
      probeReadFile(probes, seen, join(dir, 'package.json'))
      readPackageManifest(dir)
      dir = dirname(dir)
    }
  }
  // Compare shared ancestors directly instead of relying on directory timestamps.
  trackManifests(tsconfigPath ? dirname(tsconfigPath) : resolve(cwd))
  // Compare shared lookup paths before and after tsc, even when missing.
  for (const dir of trackedDirs) probeEntries(probes, entries, join(dir, 'node_modules'))
  if (tsconfigPath) {
    const loaded = loadEffectiveTsconfig(tsconfigPath, probes, seen, ts7?.version)
    if (!loaded.complete) complete = false
    const effective = loaded.effective
    if (effective.rootDirs?.length) complete = false

    // Inherited configDir paths are relative to the final project, even in mixed arrays.
    function configPath(value: string, baseDir: string) {
      if (/^\$\{configDir\}(?:[\\/]|$)/i.test(value)) {
        value = value.replace(/^\$\{configDir\}[\\/]*/i, '') || '.'
        baseDir = projectDir
      }
      if (value.includes('${')) complete = false
      return { value, baseDir }
    }

    // --listFiles only reports the winner. Watch sibling extensions and directory
    // entry points for every substitution, including currently missing candidates.
    if (effective.paths) {
      const paths = effective.paths.value
      let base = effective.paths.baseDir
      if (effective.baseUrl) {
        const url = configPath(effective.baseUrl.value, effective.baseUrl.baseDir)
        base = resolve(url.baseDir, url.value)
      }
      if (!paths || typeof paths !== 'object' || Array.isArray(paths)) complete = false
      else for (const [alias, targets] of Object.entries(paths)) {
        const candidates: string[] = []
        pathAliases.set(alias, candidates)
        if (!Array.isArray(targets)) {
          complete = false
          continue
        }
        for (const target of targets) {
          if (typeof target !== 'string' || target.includes('*')) {
            complete = false
            continue
          }
          const path = configPath(target, base)
          const candidate = resolve(path.baseDir, path.value)
          candidates.push(candidate)
          probeEntries(probes, entries, dirname(candidate))
          if (!isFile(candidate)) probeEntries(probes, entries, candidate)
          const manifest = join(candidate, 'package.json')
          probeReadFile(probes, seen, manifest)
          if (isFile(manifest)) {
            try {
              const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
              // Conditional exports and version mappings can redirect arbitrary subpaths.
              if (pkg.exports || pkg.typesVersions) complete = false
              for (const target of [pkg.types, pkg.typings, pkg.main]) {
                if (target == null) continue
                if (typeof target !== 'string') {
                  complete = false
                  continue
                }
                const file = resolve(candidate, target)
                probeReadFile(probes, seen, file)
                if (!isFile(file)) probeEntries(probes, entries, file)
                for (let dir = dirname(file); dir !== candidate; dir = dirname(dir)) {
                  probeEntries(probes, entries, dir)
                  if (dir === dirname(dir)) break
                }
              }
            } catch {
              complete = false
            }
          }
        }
      }
    }

    const excludeMatchers: ExcludeMatcher[] = []
    if (effective.exclude) {
      for (const pat of effective.exclude.value) {
        if (typeof pat !== 'string') continue
        const path = configPath(pat, effective.exclude.baseDir)
        const compiled = compileExcludePattern(path.value, path.baseDir)
        if (compiled) excludeMatchers.push(compiled)
      }
    }
    if (effective.exclude === undefined && effective.outDir) {
      const path = configPath(effective.outDir.value, effective.outDir.baseDir)
      const outAbs = resolve(path.baseDir, path.value)
      excludeMatchers.push({
        matchDir: (absPath) => isWithinDir(absPath, outAbs),
        matchFile: (absPath) => isWithinDir(absPath, outAbs),
      })
    }

    function isExcludedDir(absPath: string): boolean {
      for (const m of excludeMatchers) {
        if (m.matchDir(absPath)) return true
      }
      return false
    }

    function isExcludedFile(absPath: string): boolean {
      for (const m of excludeMatchers) {
        if (m.matchFile(absPath)) return true
      }
      return false
    }

    if (effective.files) {
      for (const f of effective.files.value) {
        if (typeof f !== 'string' || !f) continue
        const path = configPath(f, effective.files.baseDir)
        const full = resolve(path.baseDir, path.value)
        probeSource(full)
        probeEntries(probes, entries, dirname(full))
      }
    }

    const walkRoots: string[] = []
    if (effective.include) {
      for (const pat of effective.include.value) {
        if (typeof pat !== 'string') continue
        if (CONTROL_CHAR_RE.test(pat)) {
          complete = false
          continue
        }
        const path = configPath(pat, effective.include.baseDir)
        if (path.value.split(/[\\/]/).some(matchesIgnoredDir)) complete = false
        const entry = extractIncludeRoot(path.value, path.baseDir)
        if (!entry) continue
        if (entry.kind === 'path' && isFile(entry.path, markIncomplete)) {
          probeSource(entry.path)
          probeEntries(probes, entries, dirname(entry.path))
        } else if (isDirectory(entry.path, markIncomplete)) {
          walkRoots.push(entry.path)
        } else {
          // Probe the nearest existing ancestor so creating the included path invalidates cache.
          let cur = dirname(entry.path)
          while (cur && !isDirectory(cur, markIncomplete)) {
            const parent = dirname(cur)
            if (parent === cur) break
            cur = parent
          }
          if (cur && isDirectory(cur, markIncomplete)) probeEntries(probes, entries, cur)
        }
      }
    } else if (!effective.files) {
      walkRoots.push(projectDir)
    }

    // Deduplicate walk roots (skip any root already covered by an ancestor root).
    const dedupedRoots: string[] = []
    for (const root of walkRoots.sort((a, b) => a.length - b.length)) {
      if (!dedupedRoots.some((existing) => isWithinDir(root, existing))) {
        dedupedRoots.push(root)
      }
    }

    const visitedDirs = new Set<string>()
    function walk(dir: string, depth: number): void {
      if (depth > 32) {
        complete = false
        return
      }
      if (isExcludedDir(dir)) return
      let real = dir
      try {
        real = realpathSync.native(dir)
      } catch {
        complete = false
        return
      }
      probes.push(['realpath', dir, keyOf([real])])
      if (visitedDirs.has(real)) return
      visitedDirs.add(real)
      const data = probeEntries(probes, entries, dir)
      for (const name of data.files) {
        if (SOURCE_FILE_RE.test(name)) {
          const full = join(dir, name)
          if (!isExcludedFile(full)) {
            // Capture missing package manifests and @types paths before tsc lists importers.
            if (listedFiles === null) probeSource(full)
            else probeReadFile(probes, seen, full)
          }
        }
      }
      for (const name of data.directories) {
        if (IGNORED_DIRS.has(name)) continue
        const child = join(dir, name)
        if (isExcludedDir(child)) continue
        walk(child, depth + 1)
      }
    }
    for (const root of dedupedRoots) {
      walk(root, 0)
    }
  } else {
    for (const file of files) {
      const full = resolve(cwd, file)
      probeSource(full)
      probeEntries(probes, entries, dirname(full))
    }
  }

  if (Array.isArray(listedFiles)) {
    if (listedFiles.length === 0) {
      complete = false
    } else {
      const packages = new Map<string, Set<string>>()
      const scopes = new Set<string>()
      const typesFallbacks = new Set<string>()
      for (const f of listedFiles) {
        if (!f) continue
        const full = resolve(cwd, f)
        probeSource(full)
        // A higher-priority sibling can appear even inside node_modules.
        probeEntries(probes, entries, dirname(full))
        // Listed sources can inherit their module format from outside the project.
        trackManifests(dirname(full))
        const marker = sep + 'node_modules' + sep
        const index = full.lastIndexOf(marker)
        let root = projectDir
        if (index >= 0) {
          const [name, child] = full.slice(index + marker.length).split(sep, 2)
          const pkg = name.startsWith('@') && child ? join(name, child) : name
          if (pkg !== name) scopes.add(name)
          const roots = packages.get(pkg) ?? new Set<string>()
          root = join(full.slice(0, index + marker.length), pkg)
          if (name === '@types' && child) {
            // A declaration in the original package takes priority over @types.
            const modules = full.slice(0, index + marker.length)
            const realName = child.replace(/^(.+?)__(.+)$/, '@$1' + sep + '$2')
            if (realName.startsWith('@')) scopes.add(realName.split(sep)[0])
            typesFallbacks.add(realName)
            if (!packages.has(realName)) packages.set(realName, new Set())
            const realRoot = join(modules, realName)
            const relativeDir = relative(root, dirname(full))
            // --listFiles does not identify the original deep import or its lookup order.
            if (relativeDir) complete = false
            for (let dir = join(realRoot, relativeDir); isWithinDir(dir, realRoot); dir = dirname(dir)) {
              probeEntries(probes, entries, dir)
              if (dir === realRoot) break
            }
          }
          roots.add(root)
          packages.set(pkg, roots)
        }
        // Each directory index can be shadowed by a file in its parent.
        if (isWithinDir(dirname(full), root)) {
          for (let dir = dirname(full); ; dir = dirname(dir)) {
            const listing = probeEntries(probes, entries, dir)
            if (index >= 0 && listing.symlinks) complete = false
            if (dir === root || dirname(dir) === dir) break
          }
        }
      }
      // A listed package alone cannot establish that a particular subpath or alias resolved.
      const canonicalListed = (filePath: string): string => {
        if (process.platform !== 'win32') return filePath
        try {
          return realpathSync.native(filePath).toLowerCase()
        } catch {
          return filePath.toLowerCase()
        }
      }
      const listed = new Set(listedFiles.map(file => canonicalListed(resolve(cwd, file))))
      function listedTarget(candidate: string): boolean {
        if (listed.has(canonicalListed(candidate))) return true
        return ['.ts', '.tsx', '.d.ts', '.js', '.jsx'].some(ext =>
          listed.has(canonicalListed(candidate + ext)) || listed.has(canonicalListed(join(candidate, 'index' + ext))))
      }
      function listedPackageRoot(root: string): boolean {
        const manifest = join(root, 'package.json')
        probeReadFile(probes, seen, manifest)
        function listedEntry(entry: string, exact: boolean): boolean {
          const target = resolve(root, entry)
          if (!isWithinDir(target, root)) {
            complete = false
            return false
          }
          return exact ? listed.has(canonicalListed(target)) : listedTarget(target)
        }
        if (isFile(manifest, markIncomplete)) {
          const pkg = readPackageManifest(root)
          if (!pkg) return false
          if (pkg.exports != null) {
            const target = pkg.exports['.'] ?? pkg.exports
            const entry = typeof target === 'string' ? target : target?.default
            return typeof entry === 'string' && entry.startsWith('./') && listedEntry(entry, true)
          }
          const entry = pkg.types ?? pkg.typings ?? pkg.main
          if (entry != null) return typeof entry === 'string' && listedEntry(entry, false)
        }
        return listedTarget(root)
      }
      for (const { specifier, pkg, subpath, roots } of packageLookups.values()) {
        const aliases = pathAliases.get(specifier)
        if (aliases) {
          if (!aliases.some(listedTarget)) complete = false
        } else if (subpath === '.') {
          if (![...roots].some(listedPackageRoot)) complete = false
        } else if (![...roots].some(root => listedTarget(join(root, subpath)))) {
          complete = false
        }
        const scoped = pkg.startsWith('@')
        const typesName = scoped ? pkg.slice(1).replace(sep, '__') : pkg
        for (const root of roots) {
          const modules = scoped ? dirname(dirname(root)) : dirname(root)
          const typesDir = join(modules, '@types')
          const types = probeEntries(probes, entries, typesDir)
          if (types.directories.some(name => name.toLowerCase() === typesName.toLowerCase()) &&
              !packages.get(join('@types', typesName))?.has(join(typesDir, typesName))) complete = false
          try {
            const st = lstatSync(root, { throwIfNoEntry: false })
            if (!st?.isDirectory() && !st?.isSymbolicLink()) continue
            const listing = probeEntries(probes, entries, root)
            if (listing.symlinks) complete = false
            readPackageManifest(root, listing)
            if (subpath !== '.') {
              const dir = join(root, subpath)
              // Watch the first missing component through its nearest existing parent.
              let parent = dirname(dir)
              while (parent !== root && parent !== dirname(parent) && !isDirectory(parent, markIncomplete))
                parent = dirname(parent)
              probeEntries(probes, entries, parent)
              if (isDirectory(dir, markIncomplete)) readPackageManifest(dir, probeEntries(probes, entries, dir))
            }
            const real = realpathSync.native(root)
            const samePath = (a: string, b: string) =>
              process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
            const isOwnRealEntry = (entryPath: string, entryReal = realpathSync.native(entryPath)) =>
              samePath(entryReal, join(realpathSync.native(dirname(entryPath)), basename(entryPath)))
            if (
              st.isSymbolicLink() ||
              !isOwnRealEntry(root, real) ||
              (scoped && !isOwnRealEntry(dirname(root))) ||
              !isOwnRealEntry(modules)
            ) complete = false
            probes.push(['realpath', root, keyOf([real])])
          } catch {
            complete = false
          }
        }
        if (pkg.startsWith('@')) scopes.add(pkg.split(sep)[0])
      }
      // A previously missing lookup can shadow a hoisted dependency. Watch each
      // project lookup directory once, including existing scoped namespaces.
      if (packages.size || packageLookups.size) {
        // Exports can hide the original import subpath from --listFiles. Watch
        // existing directories in competing packages, bounding symlink cycles.
        let remaining = 1024
        function probeSubdirectories(dir: string, depth: number) {
          if (!complete) return
          if (depth > 32 || --remaining < 0) {
            complete = false
            return
          }
          const listing = probeEntries(probes, entries, dir)
          if (listing.symlinks) complete = false
          readPackageManifest(dir, listing)
          for (const child of listing.directories) {
            if (!complete) break
            probeSubdirectories(join(dir, child), depth + 1)
          }
        }
        function probePackage(modules: string, pkg: string) {
          const roots = packages.get(pkg)
          if (!roots) return
          if (typesFallbacks.has(pkg)) {
            complete = false
            return
          }
          const root = join(modules, pkg)
          if (roots.size !== 1 || !roots.has(root)) return probeSubdirectories(root, 0)
          const listing = probeEntries(probes, entries, root)
          if (listing.symlinks) complete = false
          const pkgManifest = readPackageManifest(root, listing)
          if (!pkgManifest) return
          try {
            const targets: unknown[] = [pkgManifest.exports, pkgManifest.types, pkgManifest.typings, pkgManifest.main]
            while (targets.length) {
              const target = targets.pop()
              if (target == null) continue
              if (typeof target === 'object') {
                for (const value of Object.values(target)) targets.push(value)
                continue
              }
              if (typeof target !== 'string' || /[*%]/.test(target)) {
                complete = false
                return
              }
              const file = resolve(root, target)
              if (!isWithinDir(file, root)) {
                complete = false
                return
              }
              probeReadFile(probes, seen, file)
              if (isDirectory(file)) probeSubdirectories(file, 0)
              for (let dir = dirname(file); dir !== root && isWithinDir(dir, root); dir = dirname(dir))
                probeEntries(probes, entries, dir)
            }
          } catch {
            complete = false
          }
        }
        for (const dir of trackedDirs) {
          if (dir.endsWith(sep + 'node_modules')) continue
          const modules = join(dir, 'node_modules')
          const data = probeEntries(probes, entries, modules)
          // An existing empty package can gain an entry point without changing its parent.
          for (const name of data.directories) {
            probePackage(modules, name)
            if (!scopes.has(name)) continue
            const scope = probeEntries(probes, entries, join(modules, name))
            for (const child of scope.directories) {
              probePackage(modules, join(name, child))
            }
          }
        }
      }
    }
  }

  for (const extra of extraFiles) {
    if (extra) probeReadFile(probes, seen, resolve(cwd, extra))
  }

  if (probes.some(([kind, , value]) => kind === 'entries' && value === false)) complete = false
  return { probes, complete }
}

export function probesMatch(beforeProbes: readonly ProbeEntry[], afterProbes: readonly ProbeEntry[]): boolean {
  const afterMap = new Map<string, string | boolean>()
  for (const [kind, target, value] of afterProbes) {
    if (kind === 'realpath' && value === false) return false
    afterMap.set(kind + '\0' + target, value)
  }
  for (const [kind, target, value] of beforeProbes) {
    if (afterMap.get(kind + '\0' + target) !== value) return false
  }
  return true
}

function computeUtf16Start(
  fileCache: Map<string, string | null>,
  fileName: string,
  line: number,
  column: number,
): number | undefined {
  let text = fileCache.get(fileName)
  if (text === undefined) {
    try {
      const loaded = readFileSync(fileName, 'utf8')
      text = loaded.charCodeAt(0) === 0xfeff ? loaded.slice(1) : loaded
    } catch {
      text = null
    }
    fileCache.set(fileName, text)
  }
  if (typeof text !== 'string') return undefined
  let currentLine = 1
  let offset = 0
  while (currentLine < line && offset < text.length) {
    const nl = text.indexOf('\n', offset)
    if (nl === -1) return undefined
    offset = nl + 1
    currentLine++
  }
  if (currentLine !== line) return undefined
  const start = offset + Math.max(0, column - 1)
  return start <= text.length ? start : undefined
}

export function parseTscDiagnostics(output: string, cwd = process.cwd()): Diagnostic[] {
  const results: Diagnostic[] = []
  const fileCache = new Map<string, string | null>()
  const lines = String(output || '').split(/\r?\n/)
  let current: Diagnostic | null = null

  for (const line of lines) {
    if (!line.trim()) continue
    const fileMatch = FILE_DIAG_RE.exec(line)
    if (fileMatch) {
      const fileName = resolve(cwd, fileMatch[1])
      const lineNum = Number(fileMatch[2])
      const colNum = Number(fileMatch[3])
      const diag: Diagnostic = {
        code: Number(fileMatch[5]),
        category: fileMatch[4].toLowerCase() as DiagnosticCategory,
        message: fileMatch[6],
        fileName,
        line: lineNum,
        column: colNum,
      }
      const start = computeUtf16Start(fileCache, fileName, lineNum, colNum)
      if (start !== undefined) diag.start = start
      results.push(diag)
      current = diag
      continue
    }
    const globalMatch = GLOBAL_DIAG_RE.exec(line)
    if (globalMatch) {
      const diag: Diagnostic = {
        code: Number(globalMatch[2]),
        category: globalMatch[1].toLowerCase() as DiagnosticCategory,
        message: globalMatch[3],
      }
      results.push(diag)
      current = diag
      continue
    }
    if (current && /^\s+/.test(line)) {
      current.message += '\n' + line
      continue
    }
    current = null
  }

  return results
}

function isNodeScript(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(128)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const head = buf.subarray(0, n).toString('utf8')
    const firstLine = head.split(/\r?\n/, 1)[0] || ''
    return firstLine.startsWith('#!') && /\bnode\b/.test(firstLine)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function spawnTsc(tscPath: string, args: string[], cwd: string) {
  let execTarget = tscPath
  if (CMD_OR_BAT_RE.test(execTarget)) {
    const resolved = resolveCmdShimTarget(execTarget)
    if (!resolved) {
      return {
        error: new Error(`Refusing to execute Windows batch/cmd shim without a safe target: ${tscPath}`),
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
      }
    }
    execTarget = resolved
  }
  if (JS_EXT_RE.test(execTarget) || isNodeScript(execTarget)) {
    return spawnSync(process.execPath, [execTarget, ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: false,
    })
  }
  return spawnSync(execTarget, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
  })
}

function extractListedFiles(output: string, cwd = process.cwd()) {
  let listFailed = false
  const listed: string[] = []
  const lines = String(output || '').split(/\r?\n/)
  let inDiag = false
  for (const line of lines) {
    if (!line.trim()) {
      inDiag = false
      continue
    }
    if (FILE_DIAG_RE.test(line) || GLOBAL_DIAG_RE.test(line)) {
      inDiag = true
      continue
    }
    if (inDiag && /^\s+/.test(line)) continue
    inDiag = false
    const trimmed = line.trim()
    const candidate = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
    if (isFile(candidate)) listed.push(candidate)
    else listFailed = true
  }
  return { listedFiles: listed, listFailed }
}

export function runTs7TscDetailed(
  files: readonly string[],
  options: Ts7Options = {},
  ts7: Ts7Info,
  cwd = process.cwd(),
): RunTs7Result {
  const tsconfigPath = resolveTsconfigPath(options.tsconfig, cwd)
  if (tsconfigPath && !isFile(tsconfigPath)) {
    throw new Error(`Cannot find tsconfig file: ${tsconfigPath}`)
  }

  const args = ['--noEmit', '--pretty', 'false', '--listFiles']
  if (tsconfigPath) {
    args.push('-p', tsconfigPath)
  } else {
    if (files.length) args.push('--ignoreConfig')
    args.push(
      '--strict',
      '--target',
      'esnext',
      '--module',
      'nodenext',
      '--allowJs',
      '--jsx',
      'preserve',
      ...files.map((f) => resolve(cwd, f)),
    )
  }

  const res = spawnTsc(ts7.tscPath, args, cwd)
  if (res.error) {
    throw new Error(`Failed to execute TypeScript ${ts7.version} tsc (${ts7.tscPath}): ${res.error.message}`)
  }
  if (res.signal) {
    throw new Error(`TypeScript ${ts7.version} tsc terminated by signal ${res.signal}`)
  }

  const stdoutDiags = parseTscDiagnostics(res.stdout, cwd)
  const diagnostics = stdoutDiags.length ? stdoutDiags : parseTscDiagnostics(res.stderr, cwd)

  if (res.status !== 0 && diagnostics.length === 0) {
    const detail = (res.stderr || res.stdout || '').trim() || `exit code ${res.status}`
    throw new Error(`TypeScript ${ts7.version} tsc failed: ${detail}`)
  }

  return { diagnostics, ...extractListedFiles(res.stdout, cwd) }
}

export function runTs7Tsc(
  files: readonly string[],
  options: Ts7Options = {},
  ts7: Ts7Info,
  cwd = process.cwd(),
): Diagnostic[] {
  return runTs7TscDetailed(files, options, ts7, cwd).diagnostics
}

function runsOnMusl(): boolean {
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    try {
      const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined
      return report?.header?.glibcVersionRuntime === undefined
    } catch {
      return false
    }
  }
}

function prebuiltPlatformPackage(
  platform: string = process.platform,
  arch: string = process.arch,
  isMusl: boolean | null = null,
): string | null {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return `@pulsec/darwin-${arch}`
  }
  if (platform === 'linux' && (arch === 'arm64' || arch === 'x64')) {
    const musl = typeof isMusl === 'boolean' ? isMusl : runsOnMusl()
    return `@pulsec/linux-${arch}-${musl ? 'musl' : 'gnu'}`
  }
  return null
}

export function resolveNativeCheckCBin(options: string | ResolveNativeCheckCBinOptions = {}): string | null {
  const {
    cwd = process.cwd(),
    env = process.env,
    localBinPath = resolve(import.meta.dirname, '../build/pulsec-check-c'),
    platform = process.platform,
    arch = process.arch,
    isMusl = null,
    resolvePackageJson = null,
  } = typeof options === 'string' ? { cwd: options } : options

  if (env?.PULSEC_CHECK_C_BIN) {
    if (CONTROL_CHAR_RE.test(env.PULSEC_CHECK_C_BIN)) return null
    return isFile(env.PULSEC_CHECK_C_BIN) ? env.PULSEC_CHECK_C_BIN : null
  }

  if (localBinPath && isFile(localBinPath)) {
    return localBinPath
  }

  const pkgName = prebuiltPlatformPackage(platform, arch, isMusl)
  if (!pkgName) return null

  const req = createRequire(import.meta.url)
  const pkgJsonCandidates: string[] = []
  const seen = new Set<string>()

  function addPkgJson(p: string | null | undefined): void {
    if (p && !seen.has(p)) {
      seen.add(p)
      pkgJsonCandidates.push(p)
    }
  }

  if (typeof resolvePackageJson === 'function') {
    try {
      addPkgJson(resolvePackageJson(`${pkgName}/package.json`))
    } catch {}
  } else {
    try {
      addPkgJson(req.resolve(`${pkgName}/package.json`))
    } catch {}
  }

  if (env?.PULSEC_CHECK_TRUST_PROJECT_TSC === '1' && env?.PULSEC_TS_UNTRUSTED_CWD !== '1') {
    const resolvedCwd = resolve(cwd)
    try {
      addPkgJson(req.resolve(`${pkgName}/package.json`, { paths: [resolvedCwd] }))
    } catch {}

    let dir = resolvedCwd
    for (;;) {
      const direct = join(dir, 'node_modules', ...pkgName.split('/'), 'package.json')
      if (isFile(direct)) {
        addPkgJson(direct)
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  const expectedVersions = getExpectedPrebuiltVersions()
  const expectedVersion = expectedVersions[pkgName] || PREBUILT_RELEASE_VERSION

  for (const pkgJsonPath of pkgJsonCandidates) {
    let pkg: PackageJsonShape | null = null
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as PackageJsonShape
    } catch {
      continue
    }
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
    if (!version || !STRICT_SEMVER_RE.test(version)) continue
    if (typeof expectedVersion === 'string' && expectedVersion && version !== expectedVersion) continue
    const pkgDir = dirname(pkgJsonPath)
    const candidate = join(pkgDir, version, 'pulsec-check-c')
    if (isWithinDir(candidate, pkgDir) && isFile(candidate) && isRealpathWithinAny(candidate, [pkgDir])) {
      return candidate
    }
  }

  return null
}

/** ネイティブ実行の経緯。`tryNativeCheckC`へ渡すと書き込まれる。 */
export interface NativeCheckReport {
  binPath?: string
  /** `pulsec-check-c`がstderrへ出す集計(JSON)。 */
  stats?: Record<string, unknown>
  /** ネイティブを使わなかった理由。空なら`pulsec-check-c`の結果を採用した。 */
  declineReasons: string[]
}

function parseNativeStats(stderr: string): Record<string, unknown> | undefined {
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line) as Record<string, unknown>
    } catch {
      // 集計以外の行は読み飛ばす。
    }
  }
  return undefined
}

export function tryNativeCheckC(
  options: Ts7Options = {},
  cwd = process.cwd(),
  report?: NativeCheckReport,
): Diagnostic[] | null {
  function decline(...reasons: string[]): null {
    report?.declineReasons.push(...reasons)
    return null
  }
  if (process.env.PULSEC_CHECK_NO_NATIVE === '1') return decline('disabled by PULSEC_CHECK_NO_NATIVE=1')
  if (process.env.PULSEC_TS_PATH) return decline('PULSEC_TS_PATH selects a TypeScript compiler')
  if (!options.tsconfig) return decline('no tsconfig')
  const binPath = resolveNativeCheckCBin(cwd)
  if (!binPath) return decline('pulsec-check-c binary not found')
  if (report) report.binPath = binPath

  const args = ['check', '-p', options.tsconfig, '--json']
  if (options.cacheDir) args.push('--cache-dir', options.cacheDir)

  const res = spawnSync(binPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(report && { env: { ...process.env, PULSEC_NATIVE_STATS: '1' } }),
  })
  if (report) report.stats = parseNativeStats(res.stderr || '')
  if (res.error) return decline(`failed to run pulsec-check-c: ${res.error.message}`)
  if (res.signal) return decline(`pulsec-check-c terminated by signal ${res.signal}`)
  if (res.status !== 0 && res.status !== 1) {
    const reasons = report?.stats?.DeclineReasons
    if (Array.isArray(reasons) && reasons.length) return decline(...reasons.map(String))
    return decline((res.stderr || '').trim().split(/\r?\n/, 1)[0] || `pulsec-check-c exited with status ${res.status}`)
  }

  const trimmed = (res.stdout || '').trim()
  if (!trimmed && res.status === 0) return []
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) return parsed as Diagnostic[]
  } catch {
    // 下でまとめて扱う。
  }
  return decline('pulsec-check-c printed invalid JSON')
}
