package main

import "github.com/microsoft/typescript-go/internal/ast"

// A predicate over an abstract constructor only needs the instance type.
// It does not instantiate the class or require a concrete constructor.
func factoryConstructorType(d *ast.Node) bool {
	if d == nil || d.TypeParameterList() != nil {
		return false
	}
	t := d.Type()
	if t.Kind != ast.KindConstructorType || t.Modifiers() != nil && !onlyModifier(t, ast.KindAbstractKeyword) || t.TypeParameterList() != nil || len(t.Parameters()) != 1 || t.ParameterList().HasTrailingComma() || t.Type().Kind != ast.KindAnyKeyword {
		return false
	}
	p := t.Parameters()[0]
	return p.Modifiers() == nil && p.AsParameterDeclaration().DotDotDotToken != nil && p.QuestionToken() == nil && p.Initializer() == nil && localIdentifier(p.Name()) && p.Type() != nil && p.Type().Kind == ast.KindArrayType && p.Type().AsArrayTypeNode().ElementType.Kind == ast.KindAnyKeyword
}

func (s *factoryScope) instancePredicate(fn *ast.Node) bool {
	if fn.Type() != nil || fn.AsFunctionDeclaration().AsteriskToken != nil || len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != 1 || !s.symbols.names.exclude || !s.symbols.names.globals.unmodified("InstanceType") || s.links.home.Locals["InstanceType"] != nil {
		return false
	}
	p, arg := fn.TypeParameters()[0], fn.Parameters()[0]
	key := p.Name().Text()
	tp := p.AsTypeParameterDeclaration()
	if !publicName(key) || key == "InstanceType" || p.Modifiers() != nil || tp.DefaultType != nil || !factoryConstructorType(s.aliases[simpleTypeName(tp.Constraint)]) || simpleTypeName(tp.Constraint) == key || !guardParam(arg) || simpleTypeName(arg.Type()) != key {
		return false
	}
	pred := factoryReturn(fn)
	if pred == nil || !ast.IsArrowFunction(pred) || pred.Modifiers() != nil || pred.TypeParameterList() != nil || len(pred.Parameters()) != 1 || !ast.IsBinaryExpression(pred.Body()) {
		return false
	}
	value := pred.Parameters()[0]
	if !guardParam(value) || value.Type().Kind != ast.KindUnknownKeyword || value.Name().Text() == arg.Name().Text() {
		return false
	}
	target := factoryPredicate(pred)
	if target == nil || !ast.IsTypeReferenceNode(target) || !hasName(target.AsTypeReferenceNode().TypeName, "InstanceType") || len(target.TypeArguments()) != 1 || target.TypeArgumentList().HasTrailingComma() || simpleTypeName(target.TypeArguments()[0]) != key {
		return false
	}
	test := pred.Body().AsBinaryExpression()
	return test.OperatorToken.Kind == ast.KindInstanceOfKeyword && hasName(test.Left, value.Name().Text()) && hasName(test.Right, arg.Name().Text())
}
