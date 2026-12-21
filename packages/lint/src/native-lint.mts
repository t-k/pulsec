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
        if (nextCh !== ':' && nextCh !== '(') {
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

export function withNativeLintHint(error: unknown): unknown {
  if (!isTsUnavailableError(error)) return error
  if (typeof error.message === 'string' && error.message.includes('pulsec-check-c')) return error
  const hint =
    ' For built-in rules with --tsconfig on TypeScript 7, build pulsec-check-c (or unset PULSEC_LINT_NO_NATIVE).'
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

export function tryNativeLintC(
  files: readonly string[],
  options: NativeLintOptions = {},
  cwd = process.cwd(),
): LintDiagnostic[] | null {
  if (process.env.PULSEC_LINT_NO_NATIVE === '1' || process.env.PULSEC_TS_PATH) return null
  if (!options.tsconfig || options.program || options.fix) return null

  const binPath = resolveNativeCheckCBin(cwd)
  if (!binPath) return null

  const ruleNames = options.builtinRuleNames
  if (!Array.isArray(ruleNames)) return null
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
  if (ruleNames.some((name) => !supported.includes(name))) return null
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
        return null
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
    })
    if (res.error || res.signal) return null
    if (res.status === 2) return null
    if (res.status !== 0 && res.status !== 1) return null

    const trimmed = (res.stdout || '').trim()
    if (!trimmed) {
      if (res.status !== 0) return null
      nativeDiags = []
    } else {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!Array.isArray(parsed)) return null
        nativeDiags = parsed
      } catch {
        return null
      }
    }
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
    const onOutsideProgram =
      options.onOutsideProgram ??
      ((file: string) => {
        console.error(`pulsec-lint: ${file} is outside tsconfig include; linting with syntax-only rules.`)
      })
    const readFile = options.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
    for (const file of outsideFiles) {
      onOutsideProgram(file)
      if (hasNoDebugger) {
        results.push(...scanDebuggerStatements(file, readFile(file)))
      }
    }
  }

  return results
}
