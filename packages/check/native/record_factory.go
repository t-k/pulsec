package main

import (
	"maps"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

type recordFactory struct {
	classLinks
	recordEnv
	base                *ast.Node
	fields              map[string]*ast.Node
	output, input, omit string
	makers              map[string]*ast.Node
	called              map[string]bool
}

func recordFactoryModule(l classLinks, names standardNames, node bool) bool {
	f := l.home
	ns := f.Statements.Nodes
	if len(ns) < 6 || len(ns) > 80 || !ast.IsFunctionDeclaration(ns[len(ns)-1]) || (!ast.IsVariableStatement(ns[len(ns)-2]) && !ast.IsFunctionDeclaration(ns[len(ns)-2])) || !ast.IsImportDeclaration(ns[0]) || !names.utilities || names.globals == nil || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.CommentDirectives) != 0 || !strings.Contains(f.Text(), "Omit") || !safeModuleText(f.Text()) || node && l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	for _, k := range []string{"Record", "Omit", "Pick", "Exclude", "PropertyKey", "Array", "undefined"} {
		if f.Locals[k] != nil || !names.globals.unmodified(k) {
			return false
		}
	}
	l.used = map[string]bool{}
	if ast.IsFunctionDeclaration(ns[len(ns)-2]) {
		return groupedRecords(l, names.globals, node)
	}
	imports := exportScope{program: l.program, file: f, augmented: l.augmented, node: node, locals: map[string]publicBinding{}}
	for len(ns) > 0 && ast.IsImportDeclaration(ns[0]) {
		if ns[0].Modifiers() != nil || !imports.addImport(ns[0].AsImportDeclaration()) {
			return false
		}
		ns = ns[1:]
	}
	if len(ns) < 4 || !ast.IsInterfaceDeclaration(ns[0]) || !ast.IsTypeAliasDeclaration(ns[1]) {
		return false
	}
	for _, sym := range f.Locals {
		if len(sym.Declarations) != 1 {
			return false
		}
	}
	r := recordFactory{classLinks: l, recordEnv: recordEnv{nil, names.globals, map[string]inferredField{}, map[string]bool{}}, makers: map[string]*ast.Node{}, called: map[string]bool{}}
	if !r.schema(ns[0], ns[1], imports.locals) {
		return false
	}
	for _, n := range ns[2 : len(ns)-2] {
		if n.Modifiers() != nil {
			return false
		}
		if ast.IsFunctionDeclaration(n) {
			if !r.maker(n) {
				return false
			}
			r.makers[n.Name().Text()] = n
		} else {
			d := indexedConst(n)
			if d == nil || d.Type() == nil || d.Type().Kind != ast.KindTupleType || d.Initializer() == nil || !ast.IsArrayLiteralExpression(d.Initializer()) || !r.sameRecordTuple(d.Type(), d.Type()) || !r.fits(d.Type(), d.Initializer(), 0) {
				return false
			}
			r.vars[d.Name().Text()] = inferredField{kind: ast.KindTupleType, tuple: d.Type()}
		}
	}
	reg := ns[len(ns)-2]
	if !onlyModifier(reg, ast.KindExportKeyword) {
		return false
	}
	d := dictionaryConst(reg.AsVariableStatement().DeclarationList)
	if d == nil || !r.registry(d) || !r.query(ns[len(ns)-1], d.Name().Text()) {
		return false
	}
	for k := range imports.locals {
		if !l.used[k] {
			return false
		}
	}
	for k := range r.vars {
		if !r.recordEnv.used[k] {
			return false
		}
	}
	return len(r.called) == len(r.makers)
}

func omittedField(t *ast.Node, source string) string {
	if t == nil || !ast.IsTypeReferenceNode(t) || !hasName(t.AsTypeReferenceNode().TypeName, "Omit") || len(t.TypeArguments()) != 2 || t.TypeArgumentList().HasTrailingComma() || simpleTypeName(t.TypeArguments()[0]) != source || !errorLiteral(t.TypeArguments()[1]) {
		return ""
	}
	return t.TypeArguments()[1].AsLiteralTypeNode().Literal.Text()
}

func (r *recordFactory) schema(d, a *ast.Node, imports map[string]publicBinding) bool {
	if !onlyModifier(d, ast.KindExportKeyword) || !publicName(d.Name().Text()) || d.TypeParameterList() != nil || d.AsInterfaceDeclaration().HeritageClauses == nil || len(d.AsInterfaceDeclaration().HeritageClauses.Nodes) != 1 || d.AsInterfaceDeclaration().HeritageClauses.Nodes[0].AsHeritageClause().Types.HasTrailingComma() || a.Modifiers() != nil || a.TypeParameterList() != nil || !publicName(a.Name().Text()) {
		return false
	}
	r.output, r.input = d.Name().Text(), a.Name().Text()
	r.omit = omittedField(a.Type(), r.output)
	r.base = r.singleBase(d, false)
	if r.omit == "" || r.base == nil || !ast.IsInterfaceDeclaration(r.base) || r.base.TypeParameterList() != nil || r.base.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	if imports[ast.GetHeritageClauseElementName(ast.GetExtendsHeritageClauseElements(d)[0]).Text()].value {
		return false
	}
	r.fields = recordFields(r.base.Members())
	key := r.fields[r.omit]
	if key == nil || key.QuestionToken() != nil || key.Type().Kind != ast.KindStringKeyword {
		return false
	}
	extra := recordFields(d.Members())
	if len(extra) == 0 {
		return false
	}
	for k, p := range extra {
		if r.fields[k] != nil || p.Type().Kind != ast.KindTypeLiteral {
			return false
		}
		fields := recordFields(p.Type().Members())
		if len(fields) == 0 {
			return false
		}
		for _, m := range fields {
			if recordScalar(m.Type()) == 0 {
				return false
			}
		}
		r.fields[k] = p
	}
	delete(r.fields, r.omit)
	return true
}

func (r *recordFactory) maker(fn *ast.Node) bool {
	if fn.Name() == nil || !localIdentifier(fn.Name()) || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.TypeParameterList() != nil || simpleTypeName(fn.Type()) != r.input || fn.Body() == nil {
		return false
	}
	e := recordEnv{r.group, r.globals, maps.Clone(r.vars), map[string]bool{}}
	seenOptional := false
	for _, p := range fn.Parameters() {
		if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || seenOptional && p.QuestionToken() == nil && p.Initializer() == nil {
			return false
		}
		optional := p.QuestionToken() != nil
		seenOptional = seenOptional || optional
		k := p.Name().Text()
		value := recordScalar(p.Type())
		if init := p.Initializer(); init != nil {
			if r.group == nil || p.Type() != nil || optional || init.Kind != ast.KindFalseKeyword {
				return false
			}
			value = ast.KindBooleanKeyword
		}
		if value == 0 || e.vars[k].kind != 0 || r.home.Locals[k] != nil {
			return false
		}
		e.vars[k] = inferredField{kind: value, optional: optional, source: p.Type()}
	}
	ns := fn.Body().AsBlock().Statements.Nodes
	if len(ns) == 0 {
		return false
	}
	for _, n := range ns[:len(ns)-1] {
		d := indexedConst(n)
		if d == nil || d.Type() != nil || d.Initializer() == nil {
			return false
		}
		k := d.Name().Text()
		v := e.infer(d.Initializer())
		if v.kind == 0 || v.optional || e.vars[k].kind != 0 || r.home.Locals[k] != nil {
			return false
		}
		e.vars[k] = v
	}
	last := ns[len(ns)-1]
	if !ast.IsReturnStatement(last) || last.Expression() == nil || !e.object(r.fields, last.Expression(), 0) {
		return false
	}
	for k := range e.vars {
		if _, global := r.vars[k]; global {
			if e.used[k] {
				r.recordEnv.used[k] = true
			}
		} else if !e.used[k] {
			return false
		}
	}
	return true
}
