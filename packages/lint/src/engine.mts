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
  isTsUnavailableError,
  nativeLintOrThrow,
  reportOutsideFiles,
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
  /** CLIの`--stats`用。公開の型には載せない。 */
  onDecline?: (reason: string, details?: readonly string[]) => void
  onNativeRun?: (binPath: string) => void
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

/** 2つの型が明らかに互いに排他的なリテラル/プリミティブ/判別オブジェクト型か（オーバーロード選別用）。 */
function obviouslyDisjointTypes(
  checker: TsTypes.TypeChecker,
  a: TsTypes.Type,
  b: TsTypes.Type,
  node: TsTypes.Node,
  depth = 0,
): boolean {
  if (a === b) return false
  if ((a.flags | b.flags) & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return false
  if (a.isUnion()) return a.types.every((part) => obviouslyDisjointTypes(checker, part, b, node, depth))
  if (b.isUnion()) return b.types.every((part) => obviouslyDisjointTypes(checker, a, part, node, depth))
  if (a.isLiteral() && b.isLiteral()) return a.value !== b.value
  const primMask =
    ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike
  if ((a.flags & primMask) !== 0 && (b.flags & primMask) !== 0) {
    return (
      ((a.flags & ts.TypeFlags.StringLike) !== 0) !== ((b.flags & ts.TypeFlags.StringLike) !== 0) ||
      ((a.flags & ts.TypeFlags.NumberLike) !== 0) !== ((b.flags & ts.TypeFlags.NumberLike) !== 0) ||
      ((a.flags & ts.TypeFlags.BooleanLike) !== 0) !== ((b.flags & ts.TypeFlags.BooleanLike) !== 0) ||
      ((a.flags & ts.TypeFlags.BigIntLike) !== 0) !== ((b.flags & ts.TypeFlags.BigIntLike) !== 0)
    )
  }
  if (depth < 2 && (a.flags & ts.TypeFlags.Object) !== 0 && (b.flags & ts.TypeFlags.Object) !== 0) {
    const bProps = b.getProperties()
    for (const prop of a.getProperties()) {
      if ((prop.flags & ts.SymbolFlags.Optional) !== 0) continue
      const other = bProps.find((s) => s.escapedName === prop.escapedName)
      if (!other || (other.flags & ts.SymbolFlags.Optional) !== 0) continue
      const at = checker.getTypeOfSymbolAtLocation(prop, node)
      const bt = checker.getTypeOfSymbolAtLocation(other, node)
      if (obviouslyDisjointTypes(checker, at, bt, node, depth + 1)) return true
    }
  }
  return false
}

/** シグネチャのi番目のパラメータ型を取り出す（タプルrestも展開）。 */
function sigParamTypeAt(
  checker: TsTypes.TypeChecker,
  params: readonly TsTypes.Symbol[],
  index: number,
  node: TsTypes.Node,
): TsTypes.Type | undefined {
  if (params.length === 0) return undefined
  const last = params[params.length - 1]
  const lastDecl = last.valueDeclaration
  const isRest = !!lastDecl && ts.isParameter(lastDecl) && !!lastDecl.dotDotDotToken
  const p = index < params.length ? params[index] : isRest ? last : undefined
  if (!p) return undefined
  const pt = checker.getTypeOfSymbolAtLocation(p, node)
  if (isRest && index >= params.length - 1) {
    if (checker.isTupleType(pt)) {
      return tupleElementAt(checker, pt as TsTypes.TypeReference, index - (params.length - 1))
    }
    return checker.getIndexTypeOfType(pt, ts.IndexKind.Number)
  }
  return pt
}

/** 期待シグネチャから実シグネチャが呼ばれ得るか。 */
function signatureCompatible(
  checker: TsTypes.TypeChecker,
  expectedSig: TsTypes.Signature,
  actualSig: TsTypes.Signature,
  node: TsTypes.Node,
): boolean {
  const expParams = expectedSig.getParameters()
  const actParams = actualSig.getParameters()
  const expHasRest =
    expParams.length > 0 &&
    !!expParams[expParams.length - 1].valueDeclaration &&
    ts.isParameter(expParams[expParams.length - 1].valueDeclaration!) &&
    !!(expParams[expParams.length - 1].valueDeclaration as TsTypes.ParameterDeclaration).dotDotDotToken
  if (!expHasRest) {
    let requiredActual = 0
    for (const p of actParams) {
      const decl = p.valueDeclaration
      const isRest = !!decl && ts.isParameter(decl) && !!decl.dotDotDotToken
      if (isRest) {
        const pType = checker.getTypeOfSymbolAtLocation(p, node)
        if (checker.isTupleType(pType)) {
          requiredActual += ((pType as TsTypes.TypeReference).target as TsTypes.TupleType).minLength ?? 0
        }
        continue
      }
      const isOpt =
        (p.flags & ts.SymbolFlags.Optional) !== 0 ||
        (!!decl && ts.isParameter(decl) && (!!decl.questionToken || !!decl.initializer))
      if (!isOpt) requiredActual++
    }
    if (requiredActual > expParams.length) return false
  }
  const limit = expParams.length
  for (let i = 0; i < limit; i++) {
    const expType = sigParamTypeAt(checker, expParams, i, node)
    const actType = sigParamTypeAt(checker, actParams, i, node)
    if (expType && actType && obviouslyDisjointTypes(checker, expType, actType, node)) return false
  }
  return true
}

/** 関数型が期待シグネチャ経由でThenableを返し得るか。 */
function returnsThenable(
  checker: TsTypes.TypeChecker,
  type: TsTypes.Type,
  node: TsTypes.Node,
  expectedVoidSigs?: readonly TsTypes.Signature[],
): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false
  const parts = type.isUnion() ? type.types : [type]
  return parts.some((part) => {
    const sigs = part.getCallSignatures()
    if (sigs.length === 0) return false
    if (!expectedVoidSigs || expectedVoidSigs.length === 0 || sigs.length === 1) {
      return sigs.some((sig) => containsThenable(checker, sig.getReturnType(), node))
    }
    return sigs.some(
      (sig) =>
        expectedVoidSigs.some((expSig) => signatureCompatible(checker, expSig, sig, node)) &&
        containsThenable(checker, sig.getReturnType(), node),
    )
  })
}

/** 戻り値型がPromise/Thenableやany/unknownを許容するか。 */
function allowsThenableReturn(checker: TsTypes.TypeChecker, type: TsTypes.Type, node: TsTypes.Node): boolean {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
  if (type.isUnion()) return type.types.some((part) => allowsThenableReturn(checker, part, node))
  return containsThenable(checker, type, node)
}

/** 期待型がvoid戻り値関数を期待しており、Promise返しを許容しない場合そのvoidシグネチャ群を返す。 */
function expectedVoidSignatures(
  checker: TsTypes.TypeChecker,
  expected: TsTypes.Type | undefined,
  node: TsTypes.Node,
): TsTypes.Signature[] | null {
  if (!expected || (expected.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return null
  const parts = expected.isUnion() ? expected.types : [expected]
  if (parts.some((p) => (p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0)) return null
  const voidSigs: TsTypes.Signature[] = []
  for (const part of parts) {
    for (const sig of part.getCallSignatures()) {
      const ret = sig.getReturnType()
      if (allowsThenableReturn(checker, ret, node)) return null
      if ((ret.flags & ts.TypeFlags.Void) !== 0) voidSigs.push(sig)
    }
  }
  return voidSigs.length > 0 ? voidSigs : null
}

/** オブジェクト型からプロパティシンボルを引く（unique symbolキーにも対応）。 */
function lookupObjectProperty(
  checker: TsTypes.TypeChecker,
  objType: TsTypes.Type,
  propName: TsTypes.PropertyName,
): TsTypes.Symbol | undefined {
  if (ts.isComputedPropertyName(propName)) {
    const keyType = checker.getTypeAtLocation(propName.expression)
    if ((keyType.flags & ts.TypeFlags.UniqueESSymbol) !== 0) {
      const symName = (keyType as TsTypes.UniqueESSymbolType).escapedName
      return objType.getProperties().find((s) => s.escapedName === symName)
    }
  }
  const name = staticPropertyName(checker, propName)
  return name !== undefined ? checker.getPropertyOfType(objType, name) : undefined
}

/** オブジェクトプロパティ名から静的キー文字列を取り出す（定数計算プロパティも含む）。 */
function staticPropertyName(checker: TsTypes.TypeChecker, name: TsTypes.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    const keyType = checker.getTypeAtLocation(name.expression)
    if (keyType.isStringLiteral() || keyType.isNumberLiteral()) return String(keyType.value)
  }
  return undefined
}

/** 単一またはunion型が指定したリテラル/unique symbol値を含み得るか。 */
function typeMatchesDiscriminant(
  checker: TsTypes.TypeChecker,
  propType: TsTypes.Type,
  disc: { kind: 'lit'; value: string | number | boolean } | { kind: 'sym'; escapedName: string },
): boolean {
  if (propType.isUnion()) return propType.types.some((part) => typeMatchesDiscriminant(checker, part, disc))
  if (disc.kind === 'sym') {
    if ((propType.flags & ts.TypeFlags.UniqueESSymbol) !== 0) {
      return (propType as TsTypes.UniqueESSymbolType).escapedName === disc.escapedName
    }
    return true
  }
  if (propType.isStringLiteral()) return propType.value === disc.value
  if (propType.isNumberLiteral()) return propType.value === disc.value
  if (typeof disc.value === 'boolean') {
    if (propType === checker.getTrueType()) return disc.value === true
    if (propType === checker.getFalseType()) return disc.value === false
  }
  return true
}

/** 判別unionのオブジェクト型から、オブジェクトリテラルのリテラル/定数/symbolプロパティに合致する要素群を絞る。 */
function narrowContextualObjectMembers(
  checker: TsTypes.TypeChecker,
  obj: TsTypes.ObjectLiteralExpression,
  objType: TsTypes.Type,
): TsTypes.Type[] {
  if (!objType.isUnion()) return [objType]
  const discriminants: [
    TsTypes.PropertyName,
    { kind: 'lit'; value: string | number | boolean } | { kind: 'sym'; escapedName: string },
  ][] = []
  for (const prop of obj.properties) {
    let propName: TsTypes.PropertyName | undefined
    let valNode: TsTypes.Expression | undefined
    if (ts.isPropertyAssignment(prop)) {
      propName = prop.name
      valNode = prop.initializer
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      propName = prop.name
      valNode = prop.name
    }
    if (!propName || !valNode) continue
    const valType = checker.getTypeAtLocation(valNode)
    if (valType.isStringLiteral()) discriminants.push([propName, { kind: 'lit', value: valType.value }])
    else if (valType.isNumberLiteral()) discriminants.push([propName, { kind: 'lit', value: valType.value }])
    else if (valType === checker.getTrueType()) discriminants.push([propName, { kind: 'lit', value: true }])
    else if (valType === checker.getFalseType()) discriminants.push([propName, { kind: 'lit', value: false }])
    else if ((valType.flags & ts.TypeFlags.UniqueESSymbol) !== 0) {
      discriminants.push([
        propName,
        { kind: 'sym', escapedName: String((valType as TsTypes.UniqueESSymbolType).escapedName) },
      ])
    }
  }
  if (discriminants.length === 0) return [objType]
  const matched = objType.types.filter((member) =>
    discriminants.every(([propName, disc]) => {
      const sym = lookupObjectProperty(checker, member, propName)
      if (!sym) return true
      const propType = checker.getTypeOfSymbolAtLocation(sym, obj)
      return typeMatchesDiscriminant(checker, propType, disc)
    }),
  )
  return matched.length > 0 ? matched : [objType]
}

/** タプル型の指定位置の要素型を取り出す（先頭・中間・末尾のrest要素にも対応）。 */
function tupleElementAt(
  checker: TsTypes.TypeChecker,
  tupleType: TsTypes.TypeReference,
  index: number,
  totalLength?: number,
): TsTypes.Type | undefined {
  const target = tupleType.target as TsTypes.TupleType
  const flags = target.elementFlags ?? []
  const elems = checker.getTypeArguments(tupleType)
  const restIdx = flags.findIndex((f) => (f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0)
  if (restIdx === -1) return index < elems.length ? elems[index] : undefined
  const suffixCount = elems.length - 1 - restIdx
  if (index < restIdx) return elems[index]
  if (totalLength !== undefined && suffixCount > 0 && index >= totalLength - suffixCount) {
    const suffixPos = restIdx + 1 + (index - (totalLength - suffixCount))
    return suffixPos < elems.length ? elems[suffixPos] : undefined
  }
  const restElem = elems[restIdx]
  return (flags[restIdx] & ts.ElementFlags.Variadic) !== 0
    ? checker.getIndexTypeOfType(restElem, ts.IndexKind.Number)
    : restElem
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
    function checkVoidReturnType(
      targetNode: TsTypes.Node,
      expected: TsTypes.Type | undefined,
      actualType: TsTypes.Type,
      place: 'argument' | 'attribute' | 'property' | 'return value' | 'variable',
    ): boolean {
      const voidSigs = expectedVoidSignatures(checker, expected, targetNode)
      if (!voidSigs) return false
      if (returnsThenable(checker, actualType, targetNode, voidSigs)) {
        ctx.report({
          node: targetNode,
          message: `Promise-returning function provided to ${place} where a void return was expected.`,
        })
        return true
      }
      return false
    }
    function checkVoidReturnExpr(
      expr: TsTypes.Expression,
      expected: TsTypes.Type | undefined,
      place: 'argument' | 'attribute' | 'property' | 'return value' | 'variable',
      unwrapAsync = false,
    ): void {
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression
      if (ts.isConditionalExpression(expr)) {
        checkVoidReturnExpr(expr.whenTrue, expected, place, unwrapAsync)
        checkVoidReturnExpr(expr.whenFalse, expected, place, unwrapAsync)
        return
      }
      let actualType = checker.getTypeAtLocation(expr)
      if (unwrapAsync && containsThenable(checker, actualType, expr)) {
        const awaited = checker.getAwaitedType(actualType)
        if (awaited) actualType = awaited
      }
      checkVoidReturnType(expr, expected, actualType, place)
    }
    function paramTypeAt(
      params: readonly TsTypes.Symbol[],
      index: number,
      atNode: TsTypes.Node,
      totalArgs?: number,
    ): TsTypes.Type | undefined {
      if (params.length === 0) return undefined
      const lastParam = params[params.length - 1]
      const lastDecl = lastParam.valueDeclaration
      const isRest = !!lastDecl && ts.isParameter(lastDecl) && !!lastDecl.dotDotDotToken
      const param = index < params.length ? params[index] : isRest ? lastParam : undefined
      if (!param) return undefined
      const pType = checker.getTypeOfSymbolAtLocation(param, atNode)
      if (isRest && index >= params.length - 1) {
        if (checker.isTupleType(pType)) {
          const offset = index - (params.length - 1)
          const restTotal = totalArgs !== undefined ? totalArgs - (params.length - 1) : undefined
          return tupleElementAt(checker, pType as TsTypes.TypeReference, offset, restTotal)
        }
        return checker.getIndexTypeOfType(pType, ts.IndexKind.Number)
      }
      return pType
    }
    /** 標準の`Promise.prototype.finally`か。コールバックが返すPromiseは待たれるので、放置にならない。 */
    function isPromiseFinally(sig: TsTypes.Signature | undefined): boolean {
      const decl = sig?.declaration
      return (
        !!decl &&
        ts.isMethodSignature(decl) &&
        ts.isIdentifier(decl.name) &&
        decl.name.text === 'finally' &&
        ts.isInterfaceDeclaration(decl.parent) &&
        decl.parent.name.text === 'Promise' &&
        decl.getSourceFile().isDeclarationFile
      )
    }
    function checkCallArgs(call: TsTypes.CallExpression | TsTypes.NewExpression): void {
      const args = call.arguments
      if (!args || args.length === 0) return
      const sig = checker.getResolvedSignature(call)
      if (isPromiseFinally(sig)) return
      const params = sig?.getParameters() ?? []
      let totalArgs: number | undefined = 0
      for (const arg of args) {
        if (ts.isSpreadElement(arg)) {
          const st = checker.getTypeAtLocation(arg.expression)
          if (checker.isTupleType(st)) {
            const target = (st as TsTypes.TypeReference).target as TsTypes.TupleType
            const hasRest = (target.elementFlags ?? []).some(
              (f) => (f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic | ts.ElementFlags.Optional)) !== 0,
            )
            if (hasRest) {
              totalArgs = undefined
              break
            }
            totalArgs! += checker.getTypeArguments(st as TsTypes.TypeReference).length
          } else {
            totalArgs = undefined
            break
          }
        } else {
          totalArgs! += 1
        }
      }
      let paramIndex = 0
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (ts.isSpreadElement(arg)) {
          const spreadType = checker.getTypeAtLocation(arg.expression)
          if (checker.isTupleType(spreadType)) {
            const target = (spreadType as TsTypes.TypeReference).target as TsTypes.TupleType
            const flags = target.elementFlags ?? []
            const elemTypes = checker.getTypeArguments(spreadType as TsTypes.TypeReference)
            const spreadRestIdx = flags.findIndex(
              (f) => (f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0,
            )
            const isLastArg = i === args.length - 1
            let reported = false
            for (let j = 0; j < elemTypes.length; j++) {
              const rawElem = elemTypes[j]
              const elemType =
                (flags[j] & ts.ElementFlags.Variadic) !== 0
                  ? checker.getIndexTypeOfType(rawElem, ts.IndexKind.Number) ?? rawElem
                  : rawElem
              let expected: TsTypes.Type | undefined
              if (spreadRestIdx >= 0 && j > spreadRestIdx && isLastArg && params.length > 0) {
                const suffixFromEnd = elemTypes.length - 1 - j
                const lastParam = params[params.length - 1]
                const lastDecl = lastParam.valueDeclaration
                const isRestParam = !!lastDecl && ts.isParameter(lastDecl) && !!lastDecl.dotDotDotToken
                if (isRestParam) {
                  const pt = checker.getTypeOfSymbolAtLocation(lastParam, arg)
                  if (checker.isTupleType(pt)) {
                    const expElems = checker.getTypeArguments(pt as TsTypes.TypeReference)
                    const expPos = expElems.length - 1 - suffixFromEnd
                    if (expPos >= 0) expected = expElems[expPos]
                  } else {
                    expected = checker.getIndexTypeOfType(pt, ts.IndexKind.Number)
                  }
                }
              } else {
                expected = paramTypeAt(params, paramIndex, arg, totalArgs)
              }
              if (!reported && checkVoidReturnType(arg, expected, elemType, 'argument')) reported = true
              paramIndex++
            }
          } else {
            const elemType = checker.getIndexTypeOfType(spreadType, ts.IndexKind.Number)
            const expected = paramTypeAt(params, paramIndex, arg, totalArgs)
            if (elemType && expected) checkVoidReturnType(arg, expected, elemType, 'argument')
            paramIndex++
          }
          continue
        }
        const expected = checker.getContextualType(arg) ?? paramTypeAt(params, paramIndex, arg, totalArgs)
        checkVoidReturnExpr(arg, expected, 'argument')
        paramIndex++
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
        const op = bin.operatorToken.kind
        if (
          op === ts.SyntaxKind.EqualsToken ||
          op === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          op === ts.SyntaxKind.BarBarEqualsToken ||
          op === ts.SyntaxKind.AmpersandAmpersandEqualsToken
        ) {
          checkVoidReturnExpr(bin.right, checker.getTypeAtLocation(bin.left), 'variable')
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
        checkVoidReturnExpr(decl.initializer, checker.getTypeAtLocation(decl.name), 'variable')
      },
      ArrowFunction(node) {
        const arrow = node as TsTypes.ArrowFunction
        if (ts.isBlock(arrow.body)) return
        const isAsync = !!arrow.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
        let expected = checker.getContextualType(arrow.body)
        if (!expected) {
          const ctxFn = checker.getContextualType(arrow)
          const sig = ctxFn?.getCallSignatures()[0]
          if (sig) {
            const ret = sig.getReturnType()
            expected = isAsync ? checker.getAwaitedType(ret) ?? ret : ret
          }
        }
        checkVoidReturnExpr(arrow.body, expected, 'return value', isAsync)
      },
      ReturnStatement(node) {
        const ret = node as TsTypes.ReturnStatement
        if (!ret.expression) return
        let cur: TsTypes.Node | undefined = ret.parent
        while (cur && !ts.isFunctionLike(cur)) cur = cur.parent
        const isAsync =
          !!cur &&
          ts.canHaveModifiers(cur) &&
          !!ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
        let expected = checker.getContextualType(ret.expression)
        if (!expected && cur) {
          const sig = checker.getSignatureFromDeclaration(cur as TsTypes.SignatureDeclaration)
          if (sig) {
            const sigRet = sig.getReturnType()
            expected = isAsync ? checker.getAwaitedType(sigRet) ?? sigRet : sigRet
          }
        }
        checkVoidReturnExpr(ret.expression, expected, 'return value', isAsync)
      },
      ObjectLiteralExpression(node) {
        const obj = node as TsTypes.ObjectLiteralExpression
        const rawObjType = checker.getContextualType(obj)
        if (!rawObjType) return
        const members = narrowContextualObjectMembers(checker, obj, checker.getNonNullableType(rawObjType))
        const fallbackIndexForMember = (
          member: TsTypes.Type,
          propName: TsTypes.PropertyName,
        ): TsTypes.Type | undefined => {
          let isNumeric = ts.isNumericLiteral(propName)
          let isSymbol = false
          if (ts.isStringLiteral(propName) && propName.text !== '' && String(Number(propName.text)) === propName.text) {
            isNumeric = true
          } else if (ts.isComputedPropertyName(propName)) {
            const kt = checker.getTypeAtLocation(propName.expression)
            if ((kt.flags & ts.TypeFlags.NumberLike) !== 0) isNumeric = true
            else if ((kt.flags & ts.TypeFlags.ESSymbolLike) !== 0) isSymbol = true
            else if (kt.isStringLiteral() && kt.value !== '' && String(Number(kt.value)) === kt.value) isNumeric = true
          }
          if (isSymbol) {
            const symInfo = checker
              .getIndexInfosOfType(member)
              .find((info) => (info.keyType.flags & ts.TypeFlags.ESSymbolLike) !== 0)
            return symInfo?.type
          }
          if (isNumeric) {
            return (
              checker.getIndexTypeOfType(member, ts.IndexKind.Number) ??
              checker.getIndexTypeOfType(member, ts.IndexKind.String)
            )
          }
          return checker.getIndexTypeOfType(member, ts.IndexKind.String)
        }
        const expectedPropTypes = (propName: TsTypes.PropertyName, atNode: TsTypes.Node): TsTypes.Type[] => {
          const out: TsTypes.Type[] = []
          for (const member of members) {
            const sym = lookupObjectProperty(checker, member, propName)
            const t = sym ? checker.getTypeOfSymbolAtLocation(sym, atNode) : fallbackIndexForMember(member, propName)
            if (t) out.push(t)
          }
          return out
        }
        const checkProperty = (
          targetNode: TsTypes.Node,
          propName: TsTypes.PropertyName,
          actualNode: TsTypes.Expression | undefined,
          actualType: TsTypes.Type,
          contextual: TsTypes.Type | undefined,
        ): void => {
          const expList = expectedPropTypes(propName, targetNode)
          if (expList.length === 0) {
            if (contextual) {
              if (actualNode) checkVoidReturnExpr(actualNode, contextual, 'property')
              else checkVoidReturnType(targetNode, contextual, actualType, 'property')
            }
            return
          }
          if (expList.length === 1) {
            if (actualNode) checkVoidReturnExpr(actualNode, expList[0], 'property')
            else checkVoidReturnType(targetNode, expList[0], actualType, 'property')
            return
          }
          // 複数の絞り込み後候補がある場合は、全候補がPromise返しを許容しない(void期待)ときのみ報告する。
          const voidSigs: TsTypes.Signature[] = []
          for (const exp of expList) {
            const sigs = expectedVoidSignatures(checker, exp, targetNode)
            if (!sigs) return
            voidSigs.push(...sigs)
          }
          if (returnsThenable(checker, actualType, targetNode, voidSigs)) {
            ctx.report({
              node: targetNode,
              message: 'Promise-returning function provided to property where a void return was expected.',
            })
          }
        }
        for (const prop of obj.properties) {
          if (ts.isPropertyAssignment(prop)) {
            checkProperty(
              prop.initializer,
              prop.name,
              prop.initializer,
              checker.getTypeAtLocation(prop.initializer),
              checker.getContextualType(prop.initializer),
            )
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            checkProperty(prop.name, prop.name, undefined, checker.getTypeAtLocation(prop.name), undefined)
          } else if (ts.isMethodDeclaration(prop)) {
            checkProperty(prop, prop.name, undefined, checker.getTypeAtLocation(prop), undefined)
          }
        }
      },
      JsxAttribute(node) {
        const attr = node as TsTypes.JsxAttribute
        if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return
        const expr = attr.initializer.expression
        checkVoidReturnExpr(expr, checker.getContextualType(expr), 'attribute')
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

/** 単一リテラル/シングルトン型を制約・交差型から取り出す。 */
function unwrapSingleton(checker: TsTypes.TypeChecker, type: TsTypes.Type): TsTypes.Type {
  let cur = type
  if ((cur.flags & ts.TypeFlags.Instantiable) !== 0) {
    const constraint = checker.getBaseConstraintOfType(cur)
    if (constraint && constraint !== cur) cur = constraint
  }
  if (cur.isIntersection()) {
    for (const part of cur.types) {
      const inner = unwrapSingleton(checker, part)
      if (
        (inner.flags &
          (ts.TypeFlags.StringLiteral |
            ts.TypeFlags.NumberLiteral |
            ts.TypeFlags.BigIntLiteral |
            ts.TypeFlags.BooleanLiteral |
            ts.TypeFlags.Null |
            ts.TypeFlags.Undefined |
            ts.TypeFlags.UniqueESSymbol |
            ts.TypeFlags.Enum)) !==
        0
      ) {
        return inner
      }
    }
  }
  return cur
}

/** switchの判別式型から網羅すべきunion要素群を取り出す。非union/any/unknown/neverはnull。 */
function switchUnionBranches(checker: TsTypes.TypeChecker, type: TsTypes.Type): TsTypes.Type[] | null {
  let constrained = type
  if ((constrained.flags & ts.TypeFlags.Instantiable) !== 0) {
    constrained = checker.getBaseConstraintOfType(constrained) ?? constrained
  }
  if ((constrained.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) return null
  if (!constrained.isUnion()) return null
  const out: TsTypes.Type[] = []
  const seen = new Set<TsTypes.Type>()
  const stack: TsTypes.Type[] = [...constrained.types].reverse()
  while (stack.length > 0) {
    let cur = stack.pop()!
    if ((cur.flags & ts.TypeFlags.Instantiable) !== 0 && !seen.has(cur)) {
      seen.add(cur)
      const base = checker.getBaseConstraintOfType(cur)
      if (base && base !== cur) {
        stack.push(base)
        continue
      }
    }
    if (cur.isIntersection() && !seen.has(cur) && unwrapSingleton(checker, cur) === cur) {
      seen.add(cur)
      const unionPart = cur.types.find((part) => {
        const b = (part.flags & ts.TypeFlags.Instantiable) !== 0 ? checker.getBaseConstraintOfType(part) : part
        return !!b && b.isUnion()
      })
      if (unionPart) {
        const b =
          (unionPart.flags & ts.TypeFlags.Instantiable) !== 0
            ? checker.getBaseConstraintOfType(unionPart)!
            : unionPart
        if (b.isUnion()) {
          for (let i = b.types.length - 1; i >= 0; i--) stack.push(b.types[i])
          continue
        }
      }
    }
    if ((cur.flags & ts.TypeFlags.Never) !== 0) continue
    if (cur.isUnion()) {
      for (let i = cur.types.length - 1; i >= 0; i--) stack.push(cur.types[i])
    } else {
      out.push(cur)
    }
  }
  return out.length > 0 ? out : null
}

/** case式のシングルトン型が判別式のブランチ型を確実にカバーするか。 */
function caseCoversBranch(
  checker: TsTypes.TypeChecker,
  rawCaseType: TsTypes.Type,
  rawBranchType: TsTypes.Type,
): boolean {
  const caseType = unwrapSingleton(checker, rawCaseType)
  const branchType = unwrapSingleton(checker, rawBranchType)
  if (caseType.isUnion()) return false
  if ((caseType.flags & ts.TypeFlags.Enum) !== 0 && (branchType.flags & ts.TypeFlags.Enum) !== 0) {
    return caseType === branchType
  }
  if ((caseType.flags & ts.TypeFlags.StringLiteral) !== 0 && (branchType.flags & ts.TypeFlags.StringLiteral) !== 0) {
    return (caseType as TsTypes.StringLiteralType).value === (branchType as TsTypes.StringLiteralType).value
  }
  if ((caseType.flags & ts.TypeFlags.NumberLiteral) !== 0 && (branchType.flags & ts.TypeFlags.NumberLiteral) !== 0) {
    return (caseType as TsTypes.NumberLiteralType).value === (branchType as TsTypes.NumberLiteralType).value
  }
  if ((caseType.flags & ts.TypeFlags.BigIntLiteral) !== 0 && (branchType.flags & ts.TypeFlags.BigIntLiteral) !== 0) {
    return checker.typeToString(caseType) === checker.typeToString(branchType)
  }
  if ((caseType.flags & ts.TypeFlags.BooleanLiteral) !== 0 && (branchType.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return (
      caseType === branchType ||
      (caseType === checker.getTrueType() && branchType === checker.getTrueType()) ||
      (caseType === checker.getFalseType() && branchType === checker.getFalseType())
    )
  }
  if ((caseType.flags & ts.TypeFlags.Null) !== 0 && (branchType.flags & ts.TypeFlags.Null) !== 0) return true
  if ((caseType.flags & ts.TypeFlags.Undefined) !== 0 && (branchType.flags & ts.TypeFlags.Undefined) !== 0) return true
  if (
    (caseType.flags & ts.TypeFlags.UniqueESSymbol) !== 0 &&
    (branchType.flags & ts.TypeFlags.UniqueESSymbol) !== 0
  ) {
    return (
      (caseType as TsTypes.UniqueESSymbolType).escapedName ===
      (branchType as TsTypes.UniqueESSymbolType).escapedName
    )
  }
  return false
}

export const switchExhaustivenessCheck: Rule = defineRule({
  name: 'switch-exhaustiveness-check',
  create(ctx) {
    const checker = ctx.ts.checker!
    return {
      SwitchStatement(node) {
        const sw = node as TsTypes.SwitchStatement
        const branches = switchUnionBranches(checker, checker.getTypeAtLocation(sw.expression))
        if (!branches) return
        const clauses = sw.caseBlock.clauses
        if (clauses.some((c) => ts.isDefaultClause(c))) return
        const caseTypes: TsTypes.Type[] = []
        for (const clause of clauses) {
          if (ts.isCaseClause(clause)) caseTypes.push(checker.getTypeAtLocation(clause.expression))
        }
        const missing = branches.filter(
          (branch) => !caseTypes.some((ct) => caseCoversBranch(checker, ct, branch)),
        )
        if (missing.length > 0) {
          const names = [...new Set(missing.map((t) => checker.typeToString(t)))]
          ctx.report({
            node: sw.expression,
            message: `Switch is not exhaustive. Cases not matched: ${names.join(' | ')}`,
          })
        }
      },
    }
  },
})

type Truthiness = 'always-truthy' | 'always-falsy' | 'both' | 'unknown'
type Nullishness = 'always-nullish' | 'never-nullish' | 'nullable' | 'unknown'

/** 構造型が偽値プリミティブ("", 0, false, 0n)に代入可能か。 */
function acceptsFalsyPrimitive(checker: TsTypes.TypeChecker, type: TsTypes.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0) return false
  if (
    type.getCallSignatures().length > 0 ||
    type.getConstructSignatures().length > 0 ||
    checker.getIndexTypeOfType(type, ts.IndexKind.String) !== undefined
  ) {
    return false
  }
  const hasNumIndex = checker.getIndexTypeOfType(type, ts.IndexKind.Number) !== undefined
  const reqProps = type.getProperties().filter((p) => (p.flags & ts.SymbolFlags.Optional) === 0)
  if (reqProps.length === 0 && !hasNumIndex) return true
  const prims = hasNumIndex
    ? [checker.getStringType()]
    : [
        checker.getStringType(),
        checker.getNumberType(),
        checker.getBooleanType(),
        checker.getBigIntType(),
      ]
  for (const prim of prims) {
    const apparent = checker.getApparentType(prim)
    if (reqProps.every((p) => checker.getPropertyOfType(apparent, p.name) !== undefined)) return true
  }
  return false
}

/** 式の判定が、実行時にundefinedになり得る未検査インデックスアクセスに左右されるか。`v2/lint.h`の同名の判定に揃える。 */
function isPossiblyUncheckedIndex(checker: TsTypes.TypeChecker, expr: TsTypes.Expression): boolean {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken)
  )
    cur = ts.isPrefixUnaryExpression(cur) ? cur.operand : cur.expression
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return isPossiblyUncheckedIndex(checker, cur.left) || isPossiblyUncheckedIndex(checker, cur.right)
    }
    if (
      op === ts.SyntaxKind.CommaToken ||
      (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)
    ) {
      return isPossiblyUncheckedIndex(checker, cur.right)
    }
  }
  if (ts.isConditionalExpression(cur)) {
    return isPossiblyUncheckedIndex(checker, cur.whenTrue) || isPossiblyUncheckedIndex(checker, cur.whenFalse)
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const objType = checker.getNonNullableType(checker.getTypeAtLocation(cur.expression))
    if (
      checker.getPropertyOfType(objType, cur.name.text) === undefined &&
      checker.getIndexInfosOfType(objType).length > 0
    ) {
      return true
    }
    return false
  }
  if (!ts.isElementAccessExpression(cur)) return false
  const objType = checker.getNonNullableType(checker.getTypeAtLocation(cur.expression))
  if (checker.isTupleType(objType)) {
    const idx = cur.argumentExpression
    if (ts.isNumericLiteral(idx)) {
      const n = Number(idx.text)
      const target = (objType as TsTypes.TypeReference).target as TsTypes.TupleType
      const flags = target.elementFlags ?? []
      const restIdx = flags.findIndex((f) => (f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0)
      if (Number.isInteger(n) && n >= 0 && n < (target.minLength ?? 0) && (restIdx === -1 || n < restIdx)) {
        return false
      }
    }
    return true
  }
  if (checker.isArrayType(objType)) return true
  const indexInfos = checker.getIndexInfosOfType(objType)
  if (indexInfos.length === 0) return false
  const argType = checker.getTypeAtLocation(cur.argumentExpression)
  const keyParts = argType.isUnion() ? argType.types : [argType]
  for (const part of keyParts) {
    if (part.isStringLiteral() && checker.getPropertyOfType(objType, part.value) !== undefined) continue
    if (part.isNumberLiteral() && checker.getPropertyOfType(objType, String(part.value)) !== undefined) continue
    if ((part.flags & ts.TypeFlags.UniqueESSymbol) !== 0) {
      const symName = (part as TsTypes.UniqueESSymbolType).escapedName
      if (objType.getProperties().some((p) => p.escapedName === symName)) continue
    }
    return true
  }
  return false
}

function truthinessOfType(
  checker: TsTypes.TypeChecker,
  type: TsTypes.Type,
  seen = new Set<TsTypes.Type>(),
): Truthiness {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) !== 0) {
    return 'unknown'
  }
  if ((type.flags & ts.TypeFlags.Instantiable) !== 0) {
    if (seen.has(type)) return 'unknown'
    seen.add(type)
    const constraint = checker.getBaseConstraintOfType(type)
    return constraint && constraint !== type ? truthinessOfType(checker, constraint, seen) : 'unknown'
  }
  if (type.isUnion()) {
    let hasTruthy = false
    let hasFalsy = false
    for (const part of type.types) {
      const k = truthinessOfType(checker, part, seen)
      if (k === 'unknown') return 'unknown'
      if (k === 'both') return 'both'
      if (k === 'always-truthy') hasTruthy = true
      if (k === 'always-falsy') hasFalsy = true
    }
    if (hasTruthy && hasFalsy) return 'both'
    if (hasTruthy) return 'always-truthy'
    if (hasFalsy) return 'always-falsy'
    return 'unknown'
  }
  if (type.isIntersection()) {
    let hasTruthyLiteral = false
    let hasBothPrim = false
    let hasTruthyObj = false
    for (const part of type.types) {
      const k = truthinessOfType(checker, part, seen)
      if (k === 'always-falsy') return 'always-falsy'
      if (
        (part.flags &
          (ts.TypeFlags.StringLiteral |
            ts.TypeFlags.NumberLiteral |
            ts.TypeFlags.BigIntLiteral |
            ts.TypeFlags.BooleanLiteral |
            ts.TypeFlags.UniqueESSymbol)) !==
          0 &&
        k === 'always-truthy'
      ) {
        hasTruthyLiteral = true
      } else if (
        (part.flags &
          (ts.TypeFlags.String | ts.TypeFlags.Number | ts.TypeFlags.Boolean | ts.TypeFlags.BigInt)) !==
        0
      ) {
        hasBothPrim = true
      } else if (k === 'always-truthy') {
        hasTruthyObj = true
      }
    }
    if (hasTruthyLiteral) return 'always-truthy'
    if (hasBothPrim) return 'both'
    return hasTruthyObj ? 'always-truthy' : 'both'
  }
  if ((type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return 'always-falsy'
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return type === checker.getTrueType() ? 'always-truthy' : 'always-falsy'
  }
  if ((type.flags & ts.TypeFlags.StringLiteral) !== 0) {
    return (type as TsTypes.StringLiteralType).value === '' ? 'always-falsy' : 'always-truthy'
  }
  if ((type.flags & ts.TypeFlags.NumberLiteral) !== 0) {
    const v = (type as TsTypes.NumberLiteralType).value
    return v === 0 || Number.isNaN(v) ? 'always-falsy' : 'always-truthy'
  }
  if ((type.flags & ts.TypeFlags.BigIntLiteral) !== 0) {
    return (type as TsTypes.BigIntLiteralType).value.base10Value === '0' ? 'always-falsy' : 'always-truthy'
  }
  if ((type.flags & ts.TypeFlags.UniqueESSymbol) !== 0) return 'always-truthy'
  if (
    (type.flags &
      (ts.TypeFlags.Boolean |
        ts.TypeFlags.String |
        ts.TypeFlags.Number |
        ts.TypeFlags.BigInt |
        ts.TypeFlags.ESSymbol |
        ts.TypeFlags.TemplateLiteral |
        ts.TypeFlags.StringMapping |
        ts.TypeFlags.Enum)) !==
    0
  ) {
    return 'both'
  }
  if ((type.flags & ts.TypeFlags.NonPrimitive) !== 0) return 'always-truthy'
  if ((type.flags & ts.TypeFlags.Object) !== 0) {
    return acceptsFalsyPrimitive(checker, type) ? 'both' : 'always-truthy'
  }
  return 'unknown'
}

function nullishnessOfType(
  checker: TsTypes.TypeChecker,
  type: TsTypes.Type,
  seen = new Set<TsTypes.Type>(),
): Nullishness {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) !== 0) {
    return 'unknown'
  }
  if ((type.flags & ts.TypeFlags.Instantiable) !== 0) {
    if (seen.has(type)) return 'unknown'
    seen.add(type)
    const constraint = checker.getBaseConstraintOfType(type)
    return constraint && constraint !== type ? nullishnessOfType(checker, constraint, seen) : 'unknown'
  }
  if (type.isUnion()) {
    let hasNullish = false
    let hasNonNullish = false
    for (const part of type.types) {
      const k = nullishnessOfType(checker, part, seen)
      if (k === 'unknown') return 'unknown'
      if (k === 'nullable') return 'nullable'
      if (k === 'always-nullish') hasNullish = true
      if (k === 'never-nullish') hasNonNullish = true
    }
    if (hasNullish && hasNonNullish) return 'nullable'
    if (hasNullish) return 'always-nullish'
    if (hasNonNullish) return 'never-nullish'
    return 'unknown'
  }
  if (type.isIntersection()) {
    let hasNonNullish = false
    for (const part of type.types) {
      const k = nullishnessOfType(checker, part, seen)
      if (k === 'always-nullish') return 'always-nullish'
      if (k === 'never-nullish') hasNonNullish = true
    }
    return hasNonNullish ? 'never-nullish' : 'nullable'
  }
  if ((type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) return 'always-nullish'
  return 'never-nullish'
}

/** 連続オプショナルチェーン(x?.a?.b / x?.a()?.b / x?.a[0]?.b)の非短絡時の型を取得する。 */
function nonShortCircuitedType(checker: TsTypes.TypeChecker, expr: TsTypes.Expression): TsTypes.Type {
  if (ts.isOptionalChain(expr)) {
    if (ts.isPropertyAccessExpression(expr)) {
      const base = checker.getNonNullableType(nonShortCircuitedType(checker, expr.expression))
      const sym = checker.getPropertyOfType(base, expr.name.text)
      // exactOptionalPropertyTypesでは、getTypeOfSymbolAtLocationが省略可能プロパティのundefinedを落とす。
      // 読み出しではundefinedになり得るので、落とさない側の型を使う。
      if (sym && (sym.flags & ts.SymbolFlags.Optional) !== 0) return checker.getTypeOfSymbol(sym)
      if (sym) return checker.getTypeOfSymbolAtLocation(sym, expr)
    } else if (ts.isCallExpression(expr)) {
      const calleeType = checker.getNonNullableType(nonShortCircuitedType(checker, expr.expression))
      const sigs = calleeType.getCallSignatures()
      if (sigs.length === 1) return sigs[0].getReturnType()
    } else if (ts.isElementAccessExpression(expr)) {
      const base = checker.getNonNullableType(nonShortCircuitedType(checker, expr.expression))
      if (checker.isTupleType(base) && ts.isNumericLiteral(expr.argumentExpression)) {
        const idx = Number(expr.argumentExpression.text)
        const target = (base as TsTypes.TypeReference).target as TsTypes.TupleType
        const flags = target.elementFlags ?? []
        const restIdx = flags.findIndex((f) => (f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0)
        if (restIdx === -1 || idx < restIdx) {
          const elem = tupleElementAt(checker, base as TsTypes.TypeReference, idx)
          if (elem) return elem
        }
      }
    }
  }
  return checker.getTypeAtLocation(expr)
}

function isTrueLiteralExpr(expr: TsTypes.Expression): boolean {
  let cur = expr
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression
  return cur.kind === ts.SyntaxKind.TrueKeyword
}

/** 本体が周囲のコードと別のタイミングで実行されるノード。 */
function isClosure(node: TsTypes.Node): boolean {
  return ts.isFunctionLike(node) || ts.isPropertyDeclaration(node)
}

function enclosingClosure(node: TsTypes.Node): TsTypes.Node | undefined {
  let cur: TsTypes.Node | undefined = node.parent
  while (cur && !isClosure(cur)) cur = cur.parent
  return cur
}

/** 代入先(`x = 1`、`x++`、`[x] = ...`、`for (x of ...)`など)に現れる識別子か。 */
function isWriteTarget(id: TsTypes.Identifier): boolean {
  let cur: TsTypes.Node = id
  for (;;) {
    const p: TsTypes.Node = cur.parent
    if (ts.isPostfixUnaryExpression(p)) return true
    if (ts.isPrefixUnaryExpression(p)) {
      return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken
    }
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind
      return p.left === cur && op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment
    }
    if (ts.isForInStatement(p) || ts.isForOfStatement(p)) return p.initializer === cur
    const decidedByParent =
      ts.isPropertyAssignment(p) ? p.initializer === cur
      : ts.isShorthandPropertyAssignment(p) ? p.name === cur
      : ts.isAsExpression(p) || ts.isSatisfiesExpression(p) ? p.expression === cur
      : ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isSpreadElement(p) ||
        ts.isSpreadAssignment(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)
    if (!decidedByParent) return false
    cur = p
  }
}

/** 宣言された関数とは別のクロージャの中で代入される変数を集める。 */
function closureAssignedSymbols(checker: TsTypes.TypeChecker, source: TsTypes.SourceFile): Set<TsTypes.Symbol> {
  const symbols = new Set<TsTypes.Symbol>()
  function visit(node: TsTypes.Node): void {
    if (ts.isIdentifier(node) && isWriteTarget(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)
      const declaration = symbol?.valueDeclaration
      if (symbol && declaration && enclosingClosure(node) !== enclosingClosure(declaration)) symbols.add(symbol)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return symbols
}

/**
 * 式の判定が、クロージャから代入される変数の絞り込み結果に依存しているか。
 * TypeScriptは`await`や関数呼び出しの後も絞り込みを保つので、宣言時の型なら判定が変わる場合は信用できない。
 */
function dependsOnStaleNarrowing(
  checker: TsTypes.TypeChecker,
  assigned: ReadonlySet<TsTypes.Symbol>,
  expr: TsTypes.Expression,
  asReceiver = false,
): boolean {
  const recur = (e: TsTypes.Expression, receiver = false) => dependsOnStaleNarrowing(checker, assigned, e, receiver)
  if (ts.isIdentifier(expr)) {
    const symbol = checker.getSymbolAtLocation(expr)
    if (!symbol || !assigned.has(symbol)) return false
    const narrowed = checker.getTypeAtLocation(expr)
    const declared = checker.getTypeOfSymbol(symbol)
    if (narrowed === declared) return false
    return (
      asReceiver ||
      truthinessOfType(checker, narrowed) !== truthinessOfType(checker, declared) ||
      nullishnessOfType(checker, narrowed) !== nullishnessOfType(checker, declared)
    )
  }
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) return recur(expr.expression, asReceiver)
  if (ts.isPrefixUnaryExpression(expr)) {
    return expr.operator === ts.SyntaxKind.ExclamationToken && recur(expr.operand)
  }
  if (ts.isConditionalExpression(expr)) return recur(expr.whenTrue) || recur(expr.whenFalse)
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind
    if (op === ts.SyntaxKind.CommaToken) return recur(expr.right)
    return (
      (op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken) &&
      (recur(expr.left) || recur(expr.right))
    )
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr) || ts.isCallExpression(expr)) {
    return recur(expr.expression, true)
  }
  return false
}

export const noUnnecessaryCondition: Rule = defineRule({
  name: 'no-unnecessary-condition',
  create(ctx) {
    const checker = ctx.ts.checker!
    // strictNullChecksが無効な場合は全型がnull/undefinedを含み得るためスキップする。
    const strictNullChecks = (checker.getNonNullableType(checker.getNullType()).flags & ts.TypeFlags.Never) !== 0
    if (!strictNullChecks) return {}
    let assigned: Set<TsTypes.Symbol> | undefined
    // 走査は報告候補が出たときだけ、ファイルごとに1回行う。
    function isStale(expr: TsTypes.Expression): boolean {
      assigned ??= closureAssignedSymbols(checker, ctx.sourceFile)
      return assigned.size > 0 && dependsOnStaleNarrowing(checker, assigned, expr)
    }
    function checkBooleanCondition(expr: TsTypes.Expression): void {
      let unwrapped = expr
      while (ts.isParenthesizedExpression(unwrapped)) unwrapped = unwrapped.expression
      if (ts.isObjectLiteralExpression(unwrapped) || ts.isArrayLiteralExpression(unwrapped)) {
        ctx.report({ node: expr, message: 'Unnecessary conditional, value is always truthy.' })
        return
      }
      if (isPossiblyUncheckedIndex(checker, expr)) return
      const kind = truthinessOfType(checker, checker.getTypeAtLocation(expr))
      if ((kind === 'always-truthy' || kind === 'always-falsy') && isStale(expr)) return
      if (kind === 'always-truthy') {
        ctx.report({ node: expr, message: 'Unnecessary conditional, value is always truthy.' })
      } else if (kind === 'always-falsy') {
        ctx.report({ node: expr, message: 'Unnecessary conditional, value is always falsy.' })
      }
    }
    // 連鎖した`x?.a?.b`は式の開始位置がすべて同じになるので、式ではなく`?.`の位置を指摘する。
    function checkOptionalChain(expr: TsTypes.Expression, token: TsTypes.QuestionDotToken): void {
      if (isPossiblyUncheckedIndex(checker, expr)) return
      const targetType = ts.isOptionalChain(expr) ? nonShortCircuitedType(checker, expr) : checker.getTypeAtLocation(expr)
      const kind = nullishnessOfType(checker, targetType)
      if (kind === 'never-nullish' && !isStale(expr)) {
        ctx.report({ node: token, message: 'Unnecessary optional chain on a non-nullish value.' })
      }
    }
    return {
      IfStatement(node) {
        checkBooleanCondition((node as TsTypes.IfStatement).expression)
      },
      WhileStatement(node) {
        const expr = (node as TsTypes.WhileStatement).expression
        if (!isTrueLiteralExpr(expr)) checkBooleanCondition(expr)
      },
      DoStatement(node) {
        const expr = (node as TsTypes.DoStatement).expression
        if (!isTrueLiteralExpr(expr)) checkBooleanCondition(expr)
      },
      ForStatement(node) {
        const expr = (node as TsTypes.ForStatement).condition
        if (expr && !isTrueLiteralExpr(expr)) checkBooleanCondition(expr)
      },
      ConditionalExpression(node) {
        checkBooleanCondition((node as TsTypes.ConditionalExpression).condition)
      },
      BinaryExpression(node) {
        const bin = node as TsTypes.BinaryExpression
        const op = bin.operatorToken.kind
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
          checkBooleanCondition(bin.left)
        } else if (op === ts.SyntaxKind.QuestionQuestionToken) {
          if (isPossiblyUncheckedIndex(checker, bin.left)) return
          const kind = nullishnessOfType(checker, checker.getTypeAtLocation(bin.left))
          if ((kind === 'never-nullish' || kind === 'always-nullish') && isStale(bin.left)) return
          if (kind === 'never-nullish') {
            ctx.report({
              node: bin.left,
              message: 'Unnecessary conditional, expected left-hand side of `??` operator to be possibly null or undefined.',
            })
          } else if (kind === 'always-nullish') {
            ctx.report({
              node: bin.left,
              message: 'Unnecessary conditional, left-hand side of `??` operator is always null or undefined.',
            })
          }
        }
      },
      PropertyAccessExpression(node) {
        const access = node as TsTypes.PropertyAccessExpression
        if (access.questionDotToken) checkOptionalChain(access.expression, access.questionDotToken)
      },
      ElementAccessExpression(node) {
        const access = node as TsTypes.ElementAccessExpression
        if (access.questionDotToken) checkOptionalChain(access.expression, access.questionDotToken)
      },
      CallExpression(node) {
        const call = node as TsTypes.CallExpression
        if (call.questionDotToken) checkOptionalChain(call.expression, call.questionDotToken)
      },
    }
  },
})

export const recommended: readonly Rule[] = Object.freeze([noDebugger, noFloatingPromises])
export const strict: readonly Rule[] = Object.freeze([
  ...recommended,
  awaitThenable,
  noMisusedPromises,
  switchExhaustivenessCheck,
  noUnnecessaryCondition,
])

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
  return (fileName: string, text?: string): LintDiagnostic[] => {
    const raw = program ? text : (text ?? readFile(fileName))
    const source = program
      ? program.getSourceFile(fileName)
      : ts.createSourceFile(fileName, (raw ?? '').replace(/^\uFEFF/, ''), ts.ScriptTarget.Latest, true)
    if (!source) {
      const fallbackText = text ?? readFile(fileName)
      reportOutsideFiles([fileName], options.onOutsideProgram)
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
    else if (r === switchExhaustivenessCheck) names.push('switch-exhaustiveness-check')
    else if (r === noUnnecessaryCondition) names.push('no-unnecessary-condition')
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
    const outside: string[] = []
    const run = runner(programFor(paths, options), rules, options.readFile, {
      ...options,
      onOutsideProgram: options.onOutsideProgram ?? ((file) => outside.push(file)),
    })
    const results = paths.flatMap((path) => run(path))
    reportOutsideFiles(outside)
    return results
  } catch (error: unknown) {
    if (isTsUnavailableError(error)) {
      if (rules.every((r) => r === noDebugger)) {
        if (!rules.length) return []
        const readFile = options.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
        return paths.flatMap((path) => scanDebuggerStatements(path, readFile(path)))
      }
      return nativeLintOrThrow(error, paths, builtinRuleNames(rules), options)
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
