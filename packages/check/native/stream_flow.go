package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"maps"
	"strings"
)

type streamScope struct {
	raceScope
	schema             *asyncSchema
	support, transform string
}

func streamModule(l classLinks, n standardNames, node bool) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 4 || len(ns) > 48 || !ast.IsFunctionDeclaration(ns[len(ns)-1]) || !strings.Contains(f.Text(), "CompressionStream") || g == nil || !g.errorOptions || !g.promiseConstructor || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || !g.iterable || !g.emptyErrorBase() || !n.exclude || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || node && l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	i := 0
	for i < len(ns) && ast.IsImportDeclaration(ns[i]) {
		i++
	}
	if i == 0 {
		return false
	}
	names := map[string]bool{}
	for _, k := range []string{"CompressionStream", "DecompressionStream", "ReadableStream", "WritableStream", "ReadableStreamDefaultReader", "WritableStreamDefaultWriter", "ReadableStreamReadResult", "ReadableStreamReadValueResult", "ReadableStreamReadDoneResult", "CompressionFormat", "BufferSource", "GenericTransformStream"} {
		if !g.domInterface(k) {
			return false
		}
		names[k] = true
	}
	for _, k := range []string{"globalThis", "undefined", "Infinity", "Uint8Array", "ArrayBuffer", "ArrayBufferLike", "Array", "Promise", "PromiseLike", "String", "Error", "ErrorConstructor"} {
		if !g.unmodified(k) {
			return false
		}
		names[k] = true
	}
	for k := range f.Locals {
		if names[k] {
			return false
		}
		names[k] = true
	}
	scope := exportScope{program: l.program, file: f, node: node, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !scope.importGroup(ns[:i]) {
		return false
	}
	l.used = map[string]bool{}
	s := streamScope{raceScope: raceScope{classLinks: l, names: names}, schema: &asyncSchema{classModel: classModel{links: l, node: node}, globals: g}}
	seen := map[string]bool{}
	wrappers := 0
	for _, fn := range ns[i:] {
		if !ast.IsFunctionDeclaration(fn) || fn.Name() == nil || !localIdentifier(fn.Name()) || seen[fn.Name().Text()] || fn.TypeParameterList() != nil || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.Body() == nil {
			return false
		}
		k := fn.Name().Text()
		seen[k] = true
		b := s
		b.names = maps.Clone(names)
		for _, p := range fn.Parameters() {
			if !errorParameter(p) || p.QuestionToken() != nil || !b.reserve(p.Name()) {
				return false
			}
		}
		switch {
		case fn.Modifiers() == nil:
			if s.support != "" || !b.available(fn) {
				return false
			}
			s.support = k
		case onlyModifier(fn, ast.KindExportKeyword):
			if !b.validate(fn) {
				return false
			}
		case onlyModifier(fn, ast.KindAsyncKeyword):
			if s.transform != "" || !b.collect(fn) {
				return false
			}
			s.transform = k
		default:
			mods := fn.ModifierNodes()
			if len(mods) != 2 || mods[0].Kind != ast.KindExportKeyword || mods[1].Kind != ast.KindAsyncKeyword || !b.wrapper(fn) {
				return false
			}
			wrappers++
		}
	}
	for k := range scope.locals {
		if !l.used[k] {
			return false
		}
	}
	return wrappers > 0
}
func streamBytes(n *ast.Node) bool { return simpleTypeName(n) == "Uint8Array" }
func (s streamScope) wrapper(fn *ast.Node) bool {
	ps, ns := fn.Parameters(), fn.Body().Statements()
	if !streamBytes(taskArg(fn.Type(), "Promise")) || len(ps) < 1 || len(ps) > 2 || !streamBytes(ps[0].Type()) || ps[0].Initializer() != nil || len(ps) == 2 && (ps[1].Type() == nil || ps[1].Type().Kind != ast.KindNumberKeyword || ps[1].Initializer() != nil) || len(ns) != 2 || !ast.IsExpressionStatement(ns[0]) || !ast.IsReturnStatement(ns[1]) {
		return false
	}
	check, call := ns[0].Expression(), ns[1].Expression()
	if !plainViewCall(check, 1) || !hasName(check.Expression(), s.support) || !ast.IsStringLiteral(check.Arguments()[0]) || !plainViewCall(call, len(ps)+1) || !hasName(call.Expression(), s.transform) {
		return false
	}
	ctor := call.Arguments()[0]
	key := check.Arguments()[0].Text()
	if key != "CompressionStream" && key != "DecompressionStream" || !ast.IsNewExpression(ctor) || !hasName(ctor.Expression(), key) || ctor.TypeArgumentList() != nil || len(ctor.Arguments()) != 1 || !ast.IsStringLiteral(ctor.Arguments()[0]) {
		return false
	}
	// Use the pinned DOM library's string literal domain.
	sym := s.schema.globals.dom["CompressionFormat"]
	if sym == nil || len(sym.Declarations) != 1 || !ast.IsTypeAliasDeclaration(sym.Declarations[0]) {
		return false
	}
	for j, p := range ps {
		if !hasName(call.Arguments()[j+1], p.Name().Text()) {
			return false
		}
	}
	for _, v := range alternatives(sym.Declarations[0].Type()) {
		if errorLiteral(v) && v.AsLiteralTypeNode().Literal.Text() == ctor.Arguments()[0].Text() {
			return true
		}
	}
	return false
}
