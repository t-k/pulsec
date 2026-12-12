package main

import "github.com/microsoft/typescript-go/internal/ast"

// Keep unused checks independent of semantic edges. An indirect or
// recursive reference still counts as a use outside its own declaration.
func strictAliases(nodes []*ast.Node) bool {
	private := map[string]bool{}
	edges := map[string][]string{}
	var queue []string
	// Named type imports are leaves in the same reachability graph as
	// private aliases. The module resolver verifies their declarations.
	for len(nodes) > 0 && ast.IsImportDeclaration(nodes[0]) {
		clause := nodes[0].AsImportDeclaration().ImportClause
		if clause == nil {
			return false
		}
		c := clause.AsImportClause()
		if c.PhaseModifier != ast.KindTypeKeyword || c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) {
			return false
		}
		for _, item := range c.NamedBindings.AsNamedImports().Elements.Nodes {
			if !ast.IsIdentifier(item.Name()) || !publicName(item.Name().Text()) {
				return false
			}
			private[item.Name().Text()] = false
		}
		nodes = nodes[1:]
	}
	for _, d := range nodes {
		if !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil && len(d.TypeParameters()) == 0 {
			return false
		}
		if d.Modifiers() == nil {
			private[d.Name().Text()] = false
		} else {
			queue = append(queue, d.Name().Text())
		}
	}
	for _, d := range nodes {
		var parameters []*ast.Node
		var references []*ast.Node
		var scan func(*ast.Node) bool
		scan = func(n *ast.Node) bool {
			if ast.IsTypeParameterDeclaration(n) {
				parameters = append(parameters, n)
			}
			if ast.IsTypeReferenceNode(n) {
				if args := n.TypeArgumentList(); args != nil && (len(args.Nodes) == 0 || args.HasTrailingComma()) {
					return true
				}
				id := n.AsTypeReferenceNode().TypeName
				if !ast.IsIdentifier(id) {
					return true
				}
				if _, found := private[id.Text()]; found && id.Text() != d.Name().Text() {
					edges[d.Name().Text()] = append(edges[d.Name().Text()], id.Text())
				}
				references = append(references, id)
			}
			return n.ForEachChild(scan)
		}
		if d.ForEachChild(scan) || len(parameters) > 32 {
			return false
		}
		for _, p := range parameters {
			key := p.Name().Text()
			if _, found := private[key]; found {
				return false
			}
			scope := p.Parent
			if scope.Kind == ast.KindInferType {
				for scope != nil && scope.Kind != ast.KindConditionalType {
					scope = scope.Parent
				}
				if scope == nil {
					return false
				}
				scope = scope.AsConditionalTypeNode().TrueType
			}
			// Duplicate spellings are allowed only in disjoint signatures.
			for _, q := range parameters {
				if p != q && q.Name().Text() == key && q.Pos() >= scope.Pos() && q.End() <= scope.End() {
					return false
				}
			}
			used := false
			for _, id := range references {
				if id.Text() == key && id.Pos() >= scope.Pos() && id.End() <= scope.End() && (id.Pos() < p.Pos() || id.End() > p.End()) {
					used = true
					break
				}
			}
			if !used {
				return false
			}
		}
	}
	for len(queue) > 0 {
		key := queue[0]
		queue = queue[1:]
		for _, dep := range edges[key] {
			if !private[dep] {
				private[dep] = true
				queue = append(queue, dep)
			}
		}
	}
	for _, used := range private {
		if !used {
			return false
		}
	}
	return true
}

// Recursive non-generic aliases may cross an array or dictionary boundary.
// A type argument, indexed access or conditional between the reference and
// the declaration would require evaluating a different type operation.
func recursiveContainer(ref, owner *ast.Node) bool {
	guarded := false
	for p := ref.Parent; p != nil; p = p.Parent {
		if p == owner {
			return guarded
		}
		switch p.Kind {
		case ast.KindArrayType, ast.KindIndexSignature:
			guarded = true
		case ast.KindUnionType, ast.KindParenthesizedType, ast.KindTypeLiteral:
		default:
			return false
		}
	}
	return false
}

// A homomorphic mapped type filtering out symbol keys cannot introduce
// keys absent from its input. Retain the original key bound for indexing.
func (s symbolicScope) filteredKeys(n *ast.Node) *ast.Node {
	if !isKeyOf(n) {
		return nil
	}
	obj := n.AsTypeOperatorNode().Type
	if !ast.IsTypeReferenceNode(obj) || !ast.IsIdentifier(obj.AsTypeReferenceNode().TypeName) || len(obj.TypeArguments()) != 1 {
		return nil
	}
	d := s.decls[obj.AsTypeReferenceNode().TypeName.Text()]
	if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != 1 || d.Type().Kind != ast.KindMappedType {
		return nil
	}
	m := d.Type().AsMappedTypeNode()
	if !keysFor(m.TypeParameter.AsTypeParameterDeclaration().Constraint, d.TypeParameters()[0].Name().Text()) || !filterSymbol(m.NameType, m.TypeParameter.Name().Text()) {
		return nil
	}
	return obj.TypeArguments()[0]
}

func filterSymbol(n *ast.Node, key string) bool {
	if n == nil || n.Kind != ast.KindConditionalType {
		return false
	}
	c := n.AsConditionalTypeNode()
	return simpleTypeName(c.CheckType) == key && c.ExtendsType.Kind == ast.KindSymbolKeyword && c.TrueType.Kind == ast.KindNeverKeyword && simpleTypeName(c.FalseType) == key
}
