package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s *providerScope) tag(n *ast.Node, push bool) bool {
	if n == nil || !ast.IsObjectLiteralExpression(n) || len(n.Properties()) != 2 {
		return false
	}
	fields := n.Properties()
	call, props := recordProperty(fields[0]), recordProperty(fields[1])
	if !ast.IsIdentifier(fields[0].Name()) || !ast.IsIdentifier(fields[1].Name()) || hasName(fields[0].Name(), fields[1].Name().Text()) || !emptyLiteral(props) || !plainViewCall(call, 1) || !ast.IsIdentifier(call.Expression()) {
		return false
	}
	d := s.resolve(s.home, call.Expression().Text(), true)
	fn := forwardArrow(d)
	if fn == nil || len(fn.Parameters()) != 1 || !plainParameter(fn.Parameters()[0]) || simpleTypeName(fn.Parameters()[0].Type()) != "Function" || ast.GetSourceFileOfNode(fn).Locals["Function"] != nil {
		return false
	}
	cb := call.Arguments()[0]
	if !walkArrow(cb, 0) || cb.Type() != nil || !s.arrow(cb) {
		return false
	}
	expr := cb.Body().Statements()[0]
	if !ast.IsExpressionStatement(expr) {
		return false
	}
	if push {
		return factoryCall(expr.Expression(), s.stack, "push", 1) && hasName(expr.Expression().Arguments()[0], s.value)
	}
	return factoryCall(expr.Expression(), s.stack, "pop", 0)
}
func (s *providerScope) appendArg(stmt *ast.Node) *ast.Node {
	if !ast.IsExpressionStatement(stmt) || !plainViewCall(stmt.Expression(), 1) {
		return nil
	}
	fn := stmt.Expression().Expression()
	if !memberOf(fn, ast.KindPropertyAccessExpression) || !hasName(fn.Name(), "push") || !memberOf(fn.Expression(), ast.KindIdentifier) || !hasName(fn.Expression().Expression(), s.bag) || !hasName(fn.Expression().Name(), s.field) {
		return nil
	}
	return stmt.Expression().Arguments()[0]
}
func (s *providerScope) body(ns []*ast.Node) bool {
	test, block := bodyBranch(ns[0])
	if test == nil || !ast.IsPrefixUnaryExpression(test) || test.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !hasName(test.AsPrefixUnaryExpression().Operand, s.children) || len(block.Statements()) != 1 {
		return false
	}
	ret := block.Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !hasName(ret.Expression(), "undefined") {
		return false
	}
	bag := indexedConst(ns[1])
	if bag == nil || !s.reserve(bag.Name()) || bag.Type() == nil || bag.Type().Kind != ast.KindTypeLiteral || len(bag.Type().Members()) != 1 || bag.Initializer() == nil || !ast.IsObjectLiteralExpression(bag.Initializer()) || len(bag.Initializer().Properties()) != 1 {
		return false
	}
	m, prop := bag.Type().Members()[0], bag.Initializer().Properties()[0]
	if !errorProperty(m, false) || m.Type().Kind != ast.KindAnyKeyword || !ast.IsPropertyAssignment(prop) || !hasName(prop.Name(), m.Name().Text()) || !s.tag(providerSingle(recordProperty(prop)), true) {
		return false
	}
	s.bag, s.field = bag.Name().Text(), m.Name().Text()
	if !ast.IsIfStatement(ns[2]) {
		return false
	}
	c := ns[2].AsIfStatement()
	if !factoryCall(c.Expression, "Array", "isArray", 1) || !hasName(c.Expression.Arguments()[0], s.children) || !ast.IsBlock(c.ThenStatement) || len(c.ThenStatement.Statements()) != 1 || c.ElseStatement == nil || !ast.IsBlock(c.ElseStatement) || len(c.ElseStatement.Statements()) != 1 {
		return false
	}
	yes, no := s.appendArg(c.ThenStatement.Statements()[0]), s.appendArg(c.ElseStatement.Statements()[0])
	if yes == nil || !ast.IsSpreadElement(yes) || !factoryCall(yes.Expression(), s.children, "flat", 0) || no == nil || !hasName(no, s.children) || !s.tag(s.appendArg(ns[3]), false) {
		return false
	}
	obj := indexedConst(ns[4])
	if obj == nil || !s.reserve(obj.Name()) || obj.Type() != nil || obj.Initializer() == nil || !ast.IsObjectLiteralExpression(obj.Initializer()) {
		return false
	}
	fields := map[string]bool{}
	seen := false
	for _, p := range obj.Initializer().Properties() {
		x := recordProperty(p)
		if x == nil || !ast.IsIdentifier(p.Name()) || fields[p.Name().Text()] {
			return false
		}
		fields[p.Name().Text()] = true
		if hasName(x, s.bag) {
			seen = true
		} else if !ast.IsStringLiteral(x) {
			return false
		}
	}
	return seen && s.onError(classWrite(ns[5]), obj.Name().Text()) && ast.IsReturnStatement(ns[6]) && ns[6].Expression() != nil && hasName(ns[6].Expression(), obj.Name().Text())
}
func (s *providerScope) onError(w *ast.BinaryExpression, name string) bool {
	if w == nil || !ast.IsElementAccessExpression(w.Left) || !ast.IsArrowFunction(w.Right) {
		return false
	}
	slot := w.Left.AsElementAccessExpression()
	if slot.QuestionDotToken != nil || !ast.IsParenthesizedExpression(slot.Expression) || !ast.IsIdentifier(slot.ArgumentExpression) {
		return false
	}
	ref := assertedAny(slot.Expression.Expression())
	if ref == nil || !hasName(ref, name) {
		return false
	}
	sym := s.resolve(s.home, slot.ArgumentExpression.Text(), true)
	if sym == nil || !ast.IsVariableDeclaration(sym) || dictionaryConst(sym.Parent) != sym || sym.Type() != nil || !plainViewCall(sym.Initializer(), 1) || !hasName(sym.Initializer().Expression(), "Symbol") || !ast.IsStringLiteral(sym.Initializer().Arguments()[0]) || ast.GetSourceFileOfNode(sym).Locals["Symbol"] != nil {
		return false
	}
	fn := w.Right
	if fn.Modifiers() != nil || fn.Type() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || !(taskBlock{file: s.home}).arrow(fn) || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 2 {
		return false
	}
	p := fn.Parameters()[0]
	pop, fail := fn.Body().Statements()[0], fn.Body().Statements()[1]
	return plainParameter(p) && s.reserve(p.Name()) && p.Type().Kind == ast.KindUnknownKeyword && p.Initializer() == nil && ast.IsExpressionStatement(pop) && factoryCall(pop.Expression(), s.stack, "pop", 0) && ast.IsThrowStatement(fail) && fail.Expression() != nil && hasName(fail.Expression(), p.Name().Text())
}
