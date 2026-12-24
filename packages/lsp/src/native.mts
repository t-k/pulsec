// Diagnostics of saved documents from `pulsec-check-c`, which checks the project on disk in a process
// of its own. Whatever this module cannot vouch for is declined, and a TypeScript program decides.
import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type TsTypes from 'typescript'
import { compiler, parseProject, resolveNativeCheckCBin } from '@pulsec/check/runtime'
import { strict, type Rule } from '@pulsec/lint'
import { rangeInBuffer, TextDocument, type Range } from './document.mjs'
import { pathKey } from './program.mjs'

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/i
const DECLARATION_FILE = /\.d(\.[^./]+)?\.[cm]?ts$/i
/** Terminators that LSP and TypeScript do not count alike, or that editors tend to rewrite. */
const UNUSUAL_LINE_END = /\r(?!\n)|[\u2028\u2029]/
const TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
/** Every saved state of a project adds results to its cache directory. */
const MAX_CACHED_RESULTS = 64

/** One entry of the JSON output. Lines and columns are one-based, and columns are UTF-16 code units. */
interface RawDiagnostic {
  fileName: string
  line: number
  column: number
  message: string
  code?: number
  ruleId?: string
  category?: string
  related?: unknown
}

export interface NativeTypeDiagnostic {
  /** Offsets into the document text. The checker reports no end, so it is the end of the first token. */
  start: number
  end: number
  code: number
  severity: 1 | 2 | 3 | 4
  message: string
  related: { location: { uri: string; range: Range }; message: string }[]
}

export interface NativeLintDiagnostic {
  start: number
  end: number
  ruleId: string
  message: string
  fix?: { start: number; end: number; text: string }
}

export interface NativeFindings {
  types: NativeTypeDiagnostic[]
  lint: NativeLintDiagnostic[]
}

export interface NativeRequest {
  document: TextDocument
  /** The path of the document. */
  file: string
  /** The project to type check, if any. */
  check?: string
  lint?: { tsconfig: string; rules: readonly Rule[] }
  /** The editor buffer of another file, if it is open. */
  bufferOf?: (path: string) => string | undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const isPositive = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0

const isLocated = (value: unknown): value is RawDiagnostic =>
  isRecord(value) &&
  typeof value.fileName === 'string' &&
  value.fileName !== '' &&
  isPositive(value.line) &&
  isPositive(value.column) &&
  typeof value.message === 'string'

/** The diagnostics of a completed run. Undefined when the output does not fit the exit status. */
export function parseNativeOutput(stdout: string, status: unknown): RawDiagnostic[] | undefined {
  if (status !== 0 && status !== 1) return undefined
  const text = stdout.trim()
  if (!text) return status === 0 ? [] : undefined
  let entries: unknown
  try {
    entries = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!Array.isArray(entries) || (entries.length === 0) !== (status === 0)) return undefined
  // An entry without a location concerns the project. TypeScript decides which document shows it.
  return entries.every(isLocated) ? entries : undefined
}

/** A process that the documents of one flush share. It is killed (along with any forked workers) when none of them waits any more. */
class SharedRun {
  readonly output: Promise<RawDiagnostic[] | undefined>
  private readonly controller = new AbortController()
  private users = 0

  constructor(bin: string, args: readonly string[]) {
    this.output = new Promise((settle) => {
      let settled = false
      const finish = (value: RawDiagnostic[] | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.controller.signal.removeEventListener('abort', onAbort)
        settle(value)
      }
      const detached = process.platform !== 'win32'
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(bin, args, {
          detached,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        settle(undefined)
        return
      }
      const killTree = (): void => {
        if (child.exitCode !== null || child.signalCode !== null) return
        const pid = child.pid
        try {
          if (detached && pid !== undefined) process.kill(-pid, 'SIGTERM')
          else child.kill('SIGTERM')
        } catch {
          try {
            child.kill('SIGTERM')
          } catch {
            // Already exited.
          }
        }
        if (detached && pid !== undefined) {
          const force = setTimeout(() => {
            try {
              process.kill(-pid, 'SIGKILL')
            } catch {
              // Process group already gone.
            }
          }, 500)
          force.unref()
        }
      }
      const onAbort = (): void => {
        killTree()
        finish(undefined)
      }
      this.controller.signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        killTree()
        finish(undefined)
      }, TIMEOUT_MS)
      timer.unref()

      const chunks: Buffer[] = []
      let totalBytes = 0
      child.stdout?.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_OUTPUT_BYTES) {
          killTree()
          finish(undefined)
          return
        }
        chunks.push(chunk)
      })
      child.on('error', () => finish(undefined))
      child.on('close', (code, signal) => {
        if (signal !== null || code === null) {
          finish(undefined)
          return
        }
        finish(parseNativeOutput(Buffer.concat(chunks).toString('utf8'), code))
      })
    })
  }

  /** Whether everyone left, so that there will be no output. */
  get abandoned(): boolean {
    return this.controller.signal.aborted
  }

  join(): void {
    this.users++
  }

  leave(): void {
    if (--this.users === 0) this.controller.abort()
  }
}

/** Keep the newest results. Failing to do so only costs disk space. */
function prune(directory: string): void {
  try {
    const names = readdirSync(directory)
    if (names.length <= MAX_CACHED_RESULTS) return
    names
      .map((name) => {
        const path = join(directory, name)
        return { path, time: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }
      })
      .sort((a, b) => b.time - a.time)
      .slice(MAX_CACHED_RESULTS / 2)
      .forEach(({ path }) => rmSync(path, { force: true }))
  } catch {
    // It may not exist yet.
  }
}

/**
 * Where `bin` keeps results of the project between runs. The temporary directory can be writable for
 * everyone, so a directory that somebody else could have prepared is not used.
 */
export function nativeCacheDirectory(tsconfig: string, bin: string): string | undefined {
  try {
    const user = process.getuid?.()
    const base = join(tmpdir(), user === undefined ? 'pulsec-lsp' : `pulsec-lsp-${user}`)
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const info = lstatSync(base)
    if (!info.isDirectory()) return undefined
    if (user !== undefined && (info.uid !== user || (info.mode & 0o077) !== 0)) return undefined
    // The cache keys of the binary do not tell two builds of it apart.
    const { size, mtimeMs } = statSync(bin)
    const key = hash('sha256', JSON.stringify([dirname(resolve(tsconfig)), bin, size, mtimeMs]), 'hex')
    const directory = join(base, key.slice(0, 32))
    prune(directory)
    return directory
  } catch {
    return undefined
  }
}

const canonicalKey = (path: string): string => {
  try {
    return pathKey(realpathSync.native(path))
  } catch {
    return pathKey(resolve(path))
  }
}

/** Whether a path names `file`. The checker prints real paths, editors the ones they opened. */
export function fileMatcher(file: string): (path: string) => boolean {
  const wanted = canonicalKey(file)
  const known = new Map<string, boolean>()
  return (path) => {
    let same = known.get(path)
    if (same === undefined) known.set(path, (same = canonicalKey(path) === wanted))
    return same
  }
}

/** Whether the checker reads exactly this text from disk, and counts its lines as the editor does. */
function isSaved(file: string, text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff || UNUSUAL_LINE_END.test(text)) return false
  try {
    return readFileSync(file).equals(Buffer.from(text))
  } catch {
    return false
  }
}

/**
 * The root files of a project, as TypeScript determines them. Undefined when its configuration has
 * errors. The checker does not tell which files it looked at, and silence about a file that is not
 * part of the project must not pass for a clean result.
 */
function rootFiles(tsconfig: string): Set<string> | undefined {
  try {
    const { rootNames, options, configFileParsingDiagnostics } = parseProject([], { tsconfig })
    if (configFileParsingDiagnostics?.length) return undefined
    // The native checker always excludes `outDir`, whereas TypeScript keeps files under `outDir`
    // when `exclude` is explicitly specified. Never vouch for files under `outDir`.
    const outKey = typeof options?.outDir === 'string' && options.outDir ? canonicalKey(options.outDir) : undefined
    const outPrefix = outKey ? (outKey.endsWith(sep) ? outKey : `${outKey}${sep}`) : undefined
    const roots = new Set<string>()
    for (const name of rootNames) {
      const key = canonicalKey(name)
      if (outKey && (key === outKey || key.startsWith(outPrefix!))) continue
      roots.add(key)
    }
    return roots
  } catch {
    return undefined
  }
}

/** The offset of a reported position, provided that the text has it. */
function offsetOf(document: TextDocument, { line, column }: RawDiagnostic): number | undefined {
  const position = { line: line - 1, character: column - 1 }
  const offset = document.offsetAt(position)
  const actual = document.positionAt(offset)
  return actual.line === position.line && actual.character === position.character ? offset : undefined
}

const TOKEN = /[#@]?[\p{ID_Continue}$\u200c\u200d]+|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n]/uy

function tokenEnd(text: string, start: number): number {
  TOKEN.lastIndex = start
  return start + (TOKEN.exec(text)?.[0].length ?? 0)
}

const SEVERITY: Record<string, 1 | 2 | 3 | 4> = { error: 1, warning: 2, message: 3, suggestion: 4 }

function relatedLocations(
  entry: RawDiagnostic,
  { document, bufferOf }: NativeRequest,
  isDocument: (path: string) => boolean,
) {
  const related: NativeTypeDiagnostic['related'] = []
  for (const item of Array.isArray(entry.related) ? entry.related : []) {
    if (!isLocated(item)) continue
    const path = resolve(item.fileName)
    let target = document
    if (!isDocument(item.fileName)) {
      try {
        const raw = readFileSync(path, 'utf8')
        target = new TextDocument(pathToFileURL(path).href, 0, raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
      } catch {
        continue
      }
    }
    const start = offsetOf(target, item)
    if (start === undefined) continue
    // The checker read the file from disk, and the editor shows the location in its buffer.
    const buffer = target === document ? target.text : (bufferOf?.(path) ?? target.text)
    const range = rangeInBuffer(target.text, buffer, start, tokenEnd(target.text, start))
    if (!range) continue
    related.push({ location: { uri: target.uri, range }, message: item.message })
  }
  return related
}

const builtinRules: ReadonlySet<Rule> = new Set(strict)

/**
 * Which node starting at a reported position a rule means. Rules that are missing here report an
 * expression that shares its start with others, so only its first token is certain.
 */
function reportedNodes(ts: typeof TsTypes): Record<string, ((node: TsTypes.Node) => boolean) | undefined> {
  return {
    'no-debugger': ts.isDebuggerStatement,
    'no-floating-promises': ts.isExpressionStatement,
    'await-thenable': ts.isAwaitExpression,
    'switch-exhaustiveness-check': (node) => ts.isSwitchStatement(node.parent) && node.parent.expression === node,
  }
}

/** Adds the ends and the fixes that the checker leaves out. This needs a syntax tree, but no program. */
function lintLocator(file: string, text: string, rules: readonly Rule[]) {
  const ts = compiler()
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const nodes = reportedNodes(ts)
  function find(node: TsTypes.Node, start: number, matches: (node: TsTypes.Node) => boolean): TsTypes.Node | undefined {
    if (start < node.pos || start >= node.end) return undefined
    if (node !== source && node.getStart(source) === start && matches(node)) return node
    return ts.forEachChild(node, (child) => find(child, start, matches))
  }
  return (ruleId: string, message: string, start: number): NativeLintDiagnostic | undefined => {
    const rule = rules.find(({ name }) => name === ruleId)
    if (!rule) return undefined
    const matches = nodes[ruleId]
    if (!matches) return { start, end: tokenEnd(text, start), ruleId, message }
    const node = find(source, start, matches)
    if (!node) return undefined
    const fix = 'match' in rule ? rule.fix?.(node) : undefined
    return {
      start,
      end: node.end,
      ruleId,
      message,
      ...(fix === undefined ? {} : { fix: typeof fix === 'string' ? { start, end: node.end, text: fix } : fix }),
    }
  }
}

/** The binary, unless the environment asks for TypeScript. The variables are those of the command line tools. */
function nativeBinary({ check, lint }: NativeRequest): string | undefined {
  const { env } = process
  if (env.PULSEC_TS_PATH) return undefined
  if (check !== undefined && env.PULSEC_CHECK_NO_NATIVE === '1') return undefined
  if (lint && env.PULSEC_LINT_NO_NATIVE === '1') return undefined
  return resolveNativeCheckCBin(process.cwd()) ?? undefined
}

const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start

export class NativeChecker {
  /**
   * What was started in the current turn of the event loop. A later request must not share it: the
   * process may have read files that have changed since.
   */
  private readonly runs = new Map<string, SharedRun>()
  private readonly roots = new Map<string, Set<string> | undefined>()
  private forgetting = false

  /**
   * Undefined, at once or later, means that a program has to be asked. `signal` ends the wait, and the
   * process when no other request shares it.
   */
  inspect(request: NativeRequest, signal: AbortSignal): Promise<NativeFindings | undefined> | undefined {
    const { document, file, check, lint } = request
    if (signal.aborted || !TYPESCRIPT_FILE.test(file) || DECLARATION_FILE.test(file)) return undefined
    if (lint && !lint.rules.every((rule) => builtinRules.has(rule))) return undefined
    if (!isSaved(file, document.text)) return undefined
    const bin = nativeBinary(request)
    if (!bin) return undefined
    // The processes work while TypeScript determines the root files.
    const none = Promise.resolve<RawDiagnostic[]>([])
    const checking = check === undefined ? undefined : this.start(bin, 'check', check)
    const linting =
      lint && this.start(bin, 'lint', lint.tsconfig, '--rule', lint.rules.map(({ name }) => name).join(','))
    const runs = [checking, linting].filter((run) => run !== undefined)
    const leave = (): void => runs.forEach((run) => run.leave())
    const key = canonicalKey(file)
    if (![check, lint?.tsconfig].every((tsconfig) => tsconfig === undefined || this.rootsOf(tsconfig)?.has(key))) {
      leave()
      return undefined
    }
    return new Promise((settle) => {
      const stop = (): void => {
        leave()
        settle(undefined)
      }
      signal.addEventListener('abort', stop, { once: true })
      void Promise.all([checking?.output ?? none, linting?.output ?? none]).then(([types, reports]) => {
        if (signal.aborted) return
        signal.removeEventListener('abort', stop)
        try {
          settle(types && reports && this.findings(request, types, reports))
        } catch {
          settle(undefined)
        }
      })
    })
  }

  private findings(
    request: NativeRequest,
    types: readonly RawDiagnostic[],
    reports: readonly RawDiagnostic[],
  ): NativeFindings | undefined {
    const { document, file, lint } = request
    // Otherwise the processes may have seen another text.
    if (!isSaved(file, document.text)) return undefined
    const isDocument = fileMatcher(file)
    const findings: NativeFindings = { types: [], lint: [] }
    for (const entry of types) {
      if (!isDocument(entry.fileName)) continue
      const start = offsetOf(document, entry)
      if (start === undefined || !Number.isInteger(entry.code)) return undefined
      findings.types.push({
        start,
        end: tokenEnd(document.text, start),
        code: entry.code!,
        severity: SEVERITY[entry.category ?? 'error'] ?? 1,
        message: entry.message,
        related: relatedLocations(entry, request, isDocument),
      })
    }
    let locate: ReturnType<typeof lintLocator> | undefined
    for (const entry of reports) {
      if (!isDocument(entry.fileName)) continue
      const start = offsetOf(document, entry)
      if (start === undefined || typeof entry.ruleId !== 'string') return undefined
      locate ??= lintLocator(file, document.text, lint?.rules ?? [])
      const found = locate(entry.ruleId, entry.message, start)
      if (!found) return undefined
      findings.lint.push(found)
    }
    findings.types.sort(byStart)
    findings.lint.sort((a, b) => byStart(a, b) || a.end - b.end)
    return findings
  }

  private start(bin: string, command: 'check' | 'lint', tsconfig: string, ...options: string[]): SharedRun {
    const args = [command, '-p', tsconfig, '--json', ...options]
    const key = JSON.stringify([bin, args])
    let run = this.runs.get(key)
    if (!run || run.abandoned) {
      const directory = nativeCacheDirectory(tsconfig, bin)
      run = new SharedRun(bin, directory === undefined ? args : [...args, '--cache-dir', directory])
      this.runs.set(key, run)
      this.forgetSoon()
    }
    run.join()
    return run
  }

  private rootsOf(tsconfig: string): Set<string> | undefined {
    if (!this.roots.has(tsconfig)) {
      this.roots.set(tsconfig, rootFiles(tsconfig))
      this.forgetSoon()
    }
    return this.roots.get(tsconfig)
  }

  private forgetSoon(): void {
    if (this.forgetting) return
    this.forgetting = true
    queueMicrotask(() => {
      this.forgetting = false
      this.runs.clear()
      this.roots.clear()
    })
  }
}
