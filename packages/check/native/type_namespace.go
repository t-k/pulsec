package main

import "github.com/microsoft/typescript-go/internal/ast"

type namespaceInstance struct {
	name  string
	width int
}

type namespaceGraph struct {
	classLinks
	names     standardNames
	decls     map[string]*ast.Node
	imports   map[string]*ast.Node
	usedNames map[string]bool
	visiting  map[string]bool
	fields    map[string]*namespaceFields
	widths    map[namespaceInstance]int
	budget    int
}

// Each interface stores only its own keys. A derived interface can check
// inherited keys without cloning the entire hierarchy.
type namespaceFields struct {
	own     map[string]*ast.Node
	parents []*namespaceFields
}

func typeNamespace(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	if len(nodes) < 3 || len(nodes) > 32 || !ast.IsInterfaceDeclaration(nodes[len(nodes)-1]) || !ast.IsModuleDeclaration(nodes[len(nodes)-2]) || names.globals == nil || !names.exclude || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	mod, out := nodes[len(nodes)-2], nodes[len(nodes)-1]
	if !onlyModifier(mod, ast.KindExportKeyword) || mod.AsModuleDeclaration().Keyword != ast.KindNamespaceKeyword || !ast.IsIdentifier(mod.Name()) || !publicName(mod.Name().Text()) || mod.Body() == nil || !ast.IsModuleBlock(mod.Body()) {
		return false
	}
	if !onlyModifier(out, ast.KindExportKeyword) || !publicName(out.Name().Text()) || len(out.Members()) != 0 || out.TypeParameterList() != nil || hasName(out.Name(), mod.Name().Text()) {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(out)
	if len(bases) != 1 || len(out.AsInterfaceDeclaration().HeritageClauses.Nodes) != 1 || !ast.IsTypeReferenceNode(bases[0]) || bases[0].TypeArgumentList() != nil || bases[0].AsTypeReferenceNode().TypeName.Kind != ast.KindQualifiedName {
		return false
	}
	q := bases[0].AsTypeReferenceNode().TypeName.AsQualifiedName()
	if !hasName(q.Left, mod.Name().Text()) || !ast.IsIdentifier(q.Right) {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(nodes[:len(nodes)-2]) {
		return false
	}
	for _, n := range nodes[:len(nodes)-2] {
		if n.AsImportDeclaration().ImportClause.AsImportClause().PhaseModifier != ast.KindTypeKeyword {
			return false
		}
	}
	g := namespaceGraph{classLinks: l, names: names, decls: map[string]*ast.Node{}, imports: map[string]*ast.Node{}, usedNames: map[string]bool{}, visiting: map[string]bool{}, fields: map[string]*namespaceFields{}, widths: map[namespaceInstance]int{}, budget: 16384}
	seen := map[*ast.Node]bool{}
	for k := range l.used {
		d := l.resolve(f, k, false)
		if d == nil || !ast.IsTypeAliasDeclaration(d) || !separateAlias(l.program, f, ast.GetSourceFileOfNode(d), d.Type(), l.augmented, seen, 0) {
			return false
		}
		for _, p := range d.TypeParameters() {
			if p.AsTypeParameterDeclaration().Constraint != nil {
				return false
			}
		}
		g.imports[k] = d
	}
	decls := mod.Body().AsModuleBlock().Statements.Nodes
	if len(decls) > 192 {
		return false
	}
	for _, n := range decls {
		if !ast.IsInterfaceDeclaration(n) && !ast.IsTypeAliasDeclaration(n) || n.Modifiers() != nil && !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		key := n.Name().Text()
		if !publicName(key) || g.decls[key] != nil || g.imports[key] != nil || key == mod.Name().Text() {
			return false
		}
		g.decls[key] = n
	}
	d := g.decls[q.Right.Text()]
	if d == nil || !ast.IsInterfaceDeclaration(d) || d.Modifiers() == nil {
		return false
	}
	for _, n := range decls {
		if n.TypeParameterList() != nil {
			if !ast.IsTypeAliasDeclaration(n) || len(n.TypeParameters()) != 1 || n.Modifiers() != nil {
				return false
			}
			continue
		}
		if g.resolve(n.Name().Text(), 0) < 0 {
			return false
		}
	}
	for k, d := range g.decls {
		if d.Modifiers() == nil && !g.usedNames[k] {
			return false
		}
	}
	for k := range g.imports {
		if !g.usedNames[k] {
			return false
		}
	}
	return true
}

func (g *namespaceGraph) resolve(key string, width int) int {
	instance := namespaceInstance{key, width}
	if w, ok := g.widths[instance]; ok {
		return w
	}
	d := g.decls[key]
	if d == nil || g.visiting[key] || (d.TypeParameterList() != nil) != (width > 0) {
		return -1
	}
	g.visiting[key] = true
	defer delete(g.visiting, key)
	var w int
	if ast.IsInterfaceDeclaration(d) || d.Type().Kind == ast.KindTypeLiteral {
		if width != 0 {
			return -1
		}
		var members []*ast.Node
		var parents []*namespaceFields
		if ast.IsInterfaceDeclaration(d) {
			members = d.Members()
			if h := d.AsInterfaceDeclaration().HeritageClauses; h != nil {
				bases := ast.GetExtendsHeritageClauseElements(d)
				if len(h.Nodes) != 1 || len(bases) == 0 || len(bases) > 8 {
					return -1
				}
				for _, base := range bases {
					name := simpleTypeName(base)
					if name == "" || g.resolve(name, 0) < 0 || g.fields[name] == nil {
						return -1
					}
					g.usedNames[name] = true
					parents = append(parents, g.fields[name])
				}
			}
		} else {
			members = d.Type().Members()
		}
		fields := g.object(members, parents, 0)
		if fields == nil {
			return -1
		}
		g.fields[key] = fields
	} else {
		scope := namespaceTypes{namespaceGraph: g}
		if width > 0 {
			if len(d.TypeParameters()) != 1 {
				return -1
			}
			p := d.TypeParameters()[0]
			t := p.AsTypeParameterDeclaration()
			name := p.Name().Text()
			if p.Modifiers() != nil || !publicName(name) || t.Constraint == nil || t.Constraint.Kind != ast.KindStringKeyword || t.DefaultType != nil || g.decls[name] != nil || g.imports[name] != nil {
				return -1
			}
			scope.param, scope.width = name, width
		}
		w = scope.typ(d.Type(), 0)
		if w < 0 || width > 0 && !scope.used {
			return -1
		}
	}
	g.widths[instance] = w
	return w
}

func (g *namespaceGraph) object(ms []*ast.Node, parents []*namespaceFields, depth int) *namespaceFields {
	out := &namespaceFields{own: map[string]*ast.Node{}, parents: parents}
	s := namespaceTypes{namespaceGraph: g}
	for _, m := range ms {
		if m.Modifiers() != nil || m.Type() == nil {
			return nil
		}
		key := memberKey(m)
		if key == "" || out.own[key] != nil {
			return nil
		}
		switch m.Kind {
		case ast.KindIndexSignature:
			if key != "[string]" || !guardParam(m.Parameters()[0]) || m.Type().Kind != ast.KindUnknownKeyword && m.Type().Kind != ast.KindAnyKeyword {
				return nil
			}
		case ast.KindPropertySignature:
			if !ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name()) || m.Initializer() != nil || s.typ(m.Type(), depth+1) < 0 {
				return nil
			}
		default:
			return nil
		}
		out.own[key] = m
	}
	if len(parents) == 0 {
		return out
	}
	if len(parents) == 1 {
		for k, child := range out.own {
			if !g.acceptsMember(parents[0], k, child) {
				return nil
			}
		}
		return out
	}
	inherited := map[string]bool{}
	var disjoint func(*namespaceFields) bool
	disjoint = func(f *namespaceFields) bool {
		g.budget--
		if g.budget < 0 {
			return false
		}
		for k := range f.own {
			if child := out.own[k]; child != nil && !sameNamespaceProperty(child, f.own[k]) || inherited[k] {
				return false
			}
			inherited[k] = true
		}
		for _, parent := range f.parents {
			if !disjoint(parent) {
				return false
			}
		}
		return true
	}
	for _, p := range parents {
		if !disjoint(p) {
			return nil
		}
	}
	return out
}

// Only non-generic interfaces share this lexical scope, so the same
// annotation has identical bindings on either side of an override.
func sameNamespaceProperty(child, parent *ast.Node) bool {
	return ast.IsPropertySignatureDeclaration(child) && ast.IsPropertySignatureDeclaration(parent) && compatibleMember(nil, nil, child, parent, true)
}
func (g *namespaceGraph) acceptsMember(f *namespaceFields, key string, child *ast.Node) bool {
	g.budget--
	if g.budget < 0 {
		return false
	}
	if base := f.own[key]; base != nil {
		return sameNamespaceProperty(child, base)
	}
	for _, p := range f.parents {
		if !g.acceptsMember(p, key, child) {
			return false
		}
	}
	return true
}
