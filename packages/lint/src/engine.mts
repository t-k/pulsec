/// <reference path="./external-deps.d.ts" />
import { ts, compiler, compilerHost, parseProject, sourceOffset, stripBom } from '@pulsec/check/runtime'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { strict as assert } from 'node:assert'
import type TsTypes from 'typescript'
import { applyFixes, type Edit } from './fix.mjs'
import { typeQueries, isFloatingPromise, type TypeInfo, type TypeQueryFn } from './types.mjs'
import { compileMatcher } from './native.mjs'
import {
  scanDebuggerStatements,
  tryNativeLintC,
  isTsUnavailableError,
  withNativeLintHint,
  type LintDiagnostic,
} from './native-lint.mjs'

export { applyFixes }
export type { Edit, LintDiagnostic, TypeInfo }

export interface SyntaxContext {
  fileName: string
  sourceFile: TsTypes.SourceFile
  report(diagnostic: { node: TsTypes.Node; message: string; fix?: Edit | string }): void
}

export interface Context extends SyntaxContext {
  ts: { checker: TsTypes.TypeChecker | undefined; getNode<N extends TsTypes.Node>(n: N): N }
  typeOf: TypeQueryFn | undefined
  isFloatingPromise(node: TsTypes.Expression): boolean
}

export type Visitors = Record<string, ((node: TsTypes.Node) => void) | undefined>

export type ExpressionPattern = {
  type: { promiseLike: boolean } | { floating: true }
}

export interface Pattern {
  node: string
  expression?: ExpressionPattern
}

export interface CreateRuleDef {
  name: string
  typed?: boolean
  create(ctx: Context): Visitors
  match?: undefined
  message?: undefined
  fix?: undefined
}

export interface MatchRuleDef {
  name: string
  match: Pattern
  message: string
  fix?: (node: TsTypes.Node) => string | Edit | undefined
  typed?: boolean
  create?: undefined
}

export type Rule = (CreateRuleDef | MatchRuleDef) & { readonly typed: boolean }

export interface LintOptions {
  rules?: readonly Rule[]
  tsconfig?: string
  assumeValid?: boolean
  program?: TsTypes.Program
  readFile?: (path: string) => string
  onOutsideProgram?: (file: string) => void
  cacheDir?: string
  fix?: boolean
}

export interface ProjectOptions extends LintOptions {
  cacheKey?: string
  cacheDir?: string
}

export interface RuleSuiteCase {
  code: string
  errors: number
  output?: string
}

export interface RuleSuite {
  valid?: string[]
  invalid?: RuleSuiteCase[]
}

function kindOf(name: string): number {
  const kind = (compiler().SyntaxKind as unknown as Record<string, unknown>)[name]
  if (typeof kind !== 'number') throw new TypeError('Unknown syntax kind ' + name)
  return kind
}

export function defineRule(rule: CreateRuleDef | MatchRuleDef): Rule {
  if (!rule?.name || Boolean(rule.match) === (typeof rule.create === 'function'))
    throw new TypeError('Give a rule a name and either match or create')
  if (!rule.match) return Object.freeze({ ...rule, typed: rule.typed ?? true }) as Rule
  const { node, expression } = rule.match
  if (node !== 'DebuggerStatement' && node !== 'ExpressionStatement') kindOf(node)
  if (!rule.message || Object.keys(rule.match).some((k) => !['node', 'expression'].includes(k)))
    throw new TypeError('Invalid pattern or message')
  if (expression !== undefined) {
    const exprType = (expression as { type?: { promiseLike?: unknown; floating?: unknown } })?.type
    if (
      node !== 'ExpressionStatement' ||
      (typeof exprType?.promiseLike !== 'boolean' && exprType?.floating !== true) ||
      Object.keys(expression).length !== 1 ||
      Object.keys(exprType).length !== 1
    )
      throw new TypeError('Expected ExpressionStatement with expression.type.promiseLike')
  }
  return Object.freeze({ ...rule, typed: expression !== undefined }) as Rule
}

export const noDebugger: Rule = defineRule({
  name: 'no-debugger',
  match: { node: 'DebuggerStatement' },
  message: 'Unexpected debugger statement.',
  fix: () => ';',
})

export const noFloatingPromises: Rule = defineRule({
  name: 'no-floating-promises',
  match: { node: 'ExpressionStatement', expression: { type: { floating: true } } },
  message: 'Handle this promise or explicitly discard it with void.',
})

/** `await` の対象がthenableになり得るか。判断できない型はtrueに倒す。 */
function mayBeThenable(checker: TsTypes.TypeChecker, type: TsTypes.Type): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return true
  if (type.isUnion()) return type.types.some((part) => mayBeThenable(checker, part))
  if (type.flags & ts.TypeFlags.Instantiable) {
    const constraint = checker.getBaseConstraintOfType(type)
    return !constraint || constraint === type || mayBeThenable(checker, constraint)
  }
  return !!checker.getPropertyOfType(type, 'then')
}

/** 単一型要素がコールバックを受け取る`then`を持つか。 */
function isThenablePart(checker: TsTypes.TypeChecker, part: TsTypes.Type, node: TsTypes.Node): boolean {
  if (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false
  const then = checker.getPropertyOfType(part, 'then')
  if (!then) return false
  return checker
    .getTypeOfSymbolAtLocation(then, node)
    .getCallSignatures()
    .some((signature) => {
      const callback = signature.getParameters()[0]
      return (
        !!callback &&
        checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(callback, node)).getCallSignatures()
          .length > 0
      )
    })
}

/** unionの全要素がコールバックを受け取る`then`を持つか(nullishを含めばfalse)。 */
function isAlwaysThenable(checker: TsTypes.TypeChecker, node: TsTypes.Expression): boolean {
  const type = checker.getApparentType(checker.getTypeAtLocation(node))
  const parts = type.isUnion() ? type.types : [type]
  return parts.length > 0 && parts.every((part) => isThenablePart(checker, part, node))
}

/** 型（またはunionのいずれかの要素）がThenableか。 */
function containsThenable(checker: TsTypes.TypeChecker, type: TsTypes.Type, node: TsTypes.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false
  const apparent = checker.getApparentType(type)
  const parts = apparent.isUnion() ? apparent.types : [apparent]
  return parts.some((part) => isThenablePart(checker, part, node))
}

/** 関数型がThenableを返し得るか。 */
function returnsThenable(checker: TsTypes.TypeChecker, type: TsTypes.Type, node: TsTypes.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false
  const parts = type.isUnion() ? type.types : [type]
  return parts.some((part) =>
    part.getCallSignatures().some((sig) => containsThenable(checker, sig.getReturnType(), node)),
  )
}

/** 戻り値型がPromise/Thenableやany/unknownを許容するか。 */
function allowsThenableReturn(checker: TsTypes.TypeChecker, type: TsTypes.Type, node: TsTypes.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
  if (type.isUnion()) return type.types.some((part) => allowsThenableReturn(checker, part, node))
  return containsThenable(checker, type, node)
}

/** 期待型がvoid戻り値関数を期待しており、Promise返しを許容しないか。 */
function voidFunctionExpected(
  checker: TsTypes.TypeChecker,
  expected: TsTypes.Type | undefined,
  node: TsTypes.Node,
): boolean {
  if (!expected || (expected.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return false
  const parts = expected.isUnion() ? expected.types : [expected]
  if (parts.some((p) => (p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0)) return false
  let hasVoidSig = false
  for (const part of parts) {
    for (const sig of part.getCallSignatures()) {
      const ret = sig.getReturnType()
      if (allowsThenableReturn(checker, ret, node)) return false
      if ((ret.flags & ts.TypeFlags.Void) !== 0) hasVoidSig = true
    }
  }
  return hasVoidSig
}

/** オブジェクトプロパティ名から静的キー文字列を取り出す。 */
function staticPropertyName(name: TsTypes.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return undefined
}

export const awaitThenable: Rule = defineRule({
  name: 'await-thenable',
  create(ctx) {
    const checker = ctx.ts.checker!
    return {
      AwaitExpression(node) {
        const { expression } = node as TsTypes.AwaitExpression
        if (!mayBeThenable(checker, checker.getTypeAtLocation(expression)))
          ctx.report({ node, message: 'Unexpected `await` of a non-Promise (non-"Thenable") value.' })
      },
    }
  },
})

export const noMisusedPromises: Rule = defineRule({
  name: 'no-misused-promises',
  create(ctx) {
    const checker = ctx.ts.checker!
    const checked = new Set<TsTypes.Node>()
    // `&&`・`||`の左辺は常に真偽値として評価される。右辺は全体が条件の位置にあるときだけ。
    function condition(node: TsTypes.Expression, isTest: boolean): void {
      while (ts.isParenthesizedExpression(node)) node = node.expression
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
          condition(node.left, true)
          if (isTest) condition(node.right, true)
          return
        }
      }
      if (!isTest || checked.has(node)) return
      checked.add(node)
      if (isAlwaysThenable(checker, node))
        ctx.report({ node, message: 'Expected non-Promise value in a boolean conditional.' })
    }
    function checkVoidReturn(
      targetNode: TsTypes.Node,
      expected: TsTypes.Type | undefined,
      actualType: TsTypes.Type,
      place: 'argument' | 'attribute' | 'property' | 'return value' | 'variable',
    ): void {
      if (!voidFunctionExpected(checker, expected, targetNode)) return
      if (returnsThenable(checker, actualType, targetNode))
        ctx.report({
          node: targetNode,
          message: `Promise-returning function provided to ${place} where a void return was expected.`,
        })
    }
    function checkCallArgs(call: TsTypes.CallExpression | TsTypes.NewExpression): void {
      const args = call.arguments
      if (!args || args.length === 0) return
      const sig = checker.getResolvedSignature(call)
      const params = sig?.getParameters() ?? []
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (ts.isSpreadElement(arg)) continue
        let expected = checker.getContextualType(arg)
        if (!expected && params.length > 0) {
          const lastParam = params[params.length - 1]
          const lastDecl = lastParam.valueDeclaration
          const isRest = !!lastDecl && ts.isParameter(lastDecl) && !!lastDecl.dotDotDotToken
          const param = i < params.length ? params[i] : isRest ? lastParam : undefined
          if (param) {
            const pType = checker.getTypeOfSymbolAtLocation(param, arg)
            if (isRest && i >= params.length - 1) {
              const elem = checker.getIndexTypeOfType(pType, ts.IndexKind.Number)
              expected = elem
            } else {
              expected = pType
            }
          }
        }
        checkVoidReturn(arg, expected, checker.getTypeAtLocation(arg), 'argument')
      }
    }
    const test = (node: TsTypes.Node) =>
      condition((node as TsTypes.IfStatement | TsTypes.WhileStatement | TsTypes.DoStatement).expression, true)
    return {
      IfStatement: test,
      WhileStatement: test,
      DoStatement: test,
      ForStatement(node) {
        const { condition: expression } = node as TsTypes.ForStatement
        if (expression) condition(expression, true)
      },
      ConditionalExpression(node) {
        condition((node as TsTypes.ConditionalExpression).condition, true)
      },
      PrefixUnaryExpression(node) {
        const unary = node as TsTypes.PrefixUnaryExpression
        if (unary.operator === ts.SyntaxKind.ExclamationToken) condition(unary.operand, true)
      },
      BinaryExpression(node) {
        const bin = node as TsTypes.BinaryExpression
        if (bin.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          checkVoidReturn(
            bin.right,
            checker.getTypeAtLocation(bin.left),
            checker.getTypeAtLocation(bin.right),
            'variable',
          )
          return
        }
        condition(bin, false)
      },
      CallExpression(node) {
        checkCallArgs(node as TsTypes.CallExpression)
      },
      NewExpression(node) {
        checkCallArgs(node as TsTypes.NewExpression)
      },
      VariableDeclaration(node) {
        const decl = node as TsTypes.VariableDeclaration
        if (!decl.initializer) return
        checkVoidReturn(
          decl.initializer,
          checker.getTypeAtLocation(decl.name),
          checker.getTypeAtLocation(decl.initializer),
          'variable',
        )
      },
      ReturnStatement(node) {
        const ret = node as TsTypes.ReturnStatement
        if (!ret.expression) return
        let expected = checker.getContextualType(ret.expression)
        if (!expected) {
          let cur: TsTypes.Node | undefined = ret.parent
          while (cur && !ts.isFunctionLike(cur)) cur = cur.parent
          if (cur) {
            const sig = checker.getSignatureFromDeclaration(cur as TsTypes.SignatureDeclaration)
            if (sig) expected = sig.getReturnType()
          }
        }
        checkVoidReturn(ret.expression, expected, checker.getTypeAtLocation(ret.expression), 'return value')
      },
      ObjectLiteralExpression(node) {
        const obj = node as TsTypes.ObjectLiteralExpression
        const rawObjType = checker.getContextualType(obj)
        if (!rawObjType) return
        const objType = checker.getNonNullableType(rawObjType)
        for (const prop of obj.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const name = staticPropertyName(prop.name)
            const sym = name !== undefined ? checker.getPropertyOfType(objType, name) : undefined
            const expected =
              checker.getContextualType(prop.initializer) ??
              (sym ? checker.getTypeOfSymbolAtLocation(sym, prop) : undefined)
            checkVoidReturn(
              prop.initializer,
              expected,
              checker.getTypeAtLocation(prop.initializer),
              'property',
            )
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            const sym = checker.getPropertyOfType(objType, prop.name.text)
            const expected = sym ? checker.getTypeOfSymbolAtLocation(sym, prop) : undefined
            checkVoidReturn(prop.name, expected, checker.getTypeAtLocation(prop.name), 'property')
          } else if (ts.isMethodDeclaration(prop)) {
            const name = staticPropertyName(prop.name)
            const sym = name !== undefined ? checker.getPropertyOfType(objType, name) : undefined
            const expected = sym ? checker.getTypeOfSymbolAtLocation(sym, prop) : undefined
            checkVoidReturn(prop, expected, checker.getTypeAtLocation(prop), 'property')
          }
        }
      },
      JsxAttribute(node) {
        const attr = node as TsTypes.JsxAttribute
        if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return
        const expr = attr.initializer.expression
        checkVoidReturn(expr, checker.getContextualType(expr), checker.getTypeAtLocation(expr), 'attribute')
      },
      SpreadAssignment(node) {
        const spread = node as TsTypes.SpreadAssignment
        if (isAlwaysThenable(checker, spread.expression))
          ctx.report({
            node: spread.expression,
            message: 'Expected a non-Promise value to be spread in an object.',
          })
      },
    }
  },
})

export const recommended: readonly Rule[] = Object.freeze([noDebugger, noFloatingPromises])
export const strict: readonly Rule[] = Object.freeze([...recommended, awaitThenable, noMisusedPromises])

export async function loadConfig(path: string): Promise<ProjectOptions> {
  return ((await import(pathToFileURL(resolve(path)).href)) as { default: ProjectOptions }).default
}

const flatten = (d: TsTypes.Diagnostic | TsTypes.DiagnosticWithLocation): string =>
  ts.flattenDiagnosticMessageText(d.messageText, '\n')

function programFor(files: string[], options: LintOptions, text?: string): TsTypes.Program | undefined {
  if (options.program) return options.program
  if (!(options.rules ?? recommended).some((r) => r.typed !== false)) return undefined
  const config = parseProject(files, options)
  if (text === undefined)
    return ts.createProgram({ ...config, host: stripBom(compilerHost(config.options)) })
  const host = compilerHost(config.options)
  const read = host.readFile
  host.readFile = (path: string) => (resolve(path) === files[0] ? text : read(path))
  return ts.createProgram({ ...config, host: stripBom(host) })
}

interface InternalSourceFile extends TsTypes.SourceFile {
  parseDiagnostics: TsTypes.DiagnosticWithLocation[]
}

function runner(
  program: TsTypes.Program | undefined,
  rules: readonly Rule[] = recommended,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  options: LintOptions = {},
): (fileName: string, text?: string) => LintDiagnostic[] {
  const errors = program?.getConfigFileParsingDiagnostics() ?? []
  if (errors.length) throw new Error(errors.map(flatten).join('\n'))
  compiler()
  const patterns = rules
    .filter((r): r is MatchRuleDef & { readonly typed: boolean } => Boolean(r.match))
    .map((r) => defineRule(r) as MatchRuleDef & { readonly typed: boolean })
  const byKind = new Map<number, number>()
  const match = compileMatcher(
    patterns.map((r) => {
      const kind = kindOf(r.match.node)
      const exprType = r.match.expression?.type as { promiseLike?: boolean; floating?: true } | undefined
      const flag = exprType?.floating ? 2 : r.typed ? 1 : 0
      byKind.set(kind, flag | (byKind.get(kind) ?? 0))
      const promise = exprType?.promiseLike
      return { kind, required: promise === false ? 0 : flag, forbidden: promise === false ? 1 : 0 }
    }),
  )
  const checker = program?.getTypeChecker()
  const query = checker && typeQueries(checker)
  let syntaxRun: ((fileName: string, text?: string) => LintDiagnostic[]) | undefined
  const onOutsideProgram =
    options.onOutsideProgram ??
    ((file: string) => {
      console.error(`pulsec-lint: ${file} is outside tsconfig include; linting with syntax-only rules.`)
    })
  return (fileName: string, text?: string): LintDiagnostic[] => {
    const raw = program ? text : (text ?? readFile(fileName))
    const source = program
      ? program.getSourceFile(fileName)
      : ts.createSourceFile(fileName, (raw ?? '').replace(/^\uFEFF/, ''), ts.ScriptTarget.Latest, true)
    if (!source) {
      const fallbackText = text ?? readFile(fileName)
      onOutsideProgram(fileName)
      syntaxRun ??= runner(
        undefined,
        rules.filter((r) => r.typed === false),
        readFile,
        options,
      )
      return syntaxRun(fileName, fallbackText)
    }
    const offset = raw !== undefined ? Number(raw.charCodeAt(0) === 0xfeff) : sourceOffset(source)
    if (text !== undefined && source.text !== text.slice(offset))
      throw new Error('Program text mismatch: ' + fileName)
    const diagnostics: LintDiagnostic[] = []
    function finish(): LintDiagnostic[] {
      if (offset)
        for (const d of diagnostics) {
          d.start++
          d.end++
          if (d.line === 1) d.column++
          if (d.fix) d.fix = { ...d.fix, start: d.fix.start + 1, end: d.fix.end + 1 }
        }
      return diagnostics.sort((a, b) => a.start - b.start || a.end - b.end)
    }
    function report(
      ruleId: string,
      { node, message, fix }: { node: TsTypes.Node; message: string; fix?: Edit | string },
    ): void {
      const start = node.getStart(source)
      const end = node.end
      const { line, character } = source!.getLineAndCharacterOfPosition(start)
      diagnostics.push({
        fileName,
        ruleId,
        message,
        start,
        end,
        line: line + 1,
        column: character + 1,
        ...(fix === undefined ? {} : { fix: typeof fix === 'string' ? { start, end, text: fix } : fix }),
      })
    }
    for (const d of (source as InternalSourceFile).parseDiagnostics) {
      const { line, character } = source.getLineAndCharacterOfPosition(d.start)
      diagnostics.push({
        fileName,
        ruleId: 'parse-error',
        message: flatten(d),
        start: d.start,
        end: d.start + d.length,
        line: line + 1,
        column: character + 1,
      })
    }
    if (diagnostics.length) return finish()
    const visitors = new Map<number, ((node: TsTypes.Node) => void)[]>()
    for (const rule of rules) {
      if (rule.match) continue
      const table = rule.create({
        fileName,
        sourceFile: source,
        ts: { checker, getNode: (n) => n },
        typeOf: query,
        isFloatingPromise: (n) => isFloatingPromise(n, query!),
        report: (d) => report(rule.name, d),
      })
      for (const [name, fn] of Object.entries(table)) {
        if (!fn) continue
        const kind = kindOf(name)
        if (!visitors.has(kind)) visitors.set(kind, [])
        visitors.get(kind)!.push(fn)
      }
    }
    const nodes: TsTypes.Node[] = []
    const batch: number[] = []
    function visit(node: TsTypes.Node): void {
      const callbacks = visitors.get(node.kind)
      if (callbacks) for (const callback of callbacks) callback(node)
      if (byKind.has(node.kind)) {
        nodes.push(node)
        const mask = byKind.get(node.kind)!
        const expr = (node as TsTypes.ExpressionStatement).expression
        const promise = mask & 1 && query && query(expr).isPromiseLike() ? 1 : 0
        const floating = mask & 2 && query && isFloatingPromise(expr, query) ? 2 : 0
        batch.push(node.kind, promise | floating)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (nodes.length) {
      const hits = match(Uint32Array.from(batch))
      for (let i = 0; i < hits.length; i += 2) {
        const node = nodes[hits[i]]
        const rule = patterns[hits[i + 1]]
        report(rule.name, { node, message: rule.message, fix: rule.fix?.(node) })
      }
    }
    return finish()
  }
}

export function builtinRuleNames(rules: readonly Rule[] = recommended): string[] | null {
  const names: string[] = []
  for (const r of rules) {
    if (r === noDebugger) names.push('no-debugger')
    else if (r === noFloatingPromises) names.push('no-floating-promises')
    else if (r === awaitThenable) names.push('await-thenable')
    else if (r === noMisusedPromises) names.push('no-misused-promises')
    else return null
  }
  return [...new Set(names)]
}

export function lintText(
  text: string,
  options: LintOptions & { fileName?: string } = {},
): LintDiagnostic[] {
  const path = resolve(options.fileName ?? 'input.ts')
  const rules = options.rules ?? recommended
  try {
    return runner(programFor([path], options, text), rules, undefined, options)(path, text)
  } catch (error: unknown) {
    if (isTsUnavailableError(error)) {
      if (rules.every((r) => r === noDebugger)) {
        return rules.length ? scanDebuggerStatements(path, text) : []
      }
      throw withNativeLintHint(error)
    }
    throw error
  }
}

export function lintFiles(files: readonly string[], options: LintOptions = {}): LintDiagnostic[] {
  let paths = [...new Set(files.map((f) => resolve(f)))]
  const rules = options.rules ?? recommended
  if (
    options.assumeValid &&
    rules.length === 1 &&
    rules[0] === noDebugger &&
    !options.program
  ) {
    paths = paths.filter((file) =>
      (options.readFile?.(file) ?? readFileSync(file, 'utf8')).includes('debugger'),
    )
  }
  if (!paths.length) return []
  try {
    const run = runner(programFor(paths, options), rules, options.readFile, options)
    return paths.flatMap((path) => run(path))
  } catch (error: unknown) {
    if (isTsUnavailableError(error)) {
      if (rules.every((r) => r === noDebugger)) {
        if (!rules.length) return []
        const readFile = options.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
        return paths.flatMap((path) => scanDebuggerStatements(path, readFile(path)))
      }
      const names = builtinRuleNames(rules)
      if (names && options.tsconfig && !options.program) {
        const native = tryNativeLintC(paths, {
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

export class RuleTester {
  options: LintOptions & { fileName?: string }
  constructor(options: LintOptions & { fileName?: string } = {}) {
    this.options = options
  }
  run(rule: Rule, { valid = [], invalid = [] }: RuleSuite): void {
    const lint = (code: string) => lintText(code, { ...this.options, rules: [rule] })
    for (const code of valid) assert.deepEqual(lint(code), [])
    for (const { code, errors, output } of invalid) {
      const diagnostics = lint(code)
      assert.ok(diagnostics.every((d) => d.ruleId === rule.name))
      assert.equal(diagnostics.length, errors)
      if (output !== undefined) assert.equal(applyFixes(code, diagnostics), output)
    }
  }
}
