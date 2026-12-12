package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

type factoryScope struct {
	walkScope
	bindings       exportScope
	builder        string
	guard, exclude *ast.Node
	scalars        map[string]ast.Kind
	operators      map[string]factoryOperator
	iterations     map[string]string
}

func factoryGuard(l classLinks, names standardNames) bool {
	f := l.home
	nodes := f.Statements.Nodes
	o := l.program.Options()
	if len(nodes) < 5 || len(nodes) > 128 || !ast.IsImportDeclaration(nodes[0]) || !strings.Contains(f.Text(), " is infer ") || !names.symbol || names.globals == nil || !names.globals.iterable || !names.globals.emptyErrorBase() || o.GetEmitScriptTarget() < core.ScriptTargetES2020 || o.NoUnusedLocals.IsTrue() || o.NoUnusedParameters.IsTrue() || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || !symbolicText(f) {
		return false
	}
	for _, k := range []string{"Boolean", "BooleanConstructor", "String", "Number", "NumberConstructor", "RegExp", "Symbol", "undefined"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	l.used = map[string]bool{}
	s := factoryScope{
		walkScope:  walkScope{guardScope: guardScope{links: l, namespaces: map[string]*ast.SourceFile{}, aliases: map[string]*ast.Node{}}, symbols: symbolicScope{names: names}},
		bindings:   exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}, exports: map[string]bool{}},
		scalars:    map[string]ast.Kind{},
		operators:  map[string]factoryOperator{},
		iterations: map[string]string{},
	}
	for i := 0; i < len(nodes); i++ {
		n := nodes[i]
		if n.Modifiers() != nil && !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		switch n.Kind {
		case ast.KindImportDeclaration:
			if n.Modifiers() != nil || !s.importNames(n.AsImportDeclaration()) {
				return false
			}
		case ast.KindExportDeclaration:
			if n.Modifiers() != nil || !s.bindings.addExport(n.AsExportDeclaration()) {
				return false
			}
		case ast.KindTypeAliasDeclaration:
			key := n.Name().Text()
			if !localIdentifier(n.Name()) || f.Locals[key] == nil || len(f.Locals[key].Declarations) != 1 || s.aliases[key] != nil {
				return false
			}
			s.aliases[key] = n
		case ast.KindFunctionDeclaration:
			if n.Name() == nil || !s.bindings.bind(n.Name(), true) {
				return false
			}
			if n.Body() == nil {
				if s.builder != "" || i+2 >= len(nodes) || !s.overloads(nodes[i:i+3]) {
					return false
				}
				i += 2
			} else if !s.primitive(n) && !s.instancePredicate(n) {
				return false
			}
		case ast.KindVariableStatement:
			d := dictionaryConst(n.AsVariableStatement().DeclarationList)
			if d == nil || d.Type() != nil || d.Initializer() == nil || !s.bindings.bind(d.Name(), true) {
				return false
			}
			if !s.scalar(d.Initializer()) && !s.iteration(d) && !s.iterable(d.Initializer()) {
				return false
			}
		default:
			return false
		}
	}
	if s.builder == "" {
		return false
	}
	// Alias bodies can precede the signature that establishes the protocol.
	seen := map[*ast.Node]bool{}
	for key, d := range s.aliases {
		op := s.aliasOperator(d, seen)
		if op == factoryInvalid {
			return false
		}
		s.operators[key] = op
	}
	return true
}

func (s *factoryScope) importNames(d *ast.ImportDeclaration) bool {
	if d.ImportClause == nil || d.ImportClause.Name() != nil || d.Attributes != nil {
		return false
	}
	c := d.ImportClause.AsImportClause()
	typeOnly := c.PhaseModifier == ast.KindTypeKeyword
	if c.NamedBindings == nil || !typeOnly && c.PhaseModifier != ast.KindUnknown {
		return false
	}
	target := s.bindings.target(d.ModuleSpecifier, typeOnly)
	if target == nil {
		return false
	}
	if ast.IsNamespaceImport(c.NamedBindings) {
		id := c.NamedBindings.Name()
		if typeOnly || !s.bindings.bind(id, true) {
			return false
		}
		s.namespaces[id.Text()] = target
		return true
	}
	if !ast.IsNamedImports(c.NamedBindings) {
		return false
	}
	for _, item := range c.NamedBindings.AsNamedImports().Elements.Nodes {
		own := item.AsImportSpecifier().IsTypeOnly
		key := originalName(item)
		value := !own && !typeOnly && directExport(target, key, false)
		if key == "" || own && typeOnly || !value && !directExport(target, key, true) || !s.bindings.bind(item.Name(), value) {
			return false
		}
	}
	return true
}

// The two result aliases must instantiate the same protocol. Check the
// defaults and every omitted member before constructing a minimal result.
func (s *factoryScope) resultAlias(t *ast.Node, count int) bool {
	d := s.links.named(t)
	if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != count || len(t.TypeArguments()) != count || t.TypeArgumentList().HasTrailingComma() {
		return false
	}
	rule := s.links.named(d.Type())
	if rule == nil || !ast.IsInterfaceDeclaration(rule) || len(rule.TypeParameters()) != 5 || len(rule.Members()) != 2 || rule.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	ps := rule.TypeParameters()
	args := d.Type().TypeArguments()
	if count == 2 {
		if len(args) != 2 || !s.describe(rule) || !s.optional {
			return false
		}
		s.guard, s.rule = d, rule
		for _, m := range rule.Members() {
			if m.Kind == ast.KindPropertySignature {
				if m.QuestionToken() == nil {
					return false
				}
			} else {
				api := s.links.named(m.Type())
				if len(api.Type().Members()) != 3 {
					return false
				}
				for _, field := range api.Type().Members() {
					if !hasName(field.Name(), s.apply) && field.QuestionToken() == nil {
						return false
					}
				}
			}
		}
	} else {
		if rule != s.rule || len(args) != 5 {
			return false
		}
		tag := ps[2].AsTypeParameterDeclaration().DefaultType
		opt := ps[3].AsTypeParameterDeclaration().DefaultType
		if tag == nil || tag.Kind != ast.KindLiteralType || !ast.IsStringLiteral(tag.AsLiteralTypeNode().Literal) || !s.symbols.unionMember(s.tags, tag) || args[2].Kind != ast.KindLiteralType || !ast.IsStringLiteral(args[2].AsLiteralTypeNode().Literal) || tag.AsLiteralTypeNode().Literal.Text() != args[2].AsLiteralTypeNode().Literal.Text() || simpleTypeName(opt) == "" || simpleTypeName(args[3]) == "" || s.links.named(opt) == nil || s.links.named(opt) != s.links.named(args[3]) || simpleTypeName(ps[4].AsTypeParameterDeclaration().DefaultType) != ps[1].Name().Text() {
			return false
		}
		s.exclude = d
	}
	for i, p := range d.TypeParameters() {
		j := i
		if i == 2 {
			j = 4
		}
		if p.AsTypeParameterDeclaration().Constraint != nil || simpleTypeName(args[j]) != p.Name().Text() {
			return false
		}
	}
	return true
}

func factoryReturn(fn *ast.Node) *ast.Node {
	if fn.Body() == nil || !ast.IsBlock(fn.Body()) {
		return nil
	}
	list := fn.Body().AsBlock().Statements.Nodes
	if len(list) != 1 || !ast.IsReturnStatement(list[0]) {
		return nil
	}
	return list[0].Expression()
}

func factoryMember(obj *ast.Node) *ast.Node {
	if obj != nil && ast.IsParenthesizedExpression(obj) {
		obj = obj.Expression()
	}
	if obj == nil || !ast.IsObjectLiteralExpression(obj) || len(obj.Properties()) != 1 {
		return nil
	}
	p := obj.Properties()[0]
	if !ast.IsPropertyAssignment(p) || p.AsPropertyAssignment().Type != nil || p.AsPropertyAssignment().PostfixToken != nil {
		return nil
	}
	return p
}

func (s *factoryScope) construct(fn *ast.Node, input, callback string) bool {
	m := factoryMember(factoryReturn(fn))
	if m == nil || !ast.IsComputedPropertyName(m.Name()) {
		return false
	}
	id := m.Name().AsComputedPropertyName().Expression
	a := m.Initializer()
	if !ast.IsIdentifier(id) || id.Text() == callback || !s.bindings.use(id.Text(), true) || s.symbol(s.links.home, id) != s.method || !walkArrow(a, 0) || a.Type() != nil {
		return false
	}
	method := factoryMember(a.Body())
	if method == nil || !hasName(method.Name(), s.apply) {
		return false
	}
	b := method.Initializer()
	if !ast.IsArrowFunction(b) || b.Modifiers() != nil || b.Type() != nil || !factoryParams(b, 1) || len(b.Parameters()) != 1 || !guardParam(b.Parameters()[0]) {
		return false
	}
	p := b.Parameters()[0]
	name := p.Name().Text()
	parts := alternatives(p.Type())
	if name == callback || name == "Boolean" || b.TypeParameters()[0].Name().Text() == input || len(parts) != 2 || simpleTypeName(parts[0]) != b.TypeParameters()[0].Name().Text() || simpleTypeName(parts[1]) != input {
		return false
	}
	result := factoryMember(b.Body())
	if result == nil || !hasName(result.Name(), s.ok) {
		return false
	}
	call := result.Initializer()
	if !plainViewCall(call, 1) || !hasName(call.Expression(), "Boolean") {
		return false
	}
	inner := call.Arguments()[0]
	if !plainViewCall(inner, 1) || !hasName(inner.Expression(), callback) {
		return false
	}
	arg := inner.Arguments()[0]
	return ast.IsAsExpression(arg) && simpleTypeName(arg.Type()) == input && hasName(arg.Expression(), name)
}
