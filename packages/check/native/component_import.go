package main

import "github.com/microsoft/typescript-go/internal/ast"

// Follow unambiguous type-only star exports. Explicit exports take precedence.
// Value references go through classLinks, which rejects type-only edges.
func (l classLinks) starType(id *ast.Node) *ast.Node {
	if !ast.IsIdentifier(id) || !publicName(id.Text()) {
		return nil
	}
	sym := l.home.Locals[id.Text()]
	if sym == nil || len(sym.Declarations) != 1 || !ast.IsImportSpecifier(sym.Declarations[0]) {
		return nil
	}
	spec := sym.Declarations[0]
	if spec.Parent.Parent.AsImportClause().PhaseModifier != ast.KindTypeKeyword {
		return nil
	}
	l.used[id.Text()] = true
	file := localTarget(l.program, l.home, spec.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier, l.augmented)
	key := originalName(spec)
	for range 8 {
		if file == nil || file == l.home || file.Symbol == nil || !publicName(key) {
			return nil
		}
		if file.Symbol.Exports[key] != nil {
			d := uniqueExport(file, key)
			if d == nil || ast.IsTypeAliasDeclaration(d) {
				return d
			}
			if !ast.IsExportSpecifier(d) {
				return nil
			}
			exp := d.Parent.Parent.AsExportDeclaration()
			if exp.Attributes != nil || exp.ModuleSpecifier == nil {
				return nil
			}
			file = localTarget(l.program, file, exp.ModuleSpecifier, l.augmented)
			key = originalName(d)
			continue
		}
		var star *ast.Node
		for _, stmt := range file.Statements.Nodes {
			if !ast.IsExportDeclaration(stmt) {
				continue
			}
			exp := stmt.AsExportDeclaration()
			if exp.ExportClause != nil {
				continue
			}
			if star != nil || !exp.IsTypeOnly || exp.Attributes != nil || exp.ModuleSpecifier == nil {
				return nil
			}
			star = exp.ModuleSpecifier
		}
		if star == nil {
			return nil
		}
		file = localTarget(l.program, file, star, l.augmented)
	}
	return nil
}
func (l classLinks) componentFields(n *ast.Node, depth int) bool {
	if depth > 6 || n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindTypeReference:
		decl := l.starType(n.AsTypeReferenceNode().TypeName)
		if decl == nil || !ast.IsTypeAliasDeclaration(decl) || len(decl.TypeParameters()) != len(n.TypeArguments()) || n.TypeArgumentList() != nil && (len(n.TypeArguments()) == 0 || n.TypeArgumentList().HasTrailingComma()) {
			return false
		}
		// An assertion to any still cannot initialize a never target.
		if depth == 0 && !ast.IsFunctionTypeNode(decl.Type()) {
			if decl.Type().Kind != ast.KindTypeLiteral || len(decl.Type().Members()) == 0 || !ast.IsCallSignatureDeclaration(decl.Type().Members()[0]) {
				return false
			}
		}
		for i, p := range decl.TypeParameters() {
			if p.AsTypeParameterDeclaration().Constraint != nil || !l.componentFields(n.TypeArguments()[i], depth+1) {
				return false
			}
		}
		return true
	case ast.KindTypeLiteral:
		seen := map[string]bool{}
		for _, m := range n.Members() {
			if !errorProperty(m, m.Kind == ast.KindPropertySignature && m.QuestionToken() != nil) || seen[m.Name().Text()] || !l.componentFields(m.Type(), depth+1) {
				return false
			}
			seen[m.Name().Text()] = true
		}
		return true
	case ast.KindAnyKeyword:
		return true
	}
	return false
}
func (l classLinks) recordProps(n *ast.Node) bool {
	if simpleTypeName(n) != "" {
		d := l.named(n)
		if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil {
			return false
		}
		n = d.Type()
	}
	t := recordValue(n)
	return t != nil && (t.Kind == ast.KindAnyKeyword || t.Kind == ast.KindUnknownKeyword) && ast.GetSourceFileOfNode(n).Locals["Record"] == nil
}
func (l classLinks) renderer(id *ast.Node, pair bool) bool {
	if !ast.IsIdentifier(id) {
		return false
	}
	d := l.resolve(l.home, id.Text(), true)
	fn := forwardArrow(d)
	if fn == nil || fn.Type().Kind != ast.KindObjectKeyword && !ast.IsTypeReferenceNode(fn.Type()) || len(fn.Parameters()) == 0 {
		return false
	}
	ps := fn.Parameters()
	for _, p := range ps {
		if !chainParam(p) || p.Initializer() != nil {
			return false
		}
	}
	if !pair {
		return len(ps) == 1 && ps[0].QuestionToken() == nil && l.recordProps(ps[0].Type())
	}
	if len(ps) < 2 || len(ps) > 3 || len(ps) == 3 && ps[2].QuestionToken() == nil || !l.recordProps(ps[1].Type()) {
		return false
	}
	for _, t := range alternatives(ps[0].Type()) {
		if simpleTypeName(t) == "Function" && ast.GetSourceFileOfNode(t).Locals["Function"] == nil {
			return true
		}
	}
	return false
}
