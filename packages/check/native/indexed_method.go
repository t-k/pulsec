package main

import "github.com/microsoft/typescript-go/internal/ast"

// Resolve the indexed method and the receiver constraint to the same
// interface before contextually typing the replacement function.
func indexedMethod(l classLinks, names standardNames) bool {
	f := l.home
	ns := f.Statements.Nodes
	if len(ns) < 3 || !ast.IsFunctionDeclaration(ns[len(ns)-1]) {
		return false
	}
	fn := ns[len(ns)-1]
	g := names.globals
	if fn.Name() == nil || !localIdentifier(fn.Name()) || !onlyModifier(fn, ast.KindExportKeyword) || len(fn.TypeParameters()) != 2 || len(fn.Parameters()) != 3 || fn.Body() == nil || fn.AsFunctionDeclaration().AsteriskToken != nil || !names.utilities || g == nil || !g.string2015 || !g.array2022 || l.program.Options().NoUncheckedIndexedAccess.IsTrue() || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	for _, key := range []string{"Object", "Array", "String", "Record", "RegExp", "RegExpMatchArray", "Symbol"} {
		if f.Locals[key] != nil || !g.unmodified(key) {
			return false
		}
	}
	l.used = map[string]bool{}
	i := 0
	for ast.IsImportDeclaration(ns[i]) {
		i++
	}
	if i == 0 || !l.imports(ns[:i]) {
		return false
	}
	s := indexedScope{l, 512}
	env := indexedEnv{map[string]*indexedType{}, map[string]bool{}}
	for _, n := range ns[i : len(ns)-1] {
		if !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		switch n.Kind {
		case ast.KindTypeAliasDeclaration:
			key := delegateParam(n)
			if key == "" || key == "Record" || key == "RegExp" || !publicName(n.Name().Text()) || !s.expand(n.Type(), key).usesParam() {
				return false
			}
		case ast.KindVariableStatement:
			d := dictionaryConst(n.AsVariableStatement().DeclarationList)
			if d == nil || d.Initializer() == nil || !ast.IsArrayLiteralExpression(d.Initializer()) || len(d.Initializer().AsArrayLiteralExpression().Elements.Nodes) != 0 {
				return false
			}
			t := s.expand(d.Type(), "")
			if t == nil || t.kind != ast.KindArrayType {
				return false
			}
			env.vars[d.Name().Text()] = t
			env.read[d.Name().Text()] = true
		default:
			return false
		}
	}
	for _, sym := range f.Locals {
		if len(sym.Declarations) != 1 {
			return false
		}
	}
	a, b := fn.TypeParameters()[0], fn.TypeParameters()[1]
	rp, tp := a.Name().Text(), b.Name().Text()
	for _, k := range []string{rp, tp} {
		if !publicName(k) || f.Locals[k] != nil || k == "Record" || k == "RegExp" {
			return false
		}
	}
	bound := a.AsTypeParameterDeclaration().Constraint
	api := s.named(bound)
	if rp == tp || a.Modifiers() != nil || b.Modifiers() != nil || a.AsTypeParameterDeclaration().DefaultType != nil || b.AsTypeParameterDeclaration().DefaultType != nil || b.AsTypeParameterDeclaration().Constraint != nil || api == nil || !ast.IsInterfaceDeclaration(api) || api.AsInterfaceDeclaration().HeritageClauses != nil || !s.applied(bound, api, tp) || bound.TypeArgumentList().HasTrailingComma() {
		return false
	}
	ps := fn.Parameters()
	if !plainParameter(ps[0]) || ps[0].Initializer() != nil || !hasName(ps[0].Name(), "this") || simpleTypeName(ps[0].Type()) != rp || !indexParams(ps[1:]) {
		return false
	}
	want := s.expand(fn.Type(), tp)
	body := fn.Body().AsBlock().Statements.Nodes
	if want == nil || len(body) != 4 {
		return false
	}
	table, d := indexedConst(body[0]), indexedConst(body[1])
	if table == nil || d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsAsExpression(d.Initializer()) || !plainViewCall(table.Initializer(), 0) {
		return false
	}
	prop := table.Initializer().Expression()
	if !memberOf(prop, ast.KindParenthesizedExpression) {
		return false
	}
	obj := prop.Expression().Expression()
	if !ast.IsAsExpression(obj) || obj.Type().Kind != ast.KindAnyKeyword || obj.Expression().Kind != ast.KindThisKeyword {
		return false
	}
	typ := s.expand(table.Type(), tp)
	if typ == nil || typ.kind != ast.KindTypeReference {
		return false
	}
	rhs := d.Initializer()
	if rhs.Type().Kind != ast.KindIndexedAccessType || !ast.IsParenthesizedExpression(rhs.Expression()) {
		return false
	}
	sel := rhs.Type().AsIndexedAccessTypeNode()
	if !s.applied(sel.ObjectType, api, tp) || sel.ObjectType.TypeArgumentList().HasTrailingComma() || !errorLiteral(sel.IndexType) {
		return false
	}
	member := sel.IndexType.AsLiteralTypeNode().Literal.Text()
	key := delegateParam(api)
	if key == "" || key == "Record" || key == "RegExp" {
		return false
	}
	found := false
	for _, m := range api.Members() {
		if m.Name() == nil || !ast.IsIdentifier(m.Name()) {
			return false
		}
		if m.Name().Text() != member {
			continue
		}
		if found || !ast.IsMethodSignatureDeclaration(m) || m.Modifiers() != nil || m.QuestionToken() != nil || m.TypeParameterList() != nil || !indexParams(m.Parameters()) || !want.same(s.expand(m.Type(), key)) {
			return false
		}
		found = true
	}
	if !found || !ast.IsReturnStatement(body[3]) {
		return false
	}
	result := body[3].Expression()
	assign := errorAssign(body[2], member)
	if assign == nil || !hasName(assign, d.Name().Text()) || !plainViewCall(result, 2) || !hasName(result.Expression(), d.Name().Text()) {
		return false
	}
	for j, p := range ps[1:] {
		if !hasName(result.Arguments()[j], p.Name().Text()) || f.Locals[p.Name().Text()] != nil {
			return false
		}
	}
	for _, local := range []*ast.Node{table, d} {
		k := local.Name().Text()
		if f.Locals[k] != nil && !hasName(fn.Name(), k) || hasName(ps[1].Name(), k) || hasName(ps[2].Name(), k) {
			return false
		}
	}
	if table.Name().Text() == d.Name().Text() {
		return false
	}
	env.vars[table.Name().Text()] = typ
	for k, used := range l.used {
		if used {
			continue
		}
		v := s.resolve(f, k, true)
		if v == nil || !ast.IsVariableDeclaration(v) || v.Type() != nil || v.Initializer() == nil || dictionaryConst(v.Parent) != v {
			return false
		}
		init := v.Initializer()
		if ast.IsAsExpression(init) && ast.IsConstAssertion(init) && init.Type().TypeArgumentList() == nil {
			init = init.Expression()
		}
		if !ast.IsStringLiteral(init) || !indexLiteral(init.Text()) {
			return false
		}
		env.vars[k] = indexString
	}
	if !s.callback(rhs.Expression().Expression(), env, want, tp) {
		return false
	}
	for k := range env.vars {
		if !env.read[k] {
			return false
		}
	}
	return true
}

func indexParams(ps []*ast.Node) bool {
	return len(ps) == 2 && guardParam(ps[0]) && guardParam(ps[1]) && ps[0].Name().Text() != ps[1].Name().Text() && ps[0].Type().Kind == ast.KindStringKeyword && ps[1].Type().Kind == ast.KindStringKeyword
}
