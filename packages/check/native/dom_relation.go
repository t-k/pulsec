package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

type domRelation struct {
	idx                ambientIndex
	child, ref, parent *ast.Node
}

func (r domRelation) coversGroup(overrides, parents []*ast.Node) bool {
	for _, p := range parents {
		r.parent = p.Parent
		found := false
		for _, m := range overrides {
			if r.groupMember(m, p) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func (r domRelation) groupMember(m, p *ast.Node) bool {
	if m.Kind == ast.KindGetAccessor && p.Kind == ast.KindPropertySignature {
		return r.related(m.Type(), p.Type(), 0)
	}
	if m.Kind != p.Kind {
		return false
	}
	switch m.Kind {
	case ast.KindMethodSignature:
		if m.QuestionToken() != nil && p.QuestionToken() == nil || len(m.TypeParameters()) != len(p.TypeParameters()) {
			return false
		}
		for i, param := range m.TypeParameters() {
			a, b := param.AsTypeParameterDeclaration().Constraint, p.TypeParameters()[i].AsTypeParameterDeclaration().Constraint
			if param.Name().Text() != p.TypeParameters()[i].Name().Text() || !isKeyOf(a) || !isKeyOf(b) || !r.idx.derives(simpleTypeName(a.AsTypeOperatorNode().Type), simpleTypeName(b.AsTypeOperatorNode().Type), 0) {
				return false
			}
		}
		if !r.arguments(m, p, 0) {
			return false
		}
	case ast.KindPropertySignature:
		if m.QuestionToken() != nil && p.QuestionToken() == nil {
			return false
		}
	case ast.KindIndexSignature:
		if len(m.Parameters()) != 1 || len(p.Parameters()) != 1 {
			return false
		}
	case ast.KindGetAccessor:
	case ast.KindSetAccessor:
		return r.arguments(m, p, 0)
	default:
		return false
	}
	return r.related(m.Type(), p.Type(), 0)
}

func (r domRelation) arguments(m, p *ast.Node, depth int) bool {
	if len(m.Parameters()) < len(p.Parameters()) {
		return false
	}
	for i, a := range m.Parameters() {
		if i >= len(p.Parameters()) {
			if a.QuestionToken() == nil {
				return false
			}
			continue
		}
		b := p.Parameters()[i]
		if a.Type() == nil || b.Type() == nil || a.QuestionToken() == nil && b.QuestionToken() != nil || (a.AsParameterDeclaration().DotDotDotToken != nil) != (b.AsParameterDeclaration().DotDotDotToken != nil) {
			return false
		}
		if !r.related(a.Type(), b.Type(), depth+1) && !r.related(b.Type(), a.Type(), depth+1) {
			return false
		}
	}
	return true
}

func (r domRelation) argument(n *ast.Node) *ast.Node {
	name := simpleTypeName(n)
	if name == "" || !ast.IsInterfaceDeclaration(r.parent) || !hasName(r.ref.AsTypeReferenceNode().TypeName, r.parent.Name().Text()) {
		return n
	}
	for i, p := range r.parent.TypeParameters() {
		if p.Name().Text() != name {
			continue
		}
		if i < len(r.ref.TypeArguments()) {
			return r.ref.TypeArguments()[i]
		}
		return p.AsTypeParameterDeclaration().DefaultType
	}
	return n
}

func (r domRelation) related(a, b *ast.Node, depth int) bool {
	if depth > 16 || a == nil || b == nil {
		return false
	}
	b = r.argument(b)
	if b == nil {
		return false
	}
	if a.Kind == ast.KindAnyKeyword || b.Kind == ast.KindAnyKeyword {
		return true
	}
	if scanner.GetTextOfNode(a) == scanner.GetTextOfNode(b) {
		return true
	}
	if a.Kind == ast.KindTupleType && b.Kind == ast.KindTupleType {
		left, right := a.AsTupleTypeNode().Elements.Nodes, b.AsTupleTypeNode().Elements.Nodes
		if len(left) != len(right) {
			return false
		}
		for i, elem := range left {
			if !r.related(elem, right[i], depth+1) {
				return false
			}
		}
		return true
	}
	if a.Kind == ast.KindUnionType {
		return !a.ForEachChild(func(x *ast.Node) bool { return !r.related(x, b, depth+1) })
	}
	if b.Kind == ast.KindUnionType {
		return b.ForEachChild(func(x *ast.Node) bool { return r.related(a, x, depth+1) })
	}
	if a.Kind == ast.KindFunctionType && b.Kind == ast.KindFunctionType {
		return len(a.TypeParameters()) == 0 && len(b.TypeParameters()) == 0 && r.arguments(a, b, depth+1) && r.related(a.Type(), b.Type(), depth+1)
	}
	if a.Kind == ast.KindIndexedAccessType && b.Kind == ast.KindIndexedAccessType {
		x, y := a.AsIndexedAccessTypeNode(), b.AsIndexedAccessTypeNode()
		return simpleTypeName(x.IndexType) != "" && simpleTypeName(x.IndexType) == simpleTypeName(y.IndexType) && r.idx.derives(simpleTypeName(x.ObjectType), simpleTypeName(y.ObjectType), 0)
	}
	if a.Kind == ast.KindLiteralType {
		ds := r.idx[simpleTypeName(b)]
		if len(ds) == 1 && ast.IsTypeAliasDeclaration(ds[0]) && ds[0].Type().Kind == ast.KindUnionType {
			return r.related(a, ds[0].Type(), depth+1)
		}
	}
	for _, p := range r.child.TypeParameters() {
		if p.Name().Text() == simpleTypeName(a) {
			return r.related(p.AsTypeParameterDeclaration().Constraint, b, depth+1)
		}
	}
	if ast.IsTypeReferenceNode(a) && ast.IsTypeReferenceNode(b) {
		x, y := a.AsTypeReferenceNode().TypeName, b.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(x) || !ast.IsIdentifier(y) {
			return false
		}
		if simpleTypeName(a) == r.child.Name().Text() && selfReference(b, r.parent) && hasName(r.ref.AsTypeReferenceNode().TypeName, r.parent.Name().Text()) {
			return true
		}
		if x.Text() == y.Text() && len(a.TypeArguments())+len(b.TypeArguments()) > 0 {
			ds := r.idx[x.Text()]
			if len(ds) == 0 || len(ds[0].TypeParameters()) != 1 {
				return false
			}
			arg := func(n *ast.Node) *ast.Node {
				if len(n.TypeArguments()) == 1 {
					return n.TypeArguments()[0]
				}
				return ds[0].TypeParameters()[0].AsTypeParameterDeclaration().DefaultType
			}
			return r.related(arg(a), arg(b), depth+1)
		}
		return len(b.TypeArguments()) == 0 && r.idx.derives(x.Text(), y.Text(), 0)
	}
	return false
}
