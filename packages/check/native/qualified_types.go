package main

import "github.com/microsoft/typescript-go/internal/ast"

type qualifiedScope struct {
	exportScope
	names      standardNames
	imports    map[string]*ast.Node
	eagerAlias bool
}

// Type-only imports need a declaration in the type namespace. An
// uninstantiated generic is valid only when every argument has a default.
func defaultedType(d *ast.Node) bool {
	if d == nil || !ast.IsTypeAliasDeclaration(d) && !ast.IsInterfaceDeclaration(d) && !ast.IsClassDeclaration(d) {
		return false
	}
	for _, p := range d.TypeParameters() {
		if p.AsTypeParameterDeclaration().DefaultType == nil {
			return false
		}
	}
	return true
}

// A property type is deferred until the property is read. Only eager
// alias references can close a cycle while the outer type is resolved.
func (q *qualifiedScope) trackAlias(d, ref *ast.Node) {
	if q.eagerAlias || !ast.IsTypeAliasDeclaration(d) {
		return
	}
	for n := ref.Parent; n != nil && !ast.IsTypeAliasDeclaration(n); n = n.Parent {
		if ast.IsPropertySignatureDeclaration(n) && n.Parent.Kind == ast.KindTypeLiteral {
			return
		}
	}
	q.eagerAlias = true
}

func (q *qualifiedScope) simple(name string, ref *ast.Node) bool {
	if d := q.imports[name]; d != nil {
		q.trackAlias(d, ref)
		return defaultedType(d) && q.use(name, false)
	}
	return name == "Function" && q.names.function
}

func (q *qualifiedScope) qualified(n *ast.QualifiedName) bool {
	if !ast.IsIdentifier(n.Left) || !ast.IsIdentifier(n.Right) {
		return false
	}
	key, member := n.Left.Text(), n.Right.Text()
	if key == "globalThis" {
		g := q.names.globals
		if g == nil || g.dom[member] == nil {
			return false
		}
		found := false
		for _, d := range g.dom[member].Declarations {
			if ast.IsInterfaceDeclaration(d) {
				if !defaultedType(d) {
					return false
				}
				found = true
			}
		}
		return found
	}
	namespace := q.imports[key]
	if namespace == nil || !ast.IsModuleDeclaration(namespace) || namespace.Symbol() == nil || !q.use(key, false) {
		return false
	}
	sym := namespace.Symbol().Exports[member]
	if sym == nil || len(sym.Declarations) != 1 {
		return false
	}
	q.trackAlias(sym.Declarations[0], n.Left)
	return defaultedType(sym.Declarations[0])
}
