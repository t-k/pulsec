package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

type providerScope struct {
	raceScope
	store                                           *ast.Node
	items, self, stack, value, children, bag, field string
}

func providerModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 3 || len(ns) > 20 || !ast.IsVariableStatement(ns[len(ns)-2]) || !ast.IsVariableStatement(ns[len(ns)-1]) || !n.function || !n.symbol || g == nil || !g.arrayFlat || !g.iterable || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 {
		return false
	}
	l.used = map[string]bool{}
	if !l.imports(ns[:len(ns)-2]) {
		return false
	}
	s := providerScope{raceScope: raceScope{classLinks: l, names: map[string]bool{}}}
	for _, key := range []string{"Array", "ArrayConstructor", "ReadonlyArray", "Function", "Symbol", "SymbolConstructor", "undefined", "FlatArray"} {
		if f.Locals[key] != nil || !g.unmodified(key) {
			return false
		}
		s.names[key] = true
	}
	for k := range l.used {
		s.names[k] = true
	}
	var makeFn, create *ast.Node
	for _, stmt := range ns[len(ns)-2:] {
		d := dictionaryConst(stmt.AsVariableStatement().DeclarationList)
		if !onlyModifier(stmt, ast.KindExportKeyword) || d == nil || d.Type() != nil || !s.reserve(d.Name()) || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
			return false
		}
		fn := d.Initializer()
		if fn.Modifiers() != nil || storageParam(fn) == "" || len(fn.Parameters()) != 1 || fn.Type() == nil || !(taskBlock{file: f}).arrow(fn) {
			return false
		}
		if makeFn == nil {
			makeFn = fn
		} else {
			create = fn
		}
	}
	for _, fn := range []*ast.Node{makeFn, create} {
		scope := s
		scope.names = maps.Clone(s.names)
		p := fn.Parameters()[0]
		if !scope.reserve(fn.TypeParameters()[0].Name()) || !plainParameter(p) || p.Initializer() != nil || !scope.reserve(p.Name()) {
			return false
		}
		if fn == makeFn {
			if !scope.provider(fn) {
				return false
			}
		} else if !scope.create(fn, makeFn.Parent.Name().Text()) {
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
func (s *providerScope) create(fn *ast.Node, makeName string) bool {
	k := storageParam(fn)
	p := fn.Parameters()[0]
	if simpleTypeName(p.Type()) != k || !s.contract(fn.Type()) || !s.reference(fn.Type(), k) || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 6 {
		return false
	}
	ns := fn.Body().Statements()
	list, ctx := indexedConst(ns[0]), indexedConst(ns[1])
	if list == nil || list.Type() != nil || !s.reserve(list.Name()) || ctx == nil || !s.reserve(ctx.Name()) || !s.reference(ctx.Type(), k) || ctx.Initializer() == nil || !ast.IsAsExpression(ctx.Initializer()) || !s.reference(ctx.Initializer().Type(), k) {
		return false
	}
	init := providerSingle(list.Initializer())
	call := ctx.Initializer().Expression()
	if init == nil || !hasName(init, p.Name().Text()) || !plainViewCall(call, 1) || !hasName(call.Expression(), makeName) || !hasName(call.Arguments()[0], list.Name().Text()) {
		return false
	}
	name := ctx.Name().Text()
	for i, key := range []string{s.items, s.self} {
		write := classWrite(ns[i+2])
		if write == nil || !memberOf(write.Left, ast.KindIdentifier) || !hasName(write.Left.Expression(), name) || !hasName(write.Left.Name(), key) || !hasName(write.Right, []string{list.Name().Text(), name}[i]) {
			return false
		}
	}
	return ast.IsExpressionStatement(ns[4]) && s.publish(ns[4].Expression(), name) && ast.IsReturnStatement(ns[5]) && ns[5].Expression() != nil && hasName(ns[5].Expression(), name)
}
func (s *providerScope) provider(fn *ast.Node) bool {
	p := fn.Parameters()[0]
	k := storageParam(fn)
	if simpleTypeName(providerElement(p.Type())) != k || simpleTypeName(fn.Type()) != "Function" || !ast.IsArrowFunction(fn.Body()) {
		return false
	}
	s.stack = p.Name().Text()
	cb := fn.Body()
	if cb.Modifiers() != nil || cb.TypeParameterList() != nil || cb.Type() != nil || len(cb.Parameters()) != 1 || !(taskBlock{file: s.home}).arrow(cb) || !ast.IsBlock(cb.Body()) || len(cb.Body().Statements()) != 7 {
		return false
	}
	arg := cb.Parameters()[0]
	if arg.Modifiers() != nil || arg.Initializer() != nil || arg.QuestionToken() != nil || arg.AsParameterDeclaration().DotDotDotToken != nil || !ast.IsObjectBindingPattern(arg.Name()) || len(arg.Name().Elements()) != 2 || arg.Type() == nil || arg.Type().Kind != ast.KindTypeLiteral || len(arg.Type().Members()) != 2 {
		return false
	}
	for i, e := range arg.Name().Elements() {
		m := arg.Type().Members()[i]
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !s.reserve(e.Name()) || !errorProperty(m, false) || !hasName(m.Name(), e.Name().Text()) {
			return false
		}
		if i == 0 {
			if simpleTypeName(m.Type()) != k {
				return false
			}
			s.value = e.Name().Text()
		} else {
			leaf := providerElement(m.Type())
			if simpleTypeName(leaf) == "" || simpleTypeName(leaf) == k {
				return false
			}
			d := s.named(leaf)
			if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil {
				return false
			}
			s.children = e.Name().Text()
		}
	}
	return s.body(cb.Body().Statements())
}
