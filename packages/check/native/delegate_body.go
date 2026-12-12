package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s *delegateScope) body(fn *ast.Node, void bool) bool {
	ps := fn.Parameters()
	names := make([]string, len(ps))
	seen := map[string]bool{}
	for i, p := range ps {
		key := p.Name().Text()
		if _, shadow := s.used[key]; shadow || seen[key] {
			return false
		}
		seen[key] = true
		names[i] = key
	}
	body := fn.Body().AsBlock().Statements.Nodes
	if !void {
		if len(body) != 1 || !ast.IsReturnStatement(body[0]) {
			return false
		}
		method := s.call(body[0].Expression(), names, ps)
		return method != nil && s.result(method.Type(), fn.Type())
	}
	if len(body) != 2 || len(ps) != 3 || ps[1].Type().Kind != ast.KindStringKeyword || fn.Type() != nil && fn.Type().Kind != ast.KindVoidKeyword || !s.guard(body[0], names[1]) {
		return false
	}
	n := body[1]
	if n.Kind != ast.KindForOfStatement && n.Kind != ast.KindForInStatement {
		return false
	}
	loop := n.AsForInOrOfStatement()
	if loop.AwaitModifier != nil || !ast.IsBinaryExpression(loop.Expression) || !ast.IsBlock(loop.Statement) {
		return false
	}
	item := dictionaryConst(loop.Initializer)
	if item == nil || !publicName(item.Name().Text()) || item.Type() != nil || item.Initializer() != nil || seen[item.Name().Text()] {
		return false
	}
	if _, shadow := s.used[item.Name().Text()]; shadow {
		return false
	}
	op := loop.Expression.AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindBarBarToken || !ast.IsArrayLiteralExpression(op.Right) || len(op.Right.Elements()) != 1 || !hasName(op.Right.Elements()[0], names[1]) {
		return false
	}
	parts := alternatives(s.transform(op.Left, names[1]))
	if len(parts) != 2 || parts[0].Kind != ast.KindArrayType || parts[0].AsArrayTypeNode().ElementType.Kind != ast.KindStringKeyword || parts[1].Kind != ast.KindLiteralType || parts[1].AsLiteralTypeNode().Literal.Kind != ast.KindNullKeyword {
		return false
	}
	inner := loop.Statement.AsBlock().Statements.Nodes
	if len(inner) != 1 || !ast.IsExpressionStatement(inner[0]) {
		return false
	}
	// The fallback is a string array. Both its keys and its values are strings.
	names[1] = item.Name().Text()
	return s.call(inner[0].Expression(), names, ps) != nil
}

func (s *delegateScope) call(n *ast.Node, args []string, ps []*ast.Node) *ast.Node {
	if !plainViewCall(n, len(args)) || !memberOf(n.Expression(), ast.KindPropertyAccessExpression) {
		return nil
	}
	obj := n.Expression().Expression()
	if obj.AsPropertyAccessExpression().QuestionDotToken != nil || obj.Expression().Kind != ast.KindThisKeyword || !ast.IsPrivateIdentifier(obj.Name()) || obj.Name().Text() != s.field {
		return nil
	}
	method := s.methods[n.Expression().Name().Text()]
	if method == nil || len(method.Parameters()) != len(args) {
		return nil
	}
	for i, arg := range n.Arguments() {
		if !hasName(arg, args[i]) || !s.sameType(ps[i].Type(), method.Parameters()[i].Type(), s.param, s.inner) {
			return nil
		}
	}
	return method
}

func (s *delegateScope) transform(n *ast.Node, input string) *ast.Node {
	if !plainViewCall(n, 1) || !hasName(n.Arguments()[0], input) || !ast.IsIdentifier(n.Expression()) {
		return nil
	}
	fn := forwardArrow(s.resolve(s.home, n.Expression().Text(), true))
	if fn == nil || len(fn.Parameters()) != 1 || !guardParam(fn.Parameters()[0]) || fn.Parameters()[0].Type().Kind != ast.KindStringKeyword {
		return nil
	}
	return fn.Type()
}

func (s *delegateScope) guard(n *ast.Node, input string) bool {
	if !ast.IsIfStatement(n) {
		return false
	}
	guard := n.AsIfStatement()
	cond := s.transform(guard.Expression, input)
	if cond == nil || cond.Kind != ast.KindBooleanKeyword || guard.ElseStatement != nil || !ast.IsBlock(guard.ThenStatement) {
		return false
	}
	b := guard.ThenStatement.AsBlock().Statements.Nodes
	if len(b) != 1 || !ast.IsThrowStatement(b[0]) || b[0].Expression() == nil || !ast.IsNewExpression(b[0].Expression()) {
		return false
	}
	v := b[0].Expression()
	if !ast.IsIdentifier(v.Expression()) || v.TypeArgumentList() != nil || v.ArgumentList() == nil || len(v.Arguments()) != 1 || !hasName(v.Arguments()[0], input) {
		return false
	}
	d := s.resolve(s.home, v.Expression().Text(), true)
	if d == nil || !ast.IsClassDeclaration(d) || !onlyModifier(d, ast.KindExportKeyword) || d.TypeParameterList() != nil || len(d.Members()) != 0 || ast.GetSourceFileOfNode(d).Locals["Error"] != nil {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(d)
	return len(bases) == 1 && ast.IsExpressionWithTypeArguments(bases[0]) && hasName(bases[0].Expression(), "Error") && bases[0].TypeArgumentList() == nil
}
