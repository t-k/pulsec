import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

const digest = (data) => hash('sha256', data, 'hex')
const keyOf = (value) => digest(JSON.stringify(value))

const SNAPSHOT_FILE_RE = /^\.pulsec-[0-9a-f]{64}\.snapshot(?:\.[0-9a-f-]+)?$/
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|json)$/i
const IGNORED_DIRS = new Set(['node_modules', '.git', '.hg', '.svn'])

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

function findTs7InRoot(startDir) {
  let dir = resolve(startDir)
  for (;;) {
    const nmDir = join(dir, 'node_modules')
    const tsDir = join(nmDir, 'typescript')
    const pkgPath = join(tsDir, 'package.json')
    if (isFile(pkgPath)) {
      let pkg = null
      try {
        pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      } catch {
        return null
      }
      const version = typeof pkg?.version === 'string' ? pkg.version : ''
      const major = parseMajorVersion(version)
      // If the nearest installed typescript is < 7, do not skip past it to an ancestor TS 7.
      if (major === null || major < 7) return null

      const candidates = []
      if (typeof pkg.bin === 'string' && pkg.bin) {
        candidates.push(resolve(tsDir, pkg.bin))
      } else if (pkg.bin && typeof pkg.bin === 'object' && typeof pkg.bin.tsc === 'string' && pkg.bin.tsc) {
        candidates.push(resolve(tsDir, pkg.bin.tsc))
      }
      if (process.platform === 'win32') {
        candidates.push(join(nmDir, '.bin', 'tsc.cmd'))
      }
      candidates.push(join(nmDir, '.bin', 'tsc'))

      for (const candidate of candidates) {
        if (isFile(candidate)) {
          return {
            version,
            tscPath: candidate,
            packageDir: tsDir,
            packageJsonPath: pkgPath,
          }
        }
      }
      // TS 7 package exists without a tsc binary; do not walk further up.
      return null
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function isWithinDir(target, baseDir) {
  const relTarget = resolve(target)
  const relBase = resolve(baseDir)
  return relTarget === relBase || relTarget.startsWith(relBase + sep)
}

export function detectTs7Native(options = {}, files = [], cwd = process.cwd()) {
  if (process.env.PULSEC_TS_PATH) return null
  const trustExternal = process.env.PULSEC_CHECK_TRUST_PROJECT_TSC === '1'
  const resolvedCwd = resolve(cwd)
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
    const found = findTs7InRoot(root)
    if (found) return found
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
    const visitedConfigs = new Set()
    const configQueue = [tsconfigPath]
    while (configQueue.length) {
      const cfg = configQueue.shift()
      if (!cfg || visitedConfigs.has(cfg)) continue
      visitedConfigs.add(cfg)
      probeReadFile(probes, seen, cfg)
      const parsed = parseJsoncFile(cfg)
      if (parsed && parsed.extends) {
        const list = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends]
        for (const ext of list) {
          const target = resolveExtendsPath(cfg, ext)
          if (target) configQueue.push(target)
          else complete = false
        }
      }
    }

    const projectDir = dirname(tsconfigPath)
    probeReadFile(probes, seen, join(projectDir, 'package.json'))

    const visitedDirs = new Set()
    function walk(dir, depth) {
      if (depth > 32) return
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
          probeReadFile(probes, seen, join(dir, name))
        }
      }
      for (const name of data.directories) {
        if (IGNORED_DIRS.has(name)) continue
        const child = join(dir, name)
        if (excludedCacheDir && resolve(child) === excludedCacheDir) continue
        walk(child, depth + 1)
      }
    }
    walk(projectDir, 0)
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
  if (/\.[cm]?js$/i.test(tscPath) || isNodeScript(tscPath)) {
    return spawnSync(process.execPath, [tscPath, ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  }
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(tscPath)
  return spawnSync(tscPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: useShell,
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

export function tryNativeCheckC(options = {}, cwd = process.cwd()) {
  if (process.env.PULSEC_CHECK_NO_NATIVE === '1' || process.env.PULSEC_TS_PATH) return null
  if (!options.tsconfig) return null
  const binPath =
    process.env.PULSEC_CHECK_C_BIN || resolve(import.meta.dirname, '../build/pulsec-check-c')
  if (!isFile(binPath)) return null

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
