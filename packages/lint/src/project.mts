/// <reference path="./external-deps.d.ts" />
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compilerInfo, createSession, checkSession, type Diagnostic, type Stats } from '@pulsec/check/runtime'
import {
  lintFiles,
  recommended,
  strict,
  builtinRuleNames,
  type LintDiagnostic,
  type ProjectOptions,
} from './engine.mjs'
import { isTsUnavailableError, nativeLintOrThrow, reportOutsideFiles } from './native-lint.mjs'

const digest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
/** strictは組み込みルールをすべて含む。 */
const builtins = new Set(strict)
/** ルールの判定や位置は版ごとに変わるので、別の版が書いた結果は使わない。 */
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const schema = 'pulsec-lint-2/' + version

function syntaxEngine(): string[] {
  try {
    const info = compilerInfo()
    return ['typescript', info.version, info.path]
  } catch (error) {
    if (!isTsUnavailableError(error)) throw error
    return ['native-lint', version, error.foundVersion ?? 'unknown']
  }
}

/** 型検査の対象にならないJavaScriptは、セッションが変更を追わない。内容をキャッシュのキーに含める。 */
function scriptDigests(files: readonly string[]): string[] {
  return files
    .filter((file) => /\.[cm]?jsx?$/i.test(file))
    .map((file) => {
      try {
        return digest(readFileSync(file))
      } catch {
        return ''
      }
    })
}

interface MemoryCache {
  key: string
  results: LintDiagnostic[]
}

export interface WatchHandle {
  close(): void
}

export interface LintProject {
  lint(files: readonly string[]): LintDiagnostic[]
  check(files?: readonly string[]): Diagnostic[]
  watch(
    files: readonly string[] | (() => readonly string[]),
    onResult: (results: LintDiagnostic[] | undefined, error?: unknown) => void,
    options?: { interval?: number },
  ): WatchHandle
  readonly stats: Stats
}

function load(path: string, key: string): LintDiagnostic[] | undefined {
  try {
    const { results, checksum } = JSON.parse(readFileSync(path, 'utf8')) as {
      results: unknown
      checksum: unknown
    }
    if (Array.isArray(results) && digest(key + JSON.stringify(results)) === checksum) {
      return results as LintDiagnostic[]
    }
  } catch {
    // A cache miss or interrupted write must not prevent linting.
  }
  return undefined
}

function save(dir: string, path: string, key: string, results: LintDiagnostic[]): void {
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

export function createProject(options: ProjectOptions = {}): LintProject {
  const rules = [...(options.rules ?? recommended)]
  const typed = rules.some((rule) => rule.typed !== false)
  const cacheable =
    rules.every((rule) => builtins.has(rule)) ||
    (typeof options.cacheKey === 'string' && options.cacheKey.length > 0)
  const stats: Stats = { hits: 0, misses: 0, programs: 0, reusedFiles: 0 }
  const session = createSession(options)
  let memory: MemoryCache | undefined

  function lint(input: readonly string[]): LintDiagnostic[] {
    const files = [...new Set(input.map((file) => resolve(file)))]
    if (!files.length) return []
    const mode = [schema, options.assumeValid, options.cacheKey, rules.map((rule) => rule.name)]
    if (typed) {
      try {
        // 範囲外のファイルも一緒に残し、キャッシュから返すときにも同じように知らせる。
        const [{ results, outside }] = session.run(
          files,
          [...mode, scriptDigests(files)],
          (program) => {
            const skipped: string[] = []
            const found = lintFiles(files, {
              ...options,
              rules,
              program,
              onOutsideProgram: (file) => skipped.push(file),
            })
            return [{ results: found, outside: skipped }]
          },
          cacheable,
        )
        reportOutsideFiles(outside, options.onOutsideProgram)
        return results
      } catch (error: unknown) {
        if (isTsUnavailableError(error)) return nativeLintOrThrow(error, files, builtinRuleNames(rules), options)
        throw error
      }
    }
    const settings = digest(JSON.stringify([mode, syntaxEngine(), process.cwd(), files]))
    const sources = new Map<string, Buffer>()
    const signature = files
      .map((file) => {
        const bytes = readFileSync(file)
        sources.set(file, bytes)
        return digest(bytes)
      })
      .join('')
    const readFile = (file: string) => sources.get(file)!.toString('utf8')
    const key = digest(settings + signature)
    const path = cacheable && options.cacheDir ? join(options.cacheDir, key + '.json') : undefined
    if (cacheable) {
      const results = memory?.key === key ? memory.results : path ? load(path, key) : undefined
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
      if (path && options.cacheDir) save(options.cacheDir, path, key, results)
    }
    return results
  }

  function watch(
    files: readonly string[] | (() => readonly string[]),
    onResult: (results: LintDiagnostic[] | undefined, error?: unknown) => void,
    { interval = 250 }: { interval?: number } = {},
  ): WatchHandle {
    let last: string | undefined
    function check(): void {
      let results: LintDiagnostic[] | undefined
      let error: unknown
      try {
        results = lint(typeof files === 'function' ? files() : files)
      } catch (cause: unknown) {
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
    check(files: readonly string[] = []): Diagnostic[] {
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
