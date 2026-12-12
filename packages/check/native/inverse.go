package main

import "github.com/microsoft/typescript-go/internal/ast"

// Resolve the tested interface in the caller. A generic parameter with the
// same spelling hides the imported declaration.
func (s symbolicScope) interfaceBound(n *ast.Node) *ast.Node {
	name := simpleTypeName(n)
	d := s.decls[name]
	if !s.closed || name == "" || s.vars[name].facts != 0 || d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
		return nil
	}
	return d
}

// Resolve the constraint in the callee, where its name can be different.
// Accept only a direct reference to the same declaration as the tested type.
func (s symbolicScope) satisfiesInterface(d, bound, arg *ast.Node) bool {
	name := simpleTypeName(bound)
	known := s.vars[simpleTypeName(arg)].record
	if !s.closed || name == "" || known == nil || !ast.IsInterfaceDeclaration(known) {
		return false
	}
	for _, p := range d.TypeParameters() {
		if p.Name().Text() == name {
			return false
		}
	}
	sym := ast.GetSourceFileOfNode(d).Locals[name]
	return sym != nil && len(sym.Declarations) == 1 && sym.Declarations[0] == known
}

// Record the operands whose keys bound this mapped variable, after the
// utility and both arguments have passed ordinary type validation.
func (s symbolicScope) mappedKeys(n *ast.Node) []*ast.Node {
	if s.closed && ast.IsTypeReferenceNode(n) && s.builtin(n) == 2 && len(n.TypeArguments()) == 2 {
		switch n.AsTypeReferenceNode().TypeName.Text() {
		case "Extract":
			return n.TypeArguments()
		case "Exclude":
			return n.TypeArguments()[:1]
		}
	}
	return []*ast.Node{n}
}
