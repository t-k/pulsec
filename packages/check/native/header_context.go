package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b *headerFlow) getter(cls *ast.Node, key string) *ast.Node {
	for _, m := range cls.Members() {
		if m.Kind != ast.KindGetAccessor || m.Modifiers() != nil || !hasName(m.Name(), key) || m.Type() == nil || !ast.IsTypeReferenceNode(m.Type()) {
			continue
		}
		for _, tp := range cls.TypeParameters() {
			if hasName(m.Type().AsTypeReferenceNode().TypeName, tp.Name().Text()) {
				return nil
			}
		}
		owner := b.named(m.Type())
		if owner != nil && (ast.IsClassDeclaration(owner) || ast.IsInterfaceDeclaration(owner)) && len(owner.TypeParameters()) == len(m.Type().TypeArguments()) {
			return owner
		}
	}
	return nil
}

// All overloads which might accept one string must agree on the result.
// The zero-argument overload and the implementation are not call targets.
func (b *headerFlow) readHeader(e *ast.Node) bool {
	if !plainViewCall(e, 1) || !hasName(e.Arguments()[0], b.header) || !memberOf(e.Expression(), ast.KindPropertyAccessExpression) {
		return false
	}
	recv := e.Expression().Expression()
	if !memberOf(recv, ast.KindIdentifier) || !hasName(recv.Expression(), b.context) {
		return false
	}
	owner := b.getter(b.ctx, recv.Name().Text())
	if owner == nil || !ast.IsClassDeclaration(owner) {
		return false
	}
	accepts := false
	overloads := false
	for _, m := range owner.Members() {
		if !ast.IsMethodDeclaration(m) || !hasName(m.Name(), e.Expression().Name().Text()) {
			continue
		}
		if m.Body() != nil && overloads {
			break
		}
		if m.Modifiers() != nil || m.TypeParameterList() != nil || m.QuestionToken() != nil || m.AsMethodDeclaration().AsteriskToken != nil {
			return false
		}
		overloads = true
		if len(m.Parameters()) == 0 {
			continue
		}
		if len(m.Parameters()) != 1 || !plainParameter(m.Parameters()[0]) || hasName(m.Parameters()[0].Name(), "this") || localAnnotation(m.Type()) != localString|localUndefined {
			return false
		}
		accepts = accepts || m.Parameters()[0].Type().Kind == ast.KindStringKeyword
	}
	return accepts
}

func (b *headerFlow) writer(n *ast.Node) *ast.Node {
	if !ast.IsExpressionStatement(n) || !plainViewCall(n.Expression(), 2) {
		return nil
	}
	call := n.Expression()
	if !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Expression(), b.context) || !hasName(call.Arguments()[1], b.id) {
		return nil
	}
	d := b.getter(b.ctx, call.Expression().Name().Text())
	if d == nil || !ast.IsInterfaceDeclaration(d) {
		return nil
	}
	return d
}

// Given a literal k, instantiate <K extends keyof M>(k: K, v: M[K]).
// The constraint and the indexed access must denote the same merged M.
func (b *headerFlow) writeVariable(n *ast.Node) bool {
	d := b.writer(n)
	if d == nil {
		return false
	}
	key := n.Expression().Arguments()[0]
	if !ast.IsStringLiteral(key) || key.Text() != b.key {
		return false
	}
	for _, sig := range d.Members() {
		if !ast.IsCallSignatureDeclaration(sig) || len(sig.TypeParameters()) != 1 || len(sig.Parameters()) != 2 {
			continue
		}
		tp := sig.TypeParameters()[0]
		constraint := tp.AsTypeParameterDeclaration().Constraint
		if !isKeyOf(constraint) {
			continue
		}
		target := constraint.AsTypeOperatorNode().Type
		name := simpleTypeName(target)
		if name == "" || name == tp.Name().Text() || b.named(target) != b.origin {
			continue
		}
		for _, param := range d.TypeParameters() {
			if hasName(param.Name(), name) {
				return false
			}
		}
		k, v := sig.Parameters()[0], sig.Parameters()[1]
		if !plainParameter(k) || !plainParameter(v) || hasName(k.Name(), "this") || simpleTypeName(k.Type()) != tp.Name().Text() || v.Type().Kind != ast.KindIndexedAccessType {
			continue
		}
		access := v.Type().AsIndexedAccessTypeNode()
		if simpleTypeName(access.ObjectType) == name && simpleTypeName(access.IndexType) == tp.Name().Text() {
			return true
		}
	}
	return false
}

func (b *headerFlow) writeHeader(n *ast.Node) bool {
	if !ast.IsIfStatement(n) {
		return false
	}
	g := n.AsIfStatement()
	if g.ElseStatement != nil || !hasName(g.Expression, b.header) || !ast.IsBlock(g.ThenStatement) || len(g.ThenStatement.Statements()) != 1 {
		return false
	}
	stmt := g.ThenStatement.Statements()[0]
	d := b.writer(stmt)
	if d == nil || !hasName(stmt.Expression().Arguments()[0], b.header) {
		return false
	}
	for _, sig := range d.Members() {
		if !ast.IsCallSignatureDeclaration(sig) || sig.TypeParameterList() != nil || len(sig.Parameters()) < 2 {
			continue
		}
		p := sig.Parameters()
		if !plainParameter(p[0]) || hasName(p[0].Name(), "this") || p[0].Type().Kind != ast.KindStringKeyword || !chainParam(p[1]) || p[1].Type().Kind != ast.KindStringKeyword {
			continue
		}
		for _, extra := range p[2:] {
			if extra.QuestionToken() == nil {
				return false
			}
		}
		return true
	}
	return false
}
