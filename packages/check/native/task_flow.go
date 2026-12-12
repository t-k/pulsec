package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"maps"
	"strings"
)

type taskBlock struct {
	file                *ast.SourceFile
	vars                map[string]taskType
	used                map[string]bool
	member, param, self string
	arity               int
	mutable             map[string]bool
}

func (b taskBlock) child() taskBlock { b.vars = maps.Clone(b.vars); return b }
func (b taskBlock) bind(id *ast.Node, k taskType) bool {
	if !localIdentifier(id) || k == 0 {
		return false
	}
	key := id.Text()
	if _, ok := b.used[key]; ok {
		return false
	}
	b.vars[key] = k
	b.used[key] = false
	return true
}
func (b taskBlock) read(id *ast.Node) taskType {
	if !ast.IsIdentifier(id) {
		return 0
	}
	k := b.vars[id.Text()]
	if k != 0 {
		b.used[id.Text()] = true
	}
	return k
}
func (b taskBlock) arrow(fn *ast.Node) bool {
	tok := fn.AsArrowFunction().EqualsGreaterThanToken
	return tok != nil && !strings.ContainsAny(b.file.Text()[tok.Pos():tok.End()], "\r\n")
}
func taskModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 2 || len(ns) > 16 || !ast.IsInterfaceDeclaration(ns[len(ns)-2]) || !ast.IsVariableStatement(ns[len(ns)-1]) || !n.collection || g == nil || !g.iterable || !g.promiseConstructor || g.dom["setTimeout"] == nil || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	b := taskBlock{file: f, mutable: map[string]bool{}, vars: map[string]taskType{"Infinity": taskNumber}, used: map[string]bool{"setTimeout": true}}
	for _, k := range []string{"Set", "SetConstructor", "Promise", "PromiseConstructor", "PromiseLike", "Infinity", "Awaited"} {
		if !g.unmodified(k) {
			return false
		}
		b.used[k] = true
	}
	for _, s := range ns[:len(ns)-2] {
		d := indexedConst(s)
		if d == nil || d.Type() != nil || !b.bind(d.Name(), taskNumber) {
			return false
		}
		if _, ok := decimalInteger(d.Initializer()); !ok {
			return false
		}
	}
	it, stmt := ns[len(ns)-2], ns[len(ns)-1]
	if !onlyModifier(it, ast.KindExportKeyword) || !publicName(it.Name().Text()) || it.TypeParameterList() != nil || it.AsInterfaceDeclaration().HeritageClauses != nil || len(it.Members()) != 1 {
		return false
	}
	m := it.Members()[0]
	if !ast.IsMethodSignatureDeclaration(m) || m.Modifiers() != nil || m.QuestionToken() != nil || !ast.IsIdentifier(m.Name()) || objectMemberName(m.Name().Text()) || len(m.Parameters()) != 1 || taskSignature(m) == "" {
		return false
	}
	b.member = m.Name().Text()
	fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
	if fn == nil || !onlyModifier(stmt, ast.KindExportKeyword) || len(fn.Parameters()) != 1 || simpleTypeName(fn.Type()) != it.Name().Text() || !b.arrow(fn) {
		return false
	}
	for _, id := range []*ast.Node{it.Name(), fn.Parent.Name()} {
		if !localIdentifier(id) {
			return false
		}
		if _, ok := b.used[id.Text()]; ok {
			return false
		}
		b.used[id.Text()] = true
	}
	p := fn.Parameters()[0]
	if p.Modifiers() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || !ast.IsObjectBindingPattern(p.Name()) || !emptyLiteral(p.Initializer()) || p.Type() == nil || p.Type().Kind != ast.KindTypeLiteral {
		return false
	}
	fields := map[string]bool{}
	for _, v := range p.Type().Members() {
		if !errorProperty(v, true) || v.Type().Kind != ast.KindNumberKeyword || fields[v.Name().Text()] || objectMemberName(v.Name().Text()) {
			return false
		}
		fields[v.Name().Text()] = true
	}
	for _, e := range p.Name().Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !b.bind(e.Name(), taskNumber|taskOptional) || !fields[e.Name().Text()] {
			return false
		}
		b.mutable[e.Name().Text()] = true
	}
	if !b.block(fn.Body(), 0) {
		return false
	}
	for _, v := range b.used {
		if !v {
			return false
		}
	}
	return true
}
