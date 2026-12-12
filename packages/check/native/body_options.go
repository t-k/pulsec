package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"strings"
)

type bodyScope struct {
	headerFlow
	reject, cap, source, raw string
}

func bodyModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 5 || len(ns) > 20 || !ast.IsVariableStatement(ns[len(ns)-1]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-2]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-3]) || !strings.Contains(f.Text(), "getReader") || g == nil || !n.exclude || !g.iterable || !g.promiseConstructor || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 {
		return false
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(ns[:len(ns)-4]) {
		return false
	}
	l.used = map[string]bool{}
	b := bodyScope{headerFlow: headerFlow{raceScope: raceScope{classLinks: l, names: map[string]bool{}}}}
	for _, key := range []string{"Request", "Response", "Headers", "RequestInit", "ResponseInit", "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamReadValueResult", "ReadableStreamReadDoneResult"} {
		if f.Locals[key] != nil || !g.domInterface(key) {
			return false
		}
		b.names[key] = true
	}
	for _, key := range []string{"Math", "Uint8Array", "Uint8ArrayConstructor", "ArrayBuffer", "ArrayBufferLike", "ArrayLike", "Body", "BodyInit", "Promise", "PromiseLike", "parseInt"} {
		if f.Locals[key] != nil || !g.unmodified(key) {
			return false
		}
		b.names[key] = true
	}
	for k := range scope.locals {
		b.names[k] = true
	}
	msg := indexedConst(ns[len(ns)-4])
	cb, options, stmt := ns[len(ns)-3], ns[len(ns)-2], ns[len(ns)-1]
	if msg == nil || msg.Type() != nil || msg.Initializer() == nil || !ast.IsStringLiteral(msg.Initializer()) || !b.reserve(msg.Name()) {
		return false
	}
	for _, d := range []*ast.Node{cb, options} {
		if d.Modifiers() != nil || d.TypeParameterList() != nil || !b.reserve(d.Name()) || !publicName(d.Name().Text()) {
			return false
		}
	}
	fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
	if !onlyModifier(stmt, ast.KindExportKeyword) || fn == nil || !b.reserve(fn.Parent.Name()) || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 3 || !(taskBlock{file: f}).arrow(fn) {
		return false
	}
	b.ctx = b.responseContext(fn.Type())
	if b.ctx == nil || !b.contextDefaults(fn.Type(), b.ctx) || !b.setup(fn, cb, options, msg.Name().Text()) {
		return false
	}
	for k := range scope.locals {
		if !b.used[k] {
			return false
		}
	}
	return true
}
func (b *bodyScope) setup(fn, cb, opt *ast.Node, msg string) bool {
	p := fn.Parameters()[0]
	if !plainParameter(p) || p.Initializer() != nil || !b.reserve(p.Name()) || simpleTypeName(p.Type()) != opt.Name().Text() || !ast.IsFunctionTypeNode(cb.Type()) || cb.Type().TypeParameterList() != nil || len(cb.Type().Parameters()) != 1 {
		return false
	}
	arg := cb.Type().Parameters()[0]
	types := alternatives(cb.Type().Type())
	if !plainParameter(arg) || arg.Initializer() != nil || !localIdentifier(arg.Name()) || simpleTypeName(arg.Type()) == "" || b.named(arg.Type()) != b.ctx || len(types) != 2 || simpleTypeName(types[0]) != "Response" || simpleTypeName(taskArg(types[1], "Promise")) != "Response" {
		return false
	}
	if opt.Type().Kind != ast.KindTypeLiteral || len(opt.Type().Members()) != 2 {
		return false
	}
	ms := opt.Type().Members()
	if !errorProperty(ms[0], false) || ms[0].Type().Kind != ast.KindNumberKeyword || !errorProperty(ms[1], true) || simpleTypeName(ms[1].Type()) != cb.Name().Text() || ms[0].Name().Text() == ms[1].Name().Text() {
		return false
	}
	ns := fn.Body().Statements()
	fail, limit := indexedConst(ns[0]), indexedConst(ns[1])
	if fail == nil || simpleTypeName(fail.Type()) != cb.Name().Text() || fail.Initializer() == nil || !b.reserve(fail.Name()) || limit == nil || limit.Type() != nil || limit.Initializer() == nil || !b.reserve(limit.Name()) {
		return false
	}
	b.reject, b.cap = fail.Name().Text(), limit.Name().Text()
	op := streamOp(fail.Initializer(), ast.KindBarBarToken)
	access := func(e, m *ast.Node) bool {
		return memberOf(e, ast.KindIdentifier) && hasName(e.Expression(), p.Name().Text()) && hasName(e.Name(), m.Name().Text())
	}
	if op == nil || !access(op.Left, ms[1]) || !access(limit.Initializer(), ms[0]) || !ast.IsParenthesizedExpression(op.Right) || !b.failure(op.Right.Expression(), msg) {
		return false
	}
	return b.handler(ns[2], fn.Parent.Name().Text())
}
func (b *bodyScope) failure(fn *ast.Node, msg string) bool {
	if !walkArrow(fn, 0) || fn.Type() != nil || !(taskBlock{file: b.home}).arrow(fn) || !ast.IsBlock(fn.Body()) || len(fn.Body().Statements()) != 2 {
		return false
	}
	ns := fn.Body().Statements()
	res := indexedConst(ns[0])
	if res == nil || res.Type() != nil || !b.reserve(res.Name()) || res.Initializer() == nil || !ast.IsNewExpression(res.Initializer()) || !ast.IsThrowStatement(ns[1]) || ns[1].Expression() == nil || !ast.IsNewExpression(ns[1].Expression()) {
		return false
	}
	create, fail := res.Initializer(), ns[1].Expression()
	if !hasName(create.Expression(), "Response") || !ast.IsIdentifier(fail.Expression()) {
		return false
	}
	for _, x := range []*ast.Node{create, fail} {
		if x.TypeArgumentList() != nil || len(x.Arguments()) != 2 || !ast.IsObjectLiteralExpression(x.Arguments()[1]) || len(x.Arguments()[1].Properties()) != 1 {
			return false
		}
	}
	status := create.Arguments()[1].Properties()[0]
	if !hasName(create.Arguments()[0], msg) || !ast.IsPropertyAssignment(status) || !hasName(status.Name(), "status") {
		return false
	}
	if _, ok := decimalInteger(recordProperty(status)); !ok {
		return false
	}
	prop := fail.Arguments()[1].Properties()[0]
	value := recordProperty(prop)
	code, ok := decimalInteger(fail.Arguments()[0])
	cls := b.resolve(b.home, fail.Expression().Text(), true)
	if !ok || value == nil || !hasName(value, res.Name().Text()) || !ast.IsIdentifier(prop.Name()) || cls == nil || !ast.IsClassDeclaration(cls) || !onlyModifier(cls, ast.KindExportKeyword) || cls.TypeParameterList() != nil {
		return false
	}
	var ctor *ast.Node
	for _, m := range cls.Members() {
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
	a, z := ctor.Parameters()[0], ctor.Parameters()[1]
	domain := numberUnion{b.classLinks, code, map[*ast.Node]numberMembership{}}
	if !chainParam(a) || !chainParam(z) || domain.contains(a.Type(), 0) != presentNumber || simpleTypeName(z.Type()) == "" {
		return false
	}
	opt := b.named(z.Type())
	if opt == nil || !ast.IsTypeAliasDeclaration(opt) || opt.TypeParameterList() != nil || opt.Type().Kind != ast.KindTypeLiteral || ast.GetSourceFileOfNode(opt).Locals["Response"] != nil {
		return false
	}
	found := false
	for _, m := range opt.Type().Members() {
		if !errorProperty(m, true) {
			return false
		}
		if hasName(m.Name(), prop.Name().Text()) {
			if found || simpleTypeName(m.Type()) != "Response" {
				return false
			}
			found = true
		}
	}
	return found
}
