package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Type-only imports can participate in cycles through interface members. The
// signature is sufficient for checking a reference to an interface
// without expanding any members or following their references back to us.
func interfaceAlias(program *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool) (ok bool) {
	stmts := f.Statements.Nodes
	if len(stmts) < 2 || len(stmts) > 32 || len(f.Imports()) != 1 || !ast.IsImportDeclaration(stmts[0]) || !ast.IsTypeAliasDeclaration(stmts[1]) || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 {
		return false
	}
	imp := stmts[0].AsImportDeclaration()
	if stmts[0].Modifiers() != nil || imp.Attributes != nil || imp.ImportClause == nil {
		return false
	}
	clause := imp.ImportClause.AsImportClause()
	if clause.PhaseModifier != ast.KindTypeKeyword || clause.Name() != nil || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
		return false
	}
	items := clause.NamedBindings.AsNamedImports().Elements.Nodes
	if len(items) != 1 || items[0].AsImportSpecifier().IsTypeOnly {
		return false
	}
	local := items[0].Name().Text()
	target := localTarget(program, f, imp.ModuleSpecifier, augmented)
	decl := uniqueExport(target, originalName(items[0]))
	if !validBinding(local) || decl == nil || !ast.IsInterfaceDeclaration(decl) || len(decl.TypeParameters()) == 0 {
		return false
	}
	defer func() {
		if r := recover(); r != nil {
			if _, bad := r.(shapeUnsupported); !bad {
				panic(r)
			}
			ok = false
		}
	}()
	p := shapeParser{rest: f.Text()[stmts[0].End():], comments: true}
	p.next()
	aliases := map[string]bool{}
	imported := false
	visited := make(map[*ast.Node]bool)
	for p.take("export") {
		p.need("type")
		if p.newline {
			return false
		}
		name := p.ident()
		if name == local || aliases[name] || !validBinding(name) {
			return false
		}
		p.need("<")
		param := p.ident()
		if param == local || aliases[param] || param == name || !validBinding(param) {
			return false
		}
		p.need(">")
		p.need("=")
		used := false
		for {
			key := p.ident()
			switch {
			case key == param:
				used = true
			case key == local:
				imported = true
				if p.newline {
					return false
				}
				p.need("<")
				params := decl.TypeParameters()
				i := 0
				for {
					if i >= len(params) {
						return false
					}
					arg := p.tok
					if arg != param && arg != "unknown" && arg != "any" {
						return false
					}
					used = used || arg == param
					t := params[i].AsTypeParameterDeclaration()
					if t.Modifiers() != nil {
						return false
					}
					if t.Constraint != nil && (arg != "any" || !nonBottomConstraint(program, target, t.Constraint, augmented, visited)) {
						return false
					}
					p.next()
					i++
					if !p.take(",") {
						break
					}
				}
				p.need(">")
				for _, rest := range params[i:] {
					t := rest.AsTypeParameterDeclaration()
					if t.DefaultType == nil || t.Constraint != nil {
						return false
					}
				}
			case aliases[key]:
				if p.newline {
					return false
				}
				p.need("<")
				p.need(param)
				p.need(">")
				used = true
			default:
				return false
			}
			if !p.take("|") {
				break
			}
		}
		if !used || !p.take(";") && !p.newline && p.tok != "" {
			return false
		}
		aliases[name] = true
	}
	return len(aliases) > 0 && p.tok == "" && imported
}

// 'any' cannot be passed to a parameter constrained to 'never'. Establish a
// non-bottom constituent before admitting a constrained argument.
func nonBottomConstraint(program *compiler.Program, file *ast.SourceFile, n *ast.Node, augmented map[*ast.SourceFile]bool, visited map[*ast.Node]bool) bool {
	if result, ok := visited[n]; ok {
		return result
	}
	if len(visited) >= 64 {
		return false
	}
	visited[n] = false
	result := resolveConstraint(program, file, n, augmented, visited)
	visited[n] = result
	return result
}

func resolveConstraint(program *compiler.Program, file *ast.SourceFile, n *ast.Node, augmented map[*ast.SourceFile]bool, visited map[*ast.Node]bool) bool {
	if n == nil {
		return false
	}
	switch n.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindObjectKeyword, ast.KindTypeLiteral, ast.KindLiteralType:
		return true
	case ast.KindUnionType:
		return n.ForEachChild(func(item *ast.Node) bool { return nonBottomConstraint(program, file, item, augmented, visited) })
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) || n.TypeArgumentList() != nil {
			return false
		}
		key := id.Text()
		for parent := n.Parent; parent != nil && !ast.IsSourceFile(parent); parent = parent.Parent {
			if ast.IsInterfaceDeclaration(parent) {
				for _, param := range parent.TypeParameters() {
					if param.Name().Text() == key {
						return false
					}
				}
			}
		}
		sym := file.Locals[key]
		if sym == nil || len(sym.Declarations) != 1 {
			return false
		}
		d := sym.Declarations[0]
		if ast.IsImportSpecifier(d) {
			file = localTarget(program, file, d.Parent.Parent.Parent.AsImportDeclaration().ModuleSpecifier, augmented)
			d = uniqueExport(file, originalName(d))
		}
		if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != 0 {
			return false
		}
		return nonBottomConstraint(program, file, d.Type(), augmented, visited)
	}
	return false
}
