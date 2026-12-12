package main

import "github.com/microsoft/typescript-go/internal/ast"

func providerArg(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) || !ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) || len(n.TypeArguments()) != 1 || n.TypeArgumentList().HasTrailingComma() {
		return nil
	}
	return n.TypeArguments()[0]
}
func providerElement(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsArrayTypeNode(n) {
		return nil
	}
	return n.AsArrayTypeNode().ElementType
}
func providerSingle(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsArrayLiteralExpression(n) || len(n.Elements()) != 1 {
		return nil
	}
	return n.Elements()[0]
}

// The local proof only covers type references that cannot require a runtime
// import under verbatimModuleSyntax.
func (s *providerScope) named(n *ast.Node) *ast.Node {
	if simpleTypeName(n) == "" && providerArg(n) == nil {
		return nil
	}
	id := n.AsTypeReferenceNode().TypeName.Text()
	local := s.home.Locals[id]
	if local == nil || len(local.Declarations) != 1 || !ast.IsImportSpecifier(local.Declarations[0]) {
		return nil
	}
	d := local.Declarations[0]
	if !d.AsImportSpecifier().IsTypeOnly && d.Parent.Parent.AsImportClause().PhaseModifier != ast.KindTypeKeyword {
		return nil
	}
	return s.classLinks.named(n)
}

// An overlapping member can invalidate the assertion from Function.
func providerOwnMember(id *ast.Node) bool {
	if id == nil || !ast.IsIdentifier(id) {
		return false
	}
	switch id.Text() {
	case "apply", "call", "bind", "toString", "prototype", "length", "arguments", "caller", "name", "constructor", "__proto__":
		return false
	}
	return true
}

// A callable interface is assignable to the exact instance of its base.
// Compare both type applications in the same lexical scope.
func (s *providerScope) contract(ref *ast.Node) bool {
	d := s.named(ref)
	if d == nil || !ast.IsInterfaceDeclaration(d) || len(d.Members()) != 2 {
		return false
	}
	k := storageParam(d)
	bases := ast.GetExtendsHeritageClauseElements(d)
	if k == "" || len(bases) != 1 || len(d.AsInterfaceDeclaration().HeritageClauses.Nodes) != 1 {
		return false
	}
	m, n := d.Members()[0], d.Members()[1]
	if !errorProperty(m, false) || !errorProperty(n, false) || simpleTypeName(providerElement(m.Type())) != k || !providerOwnMember(m.Name()) || !providerOwnMember(n.Name()) || m.Name().Text() == n.Name().Text() {
		return false
	}
	links := s.classLinks
	links.home = ast.GetSourceFileOfNode(d)
	links.used = map[string]bool{}
	a, b := bases[0], n.Type()
	for depth := 0; depth < 6; depth++ {
		x, y := providerArg(a), providerArg(b)
		if x == nil || y == nil {
			return false
		}
		id := a.AsTypeReferenceNode().TypeName
		if hasName(id, k) || !hasName(b.AsTypeReferenceNode().TypeName, id.Text()) {
			return false
		}
		decl := links.starType(id)
		if decl == nil || len(decl.TypeParameters()) != 1 || decl.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil {
			return false
		}
		if depth == 0 {
			t := decl.Type()
			if t == nil || t.Kind != ast.KindTypeLiteral || len(t.Members()) == 0 || !ast.IsCallSignatureDeclaration(t.Members()[0]) {
				return false
			}
			for _, member := range t.Members()[1:] {
				if !ast.IsPropertySignatureDeclaration(member) || !providerOwnMember(member.Name()) || hasName(member.Name(), m.Name().Text()) || hasName(member.Name(), n.Name().Text()) {
					return false
				}
			}
		}
		if x.Kind == ast.KindTypeLiteral && y.Kind == ast.KindTypeLiteral {
			if len(x.Members()) != 1 || len(y.Members()) != 1 {
				return false
			}
			left, right := x.Members()[0], y.Members()[0]
			if !errorProperty(left, false) || !errorProperty(right, false) || !hasName(left.Name(), right.Name().Text()) || simpleTypeName(left.Type()) != k || simpleTypeName(right.Type()) != k {
				return false
			}
			s.store = d
			s.items, s.self = m.Name().Text(), n.Name().Text()
			return true
		}
		a, b = x, y
	}
	return false
}
func (s *providerScope) reference(t *ast.Node, key string) bool {
	arg := providerArg(t)
	if arg == nil || s.named(t) != s.store {
		return false
	}
	if key == "" {
		return arg.Kind == ast.KindUnknownKeyword
	}
	return simpleTypeName(arg) == key
}
func (s *providerScope) publish(call *ast.Node, instance string) bool {
	if !plainViewCall(call, 1) || !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Name(), "push") {
		return false
	}
	arg := call.Arguments()[0]
	if !ast.IsAsExpression(arg) || !hasName(arg.Expression(), instance) || !s.reference(arg.Type(), "") {
		return false
	}
	d := s.resolve(s.home, call.Expression().Expression().Text(), true)
	if d == nil || !ast.IsVariableDeclaration(d) || dictionaryConst(d.Parent) != d {
		return false
	}
	return s.reference(providerElement(d.Type()), "")
}
