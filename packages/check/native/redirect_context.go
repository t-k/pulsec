package main

import "github.com/microsoft/typescript-go/internal/ast"

// The callback must admit both the early response and a fallthrough.
func (l classLinks) responseContext(ref *ast.Node) *ast.Node {
	ctx := l.callbackContext(ref)
	if ctx == nil {
		return nil
	}
	alias := l.named(ref)
	for _, tp := range alias.TypeParameters() {
		if hasName(tp.Name(), "Response") {
			return nil
		}
	}
	if ast.GetSourceFileOfNode(alias).Locals["Response"] != nil {
		return nil
	}
	for _, part := range alternatives(alias.Type().Type().TypeArguments()[0]) {
		key := simpleTypeName(part)
		if key == "" {
			continue
		}
		for _, tp := range alias.TypeParameters() {
			if hasName(tp.Name(), key) && simpleTypeName(tp.AsTypeParameterDeclaration().DefaultType) == "Response" {
				return ctx
			}
		}
	}
	return nil
}

func (b redirectFlow) requestMember(n *ast.Node) bool {
	if !ast.IsPropertyAccessExpression(n) || n.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(n.Name()) || !memberOf(n.Expression(), ast.KindIdentifier) || !hasName(n.Expression().Expression(), b.receiver) {
		return false
	}
	for _, m := range b.ctx.Members() {
		if m.Kind != ast.KindGetAccessor || m.Modifiers() != nil || !hasName(m.Name(), n.Expression().Name().Text()) {
			continue
		}
		request := b.links.named(m.Type())
		if request == nil || !ast.IsClassDeclaration(request) || len(request.TypeParameters()) != len(m.Type().TypeArguments()) {
			return false
		}
		for _, tp := range b.ctx.TypeParameters() {
			if hasName(m.Type().AsTypeReferenceNode().TypeName, tp.Name().Text()) {
				return false
			}
		}
		for _, field := range request.Members() {
			if (ast.IsPropertyDeclaration(field) || field.Kind == ast.KindGetAccessor) && field.Modifiers() == nil && hasName(field.Name(), n.Name().Text()) && field.Type() != nil && field.Type().Kind == ast.KindStringKeyword && field.QuestionToken() == nil {
				b.accessed = true
				return true
			}
		}
	}
	return false
}

// Infer the status type parameter from its numeric argument, and check
// its constraint before retaining the Response part of the intersection.
func (b redirectFlow) redirect(n *ast.Node) bool {
	if !plainViewCall(n, 2) || !memberOf(n.Expression(), ast.KindIdentifier) || !hasName(n.Expression().Expression(), b.receiver) || b.expr(n.Arguments()[0], 0) != localString {
		return false
	}
	code, ok := decimalInteger(n.Arguments()[1])
	if !ok {
		return false
	}
	for _, m := range b.ctx.Members() {
		if m.Kind != ast.KindGetAccessor || m.Modifiers() != nil || !hasName(m.Name(), n.Expression().Name().Text()) || m.Type() == nil || !ast.IsFunctionTypeNode(m.Type()) {
			continue
		}
		sig := m.Type()
		if len(sig.TypeParameters()) != 1 || len(sig.Parameters()) != 2 {
			return false
		}
		tp := sig.TypeParameters()[0]
		constraint := tp.AsTypeParameterDeclaration().Constraint
		if constraint == nil || simpleTypeName(constraint) == "" || hasName(tp.Name(), simpleTypeName(constraint)) || hasName(tp.Name(), "Response") {
			return false
		}
		for _, p := range b.ctx.TypeParameters() {
			if hasName(p.Name(), "Response") || hasName(p.Name(), simpleTypeName(constraint)) {
				return false
			}
		}
		domain := numberUnion{b.links, code, map[*ast.Node]numberMembership{}}
		if domain.contains(constraint, 0) != presentNumber {
			return false
		}
		a, z := sig.Parameters()[0], sig.Parameters()[1]
		if !plainParameter(a) || hasName(a.Name(), "this") || !chainParam(z) || simpleTypeName(z.Type()) != tp.Name().Text() {
			return false
		}
		stringArg := false
		for _, part := range alternatives(a.Type()) {
			if part.Kind == ast.KindStringKeyword {
				stringArg = true
			}
		}
		if !stringArg || ast.GetSourceFileOfNode(m).Locals["Response"] != nil {
			return false
		}
		result := sig.Type()
		if result.Kind == ast.KindIntersectionType {
			parts := result.AsIntersectionTypeNode().Types.Nodes
			if len(parts) != 2 {
				return false
			}
			result = parts[0]
			shape := parts[1]
			if ast.IsTypeReferenceNode(shape) {
				d := b.links.named(shape)
				if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != len(shape.TypeArguments()) {
					return false
				}
				shape = d.Type()
			}
			if shape.Kind != ast.KindTypeLiteral {
				return false
			}
			for _, p := range shape.Members() {
				if !ast.IsPropertySignatureDeclaration(p) || !ast.IsIdentifier(p.Name()) || hasName(p.Name(), "then") {
					return false
				}
			}
		}
		return simpleTypeName(result) == "Response"
	}
	return false
}
