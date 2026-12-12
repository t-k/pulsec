package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

// Model a direct argument, a generic callback, and the signature accepting
// their union. The callback's result is also reflected in the return type.
type asyncSchema struct {
	classModel
	resolved                            map[*ast.Node]classType
	globals                             *globalValues
	factory, domain, header, doc, value *ast.Node
	input, options, result, detail      *ast.Node
}

func asyncOverloads(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames, node bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 6 || len(nodes) > 64 || !ast.IsFunctionDeclaration(nodes[len(nodes)-1]) || !ast.IsInterfaceDeclaration(nodes[len(nodes)-5]) || !names.exclude || names.globals == nil || !names.globals.iterable || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || node && p.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, k := range []string{"Promise", "PromiseLike", "Uint8Array", "Partial", "Array"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	scope := exportScope{program: p, file: f, augmented: augmented, node: node, locals: map[string]publicBinding{}}
	if !scope.importGroup(nodes[:len(nodes)-5]) {
		return false
	}
	s := asyncSchema{resolved: map[*ast.Node]classType{}, classModel: classModel{links: classLinks{p, f, augmented, map[string]bool{}}, node: node}, globals: names.globals, factory: nodes[len(nodes)-5]}
	group := nodes[len(nodes)-4:]
	if !s.callbackInterface() || !s.signatures(group) || !s.checkBody(group[3]) {
		return false
	}
	for key := range scope.locals {
		if !s.links.used[key] {
			return false
		}
	}
	return true
}

// Only closed annotations are memoized. Type parameters are checked in
// their own scope before the built-in type constructors are interpreted.
func (s *asyncSchema) annotation(n *ast.Node) classType {
	if t, ok := s.resolved[n]; ok {
		return t
	}
	t := s.classModel.annotation(n)
	s.resolved[n] = t
	return t
}

func alternatives(n *ast.Node) []*ast.Node {
	if n == nil {
		return nil
	}
	if n.Kind == ast.KindUnionType {
		return n.AsUnionTypeNode().Types.Nodes
	}
	return []*ast.Node{n}
}

// A closed union is compared by declaration identity, not by spelling
// or source order. Unresolved and generic references remain unsupported.
func (s *asyncSchema) membersOf(nodes []*ast.Node) map[classType]bool {
	if len(nodes) == 0 {
		return nil
	}
	set := map[classType]bool{}
	for _, n := range nodes {
		if n.Kind == ast.KindUndefinedKeyword {
			set[classType{optional: true}] = true
			continue
		}
		t := s.annotation(n)
		if t.promise || t.optional || t.kind != classString && t.kind != classBytes && t.kind != classNamed {
			return nil
		}
		set[t] = true
	}
	return set
}

func (s *asyncSchema) same(a, b *ast.Node) bool {
	if a != nil && b != nil && a.Kind != ast.KindUnionType && b.Kind != ast.KindUnionType {
		t := s.annotation(a)
		return (t.kind == classNamed || t.kind == classBytes || t.kind == classString) && !t.promise && !t.optional && t == s.annotation(b)
	}
	left, right := s.membersOf(alternatives(a)), s.membersOf(alternatives(b))
	if left == nil || len(left) != len(right) {
		return false
	}
	for t := range left {
		if !right[t] {
			return false
		}
	}
	return true
}

func appliedTo(n *ast.Node, name string) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, name) || len(n.TypeArguments()) != 1 || ast.GetSourceFileOfNode(n).Locals[name] != nil {
		return nil
	}
	return n.TypeArguments()[0]
}

func (s *asyncSchema) generic(n *ast.Node) string {
	if len(n.TypeParameters()) != 1 {
		return ""
	}
	p := n.TypeParameters()[0]
	switch p.Name().Text() {
	case "Promise", "Partial", "Uint8Array", "Array", "PromiseLike":
		return ""
	}
	t := p.AsTypeParameterDeclaration()
	if p.Modifiers() != nil || !validBinding(p.Name().Text()) || ast.GetSourceFileOfNode(n).Locals[p.Name().Text()] != nil || !s.same(t.Constraint, t.DefaultType) || s.domain != nil && !s.same(t.Constraint, s.domain) {
		return ""
	}
	s.domain = t.Constraint
	return p.Name().Text()
}

func (s *asyncSchema) callbackInterface() bool {
	d := s.factory
	if !onlyModifier(d, ast.KindExportKeyword) || !localIdentifier(d.Name()) || len(d.Members()) != 0 {
		return false
	}
	key := s.generic(d)
	bases := ast.GetExtendsHeritageClauseElements(d)
	if key == "" || len(bases) != 1 || !ast.IsTypeReferenceNode(bases[0]) || len(bases[0].TypeArguments()) != 3 {
		return false
	}
	parent := s.namedType(bases[0])
	if parent == nil || !ast.IsInterfaceDeclaration(parent) || parent.AsInterfaceDeclaration().HeritageClauses != nil || len(parent.TypeParameters()) != 3 || len(parent.Members()) != 1 {
		return false
	}
	args := bases[0].TypeArguments()
	s.header, s.doc = args[0], args[1]
	if s.membersOf(alternatives(s.header)) == nil || s.annotation(s.doc).kind != classNamed {
		return false
	}
	tp := parent.TypeParameters()
	for _, p := range tp[:2] {
		if p.AsTypeParameterDeclaration().Constraint != nil {
			return false
		}
	}
	t := tp[2].AsTypeParameterDeclaration()
	s.value = t.Constraint
	direct := s.annotation(s.value).decl
	if direct == nil || !ast.IsTypeAliasDeclaration(direct) {
		return false
	}
	// Substitute the whole bound for the type parameter before comparing
	// the callback's range with its constraint.
	var actual []*ast.Node
	used := false
	for _, v := range alternatives(args[2]) {
		if simpleTypeName(v) == key {
			actual = append(actual, alternatives(s.domain)...)
			used = true
		} else {
			actual = append(actual, v)
		}
	}
	have, want := s.membersOf(actual), s.membersOf(alternatives(direct.Type()))
	if !used || have == nil || len(have) != len(want) {
		return false
	}
	for v := range have {
		if !want[v] {
			return false
		}
	}
	sig := parent.Members()[0]
	if !ast.IsCallSignatureDeclaration(sig) || sig.TypeParameterList() != nil || len(sig.Parameters()) != 2 {
		return false
	}
	for i, p := range sig.Parameters() {
		if !plainParameter(p) || simpleTypeName(p.Type()) != tp[i].Name().Text() {
			return false
		}
	}
	results := alternatives(sig.Type())
	return len(results) == 2 && simpleTypeName(appliedTo(results[0], "Promise")) == tp[2].Name().Text() && simpleTypeName(results[1]) == tp[2].Name().Text()
}

func (s *asyncSchema) combined(n *ast.Node) bool {
	parts := alternatives(n)
	return len(parts) == 2 && s.same(parts[0], s.value) && simpleTypeName(parts[1]) == s.factory.Name().Text()
}

func (s *asyncSchema) signatures(group []*ast.Node) bool {
	for i, fn := range group {
		if !ast.IsFunctionDeclaration(fn) || fn.Name() == nil || !localIdentifier(fn.Name()) || fn.Name().Text() != group[0].Name().Text() || fn.AsFunctionDeclaration().AsteriskToken != nil || len(fn.Parameters()) != 3 {
			return false
		}
		mods := fn.ModifierNodes()
		if i == 3 {
			if len(mods) != 2 || mods[0].Kind != ast.KindExportKeyword || mods[1].Kind != ast.KindAsyncKeyword || fn.Body() == nil || fn.Type() != nil {
				return false
			}
		} else if !onlyModifier(fn, ast.KindExportKeyword) || fn.Body() != nil {
			return false
		}
		if i != 1 && fn.TypeParameterList() != nil {
			return false
		}
		params := fn.Parameters()
		seen := map[string]bool{}
		for j, p := range params {
			if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Type() == nil || (p.QuestionToken() != nil) != (j == 2) || seen[p.Name().Text()] || s.links.home.Locals[p.Name().Text()] != nil {
				return false
			}
			seen[p.Name().Text()] = true
		}
		second := params[1].Type()
		ret := appliedTo(fn.Type(), "Promise")
		if i == 0 {
			s.input, s.options, s.result = params[0].Type(), params[2].Type(), ret
			if s.membersOf(alternatives(s.input)) == nil || s.annotation(s.options).kind != classNamed || !s.same(second, s.value) || s.annotation(ret).kind != classNamed {
				return false
			}
			continue
		}
		if !s.same(s.input, params[0].Type()) || !s.same(s.options, params[2].Type()) {
			return false
		}
		if i == 1 {
			key := s.generic(fn)
			if key == "" || !ast.IsTypeReferenceNode(second) || !hasName(second.AsTypeReferenceNode().TypeName, s.factory.Name().Text()) || len(second.TypeArguments()) != 1 || simpleTypeName(second.TypeArguments()[0]) != key || ret == nil || ret.Kind != ast.KindIntersectionType {
				return false
			}
			parts := ret.AsIntersectionTypeNode().Types.Nodes
			if len(parts) != 2 || !s.same(parts[0], s.result) || !ast.IsTypeReferenceNode(parts[1]) || len(parts[1].TypeArguments()) != 1 || simpleTypeName(parts[1].TypeArguments()[0]) != key {
				return false
			}
			s.detail = s.namedType(parts[1])
			if s.detail == nil || !ast.IsInterfaceDeclaration(s.detail) || s.detail.AsInterfaceDeclaration().HeritageClauses != nil || len(s.detail.Members()) != 1 {
				return false
			}
			name := s.generic(s.detail)
			m := s.detail.Members()[0]
			if name == "" || !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || simpleTypeName(m.Type()) != name {
				return false
			}
		} else if !s.combined(second) || i == 2 && !s.partialResult(ret, false) {
			return false
		}
	}
	return true
}

func (s *asyncSchema) partialResult(n *ast.Node, asserted bool) bool {
	if n == nil || n.Kind != ast.KindIntersectionType {
		return false
	}
	parts := n.AsIntersectionTypeNode().Types.Nodes
	if len(parts) != 2 {
		return false
	}
	detail := appliedTo(parts[1], "Partial")
	if detail == nil || !ast.IsTypeReferenceNode(detail) || detail.TypeArgumentList() != nil || s.namedType(detail) != s.detail {
		return false
	}
	return s.same(parts[0], s.result) || asserted && s.resultOverlap(parts[0])
}
