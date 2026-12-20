import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const digest = (data) => hash('sha256', data, 'hex')
const keyOf = (value) => digest(JSON.stringify(value))
export const PREBUILT_RELEASE_VERSION = '0.10.2'

const SNAPSHOT_FILE_RE = /^\.pulsec-[0-9a-f]{64}\.snapshot(?:\.[0-9a-f-]+)?$/
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|json)$/i
const IGNORED_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.worktree', '.claude'])
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const CMD_OR_BAT_RE = /\.(?:cmd|bat)$/i
const JS_EXT_RE = /\.[cm]?js$/i

let cachedExpectedPrebuiltVersions
function getExpectedPrebuiltVersions() {
  if (cachedExpectedPrebuiltVersions !== undefined) return cachedExpectedPrebuiltVersions
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'))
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

function parseMajorVersion(version) {
  if (typeof version !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return m ? Number(m[1]) : null
}

function isFile(p) {
  return !!statSync(p, { throwIfNoEntry: false })?.isFile()
}

function isDirectory(p) {
  return !!statSync(p, { throwIfNoEntry: false })?.isDirectory()
}

export function resolveTsconfigPath(tsconfig, cwd = process.cwd()) {
  if (!tsconfig) return null
  let full = resolve(cwd, tsconfig)
  if (isDirectory(full)) full = join(full, 'tsconfig.json')
  return full
}

const TS7_ALIAS_PACKAGES = ['typescript-native', 'typescript-7']

function isWithinDir(target, baseDir) {
  const relTarget = resolve(target)
  const relBase = resolve(baseDir)
  if (relTarget === relBase) return true
  const prefix = relBase.endsWith(sep) ? relBase : relBase + sep
  return relTarget.startsWith(prefix)
}

function isRealpathWithinAny(target, baseDirs) {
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

function isSafeBarePackageSpecifier(spec) {
  if (typeof spec !== 'string' || !spec || CONTROL_CHAR_RE.test(spec)) return false
  if (spec.includes('\\') || spec.startsWith('/')) return false
  const parts = spec.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return false
  return true
}

function resolveCmdShimTarget(cmdPath, allowedBaseDirs = null) {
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
  let m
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

function inspectTs7PackageDir(tsDir, { nmDir = null, isPrimaryTypescript = false } = {}) {
  const pkgPath = join(tsDir, 'package.json')
  if (!isFile(pkgPath)) return null
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return null
  }
  const version = typeof pkg?.version === 'string' ? pkg.version : ''
  const major = parseMajorVersion(version)
  if (major === null || major < 7) return null

  const directJsCandidates = []
  const directNativeCandidates = []
  const cmdCandidates = []

  function pushCandidate(candidate, lexicalBase, realBases) {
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
      : pkg.bin && typeof pkg.bin === 'object' && typeof pkg.bin.tsc === 'string'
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

function findPackageDirUp(startDir, maxLevels = 4) {
  let dir = resolve(startDir)
  for (let i = 0; i <= maxLevels; i++) {
    if (isFile(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function resolveExplicitTs7Path(envPath, searchRoots, cwd) {
  if (!envPath || CONTROL_CHAR_RE.test(envPath)) return null
  const absCandidate = resolve(cwd, envPath)
  const isExplicitPath =
    isAbsolute(envPath) || envPath.startsWith('.') || isFile(absCandidate) || isDirectory(absCandidate)

  if (isExplicitPath) {
    let pkgDir = null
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

function findTs7PackageInRoot(startDir, pkgName) {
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

export function detectTs7Native(options = {}, files = [], cwd = process.cwd()) {
  const resolvedCwd = resolve(cwd)
  const trustExternal = process.env.PULSEC_CHECK_TRUST_PROJECT_TSC === '1'
  const envPath = process.env.PULSEC_TS_PATH || ''
  if (envPath) {
    if (CONTROL_CHAR_RE.test(envPath)) return null
    const searchRoots = []
    if (options.tsconfig) {
      const cfgPath = resolveTsconfigPath(options.tsconfig, cwd)
      const cfgDir = isDirectory(resolve(cwd, options.tsconfig)) ? resolve(cwd, options.tsconfig) : dirname(cfgPath)
      if (trustExternal || isWithinDir(cfgDir, resolvedCwd)) searchRoots.push(cfgDir)
    }
    if (Array.isArray(files) && files.length > 0) {
      const fileDir = dirname(resolve(cwd, files[0]))
      if ((trustExternal || isWithinDir(fileDir, resolvedCwd)) && !searchRoots.includes(fileDir)) {
        searchRoots.push(fileDir)
      }
    }
    if (!searchRoots.includes(resolvedCwd)) searchRoots.push(resolvedCwd)
    if (!searchRoots.includes(import.meta.dirname)) searchRoots.push(import.meta.dirname)
    return resolveExplicitTs7Path(envPath, searchRoots, resolvedCwd)
  }

  const roots = []
  if (options.tsconfig) {
    const cfgPath = resolveTsconfigPath(options.tsconfig, cwd)
    const cfgDir = isDirectory(resolve(cwd, options.tsconfig)) ? resolve(cwd, options.tsconfig) : dirname(cfgPath)
    if (trustExternal || isWithinDir(cfgDir, resolvedCwd)) roots.push(cfgDir)
  }
  if (Array.isArray(files) && files.length > 0) {
    const fileDir = dirname(resolve(cwd, files[0]))
    if ((trustExternal || isWithinDir(fileDir, resolvedCwd)) && !roots.includes(fileDir)) {
      roots.push(fileDir)
    }
  }
  if (!roots.includes(resolvedCwd)) roots.push(resolvedCwd)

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

function stripJsonc(text) {
  let out = ''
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
    out += ch
    i++
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function parseJsoncFile(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(stripJsonc(raw))
  } catch {
    return null
  }
}

function resolveExtendsPath(fromFile, spec) {
  if (typeof spec !== 'string' || !spec) return null
  const baseDir = dirname(fromFile)
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const cand = resolve(baseDir, spec)
    if (isFile(cand)) return cand
    if (!cand.endsWith('.json') && isFile(cand + '.json')) return cand + '.json'
    if (isDirectory(cand) && isFile(join(cand, 'tsconfig.json'))) return join(cand, 'tsconfig.json')
    return cand
  }
  try {
    const req = createRequire(fromFile)
    for (const candidate of [spec, spec.endsWith('.json') ? null : spec + '.json', spec + '/tsconfig.json']) {
      if (!candidate) continue
      try {
        const resolved = req.resolve(candidate)
        if (isFile(resolved)) return resolved
      } catch {}
    }
  } catch {}
  return null
}

function listEntries(dirPath) {
  const files = []
  const directories = []
  for (const entry of readdirSync(dirPath || '.', { withFileTypes: true })) {
    const full = join(dirPath, entry.name)
    const info = entry.isSymbolicLink() ? statSync(full, { throwIfNoEntry: false }) : entry
    if (info?.isFile() && !SNAPSHOT_FILE_RE.test(entry.name)) files.push(entry.name)
    if (info?.isDirectory()) directories.push(entry.name)
  }
  return { files: files.sort(), directories: directories.sort() }
}

function probeReadFile(probes, seen, filePath) {
  const key = 'readFile\0' + filePath
  if (seen.has(key)) return
  seen.add(key)
  try {
    probes.push(['readFile', filePath, digest(readFileSync(filePath))])
  } catch {
    probes.push(['readFile', filePath, keyOf([undefined])])
  }
}

function probeEntries(probes, seen, dirPath) {
  const key = 'entries\0' + dirPath
  if (seen.has(key)) return null
  seen.add(key)
  try {
    const data = listEntries(dirPath)
    probes.push(['entries', dirPath, keyOf([data])])
    return data
  } catch {
    const empty = { files: [], directories: [] }
    probes.push(['entries', dirPath, keyOf([empty])])
    return empty
  }
}

function normalizePosixRel(rel) {
  let out = rel.replace(/\\/g, '/')
  while (out.startsWith('./')) out = out.slice(2)
  while (out.endsWith('/') && out.length > 1) out = out.slice(0, -1)
  return out
}

function compileExcludePattern(pattern, baseDir) {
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

function extractIncludeRoot(pattern, baseDir) {
  if (typeof pattern !== 'string') return null
  const norm = normalizePosixRel(pattern.trim())
  if (!norm) return { kind: 'dir', path: baseDir }
  const parts = norm.split('/')
  const prefix = []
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

function loadEffectiveTsconfig(tsconfigPath, probes, seen) {
  const visited = new Set()
  let complete = true

  function visit(cfg) {
    if (!cfg || visited.has(cfg)) return {}
    visited.add(cfg)
    probeReadFile(probes, seen, cfg)
    const parsed = parseJsoncFile(cfg)
    if (!parsed || typeof parsed !== 'object') return {}

    const merged = {}
    if (parsed.extends) {
      const list = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends]
      for (const ext of list) {
        const target = resolveExtendsPath(cfg, ext)
        if (target) {
          Object.assign(merged, visit(target))
        } else {
          complete = false
        }
      }
    }

    const cfgDir = dirname(cfg)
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
    return merged
  }

  const effective = visit(tsconfigPath)
  return { effective, complete }
}

export function collectTs7Probes(files, options = {}, ts7, extraFiles = [], cwd = process.cwd(), listedFiles = null) {
  const probes = []
  const seen = new Set()
  const excludedCacheDir = options.cacheDir ? resolve(cwd, options.cacheDir) : null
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
  if (tsconfigPath) {
    const loaded = loadEffectiveTsconfig(tsconfigPath, probes, seen)
    if (!loaded.complete) complete = false
    const effective = loaded.effective

    const projectDir = dirname(tsconfigPath)
    probeReadFile(probes, seen, join(projectDir, 'package.json'))

    const excludeMatchers = []
    if (effective.exclude) {
      for (const pat of effective.exclude.value) {
        const compiled = compileExcludePattern(pat, effective.exclude.baseDir)
        if (compiled) excludeMatchers.push(compiled)
      }
    }
    if (effective.outDir) {
      const outAbs = resolve(effective.outDir.baseDir, effective.outDir.value)
      excludeMatchers.push({
        matchDir: (absPath) => isWithinDir(absPath, outAbs),
        matchFile: (absPath) => isWithinDir(absPath, outAbs),
      })
    }

    function isExcludedDir(absPath) {
      if (excludedCacheDir && isWithinDir(absPath, excludedCacheDir)) return true
      for (const m of excludeMatchers) {
        if (m.matchDir(absPath)) return true
      }
      return false
    }

    function isExcludedFile(absPath) {
      if (excludedCacheDir && isWithinDir(absPath, excludedCacheDir)) return true
      for (const m of excludeMatchers) {
        if (m.matchFile(absPath)) return true
      }
      return false
    }

    if (effective.files) {
      for (const f of effective.files.value) {
        if (typeof f !== 'string' || !f) continue
        const full = resolve(effective.files.baseDir, f)
        probeReadFile(probes, seen, full)
        probeEntries(probes, seen, dirname(full))
      }
    }

    const walkRoots = []
    if (effective.include) {
      for (const pat of effective.include.value) {
        const entry = extractIncludeRoot(pat, effective.include.baseDir)
        if (!entry) continue
        if (entry.kind === 'path' && isFile(entry.path)) {
          probeReadFile(probes, seen, entry.path)
          probeEntries(probes, seen, dirname(entry.path))
        } else if (isDirectory(entry.path)) {
          walkRoots.push(entry.path)
        } else {
          // Probe the nearest existing ancestor so creating the included path invalidates cache.
          let cur = dirname(entry.path)
          while (cur && !isDirectory(cur)) {
            const parent = dirname(cur)
            if (parent === cur) break
            cur = parent
          }
          if (cur && isDirectory(cur)) probeEntries(probes, seen, cur)
        }
      }
    } else if (!effective.files) {
      walkRoots.push(projectDir)
    }

    // Deduplicate walk roots (skip any root already covered by an ancestor root).
    const dedupedRoots = []
    for (const root of walkRoots.sort((a, b) => a.length - b.length)) {
      if (!dedupedRoots.some((existing) => isWithinDir(root, existing))) {
        dedupedRoots.push(root)
      }
    }

    const visitedDirs = new Set()
    function walk(dir, depth) {
      if (depth > 32) return
      if (isExcludedDir(dir)) return
      let real = dir
      try {
        real = realpathSync.native(dir)
      } catch {
        return
      }
      if (visitedDirs.has(real)) return
      visitedDirs.add(real)
      const data = probeEntries(probes, seen, dir)
      if (!data) return
      for (const name of data.files) {
        if (SOURCE_FILE_RE.test(name)) {
          const full = join(dir, name)
          if (!isExcludedFile(full)) {
            probeReadFile(probes, seen, full)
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
      probeReadFile(probes, seen, full)
      probeEntries(probes, seen, dirname(full))
    }
  }

  if (Array.isArray(listedFiles)) {
    if (listedFiles.length === 0) {
      complete = false
    } else {
      for (const f of listedFiles) {
        if (f) probeReadFile(probes, seen, resolve(cwd, f))
      }
    }
  }

  for (const extra of extraFiles) {
    if (extra) probeReadFile(probes, seen, resolve(cwd, extra))
  }

  return { probes, complete }
}

export function probesMatch(beforeProbes, afterProbes) {
  const afterMap = new Map()
  for (const [kind, target, value] of afterProbes) {
    afterMap.set(kind + '\0' + target, value)
  }
  for (const [kind, target, value] of beforeProbes) {
    if (afterMap.get(kind + '\0' + target) !== value) return false
  }
  return true
}

function computeUtf16Start(fileCache, fileName, line, column) {
  let text = fileCache.get(fileName)
  if (text === undefined) {
    try {
      text = readFileSync(fileName, 'utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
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

export function parseTscDiagnostics(output, cwd = process.cwd()) {
  const results = []
  const fileCache = new Map()
  const lines = String(output || '').split(/\r?\n/)
  let current = null

  for (const line of lines) {
    if (!line.trim()) continue
    const fileMatch = FILE_DIAG_RE.exec(line)
    if (fileMatch) {
      const fileName = resolve(cwd, fileMatch[1])
      const lineNum = Number(fileMatch[2])
      const colNum = Number(fileMatch[3])
      const diag = {
        code: Number(fileMatch[5]),
        category: fileMatch[4].toLowerCase(),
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
      const diag = {
        code: Number(globalMatch[2]),
        category: globalMatch[1].toLowerCase(),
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

function isNodeScript(filePath) {
  let fd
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

function spawnTsc(tscPath, args, cwd) {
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

function extractListedFiles(output, cwd = process.cwd()) {
  const listed = []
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
  }
  return listed
}

export function runTs7TscDetailed(files, options = {}, ts7, cwd = process.cwd()) {
  const tsconfigPath = resolveTsconfigPath(options.tsconfig, cwd)
  if (tsconfigPath && !isFile(tsconfigPath)) {
    throw new Error(`Cannot find tsconfig file: ${tsconfigPath}`)
  }

  const args = ['--noEmit', '--pretty', 'false', '--listFiles']
  if (tsconfigPath) {
    args.push('-p', tsconfigPath)
  } else {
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

  const listedFiles = extractListedFiles(res.stdout, cwd)
  return { diagnostics, listedFiles }
}

export function runTs7Tsc(files, options = {}, ts7, cwd = process.cwd()) {
  return runTs7TscDetailed(files, options, ts7, cwd).diagnostics
}

function runsOnMusl() {
  try {
    return readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    try {
      return process.report?.getReport?.()?.header?.glibcVersionRuntime === undefined
    } catch {
      return false
    }
  }
}

function prebuiltPlatformPackage(platform = process.platform, arch = process.arch, isMusl = null) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return `@pulsec/darwin-${arch}`
  }
  if (platform === 'linux' && (arch === 'arm64' || arch === 'x64')) {
    const musl = typeof isMusl === 'boolean' ? isMusl : runsOnMusl()
    return `@pulsec/linux-${arch}-${musl ? 'musl' : 'gnu'}`
  }
  return null
}

export function resolveNativeCheckCBin(options = {}) {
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
  const pkgJsonCandidates = []
  const seen = new Set()

  function addPkgJson(p) {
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

  if (env?.PULSEC_CHECK_TRUST_PROJECT_TSC === '1') {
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
    let pkg = null
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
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

export function tryNativeCheckC(options = {}, cwd = process.cwd()) {
  if (process.env.PULSEC_CHECK_NO_NATIVE === '1' || process.env.PULSEC_TS_PATH) return null
  if (!options.tsconfig) return null
  const binPath = resolveNativeCheckCBin(cwd)
  if (!binPath) return null

  const args = ['check', '-p', options.tsconfig, '--json']
  if (options.cacheDir) args.push('--cache-dir', options.cacheDir)

  const res = spawnSync(binPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.error || res.signal) return null
  if (res.status === 2) return null
  if (res.status !== 0 && res.status !== 1) return null

  const trimmed = (res.stdout || '').trim()
  if (!trimmed && res.status === 0) return []
  try {
    const parsed = JSON.parse(trimmed)
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}
