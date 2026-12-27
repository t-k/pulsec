/// <reference path="./external-deps.d.ts" />
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DiagnosticWithLocation, Node, SourceFile } from 'typescript'
import { compiler, resolveNativeCheckCBin } from '@pulsec/check/runtime'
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

function debuggerDiagnostic(fileName: string, start: number, end: number, line: number, column: number): LintDiagnostic {
  return {
    fileName, ruleId: 'no-debugger', message: 'Unexpected debugger statement.',
    start, end, line, column, fix: { start, end, text: ';' },
  }
}

function scriptKindFromFileName(ts: ReturnType<typeof compiler>, fileName: string) {
  switch (extname(fileName).toLowerCase()) {
    case '.tsx': return ts.ScriptKind.TSX
    case '.jsx': return ts.ScriptKind.JSX
    case '.js':
    case '.mjs':
    case '.cjs': return ts.ScriptKind.JS
    default: return ts.ScriptKind.TS
  }
}

export function scanDebuggerStatements(fileName: string, text: string): LintDiagnostic[] {
  if (!text.includes('debugger')) return []
  let ts: ReturnType<typeof compiler>
  try {
    ts = compiler()
  } catch (error) {
    const diagnostics = scanNativeDebuggerStatements(fileName, text)
    if (diagnostics) return diagnostics
    throw withNativeLintHint(error, 'it could not parse debugger statements')
  }
  const scriptKind = scriptKindFromFileName(ts, fileName)
  const parse = (source: string) => ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind) as SourceFile & {
    parseDiagnostics: readonly DiagnosticWithLocation[]
  }
  const original = parse(text)
  let sf = original
  // In JSX mode TypeScript can read a comparison followed by a regexp as a
  // closing tag. Separate the tokens only where the parser rejected them.
  const splits = original.parseDiagnostics
    .filter(d => d.code === 1005 && text.startsWith('</', d.start))
    .map(d => d.start + 1)
  if (splits.length) {
    const parts = splits.map((pos, i) => text.slice(splits[i - 1] ?? 0, pos))
    parts.push(text.slice(splits[splits.length - 1]))
    const retry = parse(parts.join(' '))
    if (!retry.parseDiagnostics.length) sf = retry
  }
  // TS18030 rejects optional chaining on private names without recovering syntax.
  const recovered = sf.parseDiagnostics.some(d => d.code !== 18030)
  const diagnostics: LintDiagnostic[] = []
  const kind = ts.SyntaxKind
  let shift = 0
  function visit(node: Node): void {
    if (node.kind === kind.DebuggerStatement) {
      const pos = node.getStart(sf)
      while (sf !== original && shift < splits.length && splits[shift] + shift < pos) shift++
      const start = pos - shift
      const { line, character } = original.getLineAndCharacterOfPosition(start)
      const diagnostic = debuggerDiagnostic(fileName, start, node.getEnd() - shift, line + 1, character + 1)
      // Recovery nodes are useful for diagnostics but unsafe to edit.
      if (recovered) delete diagnostic.fix
      diagnostics.push(diagnostic)
    } else node.forEachChild(visit)
  }
  visit(sf)
  return diagnostics
}

// Syntax-only lint can use the legacy engine, which also reports words in
// regexp literals. Confirm each end offset with the v2 parser.
function scanNativeDebuggerStatements(fileName: string, text: string): LintDiagnostic[] | undefined {
  const resolved = resolveNativeCheckCBin()
  if (!resolved) return undefined
  let bin = resolved
  const run = (args: string[]) => {
    const invoke = (path: string) => spawnSync(path, args, {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    })
    const result = invoke(bin)
    // A project override may decline even the synthetic single-file config.
    if (result.status !== 2 || bin !== process.env.PULSEC_CHECK_C_BIN) return result
    if (args[0] === 'lint') {
      try {
        const reports: unknown = JSON.parse(result.stdout)
        if (Array.isArray(reports) && reports.some(entry => entry?.ruleId === 'no-debugger')) return result
      } catch {
        // Retry with the bundled binary if the override declined without usable JSON.
      }
    }
    const bundled = resolveNativeCheckCBin({ env: {} })
    if (!bundled || bundled === bin) return result
    bin = bundled
    return invoke(bin)
  }
  const ext = extname(fileName).toLowerCase()
  const base = 'input' + (/^\.(?:[cm]?[jt]s|[jt]sx)$/.test(ext) ? ext : '.ts')
  const dir = mkdtempSync(join(tmpdir(), 'pulsec-debugger-'))
  try {
    const config = join(dir, 'tsconfig.json')
    // Explicit files include JS even without allowJs, which the native lint command rejects.
    writeFileSync(config, JSON.stringify({
      compilerOptions: { jsx: 'preserve', target: 'ESNext', module: 'ESNext', noLib: true },
      files: [base],
    }))
    writeFileSync(join(dir, base), text)
    const result = run(['lint', '-p', config, '--rule', 'no-debugger', '--json'])
    if (result.status !== 0 && result.status !== 1 && result.status !== 2) return undefined
    const entries: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(entries)) return undefined
    if (result.status === 2 && !entries.some(entry => entry?.ruleId === 'no-debugger')) return undefined
    if (!entries.length) return []
    const ast = run(['check', '--v2-dump-ast', '-p', config])
    let ends: Set<number> | undefined
    if (ast.status === 0) {
      try {
        const [{ nodes }] = JSON.parse(ast.stdout) as { nodes: { k: string, end: number }[] }[]
        ends = new Set(nodes.filter(node => node.k === 'KindDebuggerStatement').map(node => node.end))
      } catch {
        // Keep reported diagnostics without offering unconfirmed edits.
      }
    }
    const cache = new Map([[fileName, text]])
    const diagnostics: LintDiagnostic[] = []
    const trivia = /\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*/y
    for (const entry of entries as RawNativeDiagnostic[]) {
      if (entry?.ruleId !== 'no-debugger') continue
      const { line, column } = entry
      if (typeof line !== 'number' || typeof column !== 'number' || !Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) continue
      // The native parser counts UTF-16 columns after stripping the BOM.
      const col = line === 1 && text.startsWith('\ufeff') ? column + 1 : column
      const start = computeUtf16Start(cache, fileName, line, col)
      if (start === undefined || text.slice(start, start + 8) !== 'debugger') continue
      let next = start + 8
      trivia.lastIndex = next
      while (trivia.test(text)) next = trivia.lastIndex
      const end = text[next] === ';' ? next + 1 : start + 8
      // v2 offsets are UTF-8 bytes excluding the BOM.
      if (ends && !ends.has(Buffer.byteLength(text.slice(text.startsWith('\ufeff') ? 1 : 0, end)))) continue
      const diagnostic = debuggerDiagnostic(fileName, start, end, line, col)
      if (!ends) delete diagnostic.fix
      diagnostics.push(diagnostic)
    }
    return diagnostics
  } catch {
    return undefined
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

/** `files`・`include`・`exclude`・出力先は、書かれていた設定ファイルのフォルダを基準に絶対パスへ直して持つ。 */
interface EffectiveTsconfig {
  files?: string[]
  include?: string[]
  exclude?: string[]
  outDir?: string
  declarationDir?: string
  allowJs?: boolean
  checkJs?: boolean
}

function resolveExtends(fromFile: string, spec: string): string | null {
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const target = resolve(dirname(fromFile), spec)
    for (const candidate of [target, target + '.json', join(target, 'tsconfig.json')])
      if (isFile(candidate)) return candidate
    return null
  }
  const require = createRequire(fromFile)
  for (const candidate of [spec, spec + '.json', spec + '/tsconfig.json']) {
    try {
      const found = require.resolve(candidate)
      if (found.endsWith('.json') && isFile(found)) return found
    } catch {
      // 次の候補を試す。
    }
  }
  return null
}

/** `extends`をたどって有効な設定を読む。読めないファイルや循環があれば、対象を決められないのでnullを返す。 */
function loadTsconfig(
  tsconfigPath: string,
  rootDir = normalizeForMatch(dirname(tsconfigPath)),
  chain: readonly string[] = [],
): EffectiveTsconfig | null {
  if (chain.includes(tsconfigPath) || !isFile(tsconfigPath)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonc(readFileSync(tsconfigPath, 'utf8').replace(/^\uFEFF/, '')))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const raw = parsed as TsconfigJsonShape
  const merged: EffectiveTsconfig = {}
  const parents: unknown[] = raw.extends === undefined ? [] : Array.isArray(raw.extends) ? raw.extends : [raw.extends]
  for (const spec of parents) {
    const target = typeof spec === 'string' ? resolveExtends(tsconfigPath, spec) : null
    const parent = target && loadTsconfig(target, rootDir, [...chain, tsconfigPath])
    if (!parent) return null
    Object.assign(merged, parent)
  }
  const baseDir = normalizeForMatch(dirname(tsconfigPath))
  // `${configDir}`は、書かれた場所ではなく、最初に指定した設定ファイルのフォルダを指す。
  const absolute = (path: string) =>
    (/^\$\{configDir\}/i.test(path) ? resolve(rootDir, './' + path.slice(12)) : resolve(baseDir, path)).replace(/\\/g, '/')
  for (const key of ['files', 'include', 'exclude'] as const) {
    const value = raw[key]
    if (Array.isArray(value)) merged[key] = value.filter((p): p is string => typeof p === 'string').map(absolute)
  }
  const options = raw.compilerOptions ?? {}
  for (const key of ['outDir', 'declarationDir'] as const) {
    const value = options[key]
    if (typeof value === 'string') merged[key] = absolute(value)
  }
  for (const key of ['allowJs', 'checkJs'] as const) {
    const value = options[key]
    if (typeof value === 'boolean') merged[key] = value
  }
  return merged
}

const PACKAGE_DIRS = '(?!(?:node_modules|bower_components|jspm_packages)(?:/|$))'

/** 絶対パスに直したパターンを、TypeScriptの照合(`getSubPatternFromSpec`)と同じ意味の正規表現にする。 */
function globToRegExp(pattern: string, usage: 'include' | 'exclude'): RegExp | null {
  const parts = pattern.replace(/\/+$/, '').split('/')
  const last = parts[parts.length - 1]
  const include = usage === 'include'
  // TypeScriptは、`**`で終わるincludeを設定の誤りとして扱う。
  if (include && last === '**') return null
  if (!/[.*?]/.test(last)) parts.push('**', '*')
  let source = ''
  parts.forEach((part, index) => {
    if (part === '**') {
      source += include ? `(?:/${PACKAGE_DIRS}[^/.][^/]*)*?` : '(?:/.+?)?'
      return
    }
    if (index) source += '/'
    const body = part.replace(/[\\^$.*+?()[\]{}|]/g, (c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : '\\' + c))
    // 先頭のワイルドカードは、ドットで始まる名前と依存パッケージのフォルダに一致しない。
    if (include && /^[*?]/.test(part)) source += PACKAGE_DIRS + '(?!\\.)'
    source += body
  })
  return new RegExp(`^${source}${include ? '$' : '(?:/|$)'}`)
}

function normalizeForMatch(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

/** tsconfigの対象になるファイルと、ならないファイルに分ける。設定を読めなければnull。 */
export function partitionFilesByTsconfig(
  tsconfigPath: string,
  files: readonly string[],
): { inside: string[]; outside: string[] } | null {
  const cfg = loadTsconfig(tsconfigPath)
  if (!cfg) return null
  const allowJs = cfg.allowJs ?? cfg.checkJs ?? false
  const compile = (patterns: readonly string[], usage: 'include' | 'exclude') =>
    patterns.map((p) => globToRegExp(p, usage)).filter((rx) => rx !== null)
  const explicitFiles = new Set((cfg.files ?? []).map(normalizeForMatch))
  const rootDir = normalizeForMatch(dirname(tsconfigPath)).replace(/\\/g, '/').replace(/\/$/, '')
  const include = compile(cfg.include ?? (cfg.files ? [] : [rootDir + '/**/*']), 'include')
  const exclude = compile(
    cfg.exclude ?? [cfg.outDir, cfg.declarationDir].filter((p) => p !== undefined),
    'exclude',
  )

  function isRoot(file: string): boolean {
    const real = normalizeForMatch(file)
    const path = real.replace(/\\/g, '/')
    return (allowJs || !JS_EXT_RE.test(file)) &&
      (explicitFiles.has(real) || (include.some((rx) => rx.test(path)) && !exclude.some((rx) => rx.test(path))))
  }

  // Mirror project.c's enumerated root filter. Explicit tsconfig files always survive.
  function shadowed(file: string): boolean {
    const ext = /(?:\.tsx|\.d\.[cm]?ts)$/.exec(file)?.[0]
    if (!ext || explicitFiles.has(normalizeForMatch(file))) return false
    const stem = file.slice(0, -ext.length)
    const higher = ext === '.d.ts' ? ['.ts', '.tsx'] : [ext === '.tsx' ? '.ts' : ext.slice(2)]
    return higher.some(suffix => isFile(stem + suffix) && isRoot(stem + suffix))
  }

  const inside: string[] = []
  const outside: string[] = []
  for (const file of files) {
    const covered = isRoot(file) && !shadowed(file)
    if (covered) inside.push(file)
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
    // tsconfig自体がないときの理由は、pulsec-check-cに任せる。
    if (!partitioned && isFile(tsconfigPath)) return decline('the tsconfig, or one it extends, could not be read')
    if (partitioned) {
      insideFiles = partitioned.inside
      outsideFiles = partitioned.outside
      // 型を使うルールをtsconfig外のTypeScriptに適用できないので、減らして成功扱いにせず辞退する。
      const uncovered = typed ? outsideFiles.filter((f) => TS_EXT_RE.test(f)) : []
      if (uncovered.length) {
        // 代わりのエンジンがなく、対象が1件も含まれないなら、呼び出し側がその理由で失敗させられるように先に渡す。
        if (options.ts7FallbackOnly && !insideFiles.length && options.onOutsideProgram)
          for (const file of outsideFiles) options.onOutsideProgram(file)
        const name = relative(cwd, uncovered[0]).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
        const others = uncovered.length > 1 ? ` and ${uncovered.length - 1} more file(s) are` : ' is'
        return decline(
          `${name}${others} outside the tsconfig, so type-aware rules cannot run there (add to include or files, or pass --tsconfig)`,
        )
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
