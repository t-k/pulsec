/// <reference path="./external-deps.d.ts" />
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveNativeCheckCBin } from '@pulsec/check/runtime'
import type { Edit } from './fix.mjs'

export interface LintDiagnostic {
  fileName: string
  ruleId: string
  message: string
  start: number
  end: number
  line: number
  column: number
  fix?: Edit
}

export interface NativeLintOptions {
  tsconfig?: string
  program?: unknown
  fix?: boolean
  cacheDir?: string
  builtinRuleNames?: readonly string[]
  ts7FallbackOnly?: boolean
  onOutsideProgram?: (file: string) => void
  /** pulsec-check-cを使えなかった理由を受け取る。「pulsec-check-cは」に続く英語の節で渡す。 */
  onDecline?: (reason: string, details?: readonly string[]) => void
  /** pulsec-check-cが実際に走って結果を返したときに、そのパスを受け取る。 */
  onNativeRun?: (binPath: string) => void
  readFile?: (file: string) => string
}

interface TsErrorLike extends Error {
  code?: string
  foundVersion?: string
  resolvedPath?: string
}

interface TsconfigJsonShape {
  extends?: unknown
  files?: unknown
  include?: unknown
  exclude?: unknown
  compilerOptions?: {
    allowJs?: unknown
    checkJs?: unknown
    [key: string]: unknown
  }
  [key: string]: unknown
}

const JS_EXT_RE = /\.[cm]?jsx?$/i
const TS_EXT_RE = /\.[cm]?tsx?$/i

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'yield',
  'await',
  'new',
  'else',
  'do',
  'export',
  'default',
])

const REGEX_PREV_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '!',
  '~',
  '=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '<',
  '>',
])

function isFile(p: string): boolean {
  return !!statSync(p, { throwIfNoEntry: false })?.isFile()
}

function isDirectory(p: string): boolean {
  return !!statSync(p, { throwIfNoEntry: false })?.isDirectory()
}

function resolveTsconfigPath(tsconfig?: string, cwd = process.cwd()): string | null {
  if (!tsconfig) return null
  let full = resolve(cwd, tsconfig)
  if (isDirectory(full)) full = join(full, 'tsconfig.json')
  return full
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  )
}

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0' || ch === '\ufeff'
}

export function scanDebuggerStatements(fileName: string, text: string): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = []
  const len = text.length
  let i = 0
  let line = 1
  let lineStart = 0

  if (len > 0 && text.charCodeAt(0) === 0xfeff) {
    i = 1
  }
  if (i + 1 < len && text[i] === '#' && text[i + 1] === '!') {
    i += 2
    while (i < len && !isLineTerminator(text[i])) i++
  }

  let prevKind: 'start' | 'string' | 'punct-expr' | 'keyword-expr' | 'ident' | 'number' | 'close' | 'punct-other' =
    'start'
  let prevWasDot = false
  const templateBraceStack: number[] = []

  function advanceNewline(): void {
    if (text[i] === '\r' && i + 1 < len && text[i + 1] === '\n') {
      i += 2
    } else {
      i += 1
    }
    line++
    lineStart = i
  }

  function scanTemplateContinuation(): void {
    while (i < len) {
      const ch = text[i]
      if (ch === '\\') {
        i++
        if (i < len) {
          if (isLineTerminator(text[i])) advanceNewline()
          else i++
        }
        continue
      }
      if (ch === '`') {
        i++
        prevKind = 'string'
        prevWasDot = false
        return
      }
      if (ch === '$' && i + 1 < len && text[i + 1] === '{') {
        i += 2
        templateBraceStack.push(0)
        prevKind = 'punct-expr'
        prevWasDot = false
        return
      }
      if (isLineTerminator(ch)) {
        advanceNewline()
      } else {
        i++
      }
    }
  }

  function peekNextNonTrivia(pos: number): number {
    let p = pos
    while (p < len) {
      const ch = text[p]
      if (isWhitespace(ch) || isLineTerminator(ch)) {
        p++
        continue
      }
      if (ch === '/' && p + 1 < len && text[p + 1] === '/') {
        p += 2
        while (p < len && !isLineTerminator(text[p])) p++
        continue
      }
      if (ch === '/' && p + 1 < len && text[p + 1] === '*') {
        p += 2
        while (p + 1 < len && !(text[p] === '*' && text[p + 1] === '/')) p++
        p = p + 1 < len ? p + 2 : len
        continue
      }
      return p
    }
    return -1
  }

  while (i < len) {
    const ch = text[i]

    if (isLineTerminator(ch)) {
      advanceNewline()
      continue
    }
    if (isWhitespace(ch)) {
      i++
      continue
    }

    // Comments
    if (ch === '/' && i + 1 < len && text[i + 1] === '/') {
      i += 2
      while (i < len && !isLineTerminator(text[i])) i++
      continue
    }
    if (ch === '/' && i + 1 < len && text[i + 1] === '*') {
      i += 2
      while (i < len) {
        if (text[i] === '*' && i + 1 < len && text[i + 1] === '/') {
          i += 2
          break
        }
        if (isLineTerminator(text[i])) advanceNewline()
        else i++
      }
      continue
    }

    // Strings
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      while (i < len) {
        const c = text[i]
        if (c === '\\') {
          i++
          if (i < len) {
            if (isLineTerminator(text[i])) advanceNewline()
            else i++
          }
          continue
        }
        if (c === quote) {
          i++
          break
        }
        if (isLineTerminator(c)) {
          advanceNewline()
          break
        }
        i++
      }
      prevKind = 'string'
      prevWasDot = false
      continue
    }

    // Template literal
    if (ch === '`') {
      i++
      scanTemplateContinuation()
      continue
    }

    // Regex literal vs division
    if (ch === '/') {
      if (prevKind === 'start' || prevKind === 'punct-expr' || prevKind === 'keyword-expr') {
        i++
        let inClass = false
        while (i < len) {
          const c = text[i]
          if (c === '\\') {
            i += 2
            continue
          }
          if (c === '[') {
            inClass = true
            i++
            continue
          }
          if (c === ']') {
            inClass = false
            i++
            continue
          }
          if (c === '/' && !inClass) {
            i++
            while (i < len && isIdentPart(text[i])) i++
            break
          }
          if (isLineTerminator(c)) break
          i++
        }
        prevKind = 'string'
        prevWasDot = false
        continue
      }
      i++
      prevKind = 'punct-expr'
      prevWasDot = false
      continue
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const identStart = i
      const identLine = line
      const identLineStart = lineStart
      i++
      while (i < len && isIdentPart(text[i])) i++
      const word = text.slice(identStart, i)
      if (word === 'debugger' && !prevWasDot) {
        const nextPos = peekNextNonTrivia(i)
        const nextCh = nextPos >= 0 ? text[nextPos] : ''
        // 後ろに`:`、`(`、`=`、`?`、`,`が続くのは、プロパティやクラスのメンバーの名前だけで、文ではない。
        if (nextCh === '' || !':(=?,'.includes(nextCh)) {
          const end = nextCh === ';' ? nextPos + 1 : i
          diagnostics.push({
            fileName,
            ruleId: 'no-debugger',
            message: 'Unexpected debugger statement.',
            start: identStart,
            end,
            line: identLine,
            column: identStart - identLineStart + 1,
            fix: { start: identStart, end, text: ';' },
          })
        }
      }
      prevKind = REGEX_PREV_KEYWORDS.has(word) ? 'keyword-expr' : 'ident'
      prevWasDot = false
      continue
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      i++
      while (i < len && (isIdentPart(text[i]) || text[i] === '.')) i++
      prevKind = 'number'
      prevWasDot = false
      continue
    }

    // Template expression braces
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++
      i++
      prevKind = 'punct-expr'
      prevWasDot = false
      continue
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop()
        i++
        scanTemplateContinuation()
        continue
      }
      templateBraceStack[templateBraceStack.length - 1]--
      i++
      prevKind = 'close'
      prevWasDot = false
      continue
    }

    // Property access dot (`.` or `?.`, not `...`)
    if (ch === '.') {
      if (i + 2 < len && text[i + 1] === '.' && text[i + 2] === '.') {
        i += 3
        prevKind = 'punct-expr'
        prevWasDot = false
      } else {
        i++
        prevKind = 'punct-other'
        prevWasDot = true
      }
      continue
    }
    if (
      ch === '?' &&
      i + 1 < len &&
      text[i + 1] === '.' &&
      !(i + 2 < len && text[i + 2] >= '0' && text[i + 2] <= '9')
    ) {
      i += 2
      prevKind = 'punct-other'
      prevWasDot = true
      continue
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      i++
      prevKind = 'close'
      prevWasDot = false
      continue
    }

    i++
    prevKind = REGEX_PREV_PUNCT.has(ch) ? 'punct-expr' : 'punct-other'
    prevWasDot = false
  }

  return diagnostics
}

export function isTsUnavailableError(error: unknown): error is TsErrorLike {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as TsErrorLike).code
  return code === 'TYPESCRIPT_UNSUPPORTED_VERSION' || code === 'TYPESCRIPT_REQUIRED'
}

/** TypeScriptのJavaScript APIがないときのエラーに、pulsec-check-cも使えなかった理由を足す。 */
export function withNativeLintHint(error: unknown, reason?: string): unknown {
  if (!isTsUnavailableError(error)) return error
  if (typeof error.message === 'string' && error.message.includes('pulsec-check-c')) return error
  const hint = reason
    ? ` pulsec-check-c can run the built-in rules without it, but ${reason}.`
    : ' pulsec-check-c can run the built-in rules without it on files of a project with a tsconfig.'
  const next = new Error(error.message + hint) as TsErrorLike
  next.code = error.code
  if (error.foundVersion) next.foundVersion = error.foundVersion
  if (error.resolvedPath) next.resolvedPath = error.resolvedPath
  return next
}

function stripJsonc(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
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

function loadTsconfig(tsconfigPath: string, depth = 0): TsconfigJsonShape | null {
  if (depth > 8 || !isFile(tsconfigPath)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonc(readFileSync(tsconfigPath, 'utf8').replace(/^\uFEFF/, '')))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const cfg = parsed as TsconfigJsonShape
  if (typeof cfg.extends === 'string' && (cfg.extends.startsWith('.') || isAbsolute(cfg.extends))) {
    const baseDir = dirname(tsconfigPath)
    let extPath = resolve(baseDir, cfg.extends)
    if (!isFile(extPath) && !extPath.endsWith('.json') && isFile(extPath + '.json')) {
      extPath = extPath + '.json'
    } else if (isDirectory(extPath) && isFile(join(extPath, 'tsconfig.json'))) {
      extPath = join(extPath, 'tsconfig.json')
    }
    const parent = loadTsconfig(extPath, depth + 1)
    if (parent) {
      return {
        ...parent,
        ...cfg,
        compilerOptions: { ...(parent.compilerOptions ?? {}), ...(cfg.compilerOptions ?? {}) },
      }
    }
  }
  return cfg
}

function globToRegExp(pattern: string): RegExp {
  let norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!norm.includes('*') && !norm.includes('?') && !/\.[a-z0-9]+$/i.test(norm)) {
    norm = norm.replace(/\/+$/, '') + '/**/*'
  }
  let rx = '^'
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      rx += '\\' + ch
    } else {
      rx += ch
    }
  }
  rx += '$'
  return new RegExp(rx)
}

function normalizeForMatch(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

function partitionFilesByTsconfig(
  tsconfigPath: string,
  files: readonly string[],
): { inside: string[]; outside: string[] } | null {
  const cfg = loadTsconfig(tsconfigPath)
  if (!cfg) return null
  const baseDir = normalizeForMatch(dirname(tsconfigPath))
  const allowJs = Boolean(cfg.compilerOptions?.allowJs || cfg.compilerOptions?.checkJs)
  const explicitFiles = Array.isArray(cfg.files)
    ? new Set(
        cfg.files
          .filter((f): f is string => typeof f === 'string')
          .map((f) => normalizeForMatch(resolve(dirname(tsconfigPath), f))),
      )
    : null
  const includeRegexes = Array.isArray(cfg.include)
    ? cfg.include.filter((p): p is string => typeof p === 'string').map(globToRegExp)
    : null
  const excludeRegexes = Array.isArray(cfg.exclude)
    ? cfg.exclude.filter((p): p is string => typeof p === 'string').map(globToRegExp)
    : null

  const inside: string[] = []
  const outside: string[] = []

  for (const file of files) {
    if (JS_EXT_RE.test(file) && !allowJs) {
      outside.push(file)
      continue
    }
    const real = normalizeForMatch(file)
    if (explicitFiles && explicitFiles.has(real)) {
      inside.push(file)
      continue
    }
    const rel = relative(baseDir, real).replace(/\\/g, '/')
    const inBase = rel !== '' && !rel.startsWith('../') && rel !== '..'
    if (includeRegexes) {
      const matched = inBase && includeRegexes.some((rx) => rx.test(rel))
      const excluded = matched && excludeRegexes && excludeRegexes.some((rx) => rx.test(rel))
      if (matched && !excluded) inside.push(file)
      else outside.push(file)
      continue
    }
    if (explicitFiles) {
      outside.push(file)
      continue
    }
    // No `files` and no `include`: default includes everything under baseDir except node_modules/exclude.
    const excluded =
      !inBase ||
      rel.split('/').includes('node_modules') ||
      (excludeRegexes && excludeRegexes.some((rx) => rx.test(rel)))
    if (!excluded) inside.push(file)
    else outside.push(file)
  }

  return { inside, outside }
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
      text = readFileSync(fileName, 'utf8')
    } catch {
      text = null
    }
    fileCache.set(fileName, text)
  }
  if (typeof text !== 'string') return undefined
  let currentLine = 1
  let offset = 0
  while (currentLine < line && offset < text.length) {
    const ch = text[offset]
    if (ch === '\r') {
      offset += text[offset + 1] === '\n' ? 2 : 1
      currentLine++
    } else if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      offset++
      currentLine++
    } else {
      offset++
    }
  }
  if (currentLine !== line) return undefined
  const start = offset + Math.max(0, column - 1)
  return start <= text.length ? start : undefined
}

interface RawNativeDiagnostic {
  fileName?: unknown
  ruleId?: unknown
  message?: unknown
  line?: unknown
  column?: unknown
  start?: unknown
  end?: unknown
}

/** 型を使うルールから外れたファイルの知らせ。1件ならそのファイル名を、複数なら件数だけを1行で書く。 */
export function describeOutsideFiles(files: readonly string[]): string {
  if (files.length === 1)
    return `pulsec-lint: ${files[0]} is outside tsconfig include; linting with syntax-only rules.`
  const hint = files.some((file) => JS_EXT_RE.test(file))
    ? 'enable allowJs if targeting .js files'
    : 'add them to include or files'
  return `pulsec-lint: skipped ${files.length} file(s) outside tsconfig program (${hint}); only syntax-only rules ran on them.`
}

/** 呼び出し側が受け取り口を渡していればファイルごとに渡し、なければ標準エラーに1行でまとめる。 */
export function reportOutsideFiles(files: readonly string[], onOutsideProgram?: (file: string) => void): void {
  if (onOutsideProgram) for (const file of files) onOutsideProgram(file)
  else if (files.length) console.error(describeOutsideFiles(files))
}

/** pulsec-check-cの標準エラーを、制御文字を除いた行に分ける。 */
function declineLines(stderr: string): string[] {
  return stderr
    .split(/[\r\n]+/)
    .map((line) => line.replace(/[\x00-\x1f\x7f]+/g, ' ').trim())
    .filter(Boolean)
}

/** pulsec-check-cが書いた行から、最初の原因を1行で取り出す。 */
function declineReason(lines: readonly string[]): string {
  if (!lines.length) return 'it declined this project without giving a reason'
  // 依存先が辞退しただけのファイルより、原因になったファイルを優先する。
  const cause = lines.find((line) => !line.includes('dependency declined')) ?? lines[0]
  const text = cause.length > 400 ? cause.slice(0, 400) + '...' : cause
  return `it declined this project: ${text}${lines.length > 1 ? ` (and ${lines.length - 1} more)` : ''}`
}

/** TypeScriptのJavaScript APIが使えないときの代替。pulsec-check-cでも動かせなければ、理由を付けて投げ直す。 */
export function nativeLintOrThrow(
  error: unknown,
  files: readonly string[],
  ruleNames: readonly string[] | null,
  options: NativeLintOptions,
): LintDiagnostic[] {
  let reason: string | undefined
  if (ruleNames) {
    const results = tryNativeLintC(files, {
      ...options,
      builtinRuleNames: ruleNames,
      ts7FallbackOnly: true,
      onDecline: (value, details) => {
        reason = value
        options.onDecline?.(value, details)
      },
    })
    if (results !== null) return results
  } else reason = 'it only runs the built-in rules'
  throw withNativeLintHint(error, reason)
}

export function tryNativeLintC(
  files: readonly string[],
  options: NativeLintOptions = {},
  cwd = process.cwd(),
): LintDiagnostic[] | null {
  function decline(reason: string, details?: readonly string[]): null {
    options.onDecline?.(reason, details)
    return null
  }
  if (process.env.PULSEC_LINT_NO_NATIVE === '1') return decline('PULSEC_LINT_NO_NATIVE=1 disables it')
  if (process.env.PULSEC_TS_PATH) return decline('PULSEC_TS_PATH disables it')
  if (options.program || options.fix) return decline('it cannot lint a given Program or apply fixes')
  if (!options.tsconfig) return decline('it needs a tsconfig and none was given or found')

  const binPath = resolveNativeCheckCBin(cwd)
  if (!binPath) return decline('its binary was not found for this platform')

  const ruleNames = options.builtinRuleNames
  if (!Array.isArray(ruleNames)) return decline('it only runs the built-in rules')
  if (ruleNames.length === 0) return []

  const hasNoDebugger = ruleNames.includes('no-debugger')
  const supported = [
    'no-debugger',
    'no-floating-promises',
    'await-thenable',
    'no-misused-promises',
    'switch-exhaustiveness-check',
    'no-unnecessary-condition',
  ]
  if (ruleNames.some((name) => !supported.includes(name))) return decline('it only runs the built-in rules')
  const typed = ruleNames.some((name) => name !== 'no-debugger')

  const resolvedFiles = Array.isArray(files) ? [...new Set(files.map((f) => resolve(cwd, f)))] : []
  const tsconfigPath = resolveTsconfigPath(options.tsconfig, cwd)

  let insideFiles = resolvedFiles
  let outsideFiles: string[] = []
  if (resolvedFiles.length > 0 && tsconfigPath) {
    const partitioned = partitionFilesByTsconfig(tsconfigPath, resolvedFiles)
    if (partitioned) {
      insideFiles = partitioned.inside
      outsideFiles = partitioned.outside
      // If an outside TS file needs type-aware checking and TS 6 might be available, let JS engine handle it.
      if (
        !options.ts7FallbackOnly &&
        typed &&
        outsideFiles.some((f) => TS_EXT_RE.test(f))
      ) {
        return decline('some files are outside the tsconfig')
      }
    }
  }

  let nativeDiags: unknown[] = []
  if (resolvedFiles.length === 0 || insideFiles.length > 0) {
    const args = ['lint', '-p', options.tsconfig, '--json']
    // recommendedと同じ組は、--ruleを省いて以前のバイナリの呼び出し方を保つ。
    if (ruleNames.length !== 2 || !hasNoDebugger || !ruleNames.includes('no-floating-promises')) {
      args.push('--rule', ruleNames.join(','))
    }
    if (options.cacheDir) {
      args.push('--cache-dir', options.cacheDir)
    }

    const res = spawnSync(binPath, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // 統計を有効にすると、辞退理由が標準エラーに文章で出なくなる。
      env: { ...process.env, PULSEC_NATIVE_STATS: '' },
    })
    if (res.error || res.signal) return decline(`it failed to run (${res.error?.message ?? res.signal})`)
    if (res.status === 2) {
      const lines = declineLines(res.stderr || '')
      return decline(declineReason(lines), lines)
    }
    if (res.status !== 0 && res.status !== 1) return decline(`it exited with status ${res.status}`)

    const trimmed = (res.stdout || '').trim()
    if (!trimmed) {
      if (res.status !== 0) return decline('it reported diagnostics without output')
      nativeDiags = []
    } else {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!Array.isArray(parsed)) return decline('it printed malformed output')
        nativeDiags = parsed
      } catch {
        return decline('it printed malformed output')
      }
    }
    options.onNativeRun?.(binPath)
  }

  const realToResolved = new Map<string, string>()
  for (const f of insideFiles) {
    realToResolved.set(f, f)
    realToResolved.set(normalizeForMatch(f), f)
  }
  const cwdReal = normalizeForMatch(cwd)
  const cwdResolved = resolve(cwd)

  const fileCache = new Map<string, string | null>()
  const results: LintDiagnostic[] = []

  for (const entry of nativeDiags) {
    if (!entry || typeof entry !== 'object') continue
    const d = entry as RawNativeDiagnostic
    let fileName = typeof d.fileName === 'string' ? resolve(cwd, d.fileName) : ''
    const realFile = fileName ? normalizeForMatch(fileName) : ''
    if (resolvedFiles.length > 0) {
      const matched = realToResolved.get(fileName) ?? realToResolved.get(realFile)
      if (!matched) continue
      fileName = matched
    } else if (realFile && cwdReal !== cwdResolved && realFile.startsWith(cwdReal + sep)) {
      fileName = join(cwdResolved, realFile.slice(cwdReal.length + 1))
    }

    const diag: Partial<LintDiagnostic> = {
      fileName,
      ruleId: String(d.ruleId ?? ''),
      message: String(d.message ?? ''),
      line: typeof d.line === 'number' ? d.line : 1,
      column: typeof d.column === 'number' ? d.column : 1,
    }
    if (typeof d.start === 'number') {
      diag.start = d.start
    } else if (fileName && typeof d.line === 'number' && typeof d.column === 'number') {
      const start = computeUtf16Start(fileCache, fileName, d.line, d.column)
      if (start !== undefined) diag.start = start
    }
    if (typeof d.end === 'number') diag.end = d.end
    results.push(diag as LintDiagnostic)
  }

  if (outsideFiles.length > 0) {
    reportOutsideFiles(outsideFiles, options.onOutsideProgram)
    const readFile = options.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
    if (hasNoDebugger)
      for (const file of outsideFiles) results.push(...scanDebuggerStatements(file, readFile(file)))
  }

  return results
}
