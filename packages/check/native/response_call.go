package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b *responseFlow) writable(n *ast.Node) bool {
	if !memberOf(n, ast.KindIdentifier) || !hasName(n.Expression(), b.receiver) || !responseGetter(b.ctx, n.Name().Text()) {
		return false
	}
	for _, m := range b.ctx.Members() {
		if m.Kind != ast.KindSetAccessor || m.Modifiers() != nil || !hasName(m.Name(), n.Name().Text()) || len(m.Parameters()) != 1 {
			continue
		}
		t := m.Parameters()[0].Type()
		if simpleTypeName(t) == "Response" {
			return true
		}
		if t != nil && t.Kind == ast.KindUnionType {
			for _, part := range t.AsUnionTypeNode().Types.Nodes {
				if simpleTypeName(part) == "Response" {
					return true
				}
			}
		}
	}
	return false
}

// Follow a getter to its class declaration. For an overloaded method only
// the first public signature accepting the argument is usable. Never infer
// a callable signature from the implementation behind an overload set.
func (b *responseFlow) stringMethod(n *ast.Node, method string) localType {
	if !b.inside || !memberOf(n, ast.KindIdentifier) || !hasName(n.Expression(), b.receiver) {
		return 0
	}
	for _, m := range b.ctx.Members() {
		if m.Kind != ast.KindGetAccessor || m.Modifiers() != nil || !hasName(m.Name(), n.Name().Text()) {
			continue
		}
		owner := b.links.named(m.Type())
		if owner == nil || !ast.IsClassDeclaration(owner) || len(owner.TypeParameters()) != len(m.Type().TypeArguments()) {
			return 0
		}
		for _, param := range b.ctx.TypeParameters() {
			if hasName(m.Type().AsTypeReferenceNode().TypeName, param.Name().Text()) {
				return 0
			}
		}
		var selected localType
		for _, fn := range owner.Members() {
			if !ast.IsMethodDeclaration(fn) || !hasName(fn.Name(), method) {
				continue
			}
			if selected != 0 && fn.Body() != nil {
				break
			}
			if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.QuestionToken() != nil {
				return 0
			}
			if len(fn.Parameters()) == 0 {
				continue
			}
			// A later literal signature can take priority over an earlier string signature.
			if selected != 0 || len(fn.Parameters()) != 1 {
				return 0
			}
			p := fn.Parameters()[0]
			if !plainParameter(p) || hasName(p.Name(), "this") || p.Type().Kind != ast.KindStringKeyword {
				return 0
			}
			b.accessed = true
			selected = localAnnotation(fn.Type())
			if selected == 0 {
				return 0
			}
		}
		return selected
	}
	return 0
}

func (b *responseFlow) call(n *ast.Node, depth int) localType {
	if n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
		return 0
	}
	fn, args := n.Expression(), n.Arguments()
	if b.inside && hasName(fn, b.next) && len(args) == 0 {
		b.called = true
		return flowPromise
	}
	if !ast.IsPropertyAccessExpression(fn) || !ast.IsIdentifier(fn.Name()) {
		return 0
	}
	recv, key := fn.Expression(), fn.Name().Text()
	sub := func(e *ast.Node) localType { return b.expr(e, depth) }
	if fn.AsPropertyAccessExpression().QuestionDotToken != nil {
		if key == "cancel" && len(args) == 0 && sub(recv) == flowStream|localNull {
			return flowPromise
		}
		return 0
	}
	if hasName(recv, "JSON") && key == "stringify" && len(args) == 3 && args[1].Kind == ast.KindNullKeyword && b.globals.unmodified("JSON") && sub(args[0]) == flowUnknown && sub(args[2]).fits(localNumber|localString) {
		return localString
	}
	switch sub(recv) {
	case flowResponse:
		if len(args) == 0 {
			switch key {
			case "clone":
				return flowResponse
			case "json":
				if b.globals.unmodified("Body") {
					return flowJSON
				}
			}
		}
	case flowHeaders:
		if len(args) == 0 || len(args) > 2 || sub(args[0]) != localString {
			return 0
		}
		if len(args) == 2 {
			if (key == "set" || key == "append") && sub(args[1]) == localString {
				return localVoid
			}
			return 0
		}
		switch key {
		case "delete":
			return localVoid
		case "get":
			return localString | localNull
		case "has":
			return localBoolean
		}
	case localRegex:
		if key == "test" && len(args) == 1 && sub(args[0]) == localString {
			return localBoolean
		}
	case 0:
		if len(args) == 1 && sub(args[0]) == localString {
			return b.stringMethod(recv, key)
		}
	}
	return 0
}
