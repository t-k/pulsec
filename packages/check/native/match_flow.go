package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s byteScope) addValue(key string, n *ast.Node) bool {
	g := s.globals
	var t localType
	switch n.Kind {
	case ast.KindRegularExpressionLiteral:
		if !g.unmodified("RegExp") || !g.unmodified("RegExpExecArray") || !g.unmodified("Array") || !validRegexp(s.links.home, n, s.links.program.Options().GetEmitScriptTarget()) {
			return false
		}
		t = localRegex
	case ast.KindNewExpression:
		if !hasName(n.Expression(), "TextDecoder") || n.TypeArgumentList() != nil || len(n.Arguments()) != 0 || !g.constructible("TextDecoder") || !g.unmodified("AllowSharedBufferSource") {
			return false
		}
		t = byteDecoder
	default:
		return false
	}
	s.values[key] = &localBinding{kind: t}
	return true
}

// Retain the record fields of a contextual return type so every return
// can be checked against the same contract, including early exits.
func (s byteScope) addParserType(n *ast.Node) bool {
	if !onlyModifier(n, ast.KindExportKeyword) || n.TypeParameterList() != nil || !validBinding(n.Name().Text()) || !s.available(n.Name().Text()) {
		return false
	}
	fn := n.Type()
	if !ast.IsFunctionTypeNode(fn) || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || fn.Type().Kind != ast.KindUnionType {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || hasName(p.Name(), "this") || p.Initializer() != nil || simpleTypeName(p.Type()) != "Request" || !s.globals.domInterface("Request") || !s.globals.domInterface("Headers") {
		return false
	}
	var fields localFields
	optional := false
	for _, member := range fn.Type().AsUnionTypeNode().Types.Nodes {
		switch member.Kind {
		case ast.KindUndefinedKeyword:
			optional = true
		case ast.KindTypeLiteral:
			if fields != nil {
				return false
			}
			fields = primitiveFields(member)
			if len(fields) == 0 {
				return false
			}
		default:
			return false
		}
	}
	if !optional || fields == nil {
		return false
	}
	s.aliases[n.Name().Text()] = fields
	return true
}

func (s byteScope) addParser(stmt, d *ast.Node) bool {
	fn := d.Initializer()
	fields := s.aliases[simpleTypeName(d.Type())]
	if fields == nil || !onlyModifier(stmt, ast.KindExportKeyword) || !s.available(d.Name().Text()) || !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || p.Initializer() != nil || simpleTypeName(p.Type()) != "Request" {
		return false
	}
	s.functions[d.Name().Text()] = byteSignature{fn: fn, input: byteRequest, result: localObject | localUndefined, fields: fields}
	return true
}

func (b byteBlock) earlyExit(c *ast.IfStatement) bool {
	if b.fields == nil || c.ElseStatement != nil || !ast.IsPrefixUnaryExpression(c.Expression) {
		return false
	}
	op := c.Expression.AsPrefixUnaryExpression()
	if op.Operator != ast.KindExclamationToken || !ast.IsIdentifier(op.Operand) {
		return false
	}
	ret := c.ThenStatement
	if ast.IsBlock(ret) {
		stmts := ret.AsBlock().Statements.Nodes
		if len(stmts) != 1 {
			return false
		}
		ret = stmts[0]
	}
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !hasName(ret.Expression(), "undefined") {
		return false
	}
	v := b.vars[op.Operand.Text()]
	if v == nil || v.kind&localMatch == 0 || !v.kind.fits(localMatch|localNull|localUndefined) {
		return false
	}
	v.used = true
	v.kind = localMatch
	return true
}

// If the right-hand side throws, the assignment has not taken effect.
// An empty catch therefore preserves the incoming type on that path.
func (b byteBlock) attemptMatch(tr *ast.TryStatement) bool {
	if tr.CatchClause == nil || tr.FinallyBlock != nil {
		return false
	}
	c := tr.CatchClause.AsCatchClause()
	body := tr.TryBlock.AsBlock().Statements.Nodes
	if c.VariableDeclaration != nil || len(c.Block.AsBlock().Statements.Nodes) != 0 || len(body) != 1 || !ast.IsExpressionStatement(body[0]) || !ast.IsBinaryExpression(body[0].Expression()) {
		return false
	}
	x := body[0].Expression().AsBinaryExpression()
	if x.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsIdentifier(x.Left) {
		return false
	}
	v := b.vars[x.Left.Text()]
	if v == nil || !v.mutable || v.kind != localUndefined {
		return false
	}
	assigned := b.expr(x.Right, 0)
	if assigned != localMatch|localNull {
		return false
	}
	v.kind = v.kind.join(assigned)
	return true
}
