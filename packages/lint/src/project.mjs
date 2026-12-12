import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ts, compiler, compilerHost } from './compiler.mjs'
import { lintFiles, noDebugger, noFloatingPromises, parseProject, recommended } from './engine.mjs'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const builtins = new Set([noDebugger, noFloatingPromises])
const schema = 'pulsec-lint-1'

function load(path, key) {
  try {
    const { results, checksum } = JSON.parse(readFileSync(path, 'utf8'))
    if (Array.isArray(results) && digest(key + JSON.stringify(results)) === checksum) return results
  } catch {
    // A cache miss or interrupted write must not prevent linting.
  }
}

function save(dir, path, key, results) {
  const tmp = path + '.' + randomUUID()
  try {
    mkdirSync(dir, { recursive: true })
    const checksum = digest(key + JSON.stringify(results))
    writeFileSync(tmp, JSON.stringify({ results, checksum }), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* Best effort. */
    }
  }
}

// Track negative resolution probes as well as source files. A newly installed
// package or a new higher-priority declaration can change types without edits.
function track(host) {
  const probes = new Map()
  for (const name of [
    'readFile',
    'fileExists',
    'directoryExists',
    'realpath',
    'getDirectories',
    'readDirectory',
    'getEnvironmentVariable',
  ]) {
    const query = host[name]
    if (!query) continue
    host[name] = (...args) => {
      const key = JSON.stringify([name, ...args])
      if (!probes.has(key)) probes.set(key, query(...args))
      return probes.get(key)
    }
  }
  return probes
}

function build(config, previous, stats) {
  const host = compilerHost(config.options)
  if (previous && previous.current(host)) return previous
  const probes = track(host)
  const sources = new Map()
  const parse = host.getSourceFile
  host.getSourceFile = (path, version, error, force) => {
    const prior = previous?.sources.get(path)
    let source
    const format = JSON.stringify(version)
    if (prior && !force && prior.format === format && prior.source.text === host.readFile(path)) {
      source = prior.source
      stats.reusedFiles++
    } else {
      source = parse(path, version, error, force)
    }
    if (source) sources.set(path, { source, format })
    return source
  }
  const program = ts.createProgram({ ...config, host })
  stats.programs++
  const hash = createHash('sha256')
  for (const [query, result] of probes) {
    hash.update(query).update(JSON.stringify([result]))
  }
  return {
    program,
    sources,
    signature: hash.digest('hex'),
    current(nextHost) {
      for (const [query, result] of probes) {
        const [name, ...args] = JSON.parse(query)
        const now = nextHost[name](...args)
        if (result !== now && !(Array.isArray(result) && JSON.stringify(result) === JSON.stringify(now)))
          return false
      }
      return true
    },
  }
}

export function createProject(options = {}) {
  const rules = [...(options.rules ?? recommended)]
  const typed = rules.some((rule) => rule.typed !== false)
  const cacheable =
    rules.every((rule) => builtins.has(rule)) ||
    (typeof options.cacheKey === 'string' && options.cacheKey.length > 0)
  const stats = { hits: 0, misses: 0, programs: 0, reusedFiles: 0 }
  let snapshot, previousConfig, memory

  function lint(input) {
    const files = [...new Set(input.map((file) => resolve(file)))]
    if (!files.length) return []
    const config = typed ? parseProject(files, options) : undefined
    const settings = digest(
      JSON.stringify([
        schema,
        typed ? compiler().version : null,
        options.assumeValid,
        process.cwd(),
        config,
        options.tsconfig,
        options.cacheKey,
        rules.map((rule) => rule.name),
        files,
      ]),
    )
    let signature, readFile
    if (typed) {
      snapshot = build(config, settings === previousConfig ? snapshot : undefined, stats)
      previousConfig = settings
      signature = snapshot.signature
    } else {
      const sources = new Map()
      signature = files
        .map((file) => {
          const bytes = readFileSync(file)
          sources.set(file, bytes)
          return digest(bytes)
        })
        .join('')
      readFile = (file) => sources.get(file).toString('utf8')
    }
    const key = digest(settings + signature)
    const path = cacheable && options.cacheDir && join(options.cacheDir, key + '.json')
    if (cacheable) {
      const results = memory?.key === key ? memory.results : path && load(path, key)
      if (results) {
        stats.hits++
        memory = { key, results }
        return structuredClone(results)
      }
    }
    stats.misses++
    const results = lintFiles(files, { ...options, rules, readFile, program: snapshot?.program })
    if (cacheable) {
      memory = { key, results: structuredClone(results) }
      if (path) save(options.cacheDir, path, key, results)
    }
    return results
  }

  function watch(files, onResult, { interval = 250 } = {}) {
    let last
    function check() {
      let results, error
      try {
        results = lint(typeof files === 'function' ? files() : files)
      } catch (cause) {
        error = cause
      }
      const next = error ? String(error) : JSON.stringify(results)
      if (last !== next) {
        last = next
        onResult(results, error)
      }
    }
    check()
    const timer = setInterval(check, interval)
    return { close: () => clearInterval(timer) }
  }

  return {
    lint,
    watch,
    get stats() {
      return { ...stats }
    },
  }
}
