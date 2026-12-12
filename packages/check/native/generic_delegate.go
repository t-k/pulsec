package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Each class, interface and result alias introduces a fresh type parameter.
// Compare references in their original scope and rename only that parameter.
type delegateScope struct {
	classLinks
	field, param, inner string
	methods             map[string]*ast.Node
}

func delegateParam(n *ast.Node) string {
	if len(n.TypeParameters()) != 1 {
		return ""
	}
	t := n.TypeParameters()[0].AsTypeParameterDeclaration()
	key := t.Name().Text()
	if t.Constraint != nil || t.DefaultType != nil || n.TypeParameters()[0].Modifiers() != nil || !publicName(key) || ast.GetSourceFileOfNode(n).Locals[key] != nil {
		return ""
	}
	return key
}

func genericDelegate(l classLinks, names standardNames) bool {
	f := l.home
	ns := f.Statements.Nodes
	if len(ns) < 2 || !ast.IsClassDeclaration(ns[len(ns)-1]) || names.globals == nil || !names.globals.emptyErrorBase() || !names.globals.iterable || !names.globals.unmodified("Array") || l.program.Options().Target < core.ScriptTargetES2015 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	d := ns[len(ns)-1]
	impl := ast.GetImplementsHeritageClauseElements(d)
	if len(impl) != 1 || len(d.AsClassDeclaration().HeritageClauses.Nodes) != 1 || d.Name() == nil || !publicName(d.Name().Text()) || !onlyModifier(d, ast.KindExportKeyword) {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(ns[:len(ns)-1]) {
		return false
	}
	if _, collision := l.used[d.Name().Text()]; collision {
		return false
	}
	s := delegateScope{classLinks: l, param: delegateParam(d), methods: map[string]*ast.Node{}}
	target := l.named(impl[0])
	if s.param == "" || target == nil || !ast.IsInterfaceDeclaration(target) || target.AsInterfaceDeclaration().HeritageClauses != nil || delegateParam(target) == "" || !l.applied(impl[0], target, s.param) || len(d.Members()) != len(target.Members())+1 {
		return false
	}
	fields := map[string]*ast.Node{}
	for _, m := range d.Members() {
		if m.Name() == nil || m.Modifiers() != nil {
			return false
		}
		if ast.IsPrivateIdentifier(m.Name()) {
			if s.field != "" || !s.storage(m) {
				return false
			}
		} else {
			if !localIdentifier(m.Name()) || m.Name().Text() == "prototype" || fields[m.Name().Text()] != nil {
				return false
			}
			fields[m.Name().Text()] = m
		}
	}
	if s.field == "" {
		return false
	}
	for _, want := range target.Members() {
		if want.Name() == nil || !ast.IsIdentifier(want.Name()) || want.Type() == nil || want.Modifiers() != nil || want.QuestionToken() != nil {
			return false
		}
		key := want.Name().Text()
		got := fields[key]
		if got == nil || got.PostfixToken() != nil {
			return false
		}
		delete(fields, key)
		if ast.IsPropertySignatureDeclaration(want) {
			if !ast.IsPropertyDeclaration(got) || want.Type().Kind != ast.KindStringKeyword || got.Type() == nil || got.Type().Kind != ast.KindStringKeyword || got.Initializer() == nil || !ast.IsStringLiteral(got.Initializer()) {
				return false
			}
		} else if !ast.IsMethodSignatureDeclaration(want) || !delegateMethod(got) || !l.signature(target, want, got, s.param, 0) || !s.body(got, want.Type().Kind == ast.KindVoidKeyword) {
			return false
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return len(fields) == 0
}

func delegateMethod(n *ast.Node) bool {
	if !ast.IsMethodDeclaration(n) || n.Modifiers() != nil || n.PostfixToken() != nil || n.TypeParameterList() != nil || n.AsMethodDeclaration().AsteriskToken != nil || n.Body() == nil {
		return false
	}
	for _, p := range n.Parameters() {
		if !guardParam(p) {
			return false
		}
	}
	return true
}

func (s *delegateScope) storage(m *ast.Node) bool {
	if !ast.IsPropertyDeclaration(m) || m.PostfixToken() != nil || m.Name().Text() == "#constructor" {
		return false
	}
	v := m.Initializer()
	if v == nil || !ast.IsNewExpression(v) || v.TypeArgumentList() != nil || v.ArgumentList() == nil || len(v.Arguments()) != 0 || !ast.IsIdentifier(v.Expression()) {
		return false
	}
	inner := s.resolve(s.home, v.Expression().Text(), true)
	if inner == nil || !ast.IsClassDeclaration(inner) || inner.AsClassDeclaration().HeritageClauses != nil || !onlyModifier(inner, ast.KindExportKeyword) || !s.applied(m.Type(), inner, s.param) {
		return false
	}
	s.field, s.inner = m.Name().Text(), delegateParam(inner)
	for _, member := range inner.Members() {
		if ast.IsConstructorDeclaration(member) || member.Name() == nil {
			return false
		}
		if ast.IsPrivateIdentifier(member.Name()) {
			continue
		}
		if !ast.IsIdentifier(member.Name()) || !delegateMethod(member) || member.Type() == nil || s.methods[member.Name().Text()] != nil {
			return false
		}
		s.methods[member.Name().Text()] = member
	}
	return s.inner != ""
}

func (s *delegateScope) result(got, want *ast.Node) bool {
	alias := s.named(want)
	if alias == nil || !ast.IsTypeAliasDeclaration(alias) || !s.applied(want, alias, s.param) {
		return false
	}
	param := delegateParam(alias)
	if param == "" {
		return false
	}
	for _, part := range alternatives(alias.Type()) {
		if s.element(got, part, param, 0) {
			return true
		}
	}
	return false
}

func (s *delegateScope) element(a, b *ast.Node, param string, depth int) bool {
	if depth > 24 || a.Kind != b.Kind {
		return false
	}
	switch a.Kind {
	case ast.KindArrayType:
		return s.element(a.AsArrayTypeNode().ElementType, b.AsArrayTypeNode().ElementType, param, depth+1)
	case ast.KindTupleType:
		xs, ys := a.AsTupleTypeNode().Elements.Nodes, b.AsTupleTypeNode().Elements.Nodes
		if len(xs) != len(ys) {
			return false
		}
		for i, x := range xs {
			if !s.element(x, ys[i], param, depth+1) {
				return false
			}
		}
		return true
	case ast.KindTypeReference:
		x, y := simpleTypeName(a), simpleTypeName(b)
		if x == s.inner || y == param {
			return x == s.inner && y == param
		}
		if x == "" || y == "" {
			return false
		}
		decl := s.named(a)
		return defaultedType(decl) && decl == s.named(b)
	default:
		return s.sameType(a, b, s.inner, param)
	}
}
