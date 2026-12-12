package main

import "github.com/microsoft/typescript-go/internal/ast"

func (g globalValues) cryptoBinding() bool {
	if g.dom["crypto"] == nil || !g.domInterface("Crypto") || !g.domInterface("SubtleCrypto") {
		return false
	}
	for _, table := range g.extra {
		if sym := table["crypto"]; sym != nil {
			for _, d := range sym.Declarations {
				if !g.preservesValue(d, "crypto") {
					return false
				}
			}
		}
	}
	for _, name := range []string{"Algorithm", "AlgorithmIdentifier", "BufferSource", "PromiseLike"} {
		if !g.unmodified(name) {
			return false
		}
	}
	return true
}

func (b byteBlock) recordDigest(recv *ast.Node, args []*ast.Node, depth int) bool {
	if !memberOf(recv, ast.KindIdentifier) || !hasName(recv.Expression(), "crypto") || !hasName(recv.Name(), "subtle") || !b.scope.globals.cryptoBinding() || !ast.IsAsExpression(args[1]) {
		return false
	}
	cast := args[1].AsAsExpression()
	return simpleTypeName(cast.Type) == "ArrayBuffer" && b.expr(cast.Expression, depth+1) == byteSource && objectFits(args[0], localFields{"name": localString}, depth, b.expr)
}

// Verify the callback's receiver and result before using join's return
// type. The accumulator must contain strings produced from numeric bytes.
func (b byteBlock) mappedString(n *ast.Node, depth int) bool {
	g := b.scope.globals
	if !g.unmodified("Function") || !g.unmodified("CallableFunction") || !g.unmodified("Array") || !g.unmodified("ArrayConstructor") || !g.unmodified("Number") || !ast.IsStringLiteral(n.Arguments()[0]) {
		return false
	}
	call := n.Expression().Expression()
	if !plainViewCall(call, 2) || !memberOf(call.Expression(), ast.KindPropertyAccessExpression) || !hasName(call.Expression().Name(), "call") {
		return false
	}
	method := call.Expression().Expression()
	if !memberOf(method, ast.KindPropertyAccessExpression) || !hasName(method.Name(), "map") || !memberOf(method.Expression(), ast.KindIdentifier) || !hasName(method.Expression().Expression(), "Array") || !hasName(method.Expression().Name(), "prototype") {
		return false
	}
	if b.expr(call.Arguments()[0], depth+1) != byteView {
		return false
	}
	fn := call.Arguments()[1]
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 1 || !plainViewCall(fn.Body(), 1) {
		return false
	}
	p := fn.Parameters()[0]
	if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.Type() != nil || p.QuestionToken() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	slice, arg := fn.Body().Expression(), fn.Body().Arguments()[0]
	if !memberOf(slice, ast.KindParenthesizedExpression) || !hasName(slice.Name(), "slice") || !ast.IsPrefixUnaryExpression(arg) || arg.AsPrefixUnaryExpression().Operator != ast.KindMinusToken || !ast.IsNumericLiteral(arg.AsPrefixUnaryExpression().Operand) || !ast.IsBinaryExpression(slice.Expression().Expression()) {
		return false
	}
	plus := slice.Expression().Expression().AsBinaryExpression()
	if plus.OperatorToken.Kind != ast.KindPlusToken || !ast.IsStringLiteral(plus.Left) || !plainViewCall(plus.Right, 1) || !ast.IsNumericLiteral(plus.Right.Arguments()[0]) {
		return false
	}
	callee := plus.Right.Expression()
	return memberOf(callee, ast.KindIdentifier) && hasName(callee.Expression(), p.Name().Text()) && hasName(callee.Name(), "toString")
}
