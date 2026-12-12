package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Walk eager alias edges, including renamed imports, before accepting an
// external signature. Interface members and conditional branches are lazy.
// A back edge into this module needs full circularity diagnostics.
func separateAlias(p *compiler.Program, home, file *ast.SourceFile, n *ast.Node, augmented map[*ast.SourceFile]bool, seen map[*ast.Node]bool, depth int) bool {
	if depth > 64 || len(seen) > 128 {
		return false
	}
	follow := func(child *ast.Node) bool { return separateAlias(p, home, file, child, augmented, seen, depth+1) }
	switch n.Kind {
	case ast.KindConditionalType:
		c := n.AsConditionalTypeNode()
		return follow(c.CheckType) && follow(c.ExtendsType)
	case ast.KindMappedType, ast.KindTypeLiteral, ast.KindFunctionType, ast.KindConstructorType:
		return true
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return false
		}
		for _, arg := range n.TypeArguments() {
			if !follow(arg) {
				return false
			}
		}
		sym := file.Locals[id.Text()]
		if sym == nil {
			return true
		}
		if len(sym.Declarations) != 1 {
			return false
		}
		d := sym.Declarations[0]
		if ast.IsImportSpecifier(d) {
			file = localTarget(p, file, d.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier, augmented)
			if file == nil {
				return false
			}
			d = uniqueExport(file, originalName(d))
			if file == home {
				return d != nil && ast.IsInterfaceDeclaration(d)
			}
		}
		if d == nil {
			return false
		}
		if !ast.IsTypeAliasDeclaration(d) {
			return ast.IsInterfaceDeclaration(d) || ast.IsClassDeclaration(d)
		}
		if ok, found := seen[d]; found {
			return ok
		}
		seen[d] = false
		seen[d] = follow(d.Type())
		return seen[d]
	}
	return !n.ForEachChild(func(child *ast.Node) bool { return !follow(child) })
}

func (s symbolicScope) dependent(n *ast.Node) bool {
	if _, ok := s.vars[simpleTypeName(n)]; ok {
		return true
	}
	return n.ForEachChild(s.dependent)
}
