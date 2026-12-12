package main

import "github.com/microsoft/typescript-go/internal/ast"

// Contextual instantiation uses the same type argument for the expected
// interface, the new class and every element of the constructor's array.
func (l classLinks) instance(expr, target *ast.Node, depth int) bool {
	if depth >= 12 || !ast.IsNewExpression(expr) || expr.TypeArgumentList() != nil || !ast.IsIdentifier(expr.Expression()) || expr.ArgumentList() == nil {
		return false
	}
	d := l.resolve(l.home, expr.Expression().Text(), true)
	if d == nil || !ast.IsClassDeclaration(d) || len(d.TypeParameters()) != 1 || d.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil || ast.HasSyntacticModifier(d, ast.ModifierFlagsAbstract) || len(ast.GetExtendsHeritageClauseElements(d)) != 0 {
		return false
	}
	param := d.TypeParameters()[0].Name().Text()
	impl := ast.GetImplementsHeritageClauseElements(d)
	if len(impl) != 1 || !l.applied(impl[0], target, param) || target.AsInterfaceDeclaration().HeritageClauses != nil || len(target.Members()) == 0 {
		return false
	}
	var ctor *ast.Node
	methods := map[string]*ast.Node{}
	for _, m := range d.Members() {
		if ast.IsConstructorDeclaration(m) {
			if ctor != nil || !plainConstructor(m) {
				return false
			}
			ctor = m
		} else if m.Name() != nil && ast.IsIdentifier(m.Name()) {
			name := m.Name().Text()
			if methods[name] != nil {
				return false
			}
			methods[name] = m
		}
	}
	for _, want := range target.Members() {
		if want.Name() == nil || !ast.IsIdentifier(want.Name()) || want.Type() == nil {
			return false
		}
		actual := methods[want.Name().Text()]
		if actual == nil || actual.Modifiers() != nil {
			return false
		}
		switch want.Kind {
		case ast.KindPropertySignature:
			if !ast.IsPropertyDeclaration(actual) || actual.QuestionToken() != nil || !l.sameType(want.Type(), actual.Type(), target.TypeParameters()[0].Name().Text(), param) {
				return false
			}
		case ast.KindMethodSignature:
			if ast.IsPropertyDeclaration(actual) {
				if !l.specializedMethod(target, want, actual, param) {
					return false
				}
			} else if !ast.IsMethodDeclaration(actual) || actual.QuestionToken() != nil || !l.signature(target, want, actual, param, 0) {
				return false
			}
		default:
			return false
		}
	}
	if ctor == nil || len(ctor.Parameters()) == 0 {
		return len(expr.Arguments()) == 0
	}
	if len(ctor.Parameters()) != 1 || len(expr.Arguments()) != 1 {
		return false
	}
	arg := ctor.Parameters()[0]
	value := expr.Arguments()[0]
	if !plainParameter(arg) || arg.Type().Kind != ast.KindTypeLiteral || len(arg.Type().Members()) != 1 || !ast.IsObjectLiteralExpression(value) || len(value.Properties()) != 1 {
		return false
	}
	prop, item := arg.Type().Members()[0], value.Properties()[0]
	if !ast.IsPropertySignatureDeclaration(prop) || !ast.IsIdentifier(prop.Name()) || prop.Type() == nil || prop.Type().Kind != ast.KindArrayType || !l.applied(prop.Type().AsArrayTypeNode().ElementType, target, param) || !ast.IsPropertyAssignment(item) || !hasName(item.Name(), prop.Name().Text()) || !ast.IsArrayLiteralExpression(item.Initializer()) {
		return false
	}
	entries := item.Initializer().Elements()
	if len(entries) == 0 {
		return false
	}
	for _, e := range entries {
		if !l.instance(e, target, depth+1) {
			return false
		}
	}
	return true
}

func (l classLinks) applied(t, d *ast.Node, param string) bool {
	return l.named(t) == d && len(t.TypeArguments()) == 1 && simpleTypeName(t.TypeArguments()[0]) == param
}

func (l classLinks) sameType(a, b *ast.Node, x, y string) bool {
	if a == nil || b == nil || a.Kind != b.Kind {
		return false
	}
	switch a.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindVoidKeyword:
		return true
	case ast.KindTypeReference:
		if simpleTypeName(a) == x {
			return simpleTypeName(b) == y
		}
		d := l.named(a)
		return d != nil && l.applied(a, d, x) && l.applied(b, d, y)
	}
	return false
}

func (l classLinks) signature(target, want, actual *ast.Node, param string, start int) bool {
	if len(want.TypeParameters()) != 0 || len(actual.TypeParameters()) != 2*start || len(want.Parameters())+start != len(actual.Parameters()) {
		return false
	}
	expected := target.TypeParameters()[0].Name().Text()
	for i, arg := range want.Parameters() {
		other := actual.Parameters()[i+start]
		if !plainParameter(arg) || !plainParameter(other) || arg.Name().Text() == "this" || other.Name().Text() == "this" || !l.sameType(arg.Type(), other.Type(), expected, param) {
			return false
		}
	}
	return want.Type().Kind == ast.KindVoidKeyword || l.sameType(want.Type(), actual.Type(), expected, param)
}

// For a property declared as typeof fn<I<T>, T>, verify fn's explicit
// receiver and both arguments before comparing the remaining signature.
func (l classLinks) specializedMethod(target, want, actual *ast.Node, param string) bool {
	t := actual.Type()
	if actual.QuestionToken() != nil || t == nil || t.Kind != ast.KindTypeQuery || len(t.TypeArguments()) != 2 || !l.applied(t.TypeArguments()[0], target, param) || simpleTypeName(t.TypeArguments()[1]) != param {
		return false
	}
	name := t.AsTypeQueryNode().ExprName
	if !ast.IsIdentifier(name) || actual.Initializer() == nil || !hasName(actual.Initializer(), name.Text()) {
		return false
	}
	fn := l.resolve(ast.GetSourceFileOfNode(t), name.Text(), true)
	if fn == nil || !ast.IsFunctionDeclaration(fn) || len(fn.TypeParameters()) != 2 || len(fn.Parameters()) == 0 {
		return false
	}
	recv, v := fn.TypeParameters()[0], fn.TypeParameters()[1]
	first := fn.Parameters()[0]
	bound := recv.AsTypeParameterDeclaration().Constraint
	return bound != nil && v.AsTypeParameterDeclaration().Constraint == nil && l.applied(bound, target, v.Name().Text()) && hasName(first.Name(), "this") && simpleTypeName(first.Type()) == recv.Name().Text() && l.signature(target, want, fn, v.Name().Text(), 1)
}
