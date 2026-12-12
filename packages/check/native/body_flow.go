package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b *bodyScope) request(n *ast.Node) bool {
	if !memberOf(n, ast.KindPropertyAccessExpression) || !memberOf(n.Expression(), ast.KindIdentifier) || !hasName(n.Expression().Expression(), b.context) {
		return false
	}
	prop, raw := n.Expression().Name().Text(), n.Name().Text()
	if b.source != "" {
		return b.source == prop && b.raw == raw
	}
	cls := b.getter(b.ctx, prop)
	if cls == nil || !ast.IsClassDeclaration(cls) || ast.GetSourceFileOfNode(cls).Locals["Request"] != nil {
		return false
	}
	for _, tp := range cls.TypeParameters() {
		if hasName(tp.Name(), "Request") {
			return false
		}
	}
	for _, m := range cls.Members() {
		if ast.IsPropertyDeclaration(m) && hasName(m.Name(), raw) && m.Modifiers() == nil && m.PostfixToken() == nil && simpleTypeName(m.Type()) == "Request" {
			b.source, b.raw = prop, raw
			return true
		}
	}
	return false
}
func (b *bodyScope) field(n *ast.Node, k string) bool {
	return memberOf(n, ast.KindPropertyAccessExpression) && hasName(n.Name(), k) && b.request(n.Expression())
}
func (b *bodyScope) headerCall(n *ast.Node, k string) bool {
	return plainViewCall(n, 1) && ast.IsStringLiteral(n.Arguments()[0]) && memberOf(n.Expression(), ast.KindPropertyAccessExpression) && hasName(n.Expression().Name(), k) && b.field(n.Expression().Expression(), "headers")
}
func (b *bodyScope) accepts(n *ast.Node) bool {
	return plainViewCall(n, 1) && hasName(n.Expression(), b.reject) && hasName(n.Arguments()[0], b.context)
}
func (b *bodyScope) resume(n *ast.Node) bool {
	return plainViewCall(n, 0) && hasName(n.Expression(), b.next)
}
func bodyBranch(n *ast.Node) (*ast.Node, *ast.Node) {
	if !ast.IsIfStatement(n) {
		return nil, nil
	}
	c := n.AsIfStatement()
	if c.ElseStatement != nil || !ast.IsBlock(c.ThenStatement) {
		return nil, nil
	}
	return c.Expression, c.ThenStatement
}
func (b *bodyScope) handler(ret *ast.Node, key string) bool {
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	fn := ret.Expression()
	if !onlyModifier(fn, ast.KindAsyncKeyword) || fn.TypeParameterList() != nil || fn.AsFunctionExpression().AsteriskToken != nil || fn.Name() != nil && !hasName(fn.Name(), key) || fn.Type() != nil || len(fn.Parameters()) != 2 {
		return false
	}
	for _, p := range fn.Parameters() {
		if !errorParameter(p) || p.Type() != nil || p.Initializer() != nil || p.QuestionToken() != nil || !b.reserve(p.Name()) {
			return false
		}
	}
	b.context, b.next = fn.Parameters()[0].Name().Text(), fn.Parameters()[1].Name().Text()
	ns := fn.Body().Statements()
	if len(ns) != 10 || !ast.IsReturnStatement(ns[9]) || !b.resume(ns[9].Expression()) {
		return false
	}
	guard, early := bodyBranch(ns[0])
	if guard == nil || !ast.IsPrefixUnaryExpression(guard) || guard.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !b.field(guard.AsPrefixUnaryExpression().Operand, "body") || len(early.Statements()) != 1 || !ast.IsReturnStatement(early.Statements()[0]) || !b.resume(early.Statements()[0].Expression()) {
		return false
	}
	if !b.sizeHeader(ns[1:4]) {
		return false
	}
	return b.buffer(ns[4:9])
}
func (b *bodyScope) sizeHeader(ns []*ast.Node) bool {
	a, d := indexedConst(ns[0]), indexedConst(ns[1])
	for _, decl := range []*ast.Node{a, d} {
		if decl == nil || decl.Type() != nil || !b.reserve(decl.Name()) || !b.headerCall(decl.Initializer(), "has") {
			return false
		}
	}
	cond, block := bodyBranch(ns[2])
	if cond == nil || len(block.Statements()) != 2 {
		return false
	}
	pair := streamOp(cond, ast.KindAmpersandAmpersandToken)
	if pair == nil || !hasName(pair.Left, d.Name().Text()) || !ast.IsPrefixUnaryExpression(pair.Right) || pair.Right.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !hasName(pair.Right.AsPrefixUnaryExpression().Operand, a.Name().Text()) {
		return false
	}
	total := indexedConst(block.Statements()[0])
	ret := block.Statements()[1]
	if total == nil || total.Type() != nil || !b.reserve(total.Name()) || !plainViewCall(total.Initializer(), 2) || !hasName(total.Initializer().Expression(), "parseInt") || !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsConditionalExpression(ret.Expression()) {
		return false
	}
	args := total.Initializer().Arguments()
	if _, ok := decimalInteger(args[1]); !ok {
		return false
	}
	read := streamOp(args[0], ast.KindBarBarToken)
	sub := ret.Expression().AsConditionalExpression()
	cmp := streamOp(sub.Condition, ast.KindGreaterThanToken)
	return read != nil && b.headerCall(read.Left, "get") && ast.IsStringLiteral(read.Right) && cmp != nil && hasName(cmp.Left, total.Name().Text()) && hasName(cmp.Right, b.cap) && b.accepts(sub.WhenTrue) && b.resume(sub.WhenFalse)
}
