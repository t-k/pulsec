package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// A reference to a derived interface satisfies a named interface bound.
// Limit recursion even for cyclic heritage clauses.
func (idx ambientIndex) derives(from, to string, depth int) bool {
	if depth >= 20 || from == "" || to == "" || len(idx[to]) == 0 {
		return false
	}
	if from == to {
		return true
	}
	for _, d := range idx[from] {
		if !ast.IsInterfaceDeclaration(d) {
			return false
		}
		for _, ref := range ast.GetExtendsHeritageClauseElements(d) {
			if ast.IsTypeReferenceNode(ref) && ast.IsIdentifier(ref.AsTypeReferenceNode().TypeName) && idx.derives(ref.AsTypeReferenceNode().TypeName.Text(), to, depth+1) {
				return true
			}
		}
	}
	return false
}

func (s ambientSignature) indexedBound(a *ast.IndexedAccessTypeNode, bound string) bool {
	key := simpleTypeName(a.ObjectType)
	if key == "" || !keysFor(s.params[simpleTypeName(a.IndexType)], key) || len(s.index[key]) == 0 {
		return false
	}
	for _, d := range s.index[key] {
		if !ast.IsInterfaceDeclaration(d) || d.AsInterfaceDeclaration().HeritageClauses != nil {
			return false
		}
		for _, m := range d.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || m.QuestionToken() != nil || !s.index.derives(simpleTypeName(m.Type()), bound, 0) {
				return false
			}
		}
	}
	return true
}

func memberKey(m *ast.Node) string {
	switch m.Kind {
	case ast.KindIndexSignature:
		if len(m.Parameters()) != 1 || m.Parameters()[0].Type() == nil {
			return ""
		}
		return "[" + scanner.GetTextOfNode(m.Parameters()[0].Type()) + "]"
	case ast.KindGetAccessor, ast.KindSetAccessor, ast.KindMethodSignature, ast.KindPropertySignature:
		if ast.IsIdentifier(m.Name()) || ast.IsStringLiteral(m.Name()) || ast.IsNumericLiteral(m.Name()) {
			return m.Name().Text()
		}
		if ast.IsComputedPropertyName(m.Name()) {
			return scanner.GetTextOfNode(m.Name())
		}
	}
	return ""
}

type memberGroup map[string][]*ast.Node

func declaredGroup(nodes []*ast.Node) memberGroup {
	group := memberGroup{}
	for _, n := range nodes {
		if !ast.IsInterfaceDeclaration(n) {
			return nil
		}
		for _, m := range n.Members() {
			key := memberKey(m)
			if key == "" {
				return nil
			}
			group[key] = append(group[key], m)
		}
	}
	return group
}

// Flatten each parent separately. A nearer declaration hides inherited
// overloads on that path, while a diamond shares the same ancestor.
func (idx ambientIndex) collectParents(key string, dst memberGroup, path map[string]bool) bool {
	if key == "" || path[key] || len(path) > 32 || len(idx[key]) == 0 {
		return false
	}
	path[key] = true
	defer delete(path, key)
	group := declaredGroup(idx[key])
	if group == nil {
		return false
	}
	for k, v := range group {
		if dst[k] == nil {
			dst[k] = v
		}
	}
	for _, d := range idx[key] {
		for _, r := range ast.GetExtendsHeritageClauseElements(d) {
			if !ast.IsTypeReferenceNode(r) || !ast.IsIdentifier(r.AsTypeReferenceNode().TypeName) || !idx.collectParents(r.AsTypeReferenceNode().TypeName.Text(), dst, path) {
				return false
			}
		}
	}
	return true
}

func (s ambientSignature) groupHeritage(child *ast.Node, cache map[string]memberGroup) bool {
	if s.namespace != "" || child.AsInterfaceDeclaration().HeritageClauses == nil {
		return false
	}
	own := declaredGroup(s.index[child.Name().Text()])
	if own == nil {
		return false
	}
	combined := memberGroup{}
	bases := ast.GetExtendsHeritageClauseElements(child)
	for _, r := range bases {
		if !ast.IsTypeReferenceNode(r) || !ast.IsIdentifier(r.AsTypeReferenceNode().TypeName) || !s.reference(r) {
			return false
		}
		key := r.AsTypeReferenceNode().TypeName.Text()
		if _, shadow := s.params[key]; shadow {
			return false
		}
		// Only cache complete tables in this file. Substitution depends on the
		// particular base reference and is performed separately for each child.
		inherited := cache[key]
		if inherited == nil {
			inherited = memberGroup{}
			if !s.index.collectParents(key, inherited, map[string]bool{}) || inherited["[string]"] != nil {
				return false
			}
			cache[key] = inherited
		}
		relation := domRelation{idx: s.index, child: child, ref: r}
		for k, overrides := range own {
			if inherited["[number]"] != nil && overrides[0].Kind != ast.KindIndexSignature && ast.IsNumericLiteral(overrides[0].Name()) {
				return false
			}
			if parents := inherited[k]; parents != nil && !relation.coversGroup(overrides, parents) {
				return false
			}
		}
		if len(bases) == 1 {
			continue
		}
		for k, parents := range inherited {
			if own[k] != nil {
				continue
			}
			if earlier := combined[k]; earlier != nil {
				if len(earlier) != len(parents) {
					return false
				}
				for i, m := range parents {
					if earlier[i] != m && scanner.GetTextOfNode(earlier[i]) != scanner.GetTextOfNode(m) {
						return false
					}
				}
			} else {
				combined[k] = parents
			}
		}
	}
	return true
}

// Follow only string-producing declarations, with a bound on nested aliases.
func (s ambientSignature) stringType(n *ast.Node, depth int) bool {
	if n == nil || depth > 12 {
		return false
	}
	switch n.Kind {
	case ast.KindStringKeyword:
		return true
	case ast.KindLiteralType:
		return ast.IsStringLiteral(n.AsLiteralTypeNode().Literal)
	case ast.KindTemplateLiteralType:
		for _, part := range n.AsTemplateLiteralTypeNode().TemplateSpans.Nodes {
			if !s.stringType(part.Type(), depth+1) {
				return false
			}
		}
		return true
	case ast.KindUnionType:
		return !n.ForEachChild(func(x *ast.Node) bool { return !s.stringType(x, depth+1) })
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return false
		}
		if bound, ok := s.params[id.Text()]; ok {
			return n.TypeArgumentList() == nil && s.stringType(bound, depth+1)
		}
		ds := s.index[id.Text()]
		if len(ds) != 1 || !ast.IsTypeAliasDeclaration(ds[0]) || len(ds[0].TypeParameters()) != len(n.TypeArguments()) {
			return false
		}
		local := ambientSignature{s.index, "", map[string]*ast.Node{}}
		for i, p := range ds[0].TypeParameters() {
			if !s.stringType(n.TypeArguments()[i], depth+1) {
				return false
			}
			local.params[p.Name().Text()] = p.AsTypeParameterDeclaration().Constraint
		}
		return local.stringType(ds[0].Type(), depth+1)
	}
	return false
}
