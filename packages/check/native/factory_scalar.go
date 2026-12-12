package main

import "github.com/microsoft/typescript-go/internal/ast"

type scalarCheck struct {
	value    string
	narrowed ast.Kind
	bounds   map[string]ast.Kind
}

func (s *factoryScope) scalar(fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || !plainViewCall(fn.Body(), 1) || !hasName(fn.Body().Expression(), s.builder) {
		return false
	}
	cb := fn.Body().Arguments()[0]
	if !walkArrow(cb, 1) || cb.Type() != nil || !ast.IsBinaryExpression(cb.Body()) {
		return false
	}
	b := scalarCheck{value: cb.Parameters()[0].Name().Text(), bounds: map[string]ast.Kind{}}
	if b.value == "Number" || b.value == "Boolean" {
		return false
	}
	var checks []*ast.Node
	left := cb.Body()
	for ast.IsBinaryExpression(left) && len(checks) < 2 {
		pair := left.AsBinaryExpression()
		if pair.OperatorToken.Kind != ast.KindAmpersandAmpersandToken {
			return false
		}
		checks = append(checks, pair.Right)
		left = pair.Left
	}
	if !plainViewCall(left, 1) || !ast.IsIdentifier(left.Expression()) || !hasName(left.Arguments()[0], b.value) {
		return false
	}
	guard := left.Expression().Text()
	b.narrowed = s.scalars[guard]
	if b.narrowed == 0 || guard == b.value {
		return false
	}
	ps := fn.TypeParameters()
	args := fn.Parameters()
	if len(args) > 2 {
		return false
	}
	offset := len(ps) - len(args)
	if fn.Type() == nil {
		if offset != 0 {
			return false
		}
	} else {
		if offset != 1 || ps[0].Modifiers() != nil || ps[0].AsTypeParameterDeclaration().Constraint != nil || ps[0].AsTypeParameterDeclaration().DefaultType != nil || !ast.IsTypeReferenceNode(fn.Type()) || len(fn.Type().TypeArguments()) < 2 || fn.Type().TypeArgumentList().HasTrailingComma() {
			return false
		}
		t := fn.Type().TypeArguments()
		if simpleTypeName(t[0]) != ps[0].Name().Text() {
			return false
		}
		for _, p := range ps {
			if hasName(fn.Type().AsTypeReferenceNode().TypeName, p.Name().Text()) {
				return false
			}
		}
		switch s.links.named(fn.Type()) {
		case s.exclude:
			if len(t) != 3 || t[1].Kind != b.narrowed || t[2].Kind != ast.KindNeverKeyword {
				return false
			}
		case s.guard:
			if len(t) != 2 || len(args) != 1 || b.narrowed != ast.KindStringKeyword || t[1].Kind != ast.KindTemplateLiteralType {
				return false
			}
			spans := t[1].AsTemplateLiteralTypeNode().TemplateSpans.Nodes
			if len(spans) != 2 || !(simpleTypeName(spans[0].Type()) == ps[1].Name().Text() && spans[1].Type().Kind == ast.KindStringKeyword || simpleTypeName(spans[1].Type()) == ps[1].Name().Text() && spans[0].Type().Kind == ast.KindStringKeyword) {
				return false
			}
		default:
			return false
		}
	}
	for i, p := range ps {
		if !validBinding(p.Name().Text()) || hasName(p.Name(), "RegExp") {
			return false
		}
		for _, other := range ps[:i] {
			if hasName(other.Name(), p.Name().Text()) {
				return false
			}
		}
		if i < offset {
			continue
		}
		arg := args[i-offset]
		param := p.AsTypeParameterDeclaration()
		if !onlyModifier(p, ast.KindConstKeyword) || param.DefaultType != nil || param.Constraint == nil || !guardParam(arg) || simpleTypeName(arg.Type()) != p.Name().Text() {
			return false
		}
		key := arg.Name().Text()
		if key == b.value || key == s.builder || key == guard || key == "Boolean" || key == "Number" || b.bounds[key] != 0 {
			return false
		}
		k := param.Constraint.Kind
		switch k {
		case ast.KindNumberKeyword, ast.KindStringKeyword, ast.KindBigIntKeyword:
		case ast.KindUnionType:
			parts := alternatives(param.Constraint)
			if len(parts) != 2 || parts[0].Kind != ast.KindStringKeyword || simpleTypeName(parts[1]) != "RegExp" {
				return false
			}
		default:
			return false
		}
		b.bounds[key] = k
	}
	for _, test := range checks {
		if !b.test(test) {
			return false
		}
	}
	return true
}

func (b scalarCheck) operand(n *ast.Node) ast.Kind {
	if hasName(n, b.value) {
		return b.narrowed
	}
	if ast.IsIdentifier(n) {
		return b.bounds[n.Text()]
	}
	if b.narrowed == ast.KindStringKeyword && memberOf(n, ast.KindIdentifier) && hasName(n.Expression(), b.value) && hasName(n.Name(), "length") {
		return ast.KindNumberKeyword
	}
	if ast.IsNumericLiteral(n) {
		return ast.KindNumberKeyword
	}
	return 0
}

func (b scalarCheck) test(n *ast.Node) bool {
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		a, c := b.operand(op.Left), b.operand(op.Right)
		switch op.OperatorToken.Kind {
		case ast.KindEqualsEqualsEqualsToken:
			return a == ast.KindNumberKeyword && c == a
		case ast.KindLessThanToken, ast.KindGreaterThanToken, ast.KindLessThanEqualsToken, ast.KindGreaterThanEqualsToken:
			return a == ast.KindNumberKeyword && c == a || a == ast.KindBigIntKeyword && (c == a || ast.IsNumericLiteral(op.Right))
		}
		return false
	}
	if !plainViewCall(n, 1) {
		return false
	}
	boolean := hasName(n.Expression(), "Boolean")
	if boolean {
		n = n.Arguments()[0]
	}
	if !plainViewCall(n, 1) || !memberOf(n.Expression(), ast.KindIdentifier) {
		return false
	}
	recv, method, arg := n.Expression().Expression(), n.Expression().Name().Text(), n.Arguments()[0]
	if b.narrowed == ast.KindNumberKeyword {
		return !boolean && hasName(recv, "Number") && (method == "isInteger" || method == "isFinite") && hasName(arg, b.value)
	}
	if b.narrowed != ast.KindStringKeyword || !hasName(recv, b.value) {
		return false
	}
	k := b.operand(arg)
	if boolean {
		return method == "match" && (k == ast.KindStringKeyword || k == ast.KindUnionType)
	}
	return k == ast.KindStringKeyword && (method == "includes" || method == "startsWith" || method == "endsWith")
}
