package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

func factoryParams(fn *ast.Node, n int) bool {
	ps := fn.TypeParameters()
	if len(ps) != n {
		return false
	}
	for i, p := range ps {
		t := p.AsTypeParameterDeclaration()
		if p.Modifiers() != nil || !validBinding(p.Name().Text()) || t.DefaultType != nil || (t.Constraint != nil) != (i == 1) {
			return false
		}
		for _, prev := range ps[:i] {
			if p.Name().Text() == prev.Name().Text() {
				return false
			}
		}
	}
	return true
}
func factoryUnary(t *ast.Node) bool {
	return t != nil && ast.IsFunctionTypeNode(t) && t.TypeParameterList() == nil && len(t.Parameters()) == 1 && guardParam(t.Parameters()[0])
}
func factoryPredicate(fn *ast.Node) *ast.Node {
	if fn.Type() == nil || fn.Type().Kind != ast.KindTypePredicate {
		return nil
	}
	p := fn.Type().AsTypePredicateNode()
	if p.AssertsModifier != nil || !hasName(p.ParameterName, fn.Parameters()[0].Name().Text()) {
		return nil
	}
	return p.Type
}

// Resolve the inference variable only inside the true branch of the
// conditional. The fallback has no successful narrowing.
func inferredGuard(t *ast.Node, callback string) bool {
	if t.Kind != ast.KindConditionalType {
		return false
	}
	c := t.AsConditionalTypeNode()
	if simpleTypeName(c.CheckType) != callback || c.FalseType.Kind != ast.KindNeverKeyword || !factoryUnary(c.ExtendsType) || c.ExtendsType.Parameters()[0].Type().Kind != ast.KindAnyKeyword {
		return false
	}
	v := factoryPredicate(c.ExtendsType)
	if v == nil || v.Kind != ast.KindInferType {
		return false
	}
	p := v.AsInferTypeNode().TypeParameter
	return p.AsTypeParameterDeclaration().Constraint == nil && simpleTypeName(c.TrueType) == p.Name().Text()
}

func (s *factoryScope) overloads(group []*ast.Node) bool {
	s.builder = group[0].Name().Text()
	for i, fn := range group {
		count := 2
		if i == 1 {
			count = 3
		}
		if !ast.IsFunctionDeclaration(fn) || fn.Name() == nil || !hasName(fn.Name(), s.builder) || !onlyModifier(fn, ast.KindExportKeyword) || fn.AsFunctionDeclaration().AsteriskToken != nil || (fn.Body() != nil) != (i == 2) || !factoryParams(fn, count) || len(fn.Parameters()) != 1 || !guardParam(fn.Parameters()[0]) || fn.Type() == nil || !ast.IsTypeReferenceNode(fn.Type()) || len(fn.Type().TypeArguments()) != count || fn.Type().TypeArgumentList().HasTrailingComma() {
			return false
		}
		ps := fn.TypeParameters()
		input, second := ps[0].Name().Text(), ps[1].Name().Text()
		param := fn.Parameters()[0]
		bound := ps[1].AsTypeParameterDeclaration().Constraint
		args := fn.Type().TypeArguments()
		for _, p := range ps {
			if hasName(fn.Type().AsTypeReferenceNode().TypeName, p.Name().Text()) {
				return false
			}
		}
		if simpleTypeName(args[0]) != input || i < 2 && !s.resultAlias(fn.Type(), count) {
			return false
		}
		if i == 1 {
			t := param.Type()
			if simpleTypeName(bound) != input || !factoryUnary(t) || simpleTypeName(t.Parameters()[0].Type()) != input || simpleTypeName(factoryPredicate(t)) != second || simpleTypeName(args[1]) != second || simpleTypeName(args[2]) != ps[2].Name().Text() {
				return false
			}
			continue
		}
		if !factoryUnary(bound) || simpleTypeName(bound.Parameters()[0].Type()) != input || bound.Type().Kind != ast.KindUnknownKeyword || simpleTypeName(param.Type()) != second || !inferredGuard(args[1], second) {
			return false
		}
		if i == 2 && (s.links.named(fn.Type()) != s.guard || param.Name().Text() == "Boolean" || !s.construct(fn, input, param.Name().Text())) {
			return false
		}
	}
	return true
}

func factoryNullish(parts []*ast.Node) bool {
	return len(parts) == 2 && parts[0].Kind == ast.KindLiteralType && parts[0].AsLiteralTypeNode().Literal.Kind == ast.KindNullKeyword && parts[1].Kind == ast.KindUndefinedKeyword
}
func factoryNullTest(e *ast.Node, name string, neg bool) bool {
	if name == "undefined" || !ast.IsBinaryExpression(e) {
		return false
	}
	pair := e.AsBinaryExpression()
	op, join := ast.KindEqualsEqualsEqualsToken, ast.KindBarBarToken
	if neg {
		op, join = ast.KindExclamationEqualsEqualsToken, ast.KindAmpersandAmpersandToken
	}
	if pair.OperatorToken.Kind != join || !ast.IsBinaryExpression(pair.Left) || !ast.IsBinaryExpression(pair.Right) {
		return false
	}
	a, b := pair.Left.AsBinaryExpression(), pair.Right.AsBinaryExpression()
	return a.OperatorToken.Kind == op && b.OperatorToken.Kind == op && hasName(a.Left, name) && hasName(b.Left, name) && a.Right.Kind == ast.KindNullKeyword && hasName(b.Right, "undefined")
}
func (s *factoryScope) primitive(fn *ast.Node) bool {
	e := factoryReturn(fn)
	if e == nil || fn.AsFunctionDeclaration().AsteriskToken != nil || len(fn.Parameters()) != 1 || !guardParam(fn.Parameters()[0]) {
		return false
	}
	t := factoryPredicate(fn)
	if t == nil {
		return false
	}
	p := fn.Parameters()[0]
	name := p.Name().Text()
	if p.Type().Kind == ast.KindUnknownKeyword && fn.TypeParameterList() == nil {
		return t.Kind == ast.KindUnknownKeyword && e.Kind == ast.KindTrueKeyword || t.Kind == ast.KindTypeLiteral && len(t.Members()) == 0 && factoryNullTest(e, name, true)
	}
	parts := alternatives(p.Type())
	if !factoryParams(fn, 1) || len(parts) < 2 || simpleTypeName(parts[0]) != fn.TypeParameters()[0].Name().Text() {
		return false
	}
	if factoryNullish(parts[1:]) {
		return factoryNullish(alternatives(t)) && factoryNullTest(e, name, false)
	}
	if len(parts) != 2 || parts[1].Kind != t.Kind || !ast.IsBinaryExpression(e) {
		return false
	}
	test := e.AsBinaryExpression()
	if test.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsTypeOfExpression(test.Left) || !hasName(test.Left.Expression(), name) || !ast.IsStringLiteral(test.Right) {
		return false
	}
	switch t.Kind {
	case ast.KindNumberKeyword, ast.KindStringKeyword, ast.KindBigIntKeyword, ast.KindBooleanKeyword, ast.KindSymbolKeyword:
		if scanner.StringToToken(test.Right.Text()) != t.Kind {
			return false
		}
		s.scalars[fn.Name().Text()] = t.Kind
		return true
	}
	return false
}
