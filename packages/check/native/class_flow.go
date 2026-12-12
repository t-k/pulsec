package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

type classModel struct {
	classGlobals *globalValues
	links        classLinks
	node         bool
	fields       map[string]*classBinding
}
type classBinding struct {
	typ         classType
	ready, read bool
}

func classFlowModule(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, names standardNames, node bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 64 || !ast.IsClassDeclaration(nodes[len(nodes)-1]) || !names.exclude || names.globals == nil || !names.globals.iterable || p.Options().GetEmitScriptTarget() < core.ScriptTargetES2015 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || node && p.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, key := range []string{"Uint8Array", "Promise", "PromiseLike", "Array", "TypeError", "TypeErrorConstructor"} {
		if f.Locals[key] != nil || !names.globals.unmodified(key) {
			return false
		}
	}
	cls := nodes[len(nodes)-1]
	if !onlyModifier(cls, ast.KindExportKeyword) || cls.Name() == nil || !localIdentifier(cls.Name()) || cls.TypeParameterList() != nil {
		return false
	}
	scope := exportScope{program: p, file: f, augmented: augmented, node: node, locals: map[string]publicBinding{}}
	s := classModel{names.globals, classLinks{p, f, augmented, map[string]bool{}}, node, map[string]*classBinding{}}
	seen := map[string]bool{}
	imports := nodes[:len(nodes)-1]
	derived := cls.AsClassDeclaration().HeritageClauses != nil
	if derived {
		imports = imports[:len(imports)-1]
	}
	if !scope.importGroup(imports) || derived && !s.inherited(nodes[len(nodes)-2], cls, seen, scope.locals) {
		return false
	}
	if _, collision := scope.locals[cls.Name().Text()]; collision {
		return false
	}
	var ctor *ast.Node
	var methods []*ast.Node
	for _, m := range cls.Members() {
		switch m.Kind {
		case ast.KindPropertyDeclaration:
			if !ast.IsPrivateIdentifier(m.Name()) || m.Modifiers() != nil || m.QuestionToken() != nil || m.Name().Text() == "#constructor" {
				return false
			}
			t := s.annotation(m.Type())
			if t.kind == 0 || t.optional || t.promise || t.kind == classVoid || s.fields[m.Name().Text()] != nil {
				return false
			}
			ready := m.PostfixToken() != nil
			if m.Initializer() != nil {
				if ready || !s.tupleInitializer(t, m.Initializer()) {
					return false
				}
				ready = true
			}
			s.fields[m.Name().Text()] = &classBinding{typ: t, ready: ready}
		case ast.KindConstructor:
			if ctor != nil || !plainConstructor(m) {
				return false
			}
			ctor = m
		case ast.KindMethodDeclaration:
			if !ast.IsIdentifier(m.Name()) || seen[m.Name().Text()] || m.Name().Text() == "then" || m.PostfixToken() != nil || m.TypeParameterList() != nil || m.Body() == nil || m.AsMethodDeclaration().AsteriskToken != nil {
				return false
			}
			seen[m.Name().Text()] = true
			methods = append(methods, m)
		default:
			return false
		}
	}
	if len(s.fields) == 0 || derived && ctor != nil || !derived && (ctor == nil || !s.method(ctor, true)) {
		return false
	}
	for _, v := range s.fields {
		if !v.ready {
			return false
		}
	}
	for _, m := range methods {
		if !s.method(m, false) {
			return false
		}
	}
	for _, v := range s.fields {
		if !v.read {
			return false
		}
	}
	for key := range scope.locals {
		if !s.links.used[key] {
			return false
		}
	}
	return true
}

type classBody struct {
	*classModel
	vars  map[string]*classBinding
	async bool
}

func (s *classModel) method(fn *ast.Node, ctor bool) bool {
	b := classBody{s, map[string]*classBinding{}, onlyModifier(fn, ast.KindAsyncKeyword)}
	if fn.Modifiers() != nil && !b.async {
		return false
	}
	optional := false
	for _, p := range fn.Parameters() {
		if p.Modifiers() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || optional && p.QuestionToken() == nil {
			return false
		}
		optional = p.QuestionToken() != nil
		t := s.annotation(p.Type())
		t.optional = t.optional || optional
		if !b.bind(p.Name(), t) {
			return false
		}
	}
	var result classType
	if !ctor {
		if fn.Type() == nil {
			return false
		}
		if b.async {
			result = s.annotation(fn.Type())
			if !result.promise || result.optional || result.kind == 0 {
				return false
			}
			result.promise = false
		} else if ast.IsThisTypeNode(fn.Type()) {
			result = classType{kind: classThis}
		} else {
			return false
		}
	}
	stmts := fn.Body().AsBlock().Statements.Nodes
	if !ctor && (len(stmts) == 0 || !ast.IsReturnStatement(stmts[len(stmts)-1])) {
		return false
	}
	for i, n := range stmts {
		switch n.Kind {
		case ast.KindIfStatement:
			if ctor || !b.patch(n.AsIfStatement()) {
				return false
			}
		case ast.KindExpressionStatement:
			e := n.Expression()
			if ast.IsCallExpression(e) {
				if b.call(e, 0).kind != classVoid {
					return false
				}
			} else if !ast.IsBinaryExpression(e) || !b.assign(e.AsBinaryExpression()) {
				return false
			}
		case ast.KindVariableStatement:
			if !b.declare(n) {
				return false
			}
		case ast.KindReturnStatement:
			if ctor || i != len(stmts)-1 || n.Expression() == nil {
				return false
			}
			got := b.expr(n.Expression(), 0)
			if b.async {
				got.promise = false
			}
			if !s.accepts(result, got) {
				return false
			}
		default:
			return false
		}
	}
	for _, v := range b.vars {
		if !v.read {
			return false
		}
	}
	return true
}

func (b classBody) bind(id *ast.Node, t classType) bool {
	if !localIdentifier(id) || t.kind == 0 || t.kind == classVoid || b.vars[id.Text()] != nil || b.links.home.Locals[id.Text()] != nil || id.Text() == "TypeError" {
		return false
	}
	b.vars[id.Text()] = &classBinding{typ: t, ready: true}
	return true
}

// Bind type-only namespaces separately from runtime imports.
func (scope *exportScope) importGroup(nodes []*ast.Node) bool {
	for _, n := range nodes {
		if !ast.IsImportDeclaration(n) || n.Modifiers() != nil {
			return false
		}
		imp := n.AsImportDeclaration()
		if imp.ImportClause == nil {
			return false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.NamedBindings != nil && ast.IsNamespaceImport(clause.NamedBindings) {
			if clause.PhaseModifier != ast.KindTypeKeyword || imp.Attributes != nil || clause.Name() != nil || scope.target(imp.ModuleSpecifier, true) == nil || !scope.bind(clause.NamedBindings.Name(), false) {
				return false
			}
		} else if !scope.addImport(imp) {
			return false
		}
	}
	return true
}
