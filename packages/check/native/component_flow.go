package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"maps"
)

type componentScope struct {
	raceScope
	props                   map[string]bool
	fragment, caught, retry string
}

func componentModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 2 || len(ns) > 24 || !ast.IsVariableStatement(ns[len(ns)-1]) || !n.symbol || !n.exclude || g == nil || !g.promiseFinally || !g.promiseConstructor || !g.iterable || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2018 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 {
		return false
	}
	start := 0
	for start < len(ns) && ast.IsImportDeclaration(ns[start]) {
		start++
	}
	if start == 0 {
		return false
	}
	for _, k := range []string{"Symbol", "SymbolConstructor", "Promise", "PromiseConstructor", "PromiseLike", "Function", "Record"} {
		if f.Locals[k] != nil || !g.unmodified(k) {
			return false
		}
	}
	l.used = map[string]bool{}
	if !l.imports(ns[:start]) {
		return false
	}
	names := map[string]bool{"Promise": true}
	for k := range f.Locals {
		names[k] = true
	}
	for _, s := range ns[start:] {
		if !ast.IsVariableStatement(s) || !onlyModifier(s, ast.KindExportKeyword) {
			return false
		}
		d := dictionaryConst(s.AsVariableStatement().DeclarationList)
		b := componentScope{raceScope: raceScope{classLinks: l, names: maps.Clone(names)}, props: map[string]bool{}}
		if d == nil || d.Type() == nil || !ast.IsTypeReferenceNode(d.Type()) || !l.componentFields(d.Type(), 0) || !b.component(d.Initializer()) {
			return false
		}
	}
	for _, used := range l.used {
		if !used {
			return false
		}
	}
	return true
}
func assertedAny(n *ast.Node) *ast.Node {
	if n == nil || !ast.IsAsExpression(n) || n.Type().Kind != ast.KindAnyKeyword {
		return nil
	}
	return n.Expression()
}
func (b *componentScope) component(init *ast.Node) bool {
	x := assertedAny(init)
	if x == nil || !ast.IsParenthesizedExpression(x) || !ast.IsArrowFunction(x.Expression()) {
		return false
	}
	fn := x.Expression()
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 3 || !(taskBlock{file: b.home}).arrow(fn) {
		return false
	}
	p := fn.Parameters()[0]
	if p.Modifiers() != nil || p.QuestionToken() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || p.Type() == nil || p.Type().Kind != ast.KindAnyKeyword || !ast.IsObjectBindingPattern(p.Name()) {
		return false
	}
	for _, e := range p.Name().Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !b.reserve(e.Name()) {
			return false
		}
		b.props[e.Name().Text()] = false
	}
	ns := fn.Body().Statements()
	d := indexedConst(ns[0])
	w := classWrite(ns[1])
	if d == nil || d.Type() != nil || !b.reserve(d.Name()) || !plainViewCall(d.Initializer(), 1) || !b.renderer(d.Initializer().Expression(), false) || !b.bag(d.Initializer().Arguments()[0]) || w == nil || !ast.IsElementAccessExpression(w.Left) || !ast.IsReturnStatement(ns[2]) || ns[2].Expression() == nil || !hasName(ns[2].Expression(), d.Name().Text()) {
		return false
	}
	b.fragment = d.Initializer().Expression().Text()
	slot := w.Left.AsElementAccessExpression()
	if slot.QuestionDotToken != nil || !ast.IsParenthesizedExpression(slot.Expression) || !ast.IsIdentifier(slot.ArgumentExpression) {
		return false
	}
	ref := assertedAny(slot.Expression.Expression())
	if ref == nil || !hasName(ref, d.Name().Text()) {
		return false
	}
	key := b.resolve(b.home, slot.ArgumentExpression.Text(), true)
	if key == nil || !ast.IsVariableDeclaration(key) || dictionaryConst(key.Parent) != key || key.Type() != nil || !plainViewCall(key.Initializer(), 1) || !hasName(key.Initializer().Expression(), "Symbol") || !ast.IsStringLiteral(key.Initializer().Arguments()[0]) || ast.GetSourceFileOfNode(key).Locals["Symbol"] != nil || !b.handler(w.Right) {
		return false
	}
	for _, ok := range b.props {
		if !ok {
			return false
		}
	}
	return true
}
