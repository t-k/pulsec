package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"strings"
)

type headerFlow struct {
	raceScope
	ctx, origin                      *ast.Node
	key, header, limit, generate, id string
}

func headerModule(l classLinks, n standardNames, origins map[*ast.Node]*ast.Node) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 4 || len(ns) > 24 || origins[ns[len(ns)-3]] == nil || !ast.IsTypeAliasDeclaration(ns[len(ns)-3]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-2]) || !ast.IsVariableStatement(ns[len(ns)-1]) || g == nil || !g.iterable || !n.exclude || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	for _, k := range []string{"String", "RegExp", "Promise", "PromiseLike", "undefined", "crypto"} {
		if f.Locals[k] != nil || k != "crypto" && !g.unmodified(k) {
			return false
		}
	}
	if !g.domInterface("Crypto") || !g.domInterface("crypto") {
		return false
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(ns[:len(ns)-3]) {
		return false
	}
	l.used = map[string]bool{}
	b := headerFlow{raceScope: raceScope{classLinks: l, names: map[string]bool{"crypto": true, "undefined": true, "Promise": true}}}
	for k := range scope.locals {
		b.names[k] = true
	}
	fields, opt, stmt := ns[len(ns)-3], ns[len(ns)-2], ns[len(ns)-1]
	b.origin = origins[fields]
	for _, a := range []*ast.Node{fields, opt} {
		if !onlyModifier(a, ast.KindExportKeyword) || a.TypeParameterList() != nil || a.Type().Kind != ast.KindTypeLiteral || !b.reserve(a.Name()) {
			return false
		}
	}
	members := fields.Type().Members()
	if len(members) != 1 || !errorProperty(members[0], false) || members[0].Type().Kind != ast.KindStringKeyword {
		return false
	}
	b.key = members[0].Name().Text()
	fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
	if !onlyModifier(stmt, ast.KindExportKeyword) || fn == nil || len(fn.Parameters()) != 1 || !b.reserve(fn.Parent.Name()) || !b.arrow(fn) {
		return false
	}
	b.ctx = b.callbackContext(fn.Type())
	if b.ctx == nil || !b.contextDefaults(fn.Type(), b.ctx) || !b.options(fn.Parameters()[0], opt) {
		return false
	}
	for key := range scope.locals {
		if !b.used[key] {
			return false
		}
	}
	ret := fn.Body().Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.Type() != nil || cb.TypeParameterList() != nil || cb.AsFunctionExpression().AsteriskToken != nil || len(cb.Parameters()) != 2 || cb.Name() != nil && !hasName(cb.Name(), fn.Parent.Name().Text()) {
		return false
	}
	for _, p := range cb.Parameters() {
		if !errorParameter(p) || p.Type() != nil || p.Initializer() != nil || p.QuestionToken() != nil || !b.reserve(p.Name()) {
			return false
		}
	}
	b.context, b.next = cb.Parameters()[0].Name().Text(), cb.Parameters()[1].Name().Text()
	return b.body(cb.Body().Statements())
}

func (b *headerFlow) options(p, opt *ast.Node) bool {
	if p.Modifiers() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || !ast.IsObjectBindingPattern(p.Name()) || !emptyLiteral(p.Initializer()) || simpleTypeName(p.Type()) != opt.Name().Text() {
		return false
	}
	fields := map[string]*ast.Node{}
	for _, m := range opt.Type().Members() {
		if !errorProperty(m, true) || fields[m.Name().Text()] != nil || objectMemberName(m.Name().Text()) {
			return false
		}
		fields[m.Name().Text()] = m.Type()
	}
	for _, el := range p.Name().Elements() {
		if !ast.IsBindingElement(el) || el.AsBindingElement().PropertyName != nil || el.AsBindingElement().DotDotDotToken != nil || el.Initializer() == nil || !b.reserve(el.Name()) {
			return false
		}
		key, init := el.Name().Text(), el.Initializer()
		typ := fields[key]
		if typ == nil {
			return false
		}
		switch typ.Kind {
		case ast.KindNumberKeyword:
			if _, ok := decimalInteger(init); !ok || b.limit != "" {
				return false
			}
			b.limit = key
		case ast.KindStringKeyword:
			if !ast.IsStringLiteral(init) || b.header != "" {
				return false
			}
			b.header = key
		case ast.KindFunctionType:
			if b.generate != "" || typ.TypeParameterList() != nil || len(typ.Parameters()) != 1 || typ.Type().Kind != ast.KindStringKeyword || !walkArrow(init, 0) || init.Type() != nil || !factoryCall(init.Body(), "crypto", "randomUUID", 0) {
				return false
			}
			arg := typ.Parameters()[0]
			if !plainParameter(arg) || !localIdentifier(arg.Name()) || arg.Initializer() != nil || simpleTypeName(arg.Type()) == "" || b.named(arg.Type()) != b.ctx {
				return false
			}
			tok := init.AsArrowFunction().EqualsGreaterThanToken
			if tok == nil || strings.ContainsAny(b.home.Text()[tok.Pos():tok.End()], "\r\n\u2028\u2029") {
				return false
			}
			b.generate = key
		default:
			return false
		}
	}
	return b.header != "" && b.limit != "" && b.generate != ""
}
