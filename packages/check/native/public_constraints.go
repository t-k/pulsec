package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

func (s publicScope) condition(t *ast.Node, depth int) bool {
	c := t.AsConditionalTypeNode()
	if !s.valid(c.FalseType, depth) {
		return false
	}
	if c.CheckType.Kind != ast.KindTypeQuery {
		return s.valid(c.CheckType, depth) && s.valid(c.ExtendsType, depth) && s.valid(c.TrueType, depth)
	}
	q := c.CheckType.AsTypeQueryNode()
	if !hasName(q.ExprName, "globalThis") || c.CheckType.TypeArgumentList() != nil {
		return false
	}
	name := s.inferMethod(c.ExtendsType)
	if name == "" || s.declarations[name] != nil || s.lib[name] != nil {
		return false
	}
	if _, ok := s.params[name]; ok {
		return false
	}
	branch := s
	branch.params = maps.Clone(s.params)
	branch.params[name] = false
	if !branch.valid(c.TrueType, depth) || !branch.params[name] {
		return false
	}
	for k := range s.params {
		s.params[k] = branch.params[k]
	}
	return true
}

// Follow a nested structural probe, binding the promise result only for
// the positive branch. A rest parameter must have an array type.
func (s publicScope) inferMethod(t *ast.Node) string {
	for range 16 {
		if t.Kind != ast.KindTypeLiteral || len(t.Members()) != 1 {
			return ""
		}
		m := t.Members()[0]
		if m.Name() == nil || !ast.IsIdentifier(m.Name()) || m.Modifiers() != nil || m.Type() == nil {
			return ""
		}
		t = m.Type()
		if ast.IsPropertySignatureDeclaration(m) && m.Initializer() == nil {
			continue
		}
		if !ast.IsMethodSignatureDeclaration(m) || m.TypeParameterList() != nil || len(m.Parameters()) != 1 || m.ParameterList().HasTrailingComma() {
			return ""
		}
		p := m.Parameters()[0]
		if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.AsParameterDeclaration().DotDotDotToken == nil || p.QuestionToken() != nil || p.Initializer() != nil || p.Type() == nil || !ast.IsArrayTypeNode(p.Type()) || p.Type().AsArrayTypeNode().ElementType.Kind != ast.KindAnyKeyword {
			return ""
		}
		if !ast.IsTypeReferenceNode(t) || !hasName(t.AsTypeReferenceNode().TypeName, "Promise") || s.declarations["Promise"] != nil || len(s.lib["Promise"]) == 0 || len(t.TypeArguments()) != 1 || t.TypeArgumentList().HasTrailingComma() || t.TypeArguments()[0].Kind != ast.KindInferType {
			return ""
		}
		r := t.TypeArguments()[0].AsInferTypeNode().TypeParameter
		if r.AsTypeParameterDeclaration().Constraint == nil && publicName(r.Name().Text()) {
			return r.Name().Text()
		}
		return ""
	}
	return ""
}
