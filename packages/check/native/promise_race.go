package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"strings"
)

type raceScope struct {
	classLinks
	names                                        map[string]bool
	delay, reason, context, next, timer, waiting string
}

func (s *raceScope) reserve(id *ast.Node) bool {
	if !localIdentifier(id) || s.names[id.Text()] {
		return false
	}
	s.names[id.Text()] = true
	return true
}

// A callback receiving the default context may be called with the
// middleware's instantiated context. Compare the two default lists by
// parameter identity, allowing a string argument where the default is any.
func (s *raceScope) contextDefaults(ref, ctx *ast.Node) bool {
	handler := s.named(ref)
	if handler == nil || !ast.IsTypeAliasDeclaration(handler) {
		return false
	}
	actual := handler.Type().Parameters()[0].Type().TypeArguments()
	for i, tp := range ctx.TypeParameters() {
		want := tp.AsTypeParameterDeclaration().DefaultType
		if want == nil || simpleTypeName(actual[i]) == "" {
			return false
		}
		var got *ast.Node
		for _, v := range handler.TypeParameters() {
			if v.Name().Text() == simpleTypeName(actual[i]) {
				got = v.AsTypeParameterDeclaration().DefaultType
				break
			}
		}
		if got == nil {
			return false
		}
		switch want.Kind {
		case ast.KindAnyKeyword:
			if got.Kind != ast.KindAnyKeyword && got.Kind != ast.KindStringKeyword {
				return false
			}
		case ast.KindStringKeyword:
			if got.Kind != ast.KindStringKeyword {
				return false
			}
		case ast.KindTypeLiteral:
			if got.Kind != ast.KindTypeLiteral || len(got.Members()) != 0 || len(want.Members()) != 0 {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// Resolve the constructor's actual numeric domain, including Exclude,
// and reject excess properties in the fresh options object.
func (s *raceScope) construct(e, decl *ast.Node) bool {
	if !ast.IsNewExpression(e) || e.TypeArgumentList() != nil || len(e.Arguments()) != 2 || !ast.IsIdentifier(e.Expression()) || s.resolve(s.home, e.Expression().Text(), true) != decl || !onlyModifier(decl, ast.KindExportKeyword) || decl.TypeParameterList() != nil {
		return false
	}
	var ctor *ast.Node
	for _, m := range decl.Members() {
		if ast.IsConstructorDeclaration(m) {
			if ctor != nil || !plainConstructor(m) {
				return false
			}
			ctor = m
		}
	}
	if ctor == nil || len(ctor.Parameters()) != 2 {
		return false
	}
	a, b := ctor.Parameters()[0], ctor.Parameters()[1]
	if !chainParam(a) || !chainParam(b) || simpleTypeName(b.Type()) == "" {
		return false
	}
	code, ok := decimalInteger(e.Arguments()[0])
	domain := numberUnion{s.classLinks, code, map[*ast.Node]numberMembership{}}
	if !ok || domain.contains(a.Type(), 0) != presentNumber {
		return false
	}
	options := s.named(b.Type())
	obj := e.Arguments()[1]
	if options == nil || !ast.IsTypeAliasDeclaration(options) || options.TypeParameterList() != nil || options.Type().Kind != ast.KindTypeLiteral || !ast.IsObjectLiteralExpression(obj) || len(obj.Properties()) != 1 {
		return false
	}
	prop := obj.Properties()[0]
	if !ast.IsPropertyAssignment(prop) || !ast.IsIdentifier(prop.Name()) || prop.Modifiers() != nil || recordProperty(prop) == nil || !ast.IsStringLiteral(prop.Initializer()) {
		return false
	}
	found := false
	for _, m := range options.Type().Members() {
		if !errorProperty(m, true) {
			return false
		}
		if m.Name().Text() == prop.Name().Text() {
			if found || m.Type().Kind != ast.KindStringKeyword {
				return false
			}
			found = true
		}
	}
	return found
}

func promiseRaceModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 4 || len(ns) > 16 || !ast.IsVariableStatement(ns[len(ns)-1]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-3]) || !strings.Contains(f.Text(), "race") || !n.exclude || g == nil || !g.iterable || !g.promiseConstructor || g.dom["setTimeout"] == nil || g.dom["clearTimeout"] == nil || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	s := raceScope{classLinks: l, names: map[string]bool{}}
	for _, key := range []string{"Promise", "PromiseConstructor", "PromiseLike", "Array", "undefined", "setTimeout", "clearTimeout"} {
		if f.Locals[key] != nil || key != "setTimeout" && key != "clearTimeout" && !g.unmodified(key) {
			return false
		}
		s.names[key] = true
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(ns[:len(ns)-3]) {
		return false
	}
	s.used = map[string]bool{}
	for key := range scope.locals {
		s.names[key] = true
	}
	alias := ns[len(ns)-3]
	base := indexedConst(ns[len(ns)-2])
	last := ns[len(ns)-1]
	fn := forwardArrow(dictionaryConst(last.AsVariableStatement().DeclarationList))
	if !onlyModifier(alias, ast.KindExportKeyword) || alias.TypeParameterList() != nil || !s.reserve(alias.Name()) || !ast.IsFunctionTypeNode(alias.Type()) || alias.Type().TypeParameterList() != nil || len(alias.Type().Parameters()) != 1 || base == nil || base.Type() != nil || base.Initializer() == nil || !s.reserve(base.Name()) || !onlyModifier(last, ast.KindExportKeyword) || fn == nil || !s.reserve(fn.Parent.Name()) || len(fn.Parameters()) != 2 || !s.arrow(fn) {
		return false
	}
	param := alias.Type().Parameters()[0]
	if !plainParameter(param) || !localIdentifier(param.Name()) || param.Initializer() != nil || simpleTypeName(param.Type()) == "" || simpleTypeName(alias.Type().Type()) == "" {
		return false
	}
	ctx := s.callbackContext(fn.Type())
	result := s.named(alias.Type().Type())
	if ctx == nil || ctx != s.named(param.Type()) || !s.contextDefaults(fn.Type(), ctx) || result == nil || !ast.IsClassDeclaration(result) || !s.construct(base.Initializer(), result) {
		return false
	}
	delay, reason := fn.Parameters()[0], fn.Parameters()[1]
	if !plainParameter(delay) || delay.Initializer() != nil || delay.Type().Kind != ast.KindNumberKeyword || !chainParam(reason) || reason.QuestionToken() != nil || reason.Initializer() == nil || !hasName(reason.Initializer(), base.Name().Text()) || !s.reserve(delay.Name()) || !s.reserve(reason.Name()) {
		return false
	}
	choices := alternatives(reason.Type())
	if len(choices) != 2 || simpleTypeName(choices[0]) != alias.Name().Text() || simpleTypeName(choices[1]) != simpleTypeName(alias.Type().Type()) {
		return false
	}
	for key := range scope.locals {
		if !s.used[key] {
			return false
		}
	}
	s.delay, s.reason = delay.Name().Text(), reason.Name().Text()
	return s.callback(fn)
}
