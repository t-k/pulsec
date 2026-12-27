/// <reference path="./external-deps.d.ts" />
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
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

/** 直前がこの記号なら、改行を挟んでも式や型の途中なので、文は始まらない。 */
const CONTINUES_AFTER = new Set(['=', '*', '/', '%', '&', '|', '^', '~', '?', ',', '<', '+', '-', '=>', '@', '#', '.'])
/** `class`などの宣言の本体ではなく、見出しの中の型や式の`{`になる、直前の語と記号。 */
const HEADER_BRACE_PREV = new Set(['<', ',', '(', '[', '|', '&', '=', ':', '?', '=>', 'extends'])
/** この直後の`{`は、文を含むブロックではない。 */
const NON_BLOCK_BRACE_PREV = new Set([
  ...'=(,[?|&+-!~<*/%^'.split(''),
  ...['return', 'throw', 'case', 'in', 'of', 'instanceof', 'typeof', 'delete', 'yield', 'await', 'new'],
  ...['default', 'extends', 'as', 'satisfies', 'is', 'keyof', 'import', 'export', 'type', 'with', '...'],
])
const DECLARATION_BODIES = new Set(['class', 'interface', 'enum'])
const HEADER_PAREN_PREV = new Set(['if', 'while', 'for', 'with'])

/** 開いている括弧。`{`は、文を含む`block`、`${`の`template`、それ以外の`members`に分ける。 */
interface OpenBracket {
  kind: 'paren' | 'header-paren' | 'bracket' | 'block' | 'members' | 'template'
  /** この括弧の直下で、まだ本体の`{`が来ていない`class`・`interface`・`enum`があるか。 */
  pendingBodies: ('declaration' | 'expression')[]
  forHeader?: boolean
  pendingFunctionExpression?: boolean
  closesStatement?: boolean
  /** この括弧の直下で、`case`・`default`・ラベルの終わりまでに残る`:`の数。`case`の中の三項演算子の分を含む。 */
  pendingColons: number
  /** `=>`の後の`{`なら、直下で報告した診断。関数型の戻り値の型だと後で分かったら、修正を取り消す。 */
  afterArrow?: LintDiagnostic[]
  /** `afterArrow`の`{`の直下に、`name:`の形があったか。 */
  labelled?: boolean
}

/**
 * 位置がJSXのテキストに含まれ得るか。テキストは`{}<>`を含まないので、含まれるなら、前後で最も近いこの4文字は
 * 必ず、前がタグか`{…}`の終わり、後ろがタグか`{…}`の始まりになる。文でも同じ形になることはある。
 */
function mayBeJsxText(text: string, start: number, end: number): boolean {
  let p = start - 1
  while (p >= 0 && !'{}<>'.includes(text[p])) p--
  if (p < 0 || (text[p] !== '}' && (text[p] !== '>' || text[p - 1] === '='))) return false
  let n = end
  while (n < text.length && !'{}<>'.includes(text[n])) n++
  return n < text.length && (text[n] === '<' || text[n] === '{')
}

/**
 * TypeScriptなしで`debugger`文を探す。文の境界に続かないもの、直後が`;`・`}`・改行・終端でないもの、クラス本体や
 * importの`{`の直下にあるものは文ではないので報告しない。文と言い切れないものは、`fix`を付けずに報告だけする。
 */
export function scanDebuggerStatements(fileName: string, text: string): LintDiagnostic[] {
  if (!text.includes('debugger')) return []
  const diagnostics: LintDiagnostic[] = []
  const mayHaveJsx = /\.[jt]sx$/i.test(fileName)
  const openingTag = /<([\p{ID_Continue}$.:-]*)(?=[\s>])/uy
  const closingTag = /<\/\s*([\p{ID_Continue}$.:-]*)\s*>/uy
  const tags: { name: string; depth: number }[] = []
  const len = text.length
  let i = 0
  let line = 1
  let lineStart = 0
  // 閉じていないテンプレートや対応しない括弧があれば、途中から読み違えているので、修正を付けない。
  let desynced = false

  if (len > 0 && text.charCodeAt(0) === 0xfeff) {
    i = 1
  }
  if (i + 1 < len && text[i] === '#' && text[i + 1] === '!') {
    i += 2
    while (i < len && !isLineTerminator(text[i])) i++
  }

  /** 直前のトークン。語か記号そのもので、文字列・テンプレート・正規表現・数値は`literal`、先頭は空。 */
  let prev = ''
  let prevLine = 1
  let prevIsWord = false
  let prevIsProperty = false
  let forAwait = false
  let ofOperator = false
  let prevWasDot = false
  /** 直前の`:`が、`case`・`default`・ラベルの終わりか。 */
  let statementColon = false
  /** 直前の`)`が、`if`・`while`・`for`・`with`の条件の終わりか。 */
  let headerClosed = false
  let closedBlock = false
  let asyncExpression = false
  const root: OpenBracket = { kind: 'block', pendingBodies: [], pendingColons: 0 }
  const stack: OpenBracket[] = [root]
  const top = (): OpenBracket => stack[stack.length - 1]

  function token(value: string, isWord = false): void {
    forAwait = value === 'await' && prev === 'for' && !prevIsProperty
    ofOperator = value === 'of' && !prevWasDot && !!top().forHeader &&
      (prevIsProperty || (prev !== 'const' && prev !== 'let' && prev !== 'var')) &&
      (prevIsWord || prev === ']' || prev === '}' || prev === ')')
    if (ofOperator || value === ';') top().forHeader = false
    prev = value
    prevLine = line
    prevIsProperty = isWord && prevWasDot
    prevIsWord = isWord
    prevWasDot = false
    statementColon = false
    headerClosed = false
    closedBlock = false
  }

  function open(kind: OpenBracket['kind']): void {
    stack.push({ kind, pendingBodies: [], pendingColons: 0 })
  }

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
        token('literal')
        return
      }
      if (ch === '$' && i + 1 < len && text[i + 1] === '{') {
        i += 2
        token('(')
        open('template')
        return
      }
      if (isLineTerminator(ch)) {
        advanceNewline()
      } else {
        i++
      }
    }
    desynced = true
  }

  /** 次のトークンの位置(なければ`len`)と、そこまでに改行があるか。 */
  function peekNext(pos: number): { pos: number; newline: boolean } {
    let p = pos
    let newline = false
    while (p < len) {
      const ch = text[p]
      if (isLineTerminator(ch)) {
        newline = true
        p++
      } else if (isWhitespace(ch)) {
        p++
      } else if (ch === '/' && text[p + 1] === '/') {
        while (p < len && !isLineTerminator(text[p])) p++
      } else if (ch === '/' && text[p + 1] === '*') {
        const close = text.indexOf('*/', p + 2)
        const stop = close < 0 ? len : close + 2
        for (; p < stop; p++) if (isLineTerminator(text[p])) newline = true
      } else break
    }
    return { pos: p, newline }
  }

  /** 今の位置から文が始まり得るか。 */
  function atStatementStart(): boolean {
    if (top().kind !== 'block' || prevWasDot) return false
    if (prev === ':') return statementColon
    if (prev === '' || prev === ';' || prev === '{' || prev === '}' || prev === ')') return true
    if (prevIsWord && (prev === 'else' || prev === 'do')) return true
    return prevLine !== line && !CONTINUES_AFTER.has(prev)
  }

  function braceKind(): OpenBracket['kind'] {
    const parent = top()
    if (parent.pendingBodies.length && !HEADER_BRACE_PREV.has(prev)) {
      parent.pendingBodies.pop()
      return 'members'
    }
    if (prev === ':') return statementColon ? 'block' : 'members'
    if (prev === '{') return parent.kind === 'block' ? 'block' : 'members'
    return NON_BLOCK_BRACE_PREV.has(prev) ? 'members' : 'block'
  }

  function expressionAllowed(): boolean {
    if (prevWasDot || prevIsProperty) return false
    if (ofOperator) return true
    if (prevIsWord) return REGEX_PREV_KEYWORDS.has(prev)
    if (prev === ')') return headerClosed
    if (prev === '}') return closedBlock
    return prev !== 'literal' && prev !== ']'
  }

  function regexAllowed(): boolean {
    if (prev === '<' && tags.at(-1)?.depth === stack.length) {
      closingTag.lastIndex = i - 2
      const close = closingTag.exec(text)
      if (close && mayBeJsxText(text, i - 2, i - 2)) {
        if (tags.pop()?.name !== close[1]) desynced = true
        return false
      }
    }
    return expressionAllowed()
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
      let closed = false
      while (i < len) {
        if (text[i] === '*' && i + 1 < len && text[i + 1] === '/') {
          i += 2
          closed = true
          break
        }
        if (isLineTerminator(text[i])) advanceNewline()
        else i++
      }
      if (!closed) desynced = true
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
        if (c === '\n' || c === '\r') break
        // U+2028とU+2029は文字列の中に書けるが、行は数える。
        if (isLineTerminator(c)) advanceNewline()
        else i++
      }
      token('literal')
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
      i++
      if (!regexAllowed()) {
        token('/')
        continue
      }
      let inClass = false
      while (i < len) {
        const c = text[i]
        if (isLineTerminator(c)) break
        if (c === '\\') {
          i++
          if (i < len && !isLineTerminator(text[i])) i++
          continue
        }
        i++
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          while (i < len && isIdentPart(text[i])) i++
          break
        }
      }
      token('literal')
      continue
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const start = i
      i++
      while (i < len && isIdentPart(text[i])) i++
      const word = text.slice(start, i)
      const starts = atStatementStart()
      const scope = top()
      // Keep the body a statement scope even when its closing brace ends an expression.
      const expressionPosition = !prevWasDot && (
        (prev === ':' && !statementColon) || prev === '>' || prev === '=>' ||
        (NON_BLOCK_BRACE_PREV.has(prev) && prev !== 'default' && prev !== 'export' &&
          !(prev === 'return' && prevLine !== line))
      )
      if (word === 'function' && (expressionPosition || (prev === 'async' && asyncExpression && prevLine === line)))
        scope.pendingFunctionExpression = true
      asyncExpression = word === 'async' && expressionPosition
      if (word === 'debugger' && starts) {
        const next = peekNext(i)
        const nextCh = text[next.pos] ?? ''
        const ended = nextCh === '' || nextCh === ';' || nextCh === '}' || next.newline
        // `:`、`=`、`?`、`,`が続くのは、プロパティやメンバーの名前だけで、文ではない。
        if (ended && (nextCh === '' || !':=?,'.includes(nextCh))) {
          const end = nextCh === ';' ? next.pos + 1 : i
          // 直後の`(`は、次の文かメソッドの引数かを区別できない。
          const certain = !scope.labelled && nextCh !== '(' && !(mayHaveJsx && mayBeJsxText(text, start, i))
          const diagnostic: LintDiagnostic = {
            fileName,
            ruleId: 'no-debugger',
            message: 'Unexpected debugger statement.',
            start,
            end,
            line,
            column: start - lineStart + 1,
            ...(certain ? { fix: { start, end, text: ';' } } : {}),
          }
          diagnostics.push(diagnostic)
          scope.afterArrow?.push(diagnostic)
        }
      } else if (!prevWasDot && scope.kind === 'block') {
        const nextCh = text[peekNext(i).pos] ?? ''
        if (DECLARATION_BODIES.has(word)) {
          if (nextCh === '{' || (word === 'class' && nextCh === '<') || (nextCh !== '' && isIdentStart(nextCh))) {
            scope.pendingBodies.push(word === 'class' && !expressionPosition ? 'declaration' : 'expression')
          }
        } else if (word === 'case' || (word === 'default' && nextCh === ':')) scope.pendingColons = 1
        else if (starts && (nextCh === ':' || nextCh === '?')) {
          if (nextCh === ':') scope.pendingColons = 1
          // `=> { name: string }`は、ラベル付きの文より、関数型の戻り値の型であることが多い。
          if (scope.afterArrow && (nextCh === ':' || text[peekNext(i).pos + 1] === ':')) {
            scope.labelled = true
            for (const d of scope.afterArrow) delete d.fix
          }
        }
      } else if (!prevWasDot && word === 'class') {
        // 引数やプロパティの値になるクラス式。
        const nextCh = text[peekNext(i).pos] ?? ''
        if (nextCh === '{' || nextCh === '<' || (nextCh !== '' && isIdentStart(nextCh))) scope.pendingBodies.push('expression')
      }
      token(word, true)
      continue
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      i++
      while (i < len && (isIdentPart(text[i]) || text[i] === '.')) i++
      token('literal')
      continue
    }

    // Property access dot (`.` or `?.`, not `...`)
    if (ch === '.') {
      if (text[i + 1] === '.' && text[i + 2] === '.') {
        i += 3
        token('...')
      } else {
        i++
        token('.')
        prevWasDot = true
      }
      continue
    }
    if (ch === '?' && text[i + 1] === '.' && !(text[i + 2] >= '0' && text[i + 2] <= '9')) {
      i += 2
      token('.')
      prevWasDot = true
      continue
    }

    if (ch === '#' && prevWasDot) {
      i++
      continue
    }
    if (ch === '<' && mayHaveJsx && (expressionAllowed() || tags.at(-1)?.depth === stack.length)) {
      openingTag.lastIndex = i
      const tag = openingTag.exec(text)
      if (tag) tags.push({ name: tag[1], depth: stack.length })
    }
    i++
    if (ch === '(') {
      const header = forAwait || (prevIsWord && !prevIsProperty && HEADER_PAREN_PREV.has(prev))
      const forHeader = forAwait || (header && prev === 'for')
      token(ch)
      open(header ? 'header-paren' : 'paren')
      if (forHeader) top().forHeader = true
    } else if (ch === '[') {
      token(ch)
      open('bracket')
    } else if (ch === '{') {
      const parent = top()
      // A heritage function owns its body before the enclosing class consumes its brace.
      const functionBody = parent.pendingFunctionExpression && prev === ')'
      const classDeclaration = !functionBody && parent.pendingBodies.at(-1) === 'declaration' && !HEADER_BRACE_PREV.has(prev)
      const kind = functionBody ? 'block' : braceKind()
      const functionExpression = parent.pendingFunctionExpression && kind === 'block'
      if (functionExpression) parent.pendingFunctionExpression = false
      const afterArrow = kind === 'block' && prev === '=>'
      token(ch)
      open(kind)
      if (functionExpression) top().closesStatement = false
      if (classDeclaration) top().closesStatement = true
      if (afterArrow) top().afterArrow = []
    } else if (ch === ')' || ch === ']') {
      const kind = top().kind
      const matched = ch === ')' ? kind === 'paren' || kind === 'header-paren' : kind === 'bracket'
      if (matched) stack.pop()
      else desynced = true
      token(ch)
      headerClosed = kind === 'header-paren'
    } else if (ch === '}') {
      // JSXのテキストに片方だけの括弧があっても、次の`}`で元の深さに戻す。
      while (top().kind === 'paren' || top().kind === 'header-paren' || top().kind === 'bracket') {
        stack.pop()
        desynced = true
      }
      if (stack.length === 1) {
        desynced = true
        token(ch)
        continue
      }
      const { kind, closesStatement } = stack.pop()!
      if (kind === 'template') {
        scanTemplateContinuation()
        continue
      }
      token(ch)
      closedBlock = closesStatement ?? (kind === 'block')
    } else if (ch === ':') {
      const scope = top()
      const ends = scope.pendingColons === 1
      if (scope.pendingColons) scope.pendingColons--
      token(ch)
      statementColon = ends
    } else if (ch === '?') {
      if (text[i] === '?') i++
      else if (top().pendingColons) top().pendingColons++
      token(ch)
    } else if (ch === ';') {
      top().pendingBodies.length = 0
      top().pendingFunctionExpression = false
      token(ch)
    } else if ((ch === '+' || ch === '-') && text[i] === ch) {
      i++
      // Only a postfix update ends an expression before division.
      const postfix = prevLine === line && (prevIsWord || prev === ')' || prev === ']') && !regexAllowed()
      token(postfix ? 'literal' : ch)
    } else if (ch === '=' && text[i] === '>') {
      i++
      token('=>')
    } else token(ch)
  }

  if (desynced || stack.length !== 1) for (const d of diagnostics) delete d.fix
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
