package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b byteBlock) bufferMethod(recv *ast.Node, key string, args []*ast.Node, depth int) localType {
	sub := func(e *ast.Node) localType { return b.expr(e, depth+1) }
	g := b.scope.globals
	switch key {
	case "floor":
		if len(args) == 1 && hasName(recv, "Math") && g.unmodified("Math") && sub(args[0]) == localNumber {
			return localNumber
		}
	case "reduce":
		if len(args) == 2 && sub(recv) == byteBatch && g.unmodified("Array") && sub(args[1]) == localNumber && b.sum(args[0]) {
			return localNumber
		}
	case "set":
		if !sub(recv).fits(byteViews) || len(args) == 2 && !sub(args[1]).fits(localNumber|localUndefined) {
			return 0
		}
		if ast.IsArrayLiteralExpression(args[0]) {
			for _, a := range args[0].Elements() {
				if sub(a) != localNumber {
					return 0
				}
			}
			return localVoid
		}
		if sub(args[0]).fits(byteViews) {
			return localVoid
		}
	case "test":
		if len(args) == 1 && sub(recv) == localRegex && sub(args[0]) == localString {
			return localBoolean
		}
	case "includes":
		if len(args) == 1 && sub(recv) == localString && sub(args[0]) == localString && g.string2015 {
			return localBoolean
		}
	case "join":
		if len(args) == 1 && sub(recv) == localStrings && sub(args[0]) == localString && g.unmodified("Array") {
			return localString
		}
	case "subarray":
		if len(args) == 2 && sub(recv).fits(byteViews) && sub(args[0]) == localNumber && sub(args[1]) == localNumber {
			return byteViews
		}
	case "digest":
		if len(args) != 2 || !memberOf(recv, ast.KindIdentifier) || !hasName(recv.Expression(), "crypto") || !hasName(recv.Name(), "subtle") || sub(args[0]) != localString || !ast.IsAsExpression(args[1]) {
			return 0
		}
		cast := args[1].AsAsExpression()
		if byteAnnotation(cast.Type) != byteView || !sub(cast.Expression).fits(byteViews) || g.dom["crypto"] == nil {
			return 0
		}
		for _, key := range []string{"crypto", "Crypto", "SubtleCrypto", "AlgorithmIdentifier", "BufferSource", "PromiseLike"} {
			if !g.unmodified(key) {
				return 0
			}
		}
		return byteDigest
	}
	return 0
}

func (b byteBlock) sum(fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Type() != nil || fn.TypeParameterList() != nil || fn.Modifiers() != nil || len(fn.Parameters()) != 2 || !ast.IsBinaryExpression(fn.Body()) {
		return false
	}
	a, p := fn.Parameters()[0], fn.Parameters()[1]
	for _, v := range fn.Parameters() {
		if v.Type() != nil || v.QuestionToken() != nil || v.Initializer() != nil || v.Modifiers() != nil || v.AsParameterDeclaration().DotDotDotToken != nil {
			return false
		}
	}
	if !localIdentifier(a.Name()) || hasName(a.Name(), "length") || !ast.IsObjectBindingPattern(p.Name()) || len(p.Name().Elements()) != 1 {
		return false
	}
	el := p.Name().Elements()[0]
	if !ast.IsBindingElement(el) || !hasName(el.Name(), "length") || el.Initializer() != nil || el.AsBindingElement().DotDotDotToken != nil || el.AsBindingElement().PropertyName != nil {
		return false
	}
	x := fn.Body().AsBinaryExpression()
	return x.OperatorToken.Kind == ast.KindPlusToken && hasName(x.Left, a.Name().Text()) && hasName(x.Right, "length")
}

func (b byteBlock) featureGuard(c *ast.IfStatement) bool {
	if !ast.IsBlock(c.ThenStatement) || !b.ignored(c.Expression) {
		return false
	}
	items := c.ThenStatement.AsBlock().Statements.Nodes
	if len(items) != 1 || !ast.IsReturnStatement(items[0]) || items[0].Expression() == nil || !b.ignored(items[0]) {
		return false
	}
	call := items[0].Expression()
	if !ast.IsCallExpression(call) || call.TypeArgumentList() != nil || call.AsCallExpression().QuestionDotToken != nil || !memberOf(call.Expression(), ast.KindIdentifier) {
		return false
	}
	name := call.Expression().Name().Text()
	receiver := call.Expression().Expression()
	args := call.Arguments()
	var opts *ast.Node
	switch name {
	case "toBase64":
		if !memberOf(c.Expression, ast.KindPropertyAccessExpression) || !memberOf(c.Expression.Expression(), ast.KindIdentifier) || !hasName(c.Expression.Expression().Expression(), "Uint8Array") || !hasName(c.Expression.Expression().Name(), "prototype") || !b.expr(receiver, 0).fits(byteViews) || len(args) != 1 || b.result != localString {
			return false
		}
		opts = args[0]
	case "fromBase64":
		if !memberOf(c.Expression, ast.KindIdentifier) || !hasName(c.Expression.Expression(), "Uint8Array") || !hasName(receiver, "Uint8Array") || len(args) != 2 || b.expr(args[0], 0) != localString || b.result != byteViews {
			return false
		}
		opts = args[1]
	default:
		return false
	}
	return hasName(c.Expression.Name(), name) && objectFits(opts, localFields{"alphabet": localString, "omitPadding": localBoolean | localOptional}, 0, b.expr)
}

func (b byteBlock) pushChunk(stmt, call *ast.Node) bool {
	if !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Name(), "push") || len(call.Arguments()) != 1 || call.TypeArgumentList() != nil || call.AsCallExpression().QuestionDotToken != nil {
		return false
	}
	v := b.vars[call.Expression().Expression().Text()]
	if v == nil || v.kind != byteChunks || !b.ignored(stmt) {
		return false
	}
	a := call.Arguments()[0]
	if !ast.IsCallExpression(a) || a.TypeArgumentList() != nil || a.AsCallExpression().QuestionDotToken != nil || len(a.Arguments()) != 2 || a.Arguments()[0].Kind != ast.KindNullKeyword || !memberOf(a.Expression(), ast.KindPropertyAccessExpression) || !hasName(a.Expression().Name(), "apply") {
		return false
	}
	fn := a.Expression().Expression()
	if !memberOf(fn, ast.KindIdentifier) || !hasName(fn.Expression(), "String") || !hasName(fn.Name(), "fromCharCode") || !b.expr(a.Arguments()[1], 0).fits(byteViews) {
		return false
	}
	v.kind = localStrings
	v.used = true
	return true
}
