package main

import "github.com/microsoft/typescript-go/internal/ast"

// A closed union is represented by its literal values. References can
// only point backwards to a declaration whose complete set is known.
type recordTags map[string]bool

type recordGroup struct {
	classLinks
	globals     *globalValues
	namespace   string
	library     *ast.SourceFile
	tags        map[string]recordTags
	variants    map[string]map[string]bool
	aliases     map[string]*recordFactory
	models      map[string]*recordFactory
	filters     map[string]recordFilter
	tables      map[string]string
	failure     string
	refinements map[*ast.Node]map[string]*ast.Node
}

type recordFilter struct {
	model, field string
	values       recordTags
}

func (g *recordGroup) values(t *ast.Node) recordTags {
	set := recordTags{}
	for _, part := range alternatives(t) {
		if errorLiteral(part) {
			set[part.AsLiteralTypeNode().Literal.Text()] = true
			continue
		}
		if ast.GetSourceFileOfNode(part) != g.home {
			return nil
		}
		tag := g.tags[simpleTypeName(part)]
		if tag == nil {
			return nil
		}
		for k := range tag {
			set[k] = true
		}
	}
	if len(set) == 0 {
		return nil
	}
	return set
}

func (g *recordGroup) alias(a *ast.Node) bool {
	key := a.Name().Text()
	if !publicName(key) || a.TypeParameterList() != nil {
		return false
	}
	t := a.Type()
	if a.Modifiers() == nil {
		if !ast.IsTypeReferenceNode(t) || len(t.TypeArguments()) != 2 {
			return false
		}
		target := simpleTypeName(t.TypeArguments()[0])
		if target == "" || omittedField(t, target) == "" {
			return false
		}
		g.aliases[key] = &recordFactory{input: key, output: target, omit: omittedField(t, target)}
		return true
	}
	if !onlyModifier(a, ast.KindExportKeyword) {
		return false
	}
	if values := g.values(t); values != nil {
		g.tags[key] = values
		return true
	}
	if t.Kind == ast.KindUnionType {
		set := map[string]bool{}
		for _, p := range alternatives(t) {
			name := simpleTypeName(p)
			if g.models[name] == nil {
				return false
			}
			set[name] = true
		}
		g.variants[key] = set
		return true
	}
	if t.Kind != ast.KindIntersectionType {
		return false
	}
	parts := t.AsIntersectionTypeNode().Types.Nodes
	if len(parts) != 2 || parts[1].Kind != ast.KindTypeLiteral || len(parts[1].Members()) != 1 {
		return false
	}
	model := simpleTypeName(parts[0])
	m := parts[1].Members()[0]
	if g.models[model] == nil || !errorProperty(m, false) {
		return false
	}
	v := g.values(m.Type())
	field := m.Name().Text()
	decl := g.models[model].fields[field]
	if v == nil || decl == nil {
		return false
	}
	base := g.values(decl.Type())
	for k := range v {
		if !base[k] {
			return false
		}
	}
	g.filters[key] = recordFilter{model, field, v}
	return true
}

func (g *recordGroup) signatureType(n *ast.Node, depth int) bool {
	if n == nil || depth > 12 {
		return false
	}
	switch n.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindUndefinedKeyword:
		return true
	case ast.KindTupleType:
		for _, item := range n.AsTupleTypeNode().Elements.Nodes {
			if item.Kind != ast.KindNamedTupleMember || item.AsNamedTupleMember().DotDotDotToken != nil || item.QuestionToken() != nil || !g.signatureType(item.Type(), depth+1) {
				return false
			}
		}
		return true
	case ast.KindUnionType:
		for _, p := range alternatives(n) {
			if !g.signatureType(p, depth+1) {
				return false
			}
		}
		return true
	case ast.KindTypeReference:
		if hasName(n.AsTypeReferenceNode().TypeName, "Promise") {
			return len(n.TypeArguments()) == 1 && !n.TypeArgumentList().HasTrailingComma() && g.signatureType(n.TypeArguments()[0], depth+1)
		}
		if n.TypeArgumentList() != nil {
			return false
		}
		if simpleTypeName(n) == "Uint8Array" {
			return true
		}
		id := n.AsTypeReferenceNode().TypeName
		if id.Kind != ast.KindQualifiedName {
			return false
		}
		q := id.AsQualifiedName()
		if g.library == nil || !hasName(q.Left, g.namespace) || !ast.IsIdentifier(q.Right) || !defaultedType(uniqueExport(g.library, q.Right.Text())) {
			return false
		}
		g.used[g.namespace] = true
		return true
	}
	return false
}

func (g *recordGroup) signature(n *ast.Node) bool {
	if n.TypeParameterList() != nil {
		return false
	}
	names := map[string]bool{}
	optional := false
	for _, p := range n.Parameters() {
		if !localIdentifier(p.Name()) || p.Initializer() != nil || p.Modifiers() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || optional && p.QuestionToken() == nil || names[p.Name().Text()] || !g.signatureType(p.Type(), 0) {
			return false
		}
		optional = p.QuestionToken() != nil
		names[p.Name().Text()] = true
	}
	return g.signatureType(n.Type(), 0)
}
