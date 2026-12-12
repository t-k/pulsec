package main

import "github.com/microsoft/typescript-go/internal/ast"

// An annotated constructor hides the implementation's other members.
// Verify the constructor and every visible method before inheriting them.
func (s *classModel) inherited(stmt, cls *ast.Node, seen map[string]bool, imports map[string]publicBinding) bool {
	if !ast.IsVariableStatement(stmt) || stmt.Modifiers() != nil || len(cls.AsClassDeclaration().HeritageClauses.Nodes) != 1 {
		return false
	}
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	bases := ast.GetExtendsHeritageClauseElements(cls)
	if !localIdentifier(d.Name()) || d.Name().Text() == cls.Name().Text() || len(bases) != 1 || cls.AsClassDeclaration().HeritageClauses.Nodes[0].AsHeritageClause().Types.HasTrailingComma() || bases[0].TypeArgumentList() != nil || !hasName(ast.GetHeritageClauseElementName(bases[0]), d.Name().Text()) || d.AsVariableDeclaration().ExclamationToken != nil || d.Initializer() == nil || !ast.IsIdentifier(d.Initializer()) {
		return false
	}
	if _, collision := imports[d.Name().Text()]; collision {
		return false
	}
	sig := d.Type()
	if sig == nil || sig.Kind != ast.KindConstructorType || sig.Modifiers() != nil || sig.TypeParameterList() != nil || len(sig.Parameters()) != 1 {
		return false
	}
	input := sig.Parameters()[0]
	if !chainParam(input) || input.QuestionToken() == nil || input.Initializer() != nil {
		return false
	}
	arg := s.annotation(input.Type())
	iface := s.annotation(sig.Type())
	if arg.kind != classNamed || arg.optional || arg.promise || iface.kind != classNamed || iface.optional || iface.promise || !ast.IsInterfaceDeclaration(iface.decl) || iface.decl.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	impl := s.links.resolve(s.links.home, d.Initializer().Text(), true)
	if impl == nil || !ast.IsClassDeclaration(impl) || !onlyModifier(impl, ast.KindExportKeyword) || impl.TypeParameterList() != nil || impl.AsClassDeclaration().HeritageClauses != nil {
		return false
	}
	methods := map[string]*ast.Node{}
	ctor := false
	for _, m := range impl.Members() {
		if plainConstructor(m) && !ctor && len(m.Parameters()) == 1 {
			p := m.Parameters()[0]
			if !chainParam(p) || p.QuestionToken() == nil && p.Initializer() == nil || s.annotation(p.Type()) != arg {
				return false
			}
			ctor = true
		} else if ast.IsMethodDeclaration(m) && chainMethod(m) && m.Body() != nil && m.AsMethodDeclaration().AsteriskToken == nil && methods[m.Name().Text()] == nil {
			methods[m.Name().Text()] = m
		} else {
			return false
		}
	}
	if !ctor {
		return false
	}
	for _, m := range iface.decl.Members() {
		if !ast.IsMethodSignatureDeclaration(m) || !chainMethod(m) {
			return false
		}
		key := m.Name().Text()
		fn := methods[key]
		if fn == nil || seen[key] || key == "then" {
			return false
		}
		a, b := m.Parameters()[0], fn.Parameters()[0]
		if (a.QuestionToken() == nil) != (b.QuestionToken() == nil) || !chainType(a.Type(), b.Type(), 0) {
			return false
		}
		seen[key] = true
	}
	return true
}

func chainParam(n *ast.Node) bool {
	return localIdentifier(n.Name()) && n.Modifiers() == nil && n.Type() != nil && n.AsParameterDeclaration().DotDotDotToken == nil
}

func chainMethod(m *ast.Node) bool {
	return ast.IsIdentifier(m.Name()) && m.Modifiers() == nil && m.QuestionToken() == nil && m.TypeParameterList() == nil && m.Type() != nil && ast.IsThisTypeNode(m.Type()) && len(m.Parameters()) == 1 && chainParam(m.Parameters()[0]) && m.Parameters()[0].Initializer() == nil
}

func chainType(a, b *ast.Node, depth int) bool {
	if depth > 8 || a.Kind != b.Kind {
		return false
	}
	switch a.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword:
		return true
	case ast.KindArrayType:
		return chainType(a.AsArrayTypeNode().ElementType, b.AsArrayTypeNode().ElementType, depth+1)
	case ast.KindTypeReference:
		return simpleTypeName(a) == "Date" && simpleTypeName(b) == "Date" && ast.GetSourceFileOfNode(a).Locals["Date"] == nil && ast.GetSourceFileOfNode(b).Locals["Date"] == nil
	case ast.KindUnionType:
		x, y := a.AsUnionTypeNode().Types.Nodes, b.AsUnionTypeNode().Types.Nodes
		if len(x) != len(y) {
			return false
		}
		for i := range x {
			if !chainType(x[i], y[i], depth+1) {
				return false
			}
		}
		return true
	}
	return false
}
