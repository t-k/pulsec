package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"strings"
)

type storageScope struct {
	raceScope
	store, run, read, box string
	ctx, env              *ast.Node
}

func storageModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 6 || len(ns) > 12 || !ast.IsImportDeclaration(ns[0]) || !ast.IsVariableStatement(ns[len(ns)-4]) || !ast.IsVariableStatement(ns[len(ns)-3]) || !ast.IsVariableStatement(ns[len(ns)-2]) || !ast.IsVariableStatement(ns[len(ns)-1]) || !n.exclude || g == nil || !g.iterable || !g.emptyErrorBase() || !g.unmodified("Promise") || !g.unmodified("PromiseLike") || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	d := ns[0].AsImportDeclaration()
	if ns[0].Modifiers() != nil || d.Attributes != nil || d.ImportClause == nil || !ast.IsStringLiteral(d.ModuleSpecifier) || strings.HasPrefix(d.ModuleSpecifier.Text(), ".") {
		return false
	}
	clause := d.ImportClause.AsImportClause()
	if clause.PhaseModifier != ast.KindUnknown || clause.Name() != nil || clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) {
		return false
	}
	items := clause.NamedBindings.AsNamedImports().Elements.Nodes
	if len(items) != 1 || items[0].AsImportSpecifier().IsTypeOnly || items[0].AsImportSpecifier().PropertyName != nil {
		return false
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(ns[1 : len(ns)-4]) {
		return false
	}
	l.used = map[string]bool{}
	s := storageScope{raceScope: raceScope{classLinks: l, names: map[string]bool{"Promise": true, "Error": true, "undefined": true}}}
	for k := range scope.locals {
		if s.names[k] {
			return false
		}
		s.names[k] = true
	}
	obj := indexedConst(ns[len(ns)-4])
	if obj == nil || obj.Type() != nil || !s.reserve(items[0].Name()) || !s.reserve(obj.Name()) || obj.Initializer() == nil || !ast.IsNewExpression(obj.Initializer()) {
		return false
	}
	ctor := obj.Initializer()
	name := items[0].Name().Text()
	if !hasName(ctor.Expression(), name) || len(ctor.TypeArguments()) != 1 || ctor.TypeArgumentList().HasTrailingComma() || len(ctor.Arguments()) != 0 {
		return false
	}
	s.box = simpleTypeName(ctor.TypeArguments()[0])
	s.store = obj.Name().Text()
	s.ctx = s.named(ctor.TypeArguments()[0])
	if s.box == "" || s.ctx == nil || !ast.IsClassDeclaration(s.ctx) || len(s.ctx.TypeParameters()) == 0 {
		return false
	}
	tp := s.ctx.TypeParameters()[0].AsTypeParameterDeclaration()
	if tp.DefaultType == nil || tp.DefaultType.Kind != ast.KindAnyKeyword || simpleTypeName(tp.Constraint) == "" {
		return false
	}
	for _, v := range s.ctx.TypeParameters() {
		if hasName(v.Name(), simpleTypeName(tp.Constraint)) {
			return false
		}
	}
	s.env = s.named(tp.Constraint)
	if s.env == nil || !ast.IsTypeAliasDeclaration(s.env) || s.env.TypeParameterList() != nil || s.env.Type().Kind != ast.KindTypeLiteral {
		return false
	}
	exports := ns[len(ns)-3:]
	for _, v := range exports {
		decl := dictionaryConst(v.AsVariableStatement().DeclarationList)
		if !onlyModifier(v, ast.KindExportKeyword) || decl == nil || !s.reserve(decl.Name()) {
			return false
		}
	}
	if !s.wrap(exports[0]) || !s.access(exports[1], exports[2]) {
		return false
	}
	for k := range scope.locals {
		if !s.used[k] {
			return false
		}
	}
	cls := ambientClass(l.program, d.ModuleSpecifier, name, 0)
	return cls != nil && storageMethods(cls, s.read, s.run)
}
func (s *storageScope) wrap(stmt *ast.Node) bool {
	fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
	if fn == nil || len(fn.Parameters()) != 0 || !s.arrow(fn) || s.callbackContext(fn.Type()) != s.ctx || !s.contextDefaults(fn.Type(), s.ctx) {
		return false
	}
	ret := fn.Body().Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.AsFunctionExpression().AsteriskToken != nil || cb.TypeParameterList() != nil || cb.Type() != nil || cb.Name() != nil && !hasName(cb.Name(), fn.Parent.Name().Text()) || len(cb.Parameters()) != 2 || len(cb.Body().Statements()) != 1 {
		return false
	}
	for _, p := range cb.Parameters() {
		if !errorParameter(p) || p.Type() != nil || p.QuestionToken() != nil || p.Initializer() != nil || !s.reserve(p.Name()) {
			return false
		}
	}
	e := cb.Body().Statements()[0]
	if !ast.IsExpressionStatement(e) || !ast.IsAwaitExpression(e.Expression()) {
		return false
	}
	call := e.Expression().Expression()
	if !plainViewCall(call, 2) || !memberOf(call.Expression(), ast.KindIdentifier) || !hasName(call.Expression().Expression(), s.store) {
		return false
	}
	s.run = call.Expression().Name().Text()
	return hasName(call.Arguments()[0], cb.Parameters()[0].Name().Text()) && hasName(call.Arguments()[1], cb.Parameters()[1].Name().Text())
}
