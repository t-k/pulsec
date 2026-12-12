package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s symbolicScope) unionBound(n *ast.Node) *ast.Node {
	d := s.decls[simpleTypeName(n)]
	if d != nil && ast.IsTypeAliasDeclaration(d) && d.TypeParameterList() == nil && d.Type().Kind == ast.KindUnionType {
		return d
	}
	return nil
}

func (s symbolicScope) unionMember(d, arg *ast.Node) bool {
	if arg.Kind == ast.KindAnyKeyword {
		return s.nonBottom != nil && s.nonBottom(d.Type())
	}
	if s.vars[simpleTypeName(arg)].boundDecl == d {
		return true
	}
	file := ast.GetSourceFileOfNode(d)
	for _, part := range d.Type().AsUnionTypeNode().Types.Nodes {
		if part.Kind == ast.KindLiteralType && arg.Kind == ast.KindLiteralType {
			x, y := part.AsLiteralTypeNode().Literal, arg.AsLiteralTypeNode().Literal
			if ast.IsStringLiteral(x) && ast.IsStringLiteral(y) && x.Text() == y.Text() {
				return true
			}
		}
		if !ast.IsTypeReferenceNode(part) || !ast.IsTypeReferenceNode(arg) {
			continue
		}
		a, b := part.AsTypeReferenceNode().TypeName, arg.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(a) || !ast.IsIdentifier(b) {
			continue
		}
		sym := file.Locals[a.Text()]
		if sym == nil || len(sym.Declarations) != 1 || sym.Declarations[0] != s.decls[b.Text()] {
			continue
		}
		if part.TypeArgumentList() == nil && arg.TypeArgumentList() == nil {
			return true
		}
		// A type parameter used only as the value of a property is covariant.
		target := sym.Declarations[0]
		if !ast.IsTypeAliasDeclaration(target) || len(target.TypeParameters()) != 1 || target.Type().Kind != ast.KindTypeLiteral || len(part.TypeArguments()) != 1 || len(arg.TypeArguments()) != 1 || part.TypeArguments()[0].Kind != ast.KindStringKeyword {
			continue
		}
		param := target.TypeParameters()[0]
		if param.Modifiers() != nil || param.AsTypeParameterDeclaration().Constraint == nil || param.AsTypeParameterDeclaration().Constraint.Kind != ast.KindStringKeyword {
			continue
		}
		safe := true
		for _, m := range target.Type().Members() {
			if !ast.IsPropertySignatureDeclaration(m) || m.Type() == nil || m.Type().Kind != ast.KindLiteralType && simpleTypeName(m.Type()) != param.Name().Text() {
				safe = false
				break
			}
		}
		if safe && s.typ(arg.TypeArguments()[0])&factString != 0 {
			return true
		}
	}
	return false
}

func (s symbolicScope) protocolBound(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) || !ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) || len(n.TypeArguments()) == 0 {
		return nil
	}
	d := s.decls[n.AsTypeReferenceNode().TypeName.Text()]
	if d == nil || !ast.IsInterfaceDeclaration(d) || d.Parent != s.current.Parent || len(d.TypeParameters()) != len(n.TypeArguments()) {
		return nil
	}
	for _, arg := range n.TypeArguments() {
		if arg.Kind != ast.KindAnyKeyword {
			return nil
		}
	}
	return d
}

// Check all exits of transparent aliases before relying on the interface
// they construct. A recursive alias without a proven exit is unsupported.
func (s symbolicScope) constructs(n, d *ast.Node, depth int) bool {
	if depth > 12 {
		return false
	}
	switch n.Kind {
	case ast.KindNeverKeyword:
		return true
	case ast.KindConditionalType:
		c := n.AsConditionalTypeNode()
		return s.constructs(c.TrueType, d, depth+1) && s.constructs(c.FalseType, d, depth+1)
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return false
		}
		target := s.decls[id.Text()]
		if target == d {
			return true
		}
		if target != nil && target.Parent == d.Parent && ast.IsTypeAliasDeclaration(target) {
			return s.constructs(target.Type(), d, depth+1)
		}
	}
	return false
}

func (s symbolicScope) defaultFits(owner, bound, def *ast.Node, need typeFact) bool {
	if bound != nil {
		if bound.Kind == ast.KindStringKeyword && def.Kind == ast.KindNeverKeyword {
			return true
		}
		if d := s.unionBound(bound); d != nil {
			return s.typ(def) != 0 && (s.unionMember(d, def) || s.importedDefault(d, def))
		}
		return need&factArray != 0 && def.Kind == ast.KindTupleType && len(def.AsTupleTypeNode().Elements.Nodes) == 0
	}
	if s.strictAliases && def.Kind == ast.KindUnionType {
		for _, part := range alternatives(def) {
			if ast.IsTypeReferenceNode(part) && hasName(part.AsTypeReferenceNode().TypeName, "ReadonlyArray") && s.builtin(part) == 1 && len(part.TypeArguments()) == 1 {
				for _, p := range owner.TypeParameters() {
					if p.Name().Text() == "ReadonlyArray" {
						return false
					}
				}
				part = part.TypeArguments()[0]
			}
			switch part.Kind {
			case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBigIntKeyword, ast.KindBooleanKeyword, ast.KindSymbolKeyword, ast.KindUndefinedKeyword:
			default:
				return false
			}
		}
		return true
	}
	if def.Kind == ast.KindUnknownKeyword || def.Kind == ast.KindNeverKeyword || def.Kind == ast.KindLiteralType && ast.IsStringLiteral(def.AsLiteralTypeNode().Literal) {
		return true
	}
	if s.vars[simpleTypeName(def)].facts != 0 {
		return true
	}

	if !ast.IsTypeReferenceNode(def) || !ast.IsIdentifier(def.AsTypeReferenceNode().TypeName) {
		return false
	}
	d := s.decls[def.AsTypeReferenceNode().TypeName.Text()]
	return d != nil && d.Pos() < owner.Pos() && (def.TypeArgumentList() == nil || ast.IsInterfaceDeclaration(d) && d.Parent == owner.Parent) && s.typ(def) != 0
}

// The caller already resolved both the constant and its typeof alias.
func (s symbolicScope) namespaceString(n *ast.Node) bool {
	q := n.AsTypeReferenceNode().TypeName.AsQualifiedName()
	for _, d := range s.namespaces[q.Left.Text()].Symbol.Exports[q.Right.Text()].Declarations {
		if ast.IsVariableDeclaration(d) {
			return ast.IsStringLiteral(d.Initializer())
		}
	}
	return false
}

// A direct interface application has a finite outer shape even with
// concrete arguments. Resolve its head in the declaring file.
func (s symbolicScope) interfaceWrapper(d *ast.Node) bool {
	if !s.closed || !ast.IsTypeAliasDeclaration(d) || !ast.IsTypeReferenceNode(d.Type()) {
		return false
	}
	id := d.Type().AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) {
		return false
	}
	for _, p := range d.TypeParameters() {
		if p.Name().Text() == id.Text() {
			return false
		}
	}
	if d.Parent == s.current.Parent {
		target := s.decls[id.Text()]
		return target != nil && ast.IsInterfaceDeclaration(target)
	}
	return s.externalInterface != nil && s.externalInterface(ast.GetSourceFileOfNode(d), id.Text())
}

func (s symbolicScope) concreteAlias(d *ast.Node, depth int) bool {
	if !s.closed || depth > 6 || d == s.current || !ast.IsTypeAliasDeclaration(d) {
		return false
	}
	if s.interfaceWrapper(d) {
		return true
	}
	if d.Parent != s.current.Parent {
		return false
	}
	if plainAlias(d) {
		return true
	}
	if d.Type().Kind != ast.KindIntersectionType {
		return false
	}
	params := map[string]bool{}
	for _, p := range d.TypeParameters() {
		params[p.Name().Text()] = true
	}
	for _, part := range d.Type().AsIntersectionTypeNode().Types.Nodes {
		if params[simpleTypeName(part)] {
			continue
		}
		if !ast.IsTypeReferenceNode(part) || !ast.IsIdentifier(part.AsTypeReferenceNode().TypeName) {
			return false
		}
		name := part.AsTypeReferenceNode().TypeName.Text()
		if name == "Omit" && s.builtin(part) == 2 && len(part.TypeArguments()) == 2 && part.TypeArguments()[0].Kind == ast.KindTypeLiteral && params[simpleTypeName(part.TypeArguments()[1])] {
			continue
		}
		next := s.decls[name]
		if next == nil || !s.concreteAlias(next, depth+1) {
			return false
		}
	}
	return true
}
