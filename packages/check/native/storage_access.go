package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"strings"
)

func (s *storageScope) getter(stmt *ast.Node, optional bool) (*ast.Node, string) {
	d := dictionaryConst(stmt.AsVariableStatement().DeclarationList)
	if d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return nil, ""
	}
	fn := d.Initializer()
	if fn.Modifiers() != nil || len(fn.Parameters()) != 0 || len(fn.TypeParameters()) != 1 || !ast.IsBlock(fn.Body()) {
		return nil, ""
	}
	tok := fn.AsArrowFunction().EqualsGreaterThanToken
	if tok == nil || strings.ContainsAny(s.home.Text()[tok.Pos():tok.End()], "\r\n") {
		return nil, ""
	}
	tp := fn.TypeParameters()[0].AsTypeParameterDeclaration()
	k := fn.TypeParameters()[0].Name().Text()
	if !publicName(k) || s.names[k] || fn.TypeParameters()[0].Modifiers() != nil || simpleTypeName(tp.Constraint) == "" || simpleTypeName(tp.DefaultType) == "" || s.named(tp.Constraint) != s.env || s.named(tp.DefaultType) != s.env {
		return nil, ""
	}
	t := fn.Type()
	if optional {
		t = storageUnion(t)
	}
	if simpleTypeName(taskArg(t, s.box)) != k {
		return nil, ""
	}
	return fn, k
}
func (s *storageScope) access(first, second *ast.Node) bool {
	read, k := s.getter(first, true)
	must, j := s.getter(second, false)
	if read == nil || must == nil || len(read.Body().Statements()) != 1 || len(must.Body().Statements()) != 3 {
		return false
	}
	r := read.Body().Statements()[0]
	if !ast.IsReturnStatement(r) || r.Expression() == nil || !ast.IsAsExpression(r.Expression()) || simpleTypeName(taskArg(storageUnion(r.Expression().Type()), s.box)) != k {
		return false
	}
	call := r.Expression().Expression()
	if !plainViewCall(call, 0) || !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Expression(), s.store) {
		return false
	}
	s.read = call.Expression().Name().Text()
	ns := must.Body().Statements()
	d := indexedConst(ns[0])
	if d == nil || !s.reserve(d.Name()) || d.Type() != nil || d.Initializer() == nil || !ast.IsCallExpression(d.Initializer()) || !ast.IsIfStatement(ns[1]) || !ast.IsReturnStatement(ns[2]) || ns[2].Expression() == nil || !hasName(ns[2].Expression(), d.Name().Text()) {
		return false
	}
	use := d.Initializer()
	if !hasName(use.Expression(), read.Parent.Name().Text()) || use.AsCallExpression().QuestionDotToken != nil || len(use.Arguments()) != 0 || len(use.TypeArguments()) != 1 || use.TypeArgumentList().HasTrailingComma() || simpleTypeName(use.TypeArguments()[0]) != j {
		return false
	}
	guard := ns[1].AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsPrefixUnaryExpression(guard.Expression) || !ast.IsBlock(guard.ThenStatement) || len(guard.ThenStatement.Statements()) != 1 {
		return false
	}
	test := guard.Expression.AsPrefixUnaryExpression()
	fail := guard.ThenStatement.Statements()[0]
	if test.Operator != ast.KindExclamationToken || !hasName(test.Operand, d.Name().Text()) || !ast.IsThrowStatement(fail) || fail.Expression() == nil || !ast.IsNewExpression(fail.Expression()) {
		return false
	}
	err := fail.Expression()
	return hasName(err.Expression(), "Error") && err.TypeArgumentList() == nil && len(err.Arguments()) == 1 && ast.IsStringLiteral(err.Arguments()[0])
}
