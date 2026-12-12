package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// The two class parameters are rigid and distinct. The inactive state
// carries no result, so State<never> can initialize every instantiation.
type variantClass struct {
	guardScope
	alias, inactive, class, fallback       string
	input, output, item, state, tag, value string
	methods                                map[string]*ast.Node
}

func variantModule(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	opts := l.program.Options()
	if len(nodes) < 6 || len(nodes) > 64 || !ast.IsClassDeclaration(nodes[len(nodes)-2]) || !ast.IsTypeAliasDeclaration(nodes[len(nodes)-5]) || !names.exclude || names.globals == nil || opts.GetEmitScriptTarget() < core.ScriptTargetES2020 || opts.NoUnusedLocals.IsTrue() || opts.NoUnusedParameters.IsTrue() || len(f.Diagnostics()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	for _, k := range []string{"Boolean", "BooleanConstructor", "Record", "Array", "undefined"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	l.used = map[string]bool{}
	s := variantClass{guardScope: guardScope{links: l, namespaces: map[string]*ast.SourceFile{}}, methods: map[string]*ast.Node{}}
	group := nodes[len(nodes)-5:]
	if !s.imports(nodes[:len(nodes)-5]) || !s.union(group[0]) || !s.empty(group[1]) || !s.constructor(group[3]) || !s.factory(group[2], names) || !s.failure(group[4]) {
		return false
	}
	for _, m := range s.methods {
		if !s.method(m) {
			return false
		}
	}
	return true
}

func (s *variantClass) parameter(p *ast.Node) bool {
	t := p.AsTypeParameterDeclaration()
	return !hasName(p.Name(), "Record") && p.Modifiers() == nil && t.Constraint == nil && t.DefaultType == nil && validBinding(p.Name().Text()) && s.links.home.Locals[p.Name().Text()] == nil
}

func (s *variantClass) union(n *ast.Node) bool {
	if n.Modifiers() != nil || !validBinding(n.Name().Text()) || len(n.TypeParameters()) != 1 || !s.parameter(n.TypeParameters()[0]) {
		return false
	}
	s.alias = n.Name().Text()
	parts := alternatives(n.Type())
	if len(parts) != 2 {
		return false
	}
	for i, t := range parts {
		if t.Kind != ast.KindTypeLiteral || len(t.Members()) != 2 {
			return false
		}
		var tag, value string
		for _, m := range t.Members() {
			if !ast.IsPropertySignatureDeclaration(m) || m.Modifiers() != nil || !ast.IsIdentifier(m.Name()) || m.Type() == nil || m.QuestionToken() != nil || m.Initializer() != nil {
				return false
			}
			a := m.Type()
			if a.Kind == ast.KindLiteralType {
				k := a.AsLiteralTypeNode().Literal.Kind
				if i == 0 && k != ast.KindTrueKeyword || i == 1 && k != ast.KindFalseKeyword {
					return false
				}
				tag = m.Name().Text()
			} else {
				if i == 0 && simpleTypeName(a) != n.TypeParameters()[0].Name().Text() || i == 1 && a.Kind != ast.KindUndefinedKeyword {
					return false
				}
				value = m.Name().Text()
			}
		}
		if tag == "" || value == "" || tag == value || i > 0 && (tag != s.tag || value != s.value) {
			return false
		}
		s.tag, s.value = tag, value
	}
	return true
}

func (s *variantClass) empty(n *ast.Node) bool {
	if !ast.IsVariableStatement(n) || n.Modifiers() != nil {
		return false
	}
	d := dictionaryConst(n.AsVariableStatement().DeclarationList)
	if d == nil || d.Initializer() == nil || !ast.IsObjectLiteralExpression(d.Initializer()) {
		return false
	}
	arg := variantArg(d.Type(), s.alias)
	props := d.Initializer().Properties()
	if arg == nil || arg.Kind != ast.KindNeverKeyword || len(props) != 2 {
		return false
	}
	flag, v := propertyValue(props[0], s.tag), propertyValue(props[1], s.value)
	if flag == nil || flag.Kind != ast.KindFalseKeyword || v == nil || !hasName(v, "undefined") {
		return false
	}
	s.inactive = d.Name().Text()
	return true
}

func (s *variantClass) constructor(n *ast.Node) bool {
	if n.Modifiers() != nil || n.Name() == nil || !validBinding(n.Name().Text()) || n.AsClassDeclaration().HeritageClauses != nil || len(n.TypeParameters()) != 2 || len(n.Members()) < 2 {
		return false
	}
	a, b := n.TypeParameters()[0], n.TypeParameters()[1]
	if !s.parameter(a) || !s.parameter(b) || a.Name().Text() == b.Name().Text() {
		return false
	}
	s.input, s.output, s.class = a.Name().Text(), b.Name().Text(), n.Name().Text()
	c := n.Members()[0]
	if !plainConstructor(c) || len(c.Parameters()) != 2 || len(c.Body().Statements()) != 0 {
		return false
	}
	for _, p := range c.Parameters() {
		if !onlyModifier(p, ast.KindPrivateKeyword) || !localIdentifier(p.Name()) || p.Type() == nil || p.QuestionToken() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || hasName(p.Name(), "constructor") {
			return false
		}
	}
	first, second := c.Parameters()[0], c.Parameters()[1]
	s.item, s.state = first.Name().Text(), second.Name().Text()
	if s.item == s.state || simpleTypeName(first.Type()) != s.input || simpleTypeName(variantArg(second.Type(), s.alias)) != s.output {
		return false
	}
	for _, m := range n.Members()[1:] {
		if !ast.IsMethodDeclaration(m) || m.Modifiers() != nil || !ast.IsIdentifier(m.Name()) || m.PostfixToken() != nil || m.TypeParameterList() != nil || m.Body() == nil || m.AsMethodDeclaration().AsteriskToken != nil {
			return false
		}
		k := m.Name().Text()
		if s.methods[k] != nil || k == s.item || k == s.state || k == "then" {
			return false
		}
		s.methods[k] = m
	}
	return true
}

func variantArgs(n *ast.Node, a, b string) bool {
	return n.TypeArgumentList() != nil && !n.TypeArgumentList().HasTrailingComma() && len(n.TypeArguments()) == 2 && simpleTypeName(n.TypeArguments()[0]) == a && simpleTypeName(n.TypeArguments()[1]) == b
}

func (s *variantClass) factory(n *ast.Node, names standardNames) bool {
	if !ast.IsFunctionDeclaration(n) || n.Name() == nil || !validBinding(n.Name().Text()) || !onlyModifier(n, ast.KindExportKeyword) || n.AsFunctionDeclaration().AsteriskToken != nil || len(n.TypeParameters()) != 2 || len(n.Parameters()) != 1 || n.Body() == nil || len(n.Body().Statements()) != 1 || n.Type() == nil || !ast.IsTypeReferenceNode(n.Type()) {
		return false
	}
	a, b := n.TypeParameters()[0], n.TypeParameters()[1]
	x, y := a.Name().Text(), b.Name().Text()
	symbols := symbolicScope{names: names, namespaces: s.namespaces}
	def := b.AsTypeParameterDeclaration().DefaultType
	if x == y || !validBinding(x) || !validBinding(y) || s.links.home.Locals[x] != nil || s.links.home.Locals[y] != nil || a.Modifiers() != nil && !onlyModifier(a, ast.KindConstKeyword) || a.AsTypeParameterDeclaration().DefaultType != nil || a.AsTypeParameterDeclaration().Constraint != nil || b.Modifiers() != nil || b.AsTypeParameterDeclaration().Constraint != nil || def == nil || !symbols.namespaceKey(def) {
		return false
	}
	target := s.links.named(n.Type())
	if target == nil || !ast.IsTypeAliasDeclaration(target) || !variantArgs(n.Type(), x, y) || len(target.TypeParameters()) < 2 {
		return false
	}
	for i, param := range target.TypeParameters() {
		t := param.AsTypeParameterDeclaration()
		if i < 2 && t.Constraint != nil || i >= 2 && t.DefaultType == nil {
			return false
		}
	}
	p, ret := n.Parameters()[0], n.Body().Statements()[0]
	if !guardParam(p) || s.links.home.Locals[p.Name().Text()] != nil || simpleTypeName(p.Type()) != x || !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsAsExpression(ret.Expression()) {
		return false
	}
	cast := ret.Expression().AsAsExpression()
	e := cast.Expression
	return cast.Type.Kind == ast.KindAnyKeyword && ast.IsNewExpression(e) && hasName(e.Expression(), s.class) && e.TypeArgumentList() == nil && len(e.Arguments()) == 2 && hasName(e.Arguments()[0], p.Name().Text()) && hasName(e.Arguments()[1], s.inactive)
}

func (s *variantClass) failure(n *ast.Node) bool {
	if !ast.IsFunctionDeclaration(n) || n.Name() == nil || !validBinding(n.Name().Text()) || n.Modifiers() != nil || n.TypeParameterList() != nil || n.AsFunctionDeclaration().AsteriskToken != nil || len(n.Parameters()) != 1 || n.Body() == nil || len(n.Body().Statements()) != 1 || n.Type() == nil || n.Type().Kind != ast.KindNeverKeyword {
		return false
	}
	p, stmt := n.Parameters()[0], n.Body().Statements()[0]
	if !guardParam(p) || p.Type().Kind != ast.KindUnknownKeyword || !ast.IsThrowStatement(stmt) || stmt.Expression() == nil {
		return false
	}
	e := stmt.Expression()
	if !ast.IsNewExpression(e) || !ast.IsIdentifier(e.Expression()) || e.TypeArgumentList() != nil || len(e.Arguments()) != 1 || !hasName(e.Arguments()[0], p.Name().Text()) || hasName(e.Expression(), p.Name().Text()) {
		return false
	}
	d := s.links.resolve(s.links.home, e.Expression().Text(), true)
	if d == nil || !ast.IsClassDeclaration(d) || !onlyModifier(d, ast.KindExportKeyword) || d.TypeParameterList() != nil || len(d.Members()) != 1 {
		return false
	}
	ctor := d.Members()[0]
	if !plainConstructor(ctor) || len(ctor.Parameters()) != 1 {
		return false
	}
	arg := ctor.Parameters()[0]
	s.fallback = n.Name().Text()
	return arg.Type() != nil && arg.Type().Kind == ast.KindUnknownKeyword && arg.AsParameterDeclaration().DotDotDotToken == nil
}

func variantArg(n *ast.Node, key string) *ast.Node {
	if n == nil || !ast.IsTypeReferenceNode(n) || !hasName(n.AsTypeReferenceNode().TypeName, key) || len(n.TypeArguments()) != 1 || n.TypeArgumentList().HasTrailingComma() {
		return nil
	}
	return n.TypeArguments()[0]
}
