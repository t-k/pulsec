package main

import "github.com/microsoft/typescript-go/internal/ast"

type qualifiedScope struct {
	exportScope
	names      standardNames
	imports    map[string]*ast.Node
	eagerAlias bool
}

func qualifiedTypes(l classLinks, names standardNames) bool {
	f := l.home
	ns := f.Statements.Nodes
	if len(ns) < 2 || len(ns) > 128 || !ast.IsImportDeclaration(ns[0]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-1]) || names.globals == nil || f.Locals["globalThis"] != nil || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	q := qualifiedScope{exportScope: exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}, exports: map[string]bool{}}, names: names, imports: map[string]*ast.Node{}}
	g := publicGraph{external: &q, declarations: map[string]*ast.Node{}, pending: map[string]bool{}, resolved: map[string]publicFields{}, budget: 8192}
	for _, n := range ns {
		switch n.Kind {
		case ast.KindImportDeclaration:
			d := n.AsImportDeclaration()
			if n.Modifiers() != nil || !q.addImport(d) {
				return false
			}
			c := d.ImportClause.AsImportClause()
			if c.PhaseModifier != ast.KindTypeKeyword || !ast.IsNamedImports(c.NamedBindings) {
				return false
			}
			target := q.target(d.ModuleSpecifier, true)
			for _, spec := range c.NamedBindings.AsNamedImports().Elements.Nodes {
				decl := uniqueExport(target, originalName(spec))
				if decl == nil {
					return false
				}
				q.imports[spec.Name().Text()] = decl
			}
		case ast.KindExportDeclaration:
			d := n.AsExportDeclaration()
			if n.Modifiers() != nil || !d.IsTypeOnly || d.ExportClause == nil || !q.addExport(d) {
				return false
			}
		case ast.KindTypeAliasDeclaration:
			key := n.Name().Text()
			if !q.bind(n.Name(), false) {
				return false
			}
			if n.Modifiers() != nil && (!onlyModifier(n, ast.KindExportKeyword) || !q.publish(key)) {
				return false
			}
			g.declarations[key] = n
		default:
			return false
		}
	}
	// Only a local export specifier uses the local declaration. An
	// unrelated re-export can publish the same name without using it.
	for key, decl := range g.declarations {
		if decl.Modifiers() == nil && !q.locals[key].used || !g.resolve(key) {
			return false
		}
	}
	for key := range q.imports {
		if !q.locals[key].used {
			return false
		}
	}
	return !q.eagerAlias || aliasDependenciesSeparate(l.program, f)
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
		if !g.domInterface(member) {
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
