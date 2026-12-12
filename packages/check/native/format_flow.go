package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
	"maps"
	"strings"
)

type formatFunc struct {
	args   []localType
	result localType
}
type formatScope struct {
	headerFlow
	funcs   map[string]formatFunc
	enum    string
	members map[string]bool
	vars    map[string]localType
	reads   map[string]bool
	options string
}

func (b formatScope) child() formatScope {
	b.vars = maps.Clone(b.vars)
	b.names = maps.Clone(b.names)
	return b
}
func (b formatScope) bindValue(id *ast.Node, k localType) bool {
	if k == 0 || !b.reserve(id) {
		return false
	}
	b.vars[id.Text()] = k
	b.reads[id.Text()] = false
	return true
}
func (b formatScope) complete() bool {
	for k := range b.vars {
		if !b.reads[k] {
			return false
		}
	}
	return true
}
func formatModule(l classLinks, n standardNames) bool {
	f, g := l.home, n.globals
	ns := f.Statements.Nodes
	if len(ns) < 4 || len(ns) > 32 || !ast.IsVariableStatement(ns[len(ns)-1]) || !ast.IsTypeAliasDeclaration(ns[len(ns)-2]) || g == nil || !n.exclude || !g.iterable || !g.promiseConstructor || l.program.Options().ErasableSyntaxOnly.IsTrue() || l.program.Options().GetEmitScriptTarget() < core.ScriptTargetES2017 || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	i := 0
	for i < len(ns) && ast.IsImportDeclaration(ns[i]) {
		i++
	}
	if i == 0 || i >= len(ns)-2 || !ast.IsEnumDeclaration(ns[i]) || !safeModuleText(strings.NewReplacer("\\d", "d", "\\x1b", "X").Replace(f.Text())) {
		return false
	}
	imports := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}}
	if !imports.importGroup(ns[:i]) {
		return false
	}
	l.used = map[string]bool{}
	b := formatScope{headerFlow: headerFlow{raceScope: raceScope{classLinks: l, names: map[string]bool{}}}, funcs: map[string]formatFunc{}, members: map[string]bool{}, vars: map[string]localType{}, reads: map[string]bool{}}
	if !g.domInterface("Response") || g.dom["console"] == nil || g.dom["Console"] == nil {
		return false
	}
	for _, key := range []string{"Date", "DateConstructor", "Math", "Array", "String", "RegExp", "RegExpConstructor", "Promise", "PromiseLike"} {
		if !g.unmodified(key) || f.Locals[key] != nil {
			return false
		}
		b.names[key] = true
	}
	for _, key := range []string{"console", "Response"} {
		if f.Locals[key] != nil {
			return false
		}
		b.names[key] = true
	}
	for k := range imports.locals {
		b.names[k] = true
	}
	en := ns[i]
	if en.Modifiers() != nil || !b.reserve(en.Name()) || !publicName(en.Name().Text()) {
		return false
	}
	b.enum = en.Name().Text()
	for _, m := range en.AsEnumDeclaration().Members.Nodes {
		if !ast.IsIdentifier(m.Name()) || m.Initializer() == nil || !ast.IsStringLiteral(m.Initializer()) || b.members[m.Name().Text()] || objectMemberName(m.Name().Text()) {
			return false
		}
		b.members[m.Name().Text()] = true
	}
	for _, stmt := range ns[i+1 : len(ns)-2] {
		d := indexedConst(stmt)
		if d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) || !b.reserve(d.Name()) || !b.helper(d.Name().Text(), d.Initializer()) {
			return false
		}
	}
	if !b.callback(ns[len(ns)-2], ns[len(ns)-1]) || !b.reads[b.enum] {
		return false
	}
	for k := range b.funcs {
		if !b.reads[k] {
			return false
		}
	}
	for k := range imports.locals {
		if !b.used[k] {
			return false
		}
	}
	return true
}

// Infer local functions in declaration order. An unresolved forward call
// cannot use the signature of a helper currently being inferred.
func (b formatScope) helper(name string, fn *ast.Node) bool {
	if fn.TypeParameterList() != nil || fn.Modifiers() != nil || fn.Type() != nil || !ast.IsBlock(fn.Body()) || !(taskBlock{file: b.home}).arrow(fn) {
		return false
	}
	b = b.child()
	sig := formatFunc{}
	for _, p := range fn.Parameters() {
		k := localAnnotation(p.Type())
		if !plainParameter(p) || p.Initializer() != nil || k != localNumber && k != localStrings && k != localString && k != localBoolean || !b.bindValue(p.Name(), k) {
			return false
		}
		sig.args = append(sig.args, k)
	}
	ns := fn.Body().Statements()
	if len(ns) == 0 || !ast.IsReturnStatement(ns[len(ns)-1]) {
		return false
	}
	for _, s := range ns[:len(ns)-1] {
		if ast.IsIfStatement(s) {
			if !b.cases(s) {
				return false
			}
			sig.result = localString
		} else if !b.declare(s) {
			return false
		}
	}
	k := b.expr(ns[len(ns)-1].Expression(), 0)
	if k == 0 || sig.result != 0 && sig.result != k || !b.complete() {
		return false
	}
	sig.result = k
	b.funcs[name] = sig
	return true
}
func (b formatScope) cases(n *ast.Node) bool {
	cond, block := bodyBranch(n)
	if cond == nil || b.expr(cond, 0) != localBoolean || len(block.Statements()) != 1 || !ast.IsSwitchStatement(block.Statements()[0]) {
		return false
	}
	sw := block.Statements()[0].AsSwitchStatement()
	if !ast.IsBinaryExpression(sw.Expression) || b.expr(sw.Expression, 0) != localNumber {
		return false
	}
	for _, cs := range sw.CaseBlock.AsCaseBlock().Clauses.Nodes {
		if cs.Kind != ast.KindCaseClause || len(cs.Statements()) != 1 || !ast.IsReturnStatement(cs.Statements()[0]) || b.expr(cs.Statements()[0].Expression(), 0) != localString {
			return false
		}
		if _, ok := decimalInteger(cs.Expression()); !ok {
			return false
		}
	}
	return true
}
func (b formatScope) declare(stmt *ast.Node) bool {
	if d := indexedConst(stmt); d != nil {
		return d.Type() == nil && b.bindValue(d.Name(), b.expr(d.Initializer(), 0))
	}
	if !ast.IsVariableStatement(stmt) || stmt.Modifiers() != nil {
		return false
	}
	list := stmt.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if d.Type() != nil || d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	if ast.IsObjectBindingPattern(d.Name()) {
		return b.destructure(d)
	}
	if !ast.IsArrayBindingPattern(d.Name()) || !ast.IsArrayLiteralExpression(d.Initializer()) || len(d.Name().Elements()) != len(d.Initializer().Elements()) || b.program.Options().NoUncheckedIndexedAccess.IsTrue() {
		return false
	}
	for i, e := range d.Name().Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !ast.IsStringLiteral(d.Initializer().Elements()[i]) || !b.bindValue(e.Name(), localString) {
			return false
		}
	}
	return true
}
