package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b formatScope) destructure(d *ast.Node) bool {
	v := d.Initializer()
	if b.ctx == nil || !memberOf(v, ast.KindIdentifier) || !hasName(v.Expression(), b.context) || len(d.Name().Elements()) == 0 {
		return false
	}
	owner := b.getter(b.ctx, v.Name().Text())
	if owner == nil || !ast.IsClassDeclaration(owner) {
		return false
	}
	for _, e := range d.Name().Elements() {
		if !ast.IsBindingElement(e) || e.AsBindingElement().PropertyName != nil || e.AsBindingElement().DotDotDotToken != nil || e.Initializer() != nil || !b.bindValue(e.Name(), localString) {
			return false
		}
		found := false
		for _, m := range owner.Members() {
			if m.Kind == ast.KindGetAccessor && m.Modifiers() == nil && hasName(m.Name(), e.Name().Text()) && m.Type() != nil && m.Type().Kind == ast.KindStringKeyword {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	b.reads[b.context] = true
	return true
}
func (b formatScope) environment(id, x *ast.Node) bool {
	if !memberOf(x, ast.KindIdentifier) || !hasName(x.Expression(), b.context) || b.home.Locals[id.Text()] == nil {
		return false
	}
	fn := b.resolve(b.home, id.Text(), true)
	if fn == nil || !ast.IsFunctionDeclaration(fn) || !onlyModifier(fn, ast.KindExportKeyword) || fn.TypeParameterList() != nil || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.Type() == nil || fn.Type().Kind != ast.KindBooleanKeyword || len(fn.Parameters()) != 1 {
		return false
	}
	p := fn.Parameters()[0]
	if !chainParam(p) || p.Type().Kind != ast.KindObjectKeyword {
		return false
	}
	for _, m := range b.ctx.Members() {
		if !ast.IsPropertyDeclaration(m) || m.Modifiers() != nil || !hasName(m.Name(), x.Name().Text()) || m.Type() == nil || m.QuestionToken() != nil {
			continue
		}
		t := m.Type()
		if t.Kind == ast.KindIndexedAccessType {
			t = t.AsIndexedAccessTypeNode().ObjectType
		}
		return b.options != "" && simpleTypeName(t) == b.options
	}
	return false
}
func (b formatScope) callback(alias, stmt *ast.Node) bool {
	if alias.Modifiers() != nil || alias.TypeParameterList() != nil || !publicName(alias.Name().Text()) || !b.reserve(alias.Name()) || !ast.IsFunctionTypeNode(alias.Type()) || alias.Type().TypeParameterList() != nil || alias.Type().Type().Kind != ast.KindVoidKeyword || alias.Type().ParameterList().HasTrailingComma() || len(alias.Type().Parameters()) != 2 {
		return false
	}
	a, z := alias.Type().Parameters()[0], alias.Type().Parameters()[1]
	if !plainParameter(a) || !localIdentifier(a.Name()) || a.Type().Kind != ast.KindStringKeyword || a.Initializer() != nil || !errorParameterRest(z) || localAnnotation(z.Type()) != localStrings || hasName(z.Name(), a.Name().Text()) {
		return false
	}
	if !onlyModifier(stmt, ast.KindExportKeyword) {
		return false
	}
	fn := forwardArrow(dictionaryConst(stmt.AsVariableStatement().DeclarationList))
	if fn == nil || !b.reserve(fn.Parent.Name()) || len(fn.Parameters()) != 1 || !b.arrow(fn) {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || !b.reserve(p.Name()) || simpleTypeName(p.Type()) != alias.Name().Text() || p.Initializer() == nil || !memberOf(p.Initializer(), ast.KindIdentifier) || !hasName(p.Initializer().Expression(), "console") || !hasName(p.Initializer().Name(), "log") {
		return false
	}
	b.ctx = b.callbackContext(fn.Type())
	if b.ctx == nil || !b.contextDefaults(fn.Type(), b.ctx) {
		return false
	}
	handler := b.named(fn.Type())
	actual := handler.Type().Parameters()[0].Type().TypeArguments()
	if len(actual) == 0 {
		return false
	}
	for _, v := range handler.TypeParameters() {
		if hasName(v.Name(), simpleTypeName(actual[0])) && v.AsTypeParameterDeclaration().DefaultType.Kind == ast.KindAnyKeyword {
			b.options = b.ctx.TypeParameters()[0].Name().Text()
		}
	}
	ret := fn.Body().Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.TypeParameterList() != nil || cb.Type() != nil || cb.AsFunctionExpression().AsteriskToken != nil || cb.Name() != nil && !hasName(cb.Name(), fn.Parent.Name().Text()) || len(cb.Parameters()) != 2 {
		return false
	}
	for _, arg := range cb.Parameters() {
		if !errorParameter(arg) || arg.Type() != nil || arg.QuestionToken() != nil || arg.Initializer() != nil || !b.reserve(arg.Name()) {
			return false
		}
	}
	b.context, b.next = cb.Parameters()[0].Name().Text(), cb.Parameters()[1].Name().Text()
	print, next := false, false
	for _, s := range cb.Body().Statements() {
		if ast.IsVariableStatement(s) {
			if !b.declare(s) {
				return false
			}
			continue
		}
		if !ast.IsExpressionStatement(s) {
			return false
		}
		x := s.Expression()
		if ast.IsAwaitExpression(x) && plainViewCall(x.Expression(), 0) && hasName(x.Expression().Expression(), b.next) {
			next = true
			continue
		}
		if !plainViewCall(x, 1) || !hasName(x.Expression(), p.Name().Text()) || b.expr(x.Arguments()[0], 0) != localString {
			return false
		}
		print = true
	}
	return print && next && b.reads[b.context] && b.complete()
}
func errorParameterRest(p *ast.Node) bool {
	return p.Modifiers() == nil && localIdentifier(p.Name()) && p.QuestionToken() == nil && p.Initializer() == nil && p.AsParameterDeclaration().DotDotDotToken != nil
}
