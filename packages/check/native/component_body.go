package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b *componentScope) prop(n *ast.Node) bool {
	if n == nil || !ast.IsIdentifier(n) {
		return false
	}
	if _, ok := b.props[n.Text()]; !ok {
		return false
	}
	b.props[n.Text()] = true
	return true
}
func (b *componentScope) bag(n *ast.Node) bool {
	if !ast.IsObjectLiteralExpression(n) || len(n.Properties()) != 1 {
		return false
	}
	p := n.Properties()[0]
	return b.prop(recordProperty(p)) && ast.IsIdentifier(p.Name()) && !objectMemberName(p.Name().Text())
}
func (b *componentScope) invoke(n *ast.Node) bool {
	return ast.IsCallExpression(n) && n.TypeArgumentList() == nil && len(n.Arguments()) == 1 && hasName(n.Arguments()[0], b.caught) && b.prop(n.Expression())
}
func (b *componentScope) handler(fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) < 1 || len(fn.Parameters()) > 2 || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 3 || !(taskBlock{file: b.home}).arrow(fn) {
		return false
	}
	for _, p := range fn.Parameters() {
		if !plainParameter(p) || p.Initializer() != nil || !b.reserve(p.Name()) {
			return false
		}
	}
	ps := fn.Parameters()
	if ps[0].Type().Kind != ast.KindAnyKeyword {
		return false
	}
	b.caught = ps[0].Name().Text()
	if len(ps) == 2 {
		t := ps[1].Type()
		if !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || len(t.Parameters()) != 0 || t.Type().Kind != ast.KindVoidKeyword {
			return false
		}
		b.retry = ps[1].Name().Text()
	}
	ns := fn.Body().Statements()
	if !ast.IsIfStatement(ns[0]) || !ast.IsExpressionStatement(ns[1]) || !ast.IsReturnStatement(ns[2]) || ns[2].Expression() == nil || !ast.IsBinaryExpression(ns[2].Expression()) {
		return false
	}
	guard := ns[0].AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsBlock(guard.ThenStatement) || len(guard.ThenStatement.Statements()) != 1 {
		return false
	}
	fail := guard.ThenStatement.Statements()[0]
	if !ast.IsThrowStatement(fail) || fail.Expression() == nil || !hasName(fail.Expression(), b.caught) {
		return false
	}
	cond := guard.Expression
	if b.retry != "" {
		if !ast.IsPrefixUnaryExpression(cond) || cond.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !ast.IsParenthesizedExpression(cond.AsPrefixUnaryExpression().Operand) {
			return false
		}
		cond = cond.AsPrefixUnaryExpression().Operand.Expression()
	}
	if !ast.IsBinaryExpression(cond) {
		return false
	}
	op := cond.AsBinaryExpression()
	call := ns[1].Expression()
	ret := ns[2].Expression().AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindInstanceOfKeyword || !hasName(op.Left, b.caught) || !hasName(op.Right, "Promise") || ret.OperatorToken.Kind != ast.KindBarBarToken {
		return false
	}
	if b.retry == "" {
		return b.invoke(call) && b.invoke(ret.Left) && b.prop(ret.Right)
	}
	return factoryCall(call, b.caught, "finally", 1) && hasName(call.Arguments()[0], b.retry) && b.prop(ret.Left) && plainViewCall(ret.Right, 2) && b.renderer(ret.Right.Expression(), true) && hasName(ret.Right.Arguments()[0], b.fragment) && b.bag(ret.Right.Arguments()[1])
}
