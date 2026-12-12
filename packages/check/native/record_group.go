package main

import "github.com/microsoft/typescript-go/internal/ast"

// Resolve aliases before checking values, but check initializers in source
// order. Each record retains its own input and output declarations.
func groupedRecords(l classLinks, globals *globalValues, node bool) bool {
	f := l.home
	ns := f.Statements.Nodes
	if !node || !globals.unmodified("Uint8Array") || !globals.unmodified("Promise") || f.Locals["Promise"] != nil || f.Locals["Uint8Array"] != nil {
		return false
	}
	for _, sym := range f.Locals {
		if len(sym.Declarations) != 1 {
			return false
		}
	}
	g := recordGroup{classLinks: l, globals: globals, tags: map[string]recordTags{}, variants: map[string]map[string]bool{}, aliases: map[string]*recordFactory{}, models: map[string]*recordFactory{}, filters: map[string]recordFilter{}, tables: map[string]string{}, refinements: map[*ast.Node]map[string]*ast.Node{}}
	imports := exportScope{program: l.program, file: f, augmented: l.augmented, node: node, locals: map[string]publicBinding{}}
	for len(ns) > 0 && ast.IsImportDeclaration(ns[0]) {
		imp := ns[0].AsImportDeclaration()
		if ns[0].Modifiers() != nil || imp.ImportClause == nil || imp.Attributes != nil {
			return false
		}
		c := imp.ImportClause.AsImportClause()
		if c.NamedBindings != nil && ast.IsNamespaceImport(c.NamedBindings) {
			if g.library != nil || c.Name() != nil || c.PhaseModifier != ast.KindTypeKeyword || !imports.bind(c.NamedBindings.Name(), false) {
				return false
			}
			g.namespace = c.NamedBindings.Name().Text()
			g.library = imports.target(imp.ModuleSpecifier, true)
			if g.library == nil {
				return false
			}
		} else if !imports.addImport(imp) {
			return false
		}
		ns = ns[1:]
	}
	for _, n := range ns {
		switch n.Kind {
		case ast.KindInterfaceDeclaration:
			if !g.model(n, imports.locals) {
				return false
			}
		case ast.KindTypeAliasDeclaration:
			if !g.alias(n) {
				return false
			}
		case ast.KindVariableStatement, ast.KindFunctionDeclaration:
		default:
			return false
		}
	}
	env := recordEnv{&g, globals, map[string]inferredField{}, map[string]bool{}}
	for _, r := range g.aliases {
		model := g.models[r.output]
		if model == nil || model.input != "" {
			return false
		}
		key := model.fields[r.omit]
		if key == nil || key.QuestionToken() != nil || key.Type().Kind != ast.KindStringKeyword {
			return false
		}
		model.input = r.input
		r.fields = model.fields
		delete(r.fields, r.omit)
		r.base = model.base
		r.classLinks = l
		r.recordEnv = env
		r.makers = map[string]*ast.Node{}
		r.called = map[string]bool{}
	}
	queried := map[string]bool{}
	for _, n := range ns {
		switch n.Kind {
		case ast.KindVariableStatement:
			d := dictionaryConst(n.AsVariableStatement().DeclarationList)
			if d == nil || d.Type() == nil || d.Initializer() == nil {
				return false
			}
			if d.Type().Kind == ast.KindTupleType {
				if n.Modifiers() != nil || !ast.IsArrayLiteralExpression(d.Initializer()) || !env.sameRecordTuple(d.Type(), d.Type()) || !env.fits(d.Type(), d.Initializer(), 0) {
					return false
				}
				env.vars[d.Name().Text()] = inferredField{kind: ast.KindTupleType, tuple: d.Type()}
			} else if n.Modifiers() != nil && !onlyModifier(n, ast.KindExportKeyword) || !g.register(d) {
				return false
			}
		case ast.KindFunctionDeclaration:
			if n.Name() == nil || !localIdentifier(n.Name()) || n.Body() == nil || n.Type() == nil || n.AsFunctionDeclaration().AsteriskToken != nil || n.TypeParameterList() != nil {
				return false
			}
			if n.Modifiers() == nil {
				if n.Type().Kind == ast.KindNeverKeyword {
					if g.failure != "" || !g.failureHandler(n) {
						return false
					}
					g.failure = n.Name().Text()
				} else {
					r := g.aliases[simpleTypeName(n.Type())]
					if r == nil || !r.maker(n) {
						return false
					}
					r.makers[n.Name().Text()] = n
				}
			} else if !onlyModifier(n, ast.KindExportKeyword) || !g.query(n, queried) {
				return false
			}
		}
	}
	for k := range env.vars {
		if !env.used[k] {
			return false
		}
	}
	for k := range imports.locals {
		if !g.used[k] {
			return false
		}
	}
	for _, r := range g.aliases {
		if len(r.called) != len(r.makers) || len(r.makers) == 0 {
			return false
		}
	}
	return len(g.tables) > 0 && len(queried) == len(g.tables)
}

func (g *recordGroup) model(n *ast.Node, imports map[string]publicBinding) bool {
	h := n.AsInterfaceDeclaration().HeritageClauses
	if !onlyModifier(n, ast.KindExportKeyword) || !publicName(n.Name().Text()) || n.TypeParameterList() != nil || h == nil || len(h.Nodes) != 1 || h.Nodes[0].AsHeritageClause().Types.HasTrailingComma() {
		return false
	}
	base := g.singleBase(n, false)
	if base == nil || !ast.IsInterfaceDeclaration(base) || base.TypeParameterList() != nil || base.AsInterfaceDeclaration().HeritageClauses != nil || imports[ast.GetHeritageClauseElementName(ast.GetExtendsHeritageClauseElements(n)[0]).Text()].value {
		return false
	}
	fields, own := recordFields(base.Members()), recordFields(n.Members())
	if fields == nil || len(own) == 0 {
		return false
	}
	for k, m := range own {
		if m.QuestionToken() != nil {
			return false
		}
		t := m.Type()
		if prior := fields[k]; prior != nil {
			if !g.refine(base, k, prior, t) {
				return false
			}
		} else if ast.IsFunctionTypeNode(t) {
			if !g.signature(t) {
				return false
			}
		} else if recordScalar(t) == 0 && g.tags[simpleTypeName(t)] == nil {
			return false
		}
		fields[k] = m
	}
	g.models[n.Name().Text()] = &recordFactory{base: base, fields: fields}
	return true
}

func (g *recordGroup) refine(base *ast.Node, key string, prior, t *ast.Node) bool {
	if prior.QuestionToken() != nil || prior.Type().Kind != ast.KindTypeLiteral || t.Kind != ast.KindIntersectionType {
		return false
	}
	parts := t.AsIntersectionTypeNode().Types.Nodes
	if len(parts) != 2 || !g.refines(parts[0], base, key) || parts[1].Kind != ast.KindTypeLiteral {
		return false
	}
	fields, own := recordFields(prior.Type().Members()), recordFields(parts[1].Members())
	if len(own) == 0 {
		return false
	}
	for k, m := range own {
		if m.QuestionToken() != nil || fields[k] == nil || fields[k].Type().Kind != ast.KindStringKeyword || recordScalar(m.Type()) != ast.KindStringKeyword {
			return false
		}
		fields[k] = m
	}
	g.refinements[t] = fields
	return true
}

func (g *recordGroup) register(d *ast.Node) bool {
	v := d.Initializer()
	out := simpleTypeName(recordValue(d.Type()))
	if out == "" || d.Type().TypeArgumentList().HasTrailingComma() || !ast.IsCallExpression(v) || !ast.IsIdentifier(v.Expression()) || v.AsCallExpression().QuestionDotToken != nil || len(v.TypeArguments()) != 1 || v.TypeArgumentList().HasTrailingComma() || len(v.Arguments()) != 1 || !ast.IsObjectLiteralExpression(v.Arguments()[0]) {
		return false
	}
	key := simpleTypeName(v.TypeArguments()[0])
	model := g.models[key]
	if model == nil || out != key && !g.variants[out][key] {
		return false
	}
	r := g.aliases[model.input]
	if r == nil || !r.builder(v.Expression()) || !r.entries(v.Arguments()[0]) {
		return false
	}
	g.tables[d.Name().Text()] = out
	return true
}
