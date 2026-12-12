package main

import "github.com/microsoft/typescript-go/internal/ast"

// Recover a Pick projection from its declaration. Object spread covers
// the target if the projections together contain all required properties.
func (s *asyncSchema) pick(n, base *ast.Node) ([]string, bool) {
	d := s.annotation(n).decl
	if d == nil || !ast.IsTypeAliasDeclaration(d) || !ast.IsTypeReferenceNode(d.Type()) || !hasName(d.Type().AsTypeReferenceNode().TypeName, "Pick") || len(d.Type().TypeArguments()) != 2 || !s.globals.unmodified("Pick") || ast.GetSourceFileOfNode(d).Locals["Pick"] != nil {
		return nil, false
	}
	args := d.Type().TypeArguments()
	if !s.same(args[0], base) {
		return nil, false
	}
	var keys []string
	for _, v := range alternatives(args[1]) {
		if v.Kind != ast.KindLiteralType || !ast.IsStringLiteral(v.AsLiteralTypeNode().Literal) {
			return nil, false
		}
		keys = append(keys, v.AsLiteralTypeNode().Literal.Text())
	}
	return keys, true
}

func (b asyncBody) spread(obj, want *ast.Node) bool {
	d := b.annotation(want).decl
	if d == nil || !ast.IsInterfaceDeclaration(d) || d.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	keys := map[string]bool{}
	for _, p := range obj.Properties() {
		if !ast.IsSpreadAssignment(p) {
			return false
		}
		v := b.use(p.Expression())
		if v == nil || v.optional {
			return false
		}
		subset, ok := b.pick(v.typ, want)
		if !ok {
			return false
		}
		for _, key := range subset {
			keys[key] = true
		}
	}
	for _, m := range d.Members() {
		if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.QuestionToken() == nil && !keys[m.Name().Text()] {
			return false
		}
	}
	return true
}

func (b asyncBody) bind(id, typ *ast.Node, optional bool) bool {
	if id == nil || !localIdentifier(id) || typ == nil || b.vars[id.Text()] != nil || b.links.home.Locals[id.Text()] != nil {
		return false
	}
	b.vars[id.Text()] = &asyncBinding{typ: typ, optional: optional}
	return true
}

func (b asyncBody) unpack(pattern, t *ast.Node) bool {
	d := b.annotation(t).decl
	if d == nil || !ast.IsTypeAliasDeclaration(d) {
		return false
	}
	tuples := alternatives(d.Type())
	for i, item := range pattern.Elements() {
		if ast.IsBindingElement(item) && item.Name() == nil {
			continue
		}
		if !ast.IsBindingElement(item) || item.Initializer() != nil || item.AsBindingElement().PropertyName != nil || item.AsBindingElement().DotDotDotToken != nil {
			return false
		}
		var member *ast.Node
		optional := false
		for _, tuple := range tuples {
			if tuple.Kind != ast.KindTupleType {
				return false
			}
			items := tuple.AsTupleTypeNode().Elements.Nodes
			if i >= len(items) || items[i].Kind != ast.KindNamedTupleMember || items[i].AsNamedTupleMember().DotDotDotToken != nil {
				return false
			}
			part := items[i].AsNamedTupleMember()
			if part.QuestionToken != nil || part.Type.Kind == ast.KindUndefinedKeyword {
				optional = true
			}
			if part.Type.Kind == ast.KindUndefinedKeyword || part.Type.Kind == ast.KindNeverKeyword {
				continue
			}
			if member != nil && !b.same(member, part.Type) {
				return false
			}
			member = part.Type
		}
		if !b.bind(item.Name(), member, optional) {
			return false
		}
	}
	return true
}

func (b asyncBody) declare(n *ast.Node) bool {
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if n.Modifiers() != nil || list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	e := d.Initializer()
	if e == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	if ast.IsObjectLiteralExpression(e) {
		return b.spread(e, d.Type()) && b.bind(d.Name(), d.Type(), false)
	}
	if d.Type() != nil {
		return false
	}
	var t *ast.Node
	if ast.IsAwaitExpression(e) {
		t = appliedTo(b.call(e.Expression(), 0), "Promise")
	} else {
		t = b.call(e, 0)
	}
	if ast.IsArrayBindingPattern(d.Name()) {
		return b.unpack(d.Name(), t)
	}
	return b.bind(d.Name(), t, false)
}

func (b asyncBody) returns(n *ast.Node) bool {
	if n == nil {
		return false
	}
	if ast.IsCallExpression(n) {
		return b.partialResult(appliedTo(b.call(n, 0), "Promise"), false)
	}
	cast := ast.IsAsExpression(n)
	if cast {
		if !b.partialResult(n.Type(), false) {
			return false
		}
		n = n.Expression()
	}
	v := b.use(n)
	return v != nil && !v.optional && b.partialResult(v.typ, cast)
}

func (s *asyncSchema) checkBody(fn *ast.Node) bool {
	b := asyncBody{s, map[string]*asyncBinding{}}
	for i, p := range fn.Parameters() {
		if !b.bind(p.Name(), p.Type(), p.QuestionToken() != nil) {
			return false
		}
		b.vars[p.Name().Text()].factory = i == 1
	}
	stmts := fn.Body().AsBlock().Statements.Nodes
	if len(stmts) == 0 || !ast.IsReturnStatement(stmts[len(stmts)-1]) {
		return false
	}
	for i, n := range stmts {
		switch n.Kind {
		case ast.KindIfStatement:
			if !b.guard(n) {
				return false
			}
		case ast.KindVariableStatement:
			if !b.declare(n) {
				return false
			}
		case ast.KindExpressionStatement:
			t := b.call(n.Expression(), 0)
			if t == nil || t.Kind != ast.KindVoidKeyword {
				return false
			}
		case ast.KindReturnStatement:
			if i != len(stmts)-1 || !b.returns(n.Expression()) {
				return false
			}
		default:
			return false
		}
	}
	for _, v := range b.vars {
		if !v.used {
			return false
		}
	}
	return true
}
