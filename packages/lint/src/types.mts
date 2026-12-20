/// <reference path="./external-deps.d.ts" />
import { ts } from '@pulsec/check/runtime'
import type TsTypes from 'typescript'

export interface TypeInfo {
  readonly raw: TsTypes.Type
  isPromiseLike(): boolean
  containsPromise(): boolean
  isAssignableTo(target: string | TsTypes.Type): boolean
  toString(): string
}

export type TypeQueryFn = (node: TsTypes.Node) => TypeInfo

// Only classify expressions whose result cannot acquire a thenable type through contextual typing.
export function definitelyPrimitive(node: TsTypes.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.VoidExpression:
    case ts.SyntaxKind.TypeOfExpression:
    case ts.SyntaxKind.DeleteExpression:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.BigIntLiteral:
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      return true
    case ts.SyntaxKind.ParenthesizedExpression:
      return definitelyPrimitive((node as TsTypes.ParenthesizedExpression).expression)
    default:
      return false
  }
}

export function typeQueries(checker: TsTypes.TypeChecker): TypeQueryFn {
  const cache = new WeakMap<TsTypes.Node, TypeInfo>()
  function thenable(type: TsTypes.Type, node: TsTypes.Node): boolean {
    if (type.isUnion()) return type.types.some((part) => thenable(part, node))
    const prop = checker.getPropertyOfType(type, 'then')
    if (!prop) return false
    const then = checker.getTypeOfSymbolAtLocation(prop, node)
    return then.getCallSignatures().some((signature) => {
      const arg = signature.getParameters()[0]
      return (
        !!arg &&
        checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(arg, node)).getCallSignatures().length >
          0
      )
    })
  }
  return (node: TsTypes.Node): TypeInfo => {
    let info = cache.get(node)
    if (info) return info
    let type: TsTypes.Type | undefined
    let promise: boolean | undefined
    info = {
      get raw() {
        return (type ??= checker.getTypeAtLocation(node))
      },
      isPromiseLike() {
        return (promise ??= !definitelyPrimitive(node) && thenable(this.raw, node))
      },
      containsPromise() {
        const types = this.raw.isUnion() ? this.raw.types : [this.raw]
        return types.some(
          (t) =>
            (checker.isArrayType(t) || checker.isTupleType(t)) &&
            checker.getTypeArguments(t as TsTypes.TypeReference).some((element) => thenable(element, node)),
        )
      },
      isAssignableTo(target: string | TsTypes.Type) {
        let resolvedTarget: TsTypes.Type
        if (typeof target === 'string') {
          let symbol = checker.resolveName(target, node, ts.SymbolFlags.Type, false)
          if (!symbol) throw new Error('Cannot resolve type ' + target)
          if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
          resolvedTarget = checker.getDeclaredTypeOfSymbol(symbol)
        } else {
          resolvedTarget = target
        }
        return checker.isTypeAssignableTo(this.raw, resolvedTarget)
      },
      toString() {
        return checker.typeToString(this.raw)
      },
    }
    cache.set(node, info)
    return info
  }
}

export function isFloatingPromise(node: TsTypes.Expression, query: TypeQueryFn): boolean {
  while (ts.isParenthesizedExpression(node)) node = node.expression
  if (definitelyPrimitive(node)) return false
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return false
    if (
      op === ts.SyntaxKind.CommaToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    )
      return isFloatingPromise(node.left, query) || isFloatingPromise(node.right, query)
  }
  if (ts.isConditionalExpression(node))
    return isFloatingPromise(node.whenTrue, query) || isFloatingPromise(node.whenFalse, query)
  const info = query(node)
  if (info.containsPromise()) return true
  if (!info.isPromiseLike()) return false
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    if (!query(node.expression.expression).isPromiseLike()) return true
    const name = node.expression.name.text
    if (name === 'finally') return isFloatingPromise(node.expression.expression, query)
    const handler = name === 'then' ? node.arguments[1] : name === 'catch' ? node.arguments[0] : undefined
    if (handler && query(handler).raw.getCallSignatures().length) return false
  }
  return true
}
