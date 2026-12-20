import { ts, compiler, compilerInfo, compilerHost, stripBom, sourceOffset } from './compiler.mjs'
import {
  detectTs7Native,
  collectTs7Probes,
  probesMatch,
  runTs7Tsc,
  runTs7TscDetailed,
  resolveTsconfigPath,
  resolveNativeCheckCBin,
} from './ts7-native.mjs'
import { dirname, resolve, join } from 'node:path'
import { hash, randomUUID } from 'node:crypto'
import {
  readFileSync,
  statSync,
  realpathSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
export { ts, compiler, compilerInfo, compilerHost, stripBom, sourceOffset, resolveNativeCheckCBin }
const digest = (data) => hash('sha256', data, 'hex')
const keyOf = (value) => digest(JSON.stringify(value))

function entries(path) {
  const files = [],
    directories = []
  for (const entry of readdirSync(path || '.', { withFileTypes: true })) {
    const info = entry.isSymbolicLink() ? statSync(join(path, entry.name), { throwIfNoEntry: false }) : entry
    // Snapshot files cannot be project roots. Counting them would invalidate the cache on every first write.
    if (info?.isFile() && !/^\.pulsec-[0-9a-f]{64}\.snapshot$/.test(entry.name)) files.push(entry.name)
    if (info?.isDirectory()) directories.push(entry.name)
  }
  return { files: files.sort(), directories: directories.sort() }
}
function query(kind, path) {
  try {
    switch (kind) {
      case 'readFile':
        return readFileSync(path)
      case 'directoryExists':
        return !!statSync(path, { throwIfNoEntry: false })?.isDirectory()
      case 'fileExists':
        return !!statSync(path, { throwIfNoEntry: false })?.isFile()
      case 'realpath':
        return realpathSync.native(path)
      case 'entries':
        return entries(path)
      case 'getDirectories':
        return entries(path).directories
      case 'getEnvironmentVariable':
        return process.env[path] ?? ''
      default:
        throw new Error('Unknown probe')
    }
  } catch {
    if (kind === 'realpath') return path
    if (kind === 'entries') return { files: [], directories: [] }
    if (kind === 'getDirectories') return []
    if (kind === 'directoryExists' || kind === 'fileExists') return false
    return undefined
  }
}
function fingerprint(value) {
  if (Buffer.isBuffer(value)) return digest(value)
  if (typeof value === 'boolean') return value
  return keyOf([value])
}
function valid(probes) {
  return probes.every(([kind, path, expected]) => fingerprint(query(kind, path)) === expected)
}
function decode(bytes) {
  if (!bytes) return
  if (bytes[0] === 255 && bytes[1] === 254) return bytes.toString('utf16le', 2)
  if (bytes[0] === 254 && bytes[1] === 255)
    return Buffer.from(bytes.subarray(2, bytes.length & ~1))
      .swap16()
      .toString('utf16le')
  return bytes.toString('utf8')
}
function observe(overlay) {
  const probes = [],
    memo = new Map()
  function get(kind, path) {
    if (overlay) {
      const full = resolve(path)
      if (kind === 'fileExists' && overlay.has(full)) return true
      if (kind === 'directoryExists') {
        for (const file of overlay.keys()) {
          for (let parent = dirname(file); parent !== dirname(parent); parent = dirname(parent)) {
            if (parent === full) return true
          }
        }
      }
    }
    const key = kind + '\0' + path
    if (!memo.has(key)) {
      const value = query(kind, path)
      probes.push([kind, path, fingerprint(value)])
      memo.set(key, value)
    }
    return memo.get(key)
  }
  function track(host) {
    for (const kind of [
      'fileExists',
      'directoryExists',
      'realpath',
      'getDirectories',
      'getEnvironmentVariable',
    ]) {
      if (host[kind]) host[kind] = (path) => get(kind, path)
    }
    host.readFile = (path) => {
      if (overlay?.has(resolve(path))) return overlay.get(resolve(path))
      const text = decode(get('readFile', path))
      return /\.[cm]?[jt]sx?$/i.test(path) ? text : text?.replace(/^\uFEFF/, '')
    }
    host.readDirectory = (path, ext, exclude, include, depth) =>
      ts.matchFiles(
        path,
        ext,
        exclude,
        include,
        ts.sys.useCaseSensitiveFileNames,
        process.cwd(),
        depth,
        (p) => get('entries', p),
        (p) => get('realpath', p),
      )
    return host
  }
  return { probes, track }
}

export function parseProject(files, options = {}, system = compiler().sys) {
  compiler()
  const rootNames = files.map((f) => resolve(f))
  if (!options.tsconfig)
    return {
      rootNames,
      options: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.NodeNext,
        allowJs: true,
        jsx: ts.JsxEmit.Preserve,
        strict: true,
        noEmit: true,
        types: [],
      },
    }
  let path = resolve(options.tsconfig)
  if (system.directoryExists(path)) path = join(path, 'tsconfig.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path,
    { noEmit: true },
    {
      ...system,
      onUnRecoverableConfigFileDiagnostic(d) {
        throw Object.assign(new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')), {
          diagnostics: [d],
        })
      },
    },
  )
  const errors = parsed.errors.filter((d) => !(rootNames.length && d.code === 18003))
  return {
    rootNames: [...new Set([...parsed.fileNames, ...rootNames])],
    options: parsed.options,
    configFileParsingDiagnostics: errors,
    projectReferences: parsed.projectReferences,
  }
}

function load(path, key) {
  try {
    const { record, checksum } = JSON.parse(readFileSync(path, 'utf8'))
    if (keyOf([key, record]) === checksum && Array.isArray(record.results) && valid(record.probes))
      return record
  } catch {}
}
function save(path, key, record) {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify({ record, checksum: keyOf([key, record]) }), {
      flag: 'wx',
      mode: 0o600,
    })
    renameSync(tmp, path)
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {}
  }
}

export function createSession(options = {}) {
  let state
  const stats = { hits: 0, misses: 0, programs: 0, reusedFiles: 0 }
  function run(input, mode, evaluate, cacheable = true, overlay) {
    if (overlay) cacheable = false
    const files = [...new Set(input.map((f) => resolve(f)))]
    const ts7 =
      !overlay && mode === 'check' && !(options.tsconfig && files.length > 0)
        ? detectTs7Native(options, files)
        : null
    if (ts7) {
      const tsconfigResolved = resolveTsconfigPath(options.tsconfig)
      const base = keyOf([
        'check-ts7-1',
        ts7.version,
        ts7.tscPath,
        process.platform,
        process.cwd(),
        tsconfigResolved,
        files,
      ])
      const key = keyOf([base, mode])
      let path
      if (cacheable && options.cacheDir) {
        try {
          mkdirSync(options.cacheDir, { recursive: true })
          path = join(options.cacheDir, '.pulsec-' + key + '.snapshot')
        } catch {}
      }
      const current = state?.base === base && valid(state.probes)
      if (current && cacheable && state.memory.has(key)) {
        stats.hits++
        return structuredClone(state.memory.get(key))
      }
      if (path && !current) {
        const record = load(path, key)
        if (record) {
          stats.hits++
          state = { base, probes: record.probes, memory: new Map([[key, structuredClone(record.results)]]) }
          return structuredClone(record.results)
        }
      }
      stats.misses++
      const pre = collectTs7Probes(files, options, ts7, [])
      const runStartMs = Date.now()
      const { diagnostics: results, listedFiles } = runTs7TscDetailed(files, options, ts7)
      const extraFiles = results.map((d) => d.fileName).filter(Boolean)
      const post = collectTs7Probes(files, options, ts7, extraFiles, process.cwd(), listedFiles)
      const preTargets = new Set(pre.probes.map(([k, t]) => k + '\0' + t))
      let listedStable = true
      for (const f of listedFiles) {
        const resolvedFile = resolve(f)
        if (!preTargets.has('readFile\0' + resolvedFile)) {
          const st = statSync(resolvedFile, { throwIfNoEntry: false })
          if (!st || Math.floor(st.mtimeMs) > runStartMs) {
            listedStable = false
            break
          }
        }
      }
      const canCache = cacheable && post.complete && listedStable && probesMatch(pre.probes, post.probes)
      if (canCache) {
        state = { base, probes: post.probes, memory: new Map([[key, structuredClone(results)]]) }
        if (path) save(path, key, { probes: post.probes, results })
      } else {
        state = undefined
      }
      return structuredClone(results)
    }
    const { version, path: compilerPath } = compilerInfo()
    const base = keyOf([
      'check-2',
      version,
      compilerPath,
      process.platform,
      process.cwd(),
      options.tsconfig,
      files,
    ])
    const key = keyOf([base, mode])
    let path
    if (cacheable && options.cacheDir) {
      try {
        mkdirSync(options.cacheDir, { recursive: true })
        path = join(options.cacheDir, '.pulsec-' + key + '.snapshot')
      } catch {}
    }
    const current = !overlay && state?.base === base && valid(state.probes)
    if (current && cacheable && state.memory.has(key)) {
      stats.hits++
      return structuredClone(state.memory.get(key))
    }
    if (path && (!current || !state.program)) {
      const record = load(path, key)
      if (record) {
        stats.hits++
        state = { base, probes: record.probes, memory: new Map([[key, structuredClone(record.results)]]) }
        return record.results
      }
    }
    stats.misses++
    if (!current || !state.program) {
      const { track, probes } = observe(overlay)
      const config = parseProject(files, options, track({ ...compiler().sys }))
      const host = stripBom(track(compilerHost(config.options)))
      const configKey = keyOf([config.rootNames, config.options, config.projectReferences])
      const sources = new Map(),
        prior = state?.base === base && state.config === configKey ? state.sources : null
      const parse = host.getSourceFile
      host.getSourceFile = (path, version, error, force) => {
        const before = prior?.get(path)
        const format = JSON.stringify(version)
        let source
        if (
          before &&
          !force &&
          before.format === format &&
          host.readFile(path) === before.source.text &&
          Number(host.hasBom(path)) === sourceOffset(before.source)
        ) {
          source = before.source
          stats.reusedFiles++
        } else source = parse(path, version, error, force)
        if (source) sources.set(path, { source, format })
        return source
      }
      const program = ts.createProgram({ ...config, host })
      stats.programs++
      state = { base, config: configKey, sources, program, probes, memory: new Map() }
    }
    const results = evaluate(state.program)
    if (overlay) state = undefined
    if (cacheable) {
      state.memory.set(key, structuredClone(results))
      if (path) save(path, key, { probes: state.probes, results })
    }
    return results
  }
  return {
    run,
    get stats() {
      return { ...stats }
    },
  }
}

function diagnostic(d) {
  const ts = compiler()
  const info = {
    code: d.code,
    category: ts.DiagnosticCategory[d.category].toLowerCase(),
    message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  }
  if (d.file && d.start != null) {
    const pos = d.file.getLineAndCharacterOfPosition(d.start)
    Object.assign(info, {
      fileName: resolve(d.file.fileName),
      start: d.start,
      length: d.length,
      line: pos.line + 1,
      column: pos.character + 1,
    })
  }
  if (d.relatedInformation) info.related = d.relatedInformation.map(diagnostic)
  return info
}
function evaluate(program) {
  return compiler().getPreEmitDiagnostics(program).map(diagnostic)
}
function diagnostics(fn) {
  try {
    return fn()
  } catch (e) {
    if (e.diagnostics) return e.diagnostics.map(diagnostic)
    throw e
  }
}

export function checkSession(session, files, options) {
  if (!files.length && !options.tsconfig) throw new Error('Specify input files or a tsconfig')
  return diagnostics(() => session.run(files, 'check', evaluate))
}
export function checkOverlay(options, path, text) {
  return diagnostics(() =>
    createSession(options).run([path], 'text', evaluate, false, new Map([[path, text]])),
  )
}

export function checkOnce(files, options) {
  if (!files.length && !options.tsconfig) throw new Error('Specify input files or a tsconfig')
  const ts7 = !(options.tsconfig && files.length > 0) ? detectTs7Native(options, files) : null
  if (ts7) return runTs7Tsc(files, options, ts7)
  return diagnostics(() => {
    const config = parseProject(files, options)
    return evaluate(ts.createProgram(config))
  })
}
