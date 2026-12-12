package main

import "github.com/microsoft/typescript-go/internal/ast"

func streamOp(x *ast.Node, kind ast.Kind) *ast.BinaryExpression {
	if !ast.IsBinaryExpression(x) || x.AsBinaryExpression().OperatorToken.Kind != kind {
		return nil
	}
	return x.AsBinaryExpression()
}
func (s streamScope) reject(n *ast.Node) bool {
	b := parseGroup{parseFlow: parseFlow{schema: s.schema}}
	return b.reject(n, false)
}
func (s streamScope) available(fn *ast.Node) bool {
	if fn.Type() != nil || len(fn.Parameters()) != 1 || len(fn.Body().Statements()) != 1 {
		return false
	}
	p := fn.Parameters()[0]
	if p.Initializer() != nil || len(alternatives(p.Type())) != 2 {
		return false
	}
	keys := map[string]bool{}
	for _, t := range alternatives(p.Type()) {
		if !errorLiteral(t) {
			return false
		}
		keys[t.AsLiteralTypeNode().Literal.Text()] = true
	}
	stmt := fn.Body().Statements()[0]
	if !keys["CompressionStream"] || !keys["DecompressionStream"] || !ast.IsIfStatement(stmt) {
		return false
	}
	guard := stmt.AsIfStatement()
	op := streamOp(guard.Expression, ast.KindEqualsEqualsEqualsToken)
	if guard.ElseStatement != nil || op == nil || !ast.IsStringLiteral(op.Right) || op.Right.Text() != "undefined" || !ast.IsTypeOfExpression(op.Left) || !ast.IsElementAccessExpression(op.Left.Expression()) || !ast.IsBlock(guard.ThenStatement) || len(guard.ThenStatement.Statements()) != 1 {
		return false
	}
	slot := op.Left.Expression().AsElementAccessExpression()
	fail := guard.ThenStatement.Statements()[0]
	if !hasName(slot.Expression, "globalThis") || slot.QuestionDotToken != nil || !hasName(slot.ArgumentExpression, p.Name().Text()) || !ast.IsThrowStatement(fail) || fail.Expression() == nil || !ast.IsNewExpression(fail.Expression()) {
		return false
	}
	ctor := fail.Expression()
	if !ast.IsIdentifier(ctor.Expression()) || ctor.TypeArgumentList() != nil || len(ctor.Arguments()) != 1 || !s.stringConstructor(s.resolve(s.home, ctor.Expression().Text(), true), s.schema.globals) {
		return false
	}
	msg := ctor.Arguments()[0]
	if ast.IsStringLiteral(msg) {
		return true
	}
	if !ast.IsTemplateExpression(msg) {
		return false
	}
	for _, span := range msg.AsTemplateExpression().TemplateSpans.Nodes {
		if !hasName(span.AsTemplateSpan().Expression, p.Name().Text()) {
			return false
		}
	}
	return true
}
func (s streamScope) validate(fn *ast.Node) bool {
	ps := fn.Parameters()
	if len(ps) != 2 || fn.Type() == nil || fn.Type().Kind != ast.KindVoidKeyword || !plainParameter(ps[0]) || !plainParameter(ps[1]) || ps[0].Initializer() != nil || ps[1].Initializer() != nil || len(fn.Body().Statements()) == 0 {
		return false
	}
	a, b := ps[0].Type(), storageUnion(ps[1].Type())
	if !ast.IsTypeReferenceNode(a) || a.TypeArgumentList() != nil || b == nil || !ast.IsTypeReferenceNode(b) || b.TypeArgumentList() != nil {
		return false
	}
	d := s.schema.namedType(a)
	if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil || s.schema.namedType(b) != d {
		return false
	}
	used := false
	for _, stmt := range fn.Body().Statements() {
		if !ast.IsIfStatement(stmt) {
			return false
		}
		guard := stmt.AsIfStatement()
		pair := streamOp(guard.Expression, ast.KindAmpersandAmpersandToken)
		if guard.ElseStatement != nil || pair == nil || !s.reject(guard.ThenStatement) {
			return false
		}
		test := streamOp(pair.Left, ast.KindExclamationEqualsEqualsToken)
		if test == nil || !hasName(test.Right, "undefined") || !memberOf(test.Left, ast.KindIdentifier) || !hasName(test.Left.Expression(), ps[0].Name().Text()) {
			return false
		}
		key := test.Left.Name().Text()
		found := false
		for _, m := range d.Members() {
			if ast.IsIndexSignatureDeclaration(m) {
				continue
			}
			if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) {
				return false
			}
			if !hasName(m.Name(), key) {
				continue
			}
			if found || !errorProperty(m, true) || !errorStringUnion(m.Type()) {
				return false
			}
			for _, t := range alternatives(m.Type()) {
				if openErrorString(t) {
					found = true
				}
			}
		}
		if !found {
			return false
		}
		if cmp := streamOp(pair.Right, ast.KindExclamationEqualsEqualsToken); cmp != nil {
			if !memberOf(cmp.Left, ast.KindIdentifier) || !hasName(cmp.Left.Expression(), ps[0].Name().Text()) || !hasName(cmp.Left.Name(), key) || !ast.IsStringLiteral(cmp.Right) {
				return false
			}
		} else {
			if !ast.IsPrefixUnaryExpression(pair.Right) {
				return false
			}
			neg := pair.Right.AsPrefixUnaryExpression()
			x := neg.Operand
			if neg.Operator != ast.KindExclamationToken || !ast.IsPropertyAccessExpression(x) || x.AsPropertyAccessExpression().QuestionDotToken == nil || !hasName(x.Expression(), ps[1].Name().Text()) || !hasName(x.Name(), key) {
				return false
			}
			used = true
		}
	}
	return used
}
