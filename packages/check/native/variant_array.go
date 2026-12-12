package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b variantBody) is(n *ast.Node, k variantKind) bool {
	return ast.IsIdentifier(n) && b.vars[n.Text()] == k
}

func (b variantBody) length(n *ast.Node) bool {
	return memberOf(n, ast.KindIdentifier) && b.is(n.Expression(), vArgs) && hasName(n.Name(), "length")
}

func (b variantBody) index(n *ast.Node) bool {
	if ast.IsNumericLiteral(n) {
		return true
	}
	if !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	return op.OperatorToken.Kind == ast.KindMinusToken && b.length(op.Left) && ast.IsNumericLiteral(op.Right)
}

func (b variantBody) anyElement(n *ast.Node) bool {
	if !ast.IsElementAccessExpression(n) {
		return false
	}
	e := n.AsElementAccessExpression()
	return e.QuestionDotToken == nil && b.is(e.Expression, vArgs) && b.index(e.ArgumentExpression)
}

func (b variantBody) restBranch(c *ast.IfStatement) bool {
	if !ast.IsBinaryExpression(c.Expression) || !ast.IsBlock(c.ThenStatement) || len(c.ThenStatement.Statements()) != 1 {
		return false
	}
	cond := c.Expression.AsBinaryExpression()
	stmt := c.ThenStatement.Statements()[0]
	if cond.OperatorToken.Kind != ast.KindAmpersandAmpersandToken || !ast.IsBinaryExpression(cond.Left) || !ast.IsBinaryExpression(cond.Right) {
		return false
	}
	a, t := cond.Left.AsBinaryExpression(), cond.Right.AsBinaryExpression()
	if !b.length(a.Left) || a.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsNumericLiteral(a.Right) || !ast.IsTypeOfExpression(t.Left) || !b.anyElement(t.Left.Expression()) || t.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsStringLiteral(t.Right) || t.Right.Text() != "function" {
		return false
	}
	set := viewAssign(stmt)
	if set == nil || !b.is(set.Left, vUnset) || !b.mutable[set.Left.Text()] || !b.anyElement(set.Right) {
		return false
	}
	b.vars[set.Left.Text()] = vOptional
	if c.ElseStatement == nil {
		return true
	}
	if !ast.IsIfStatement(c.ElseStatement) {
		return false
	}
	next := c.ElseStatement.AsIfStatement()
	if next.ElseStatement != nil || !ast.IsBinaryExpression(next.Expression) || !ast.IsBlock(next.ThenStatement) || len(next.ThenStatement.Statements()) != 1 {
		return false
	}
	x := next.Expression.AsBinaryExpression()
	push := next.ThenStatement.Statements()[0]
	if x.OperatorToken.Kind != ast.KindGreaterThanToken || !b.length(x.Left) || !ast.IsNumericLiteral(x.Right) || !ast.IsExpressionStatement(push) {
		return false
	}
	call := push.Expression()
	if !plainViewCall(call, 1) || !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Name(), "push") || !b.is(call.Expression().Expression(), vCases) || !ast.IsSpreadElement(call.Arguments()[0]) {
		return false
	}
	slice := call.Arguments()[0].Expression()
	return plainViewCall(slice, 2) && memberOf(slice.Expression(), ast.KindIdentifier) && hasName(slice.Expression().Name(), "slice") && b.is(slice.Expression().Expression(), vArgs) && b.index(slice.Arguments()[0]) && b.index(slice.Arguments()[1])
}

func (b variantBody) sink(fn *ast.Node) bool {
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 2 || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 2 {
		return false
	}
	k, v := fn.Parameters()[0], fn.Parameters()[1]
	if !guardParam(k) || !guardParam(v) || k.Type().Kind != ast.KindStringKeyword || v.Type().Kind != ast.KindUnknownKeyword || hasName(k.Name(), v.Name().Text()) || b.vars[k.Name().Text()] != 0 || b.vars[v.Name().Text()] != 0 {
		return false
	}
	stmts := fn.Body().Statements()
	a := viewAssign(stmts[0])
	if a == nil || !b.is(a.Left, vBool) || !b.mutable[a.Left.Text()] || a.Right.Kind != ast.KindTrueKeyword || !ast.IsExpressionStatement(stmts[1]) || !ast.IsBinaryExpression(stmts[1].Expression()) {
		return false
	}
	op := stmts[1].Expression().AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsElementAccessExpression(op.Left) || !hasName(op.Right, v.Name().Text()) {
		return false
	}
	e := op.Left.AsElementAccessExpression()
	return e.QuestionDotToken == nil && b.is(e.Expression, vMap) && hasName(e.ArgumentExpression, k.Name().Text())
}

func (b variantBody) some(fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 1 || !plainViewCall(fn.Body(), 3) {
		return false
	}
	p := fn.Parameters()[0]
	if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.QuestionToken() != nil || p.Type() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || b.vars[p.Name().Text()] != 0 || b.links.home.Locals[p.Name().Text()] != nil {
		return false
	}
	call := fn.Body()
	args := call.Arguments()
	if !ast.IsIdentifier(call.Expression()) || !hasName(args[0], p.Name().Text()) || !memberOf(args[1], ast.KindThisKeyword) || !hasName(args[1].Name(), b.item) || !b.is(args[2], vSink) {
		return false
	}
	d := b.links.resolve(b.links.home, call.Expression().Text(), true)
	if d == nil || !ast.IsVariableDeclaration(d) || d.Parent.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return false
	}
	f := d.Initializer()
	if f.Modifiers() != nil || f.TypeParameterList() != nil || f.Type() == nil || f.Type().Kind != ast.KindBooleanKeyword || len(f.Parameters()) != 3 {
		return false
	}
	for i, a := range f.Parameters() {
		if !guardParam(a) {
			return false
		}
		if i < 2 {
			if a.Type().Kind != ast.KindAnyKeyword && a.Type().Kind != ast.KindUnknownKeyword {
				return false
			}
		} else {
			t := a.Type()
			if !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || t.Type().Kind != ast.KindVoidKeyword || len(t.Parameters()) != 2 {
				return false
			}
			k, v := t.Parameters()[0], t.Parameters()[1]
			if !plainParameter(k) || !plainParameter(v) || k.Type().Kind != ast.KindStringKeyword || v.Type().Kind != ast.KindUnknownKeyword {
				return false
			}
		}
	}
	return true
}
