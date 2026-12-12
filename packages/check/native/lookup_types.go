package main

import "github.com/microsoft/typescript-go/internal/ast"

// All alternatives must satisfy the imported interface. Compare bound
// declarations so that a local alias cannot hide a different base type.
func (q *lookupExpr) recordSubtype(n *ast.Node, depth int) bool {
	l, target := q.links, q.target
	if n == nil || depth > 12 {
		return false
	}
	if n.Kind == ast.KindUnionType {
		for _, item := range n.AsUnionTypeNode().Types.Nodes {
			if !q.recordSubtype(item, depth+1) {
				return false
			}
		}
		return true
	}
	name := simpleTypeName(n)
	if name == "" {
		return false
	}
	d := l.resolve(ast.GetSourceFileOfNode(n), name, false)
	if d == nil || d.TypeParameterList() != nil {
		return false
	}
	if d == target {
		return true
	}
	if ast.IsTypeAliasDeclaration(d) {
		// During expansion, a repeated reference is a cycle. Cache a
		// positive answer only once every alternative has been proven.
		if ok, known := q.aliases[d]; known {
			return ok
		}
		q.aliases[d] = false
		ok := q.recordSubtype(d.Type(), depth+1)
		q.aliases[d] = ok
		return ok
	}
	if !ast.IsInterfaceDeclaration(d) || l.singleBase(d, false) != target {
		return false
	}
	// A redeclaration may narrow a property through an intersection
	// containing the original indexed access. Reject unrelated overrides.
	for _, m := range d.Members() {
		if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) {
			return false
		}
		key := m.Name().Text()
		if q.fields[key] && (m.QuestionToken() != nil || m.Type() == nil || !l.refines(m.Type(), target, key)) {
			return false
		}
	}
	return true
}

func (l classLinks) refines(n, target *ast.Node, key string) bool {
	if n.Kind == ast.KindIntersectionType {
		for _, part := range n.AsIntersectionTypeNode().Types.Nodes {
			if l.refines(part, target, key) {
				return true
			}
		}
		return false
	}
	if n.Kind != ast.KindIndexedAccessType {
		return false
	}
	a := n.AsIndexedAccessTypeNode()
	if a.IndexType.Kind != ast.KindLiteralType || simpleTypeName(a.ObjectType) == "" || l.named(a.ObjectType) != target {
		return false
	}
	k := a.IndexType.AsLiteralTypeNode().Literal
	return ast.IsStringLiteral(k) && k.Text() == key
}

func (l classLinks) singleBase(d *ast.Node, value bool) *ast.Node {
	bases := ast.GetExtendsHeritageClauseElements(d)
	if len(bases) != 1 || bases[0].TypeArgumentList() != nil || !ast.IsIdentifier(ast.GetHeritageClauseElementName(bases[0])) {
		return nil
	}
	return l.resolve(ast.GetSourceFileOfNode(d), ast.GetHeritageClauseElementName(bases[0]).Text(), value)
}

// An inherited constructor must accept one string argument. An explicit
// constructor shadows the base signature, including its accessibility.
func (l classLinks) stringConstructor(d *ast.Node, g *globalValues) bool {
	for range 8 {
		if d == nil || !ast.IsClassDeclaration(d) || !onlyModifier(d, ast.KindExportKeyword) || d.TypeParameterList() != nil {
			return false
		}
		var ctor *ast.Node
		for _, m := range d.Members() {
			if ast.IsConstructorDeclaration(m) {
				if ctor != nil || !plainConstructor(m) {
					return false
				}
				ctor = m
			}
		}
		if ctor != nil {
			params := ctor.Parameters()
			if len(params) == 0 || params[0].Type() == nil || params[0].Type().Kind != ast.KindStringKeyword {
				return false
			}
			for i, p := range params {
				if p.AsParameterDeclaration().DotDotDotToken != nil || i > 0 && p.QuestionToken() == nil && p.Initializer() == nil {
					return false
				}
			}
			return true
		}
		bases := ast.GetExtendsHeritageClauseElements(d)
		if len(bases) == 1 && hasName(ast.GetHeritageClauseElementName(bases[0]), "Error") && bases[0].TypeArgumentList() == nil && ast.GetSourceFileOfNode(d).Locals["Error"] == nil {
			return g.emptyErrorBase()
		}
		d = l.singleBase(d, true)
	}
	return false
}
