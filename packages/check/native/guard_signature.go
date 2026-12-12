package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
)

// Signatures are checked in their own lexical scopes. The namespace and
// type parameter spaces are separate (P.Name may coexist with a type P).
type guardScope struct {
	links      classLinks
	namespaces map[string]*ast.SourceFile
	aliases    map[string]*ast.Node
	vars       map[string]bool
}

func (g guardScope) imports(nodes []*ast.Node) bool {
	for _, n := range nodes {
		if !ast.IsImportDeclaration(n) || n.Modifiers() != nil {
			return false
		}
		d := n.AsImportDeclaration()
		if d.Attributes != nil || d.ImportClause == nil || d.ImportClause.Name() != nil {
			return false
		}
		clause := d.ImportClause.AsImportClause()
		if clause.NamedBindings == nil {
			return false
		}
		if ast.IsNamespaceImport(clause.NamedBindings) {
			if clause.PhaseModifier != ast.KindUnknown {
				return false
			}
			name := clause.NamedBindings.Name().Text()
			target := localTarget(g.links.program, g.links.home, d.ModuleSpecifier, g.links.augmented)
			if target == nil || !validBinding(name) || g.namespaces[name] != nil || g.links.used[name] {
				return false
			}
			g.namespaces[name] = target
			continue
		}
		if !g.links.imports([]*ast.Node{n}) {
			return false
		}
		for _, item := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
			name := item.Name().Text()
			if g.namespaces[name] != nil || g.links.resolve(g.links.home, name, false) == nil {
				return false
			}
		}
	}
	return true
}

func (g guardScope) resolve(id *ast.Node) *ast.Node {
	if ast.IsIdentifier(id) {
		if d := g.aliases[id.Text()]; d != nil {
			return d
		}
		return g.links.resolve(g.links.home, id.Text(), false)
	}
	if id.Kind != ast.KindQualifiedName {
		return nil
	}
	q := id.AsQualifiedName()
	if !ast.IsIdentifier(q.Left) || !ast.IsIdentifier(q.Right) {
		return nil
	}
	file := g.namespaces[q.Left.Text()]
	d := uniqueExport(file, q.Right.Text())
	if d != nil && ast.IsExportSpecifier(d) && d.Parent.Parent.AsExportDeclaration().ModuleSpecifier == nil {
		return g.links.resolve(file, originalName(d), false)
	}
	return d
}

// Only transparent applications of unconstrained types are admitted.
// Constraints of local aliases are checked before they enter the scope.
func (g guardScope) valid(n *ast.Node, depth int) bool {
	if n == nil || depth > 32 {
		return false
	}
	sub := func(x *ast.Node) bool { return g.valid(x, depth+1) }
	switch n.Kind {
	case ast.KindAnyKeyword, ast.KindUnknownKeyword, ast.KindObjectKeyword, ast.KindNeverKeyword, ast.KindBooleanKeyword, ast.KindStringKeyword, ast.KindNumberKeyword:
		return true
	case ast.KindUnionType, ast.KindIntersectionType:
		return !n.ForEachChild(func(x *ast.Node) bool { return !sub(x) })
	case ast.KindConditionalType:
		c := n.AsConditionalTypeNode()
		return sub(c.CheckType) && sub(c.ExtendsType) && sub(c.TrueType) && sub(c.FalseType)
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		return op.Operator == ast.KindReadonlyKeyword && op.Type.Kind == ast.KindArrayType && sub(op.Type)
	case ast.KindArrayType:
		return sub(n.AsArrayTypeNode().ElementType)
	case ast.KindTypeReference:
		if g.vars[simpleTypeName(n)] {
			return true
		}
		d := g.resolve(n.AsTypeReferenceNode().TypeName)
		if d == nil || !ast.IsTypeAliasDeclaration(d) && !ast.IsInterfaceDeclaration(d) || len(n.TypeArguments()) != len(d.TypeParameters()) || len(n.TypeArguments()) == 0 && n.TypeArgumentList() != nil {
			return false
		}
		for i, p := range d.TypeParameters() {
			if p.AsTypeParameterDeclaration().Constraint != nil || !sub(n.TypeArguments()[i]) {
				return false
			}
		}
		return true
	}
	return false
}

func (g guardScope) bind(n *ast.Node, alias bool) bool {
	if n.TypeParameterList() != nil && len(n.TypeParameters()) == 0 {
		return false
	}
	for _, p := range n.TypeParameters() {
		name := p.Name().Text()
		t := p.AsTypeParameterDeclaration()
		if !validBinding(name) || g.vars[name] || g.aliases[name] != nil || g.links.used[name] || p.Modifiers() != nil && (alias || !onlyModifier(p, ast.KindConstKeyword)) || t.DefaultType != nil || t.Constraint != nil && (alias || !g.valid(t.Constraint, 0)) {
			return false
		}
		g.vars[name] = true
	}
	return true
}

func (g guardScope) predicate(n, param *ast.Node) bool {
	if n == nil || n.Kind != ast.KindTypePredicate || !guardParam(param) {
		return false
	}
	pred := n.AsTypePredicateNode()
	if pred.AssertsModifier != nil || !hasName(pred.ParameterName, param.Name().Text()) || !g.valid(pred.Type, 0) {
		return false
	}
	if param.Type().Kind == ast.KindAnyKeyword || param.Type().Kind == ast.KindUnknownKeyword {
		return true
	}
	// Every constituent of an intersection is an upper bound on its result.
	key := simpleTypeName(param.Type())
	return g.vars[key] && (simpleTypeName(pred.Type) == key || pred.Type.Kind == ast.KindIntersectionType && pred.Type.ForEachChild(func(x *ast.Node) bool { return simpleTypeName(x) == key }))
}

func guardParam(p *ast.Node) bool {
	return plainParameter(p) && p.Initializer() == nil && validBinding(p.Name().Text())
}

func (g guardScope) overload(n *ast.Node) bool {
	g.vars = map[string]bool{}
	if n.Body() != nil || !g.bind(n, false) || n.Type() == nil {
		return false
	}
	args := n.Parameters()
	if len(args) < 1 || len(args) > 2 {
		return false
	}
	for _, p := range args {
		if !guardParam(p) || !g.vars[simpleTypeName(p.Type())] {
			return false
		}
	}
	if len(args) == 2 {
		return args[0].Name().Text() != args[1].Name().Text() && (g.predicate(n.Type(), args[0]) || g.predicate(n.Type(), args[1]))
	}
	t := n.Type()
	return ast.IsFunctionTypeNode(t) && t.TypeParameterList() == nil && len(t.Parameters()) == 1 && g.predicate(t.Type(), t.Parameters()[0]) && t.Parameters()[0].Type().Kind == ast.KindUnknownKeyword
}

func guardModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 4 || len(nodes) > 64 || !ast.IsFunctionDeclaration(nodes[len(nodes)-1]) || !ast.IsFunctionDeclaration(nodes[len(nodes)-2]) || p.Options().NoUnusedLocals.IsTrue() || p.Options().NoUnusedParameters.IsTrue() || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || names.globals == nil || !names.exclude || !names.globals.emptyErrorBase() || f.Locals["Error"] != nil {
		return false
	}
	g := guardScope{links: classLinks{p, f, augmented, map[string]bool{}}, namespaces: map[string]*ast.SourceFile{}, aliases: map[string]*ast.Node{}}
	i := 0
	for i < len(nodes) && ast.IsImportDeclaration(nodes[i]) {
		i++
	}
	if !g.imports(nodes[:i]) {
		return false
	}
	for i < len(nodes) && ast.IsTypeAliasDeclaration(nodes[i]) {
		d := nodes[i]
		key := d.Name().Text()
		g.vars = map[string]bool{}
		if !validBinding(key) || d.Modifiers() != nil || g.aliases[key] != nil || g.namespaces[key] != nil || g.links.used[key] || !g.bind(d, true) || !g.valid(d.Type(), 0) {
			return false
		}
		g.aliases[key] = d
		i++
	}
	funcs := nodes[i:]
	if len(funcs) < 2 || !ast.IsFunctionDeclaration(funcs[0]) || funcs[0].Name() == nil {
		return false
	}
	name := funcs[0].Name().Text()
	if !validBinding(name) || g.links.used[name] || g.namespaces[name] != nil || g.aliases[name] != nil {
		return false
	}
	for i, n := range funcs {
		if !ast.IsFunctionDeclaration(n) || n.Name() == nil || !hasName(n.Name(), name) || !onlyModifier(n, ast.KindExportKeyword) || n.ForEachChild(func(x *ast.Node) bool { return x.Kind == ast.KindAsteriskToken }) {
			return false
		}
		if i < len(funcs)-1 && !g.overload(n) {
			return false
		}
	}
	return g.implementation(funcs[len(funcs)-1])
}
