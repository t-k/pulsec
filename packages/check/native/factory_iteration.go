package main

import "github.com/microsoft/typescript-go/internal/ast"

// Infer the callback's argument order from the container signature.
// Map entries bind key first, but the callback receives the value first.
func (s *factoryScope) iteration(d *ast.Node) bool {
	fn := d.Initializer()
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.Type() != nil || !ast.IsBlock(fn.Body()) || len(fn.Parameters()) != 2 {
		return false
	}
	a, b := fn.Parameters()[0], fn.Parameters()[1]
	if !plainParameter(a) || a.Initializer() != nil || !localIdentifier(a.Name()) || !guardParam(b) || !ast.IsTypeReferenceNode(a.Type()) || !ast.IsFunctionTypeNode(b.Type()) {
		return false
	}
	id := a.Type().AsTypeReferenceNode().TypeName
	cb := b.Type()
	if !ast.IsIdentifier(id) || !s.builtinType(id.Text()) || cb.TypeParameterList() != nil || cb.Type().Kind != ast.KindBooleanKeyword {
		return false
	}
	kind := id.Text()
	count := 2
	switch kind {
	case "Set":
		count = 1
	case "Map":
	case "Record":
		if !s.symbols.names.utilities || !s.symbols.names.globals.unmodified("PropertyKey") || !s.symbols.names.globals.unmodified("Reflect") || s.links.home.Locals["Reflect"] != nil || s.links.home.Locals["PropertyKey"] != nil {
			return false
		}
	default:
		return false
	}
	args := a.Type().TypeArguments()
	ps := fn.TypeParameters()
	if len(ps) != count || len(args) != count || len(cb.Parameters()) != count || a.Type().TypeArgumentList().HasTrailingComma() {
		return false
	}
	for i, p := range ps {
		name := p.Name().Text()
		param := p.AsTypeParameterDeclaration()
		if !publicName(name) || name == kind || name == "PropertyKey" || p.Modifiers() != nil || param.DefaultType != nil || simpleTypeName(args[i]) != name || i > 0 && hasName(ps[0].Name(), name) {
			return false
		}
		if kind == "Record" && i == 0 {
			if simpleTypeName(param.Constraint) != "PropertyKey" {
				return false
			}
		} else if param.Constraint != nil {
			return false
		}
		j := i
		if kind == "Map" {
			j = 1 - i
		}
		arg := cb.Parameters()[j]
		if !guardParam(arg) || simpleTypeName(arg.Type()) != name || j > 0 && hasName(cb.Parameters()[0].Name(), arg.Name().Text()) {
			return false
		}
	}
	it := iterationScope{kind: kind, source: a.Name().Text(), predicate: b.Name().Text(), first: ps[0].Name().Text(), last: ps[count-1].Name().Text()}
	if it.source == it.predicate || it.source == "Reflect" || it.predicate == "Reflect" || !it.body(fn.Body().AsBlock().Statements.Nodes) {
		return false
	}
	s.iterations[d.Name().Text()] = kind
	return true
}

type iterationScope struct {
	kind, source, predicate, first, last string
}

func factoryCall(n *ast.Node, receiver, member string, count int) bool {
	return plainViewCall(n, count) && memberOf(n.Expression(), ast.KindIdentifier) && hasName(n.Expression().Expression(), receiver) && hasName(n.Expression().Name(), member)
}
func factoryBoolean(n *ast.Node, k ast.Kind) bool {
	return ast.IsReturnStatement(n) && n.Expression() != nil && n.Expression().Kind == k
}
func (it iterationScope) body(nodes []*ast.Node) bool {
	iterable := it.source
	if it.kind == "Record" {
		if len(nodes) != 3 || !ast.IsVariableStatement(nodes[0]) || nodes[0].Modifiers() != nil {
			return false
		}
		d := dictionaryConst(nodes[0].AsVariableStatement().DeclarationList)
		if d == nil || d.Type() != nil || !factoryCall(d.Initializer(), "Reflect", "ownKeys", 1) || !hasName(d.Initializer().Arguments()[0], it.source) {
			return false
		}
		iterable = d.Name().Text()
		if iterable == "Reflect" || iterable == it.source || iterable == it.predicate {
			return false
		}
		nodes = nodes[1:]
	}
	if len(nodes) != 2 || nodes[0].Kind != ast.KindForOfStatement || !factoryBoolean(nodes[1], ast.KindTrueKeyword) {
		return false
	}
	loop := nodes[0].AsForInOrOfStatement()
	list := loop.Initializer
	if loop.AwaitModifier != nil || !ast.IsBlock(loop.Statement) || !ast.IsVariableDeclarationList(list) || list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst {
		return false
	}
	ds := list.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	item := ds.Nodes[0]
	if item.Type() != nil || item.Initializer() != nil || item.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	body := loop.Statement.AsBlock().Statements.Nodes
	if len(body) != 2 || !ast.IsIfStatement(body[0]) || !factoryBoolean(body[1], ast.KindFalseKeyword) {
		return false
	}
	test := body[0].AsIfStatement()
	if test.ElseStatement != nil || test.ThenStatement.Kind != ast.KindContinueStatement || test.ThenStatement.AsContinueStatement().Label != nil {
		return false
	}
	key := item.Name()
	call := test.Expression
	if !ast.IsCallExpression(call) || !hasName(call.Expression(), it.predicate) {
		return false
	}
	args := call.Arguments()
	fresh := func(id *ast.Node) bool {
		return localIdentifier(id) && id.Text() != it.source && id.Text() != it.predicate && id.Text() != iterable
	}
	if it.kind == "Map" {
		if !factoryCall(loop.Expression, it.source, "entries", 0) || !plainViewCall(call, 2) || !ast.IsArrayBindingPattern(key) || len(key.Elements()) != 2 {
			return false
		}
		for i, el := range key.Elements() {
			if !ast.IsBindingElement(el) || !fresh(el.Name()) || el.AsBindingElement().DotDotDotToken != nil || el.Initializer() != nil || !hasName(args[1-i], el.Name().Text()) {
				return false
			}
		}
		return args[0].Text() != args[1].Text()
	}
	if !hasName(loop.Expression, iterable) || !fresh(key) {
		return false
	}
	if it.kind == "Set" {
		return plainViewCall(call, 1) && hasName(args[0], key.Text())
	}
	castKey := func(n *ast.Node) bool {
		return ast.IsAsExpression(n) && simpleTypeName(n.Type()) == it.first && hasName(n.Expression(), key.Text())
	}
	if !plainViewCall(call, 2) || !castKey(args[0]) || !ast.IsAsExpression(args[1]) || simpleTypeName(args[1].Type()) != it.last || !ast.IsElementAccessExpression(args[1].Expression()) {
		return false
	}
	access := args[1].Expression().AsElementAccessExpression()
	return access.QuestionDotToken == nil && hasName(access.Expression, it.source) && castKey(access.ArgumentExpression)
}
