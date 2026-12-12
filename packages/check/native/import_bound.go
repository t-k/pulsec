package main

import "github.com/microsoft/typescript-go/internal/ast"

// Forwarding K extends keyof A to a parameter with the same constraint
// requires the identity of A, not enumeration of the instantiated keys.
func (s symbolicScope) importedKeys(c *ast.Node) *ast.Node {
	if !s.strictAliases || !isKeyOf(c) {
		return nil
	}
	d := s.decls[simpleTypeName(c.AsTypeOperatorNode().Type)]
	if d == nil || d.Parent == s.current.Parent || !ast.IsTypeAliasDeclaration(d) || d.Type().Kind != ast.KindTypeLiteral || !defaultedType(d) {
		return nil
	}
	return d
}

func (s symbolicScope) forwardsKeys(bound, arg *ast.Node) bool {
	d := s.importedKeys(bound)
	if d == nil {
		return false
	}
	for _, k := range s.vars[simpleTypeName(arg)].keys {
		if s.importedKeys(k) == d {
			return true
		}
	}
	return false
}

// Each constituent of a default union must be covered. Resolve DOM
// references in the declaring modules and inspect the bundled base list.
func (s symbolicScope) importedDefault(bound, def *ast.Node) bool {
	if !s.strictAliases || bound.Parent == s.current.Parent {
		return false
	}
	alias := s.unionBound(def)
	if alias == nil || alias.Parent == s.current.Parent {
		return false
	}
	for _, part := range alternatives(alias.Type()) {
		found := false
		for _, target := range alternatives(bound.Type()) {
			if s.defaultPart(part, target) {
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

func (s symbolicScope) defaultPart(part, target *ast.Node) bool {
	switch part.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindUndefinedKeyword:
		return part.Kind == target.Kind
	}
	x, y := simpleTypeName(part), simpleTypeName(target)
	g := s.names.globals
	if x == "" || y == "" || g == nil || ast.GetSourceFileOfNode(part).Locals[x] != nil || ast.GetSourceFileOfNode(target).Locals[y] != nil || !g.domInterface(x) || !g.domInterface(y) {
		return false
	}
	for _, d := range g.dom[x].Declarations {
		if !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
			continue
		}
		for _, base := range ast.GetExtendsHeritageClauseElements(d) {
			if simpleTypeName(base) == y {
				return true
			}
		}
	}
	return false
}
