package main

import "github.com/microsoft/typescript-go/internal/ast"

const flowPredicate localType = 1 << 30

func (b redirectFlow) option(n *ast.Node) localType {
	if !ast.IsPropertyAccessExpression(n) || !ast.IsIdentifier(n.Name()) || !hasName(n.Expression(), b.options) || n.AsPropertyAccessExpression().QuestionDotToken == nil && !b.narrowed {
		return 0
	}
	b.read = true
	return b.fields[n.Name().Text()]
}
func (b redirectFlow) path(n *ast.Node) bool {
	if b.url == "" || !memberOf(n, ast.KindIdentifier) || !hasName(n.Expression(), b.url) || !hasName(n.Name(), "pathname") {
		return false
	}
	b.used[b.url] = true
	return true
}
func (b redirectFlow) guard(n *ast.Node, depth int) bool {
	if depth > 32 {
		return false
	}
	if b.option(n) == localBoolean {
		return true
	}
	switch n.Kind {
	case ast.KindParenthesizedExpression:
		return b.guard(n.Expression(), depth+1)
	case ast.KindPrefixUnaryExpression:
		op := n.AsPrefixUnaryExpression()
		return op.Operator == ast.KindExclamationToken && b.guard(op.Operand, depth+1)
	case ast.KindCallExpression:
		return n.AsCallExpression().QuestionDotToken != nil && n.TypeArgumentList() == nil && len(n.Arguments()) == 1 && b.option(n.Expression()) == flowPredicate && b.expr(n.Arguments()[0], 0) == localString
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		switch op.OperatorToken.Kind {
		case ast.KindAmpersandAmpersandToken, ast.KindBarBarToken:
			return b.guard(op.Left, depth+1) && b.guard(op.Right, depth+1)
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			if ast.IsStringLiteral(op.Right) {
				return !ast.IsStringLiteral(op.Left) && b.expr(op.Left, 0)&localString != 0
			}
			if _, ok := decimalInteger(op.Right); ok && ast.IsPropertyAccessExpression(op.Left) && op.Left.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(op.Left.Name(), "status") {
				r := op.Left.Expression()
				if memberOf(r, ast.KindIdentifier) && hasName(r.Expression(), b.receiver) && responseGetter(b.ctx, r.Name().Text()) {
					b.accessed = true
					return true
				}
			}
		}
	}
	return false
}

func (b redirectFlow) expr(n *ast.Node, depth int) localType {
	if depth > 16 {
		return 0
	}
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	if _, ok := decimalInteger(n); ok {
		return localNumber
	}
	switch n.Kind {
	case ast.KindStringLiteral:
		return localString
	case ast.KindPropertyAccessExpression:
		if b.path(n) || b.requestMember(n) {
			return localString
		}
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "length") && sub(n.Expression()) == localString {
			return localNumber
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		if op.OperatorToken.Kind == ast.KindMinusToken && sub(op.Left) == localNumber && sub(op.Right) == localNumber {
			return localNumber
		}
	case ast.KindCallExpression:
		if b.url != "" && factoryCall(n, b.url, "toString", 0) {
			b.used[b.url] = true
			return localString
		}
		m := n.Expression()
		if !ast.IsPropertyAccessExpression(m) || m.AsPropertyAccessExpression().QuestionDotToken != nil || sub(m.Expression()) != localString {
			return 0
		}
		args := n.Arguments()
		if hasName(m.Name(), "at") && plainViewCall(n, 1) && sub(args[0]) == localNumber {
			return localString | localUndefined
		}
		if hasName(m.Name(), "substring") && plainViewCall(n, 2) && sub(args[0]) == localNumber && sub(args[1]) == localNumber {
			return localString
		}
	}
	return 0
}
