import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSession, checkSession } from '@pulsec/check/runtime'
import {
  lintFiles,
  noDebugger,
  noFloatingPromises,
  recommended,
  builtinRuleNames,
} from './engine.mjs'
import { tryNativeLintC, isTsUnavailableError, withNativeLintHint } from './native-lint.mjs'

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

export function createProject(options = {}) {
  const rules = [...(options.rules ?? recommended)]
  const typed = rules.some((rule) => rule.typed !== false)
  const cacheable =
    rules.every((rule) => builtins.has(rule)) ||
    (typeof options.cacheKey === 'string' && options.cacheKey.length > 0)
  const stats = { hits: 0, misses: 0, programs: 0, reusedFiles: 0 }
  const session = createSession(options)
  let memory

  function lint(input) {
    const files = [...new Set(input.map((file) => resolve(file)))]
    if (!files.length) return []
    const mode = [schema, options.assumeValid, options.cacheKey, rules.map((rule) => rule.name)]
    if (typed) {
      try {
        return session.run(
          files,
          mode,
          (program) => lintFiles(files, { ...options, rules, program }),
          cacheable,
        )
      } catch (error) {
        if (isTsUnavailableError(error)) {
          const names = builtinRuleNames(rules)
          if (names && options.tsconfig && !options.fix) {
            const native = tryNativeLintC(files, {
              ...options,
              builtinRuleNames: names,
              ts7FallbackOnly: true,
            })
            if (native !== null) return native
          }
          throw withNativeLintHint(error)
        }
        throw error
      }
    }
    const settings = digest(JSON.stringify([mode, process.cwd(), files]))
    const sources = new Map()
    const signature = files
      .map((file) => {
        const bytes = readFileSync(file)
        sources.set(file, bytes)
        return digest(bytes)
      })
      .join('')
    const readFile = (file) => sources.get(file).toString('utf8')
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
    const results = lintFiles(files, { ...options, rules, readFile })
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
    check(files = []) {
      return checkSession(session, files, options)
    },
    watch,
    get stats() {
      return {
        ...session.stats,
        hits: stats.hits + session.stats.hits,
        misses: stats.misses + session.stats.misses,
      }
    },
  }
}
