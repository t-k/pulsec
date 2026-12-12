package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Every overload accepts the same argument as its implementation. An
// intersection containing the inferred result is assignable to that result
// even when a conditional constituent depends on the caller's type arguments.
type parseGroup struct {
	parseFlow
	output *ast.Node
}

func parseOverloads(l classLinks, names standardNames, node bool) bool {
	f := l.home
	nodes := f.Statements.Nodes
	i := len(nodes)
	for i > 0 && ast.IsFunctionDeclaration(nodes[i-1]) {
		i--
	}
	g := names.globals
	if i == 0 || len(nodes)-i < 2 || len(nodes) > 64 || g == nil || !names.exclude || !g.errorOptions || !g.constructible("TextDecoder") || !g.emptyErrorBase() || l.program.Options().NoUncheckedIndexedAccess.IsTrue() || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || node && l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, k := range []string{"String", "Array", "JSON", "Uint8Array", "ArrayBuffer", "ArrayBufferLike", "AllowSharedBufferSource", "ArrayBufferView", "ErrorOptions"} {
		if f.Locals[k] != nil || !g.unmodified(k) {
			return false
		}
	}
	scope := exportScope{program: l.program, file: f, node: node, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(nodes[:i]) {
		return false
	}
	l.used = map[string]bool{}
	schema := &asyncSchema{classModel: classModel{links: l, node: node}, globals: g}
	b := parseGroup{parseFlow: parseFlow{schema: schema, vars: map[string]parseSlot{}, reads: map[string]bool{}}}
	impl := nodes[len(nodes)-1]
	if impl.Name() == nil {
		return false
	}
	for _, fn := range nodes[i:] {
		if !onlyModifier(fn, ast.KindExportKeyword) || fn.Name() == nil || !localIdentifier(fn.Name()) || !hasName(impl.Name(), fn.Name().Text()) || fn.AsFunctionDeclaration().AsteriskToken != nil || len(fn.Parameters()) != 1 {
			return false
		}
		p := fn.Parameters()[0]
		if !plainParameter(p) || !localIdentifier(p.Name()) || p.Initializer() != nil || p.Type().Kind != ast.KindStringKeyword {
			return false
		}
		if fn == impl {
			if fn.Body() == nil || fn.Type() != nil || fn.TypeParameterList() != nil || !b.bind(p.Name(), localString, false) || !b.check(fn.Body().Statements()) {
				return false
			}
		} else if !b.signature(fn) {
			return false
		}
	}
	if b.vars["JSON"].kind != 0 {
		return false
	}
	for key := range scope.locals {
		if !l.used[key] {
			return false
		}
	}
	for _, read := range b.reads {
		if !read {
			return false
		}
	}
	return true
}
func (b *parseGroup) external(t *ast.Node) *ast.Node {
	if t == nil || !ast.IsTypeReferenceNode(t) || t.TypeArgumentList() != nil {
		return nil
	}
	d := b.schema.namedType(t)
	if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
		return nil
	}
	return d
}

func (b *parseGroup) signature(fn *ast.Node) bool {
	if fn.Body() != nil || fn.Type() == nil || fn.Type().Kind != ast.KindIntersectionType || len(fn.TypeParameters()) == 0 {
		return false
	}
	vars := map[string]bool{}
	optional := false
	for _, param := range fn.TypeParameters() {
		k := param.Name().Text()
		t := param.AsTypeParameterDeclaration()
		if _, exists := vars[k]; exists || !validBinding(k) || param.Modifiers() != nil || t.Constraint != nil || b.schema.links.home.Locals[k] != nil {
			return false
		}
		if t.DefaultType != nil {
			if b.external(t.DefaultType) == nil {
				return false
			}
			optional = true
		} else if optional {
			return false
		}
		vars[k] = false
	}
	matched := false
	for _, part := range fn.Type().AsIntersectionTypeNode().Types.Nodes {
		if d := b.external(part); d != nil {
			if b.output == nil {
				b.output = d
			}
			matched = matched || b.output == d
		} else if !parseTypeTerm(part, vars, 0) {
			return false
		}
	}
	for _, seen := range vars {
		if !seen {
			return false
		}
	}
	return matched
}

// This subset has no type applications or infer binders. Every reference
// must be bound by this signature, including in unevaluated branches.
func parseTypeTerm(n *ast.Node, vars map[string]bool, depth int) bool {
	if depth > 32 {
		return false
	}
	sub := func(t *ast.Node) bool { return parseTypeTerm(t, vars, depth+1) }
	switch n.Kind {
	case ast.KindTypeReference:
		k := simpleTypeName(n)
		if _, ok := vars[k]; !ok {
			return false
		}
		vars[k] = true
		return true
	case ast.KindParenthesizedType:
		return sub(n.Type())
	case ast.KindConditionalType:
		c := n.AsConditionalTypeNode()
		return sub(c.CheckType) && sub(c.ExtendsType) && sub(c.TrueType) && sub(c.FalseType)
	case ast.KindTupleType:
		for _, e := range n.AsTupleTypeNode().Elements.Nodes {
			if !sub(e) {
				return false
			}
		}
		return true
	case ast.KindUnknownKeyword, ast.KindNeverKeyword, ast.KindObjectKeyword, ast.KindStringKeyword, ast.KindNumberKeyword:
		return true
	}
	return false
}
