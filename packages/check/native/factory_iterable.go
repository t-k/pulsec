package main

import "github.com/microsoft/typescript-go/internal/ast"

// Resolve the intersection at the declaration site. A shadowed Iterable
// or a constrained type parameter changes the assignment obligation.
func (s *factoryScope) iterableResult(t *ast.Node, param string) bool {
	if !iteratorType(t, "", param, 1) {
		return false
	}
	d := s.links.named(t)
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.Type().Kind != ast.KindIntersectionType || ast.GetSourceFileOfNode(d).Locals["Iterable"] != nil {
		return false
	}
	key := delegateParam(d)
	parts := d.Type().AsIntersectionTypeNode().Types.Nodes
	return key != "" && key != "Iterable" && len(parts) == 2 && simpleTypeName(parts[0]) == key && iteratorType(parts[1], "Iterable", key, 1)
}

func iteratorType(t *ast.Node, key, param string, count int) bool {
	if t == nil || !ast.IsTypeReferenceNode(t) || len(t.TypeArguments()) != count || t.TypeArgumentList().HasTrailingComma() {
		return false
	}
	name := t.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(name) || name.Text() == param || key != "" && !hasName(name, key) {
		return false
	}
	args := t.TypeArguments()
	return simpleTypeName(args[0]) == param && (count < 2 || args[1].Kind == ast.KindVoidKeyword) && (count < 3 || args[2].Kind == ast.KindUndefinedKeyword)
}

func (s *factoryScope) iterable(fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != 1 || !factoryCall(fn.Body(), "Object", "assign", 2) {
		return false
	}
	p := fn.TypeParameters()[0]
	param := p.Name().Text()
	tp := p.AsTypeParameterDeclaration()
	if p.Modifiers() != nil || !publicName(param) || tp.DefaultType != nil || tp.Constraint == nil || tp.Constraint.Kind != ast.KindTypeLiteral || len(tp.Constraint.Members()) != 0 {
		return false
	}
	g := s.symbols.names.globals
	if !g.string2015 || !g.array2022 || !g.iterable || s.links.program.Options().NoUncheckedIndexedAccess.IsTrue() {
		return false
	}
	for _, key := range []string{"Object", "ObjectConstructor", "Array", "Iterable", "Iterator", "IteratorResult", "IteratorYieldResult", "IteratorReturnResult"} {
		if key == param || !g.unmodified(key) || s.links.home.Locals[key] != nil {
			return false
		}
	}
	a := fn.Parameters()[0]
	if !guardParam(a) || simpleTypeName(a.Type()) != param || !s.iterableResult(fn.Type(), param) {
		return false
	}
	arg := a.Name().Text()
	args := fn.Body().Arguments()
	if arg == "Object" || arg == "Symbol" || !hasName(args[0], arg) || !ast.IsObjectLiteralExpression(args[1]) || len(args[1].Properties()) != 1 {
		return false
	}
	method := args[1].Properties()[0]
	if !delegateMethod(method) || !ast.IsComputedPropertyName(method.Name()) || len(method.Parameters()) != 0 || !iteratorType(method.Type(), "Iterator", param, 3) {
		return false
	}
	id := method.Name().Expression()
	if !memberOf(id, ast.KindIdentifier) || !hasName(id.Expression(), "Symbol") || !hasName(id.Name(), "iterator") {
		return false
	}
	return s.iteratorBody(method.Body().AsBlock().Statements.Nodes, param, arg)
}

func (s *factoryScope) iteratorBody(nodes []*ast.Node, param, arg string) bool {
	if len(nodes) != 4 || !ast.IsVariableStatement(nodes[0]) || nodes[0].Modifiers() != nil || !ast.IsReturnStatement(nodes[3]) {
		return false
	}
	list := nodes[0].AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	index := ds.Nodes[0]
	if !localIdentifier(index.Name()) || index.AsVariableDeclaration().ExclamationToken != nil || index.Type() != nil || index.Initializer() == nil || !ast.IsNumericLiteral(index.Initializer()) || index.Initializer().Text() != "0" {
		return false
	}
	entry, items := tableConst(nodes[1]), tableConst(nodes[2])
	if entry == nil || items == nil || entry.Type() != nil || !factoryCall(entry.Initializer(), "Object", "assign", 3) {
		return false
	}
	args := entry.Initializer().Arguments()
	if !emptyLiteral(args[0]) || !hasName(args[1], arg) {
		return false
	}
	field := factoryMember(args[2])
	if field == nil || !ast.IsComputedPropertyName(field.Name()) || field.Initializer().Kind != ast.KindTrueKeyword {
		return false
	}
	symbol := field.Name().Expression()
	if !memberOf(symbol, ast.KindIdentifier) || s.namespaces[symbol.Expression().Text()] == nil || s.symbol(s.links.home, symbol) == nil {
		return false
	}
	seen := map[string]bool{"Object": true, "undefined": true, symbol.Expression().Text(): true}
	for _, name := range []string{arg, index.Name().Text(), entry.Name().Text(), items.Name().Text()} {
		if seen[name] {
			return false
		}
		seen[name] = true
	}
	if items.Type() == nil || items.Type().Kind != ast.KindArrayType || !iteratorType(items.Type().AsArrayTypeNode().ElementType, "IteratorResult", param, 2) || !ast.IsArrayLiteralExpression(items.Initializer()) {
		return false
	}
	values := items.Initializer().Elements()
	if len(values) != 2 || !iteratorEntry(values[0], entry.Name().Text(), ast.KindFalseKeyword) || !iteratorEntry(values[1], "undefined", ast.KindTrueKeyword) {
		return false
	}
	obj := factoryMember(nodes[3].Expression())
	if obj == nil {
		return false
	}
	next := propertyValue(obj, "next")
	return next != nil && walkArrow(next, 0) && next.Type() == nil && iteratorRead(next.Body(), items.Name().Text(), index.Name().Text())
}

func iteratorEntry(n *ast.Node, key string, done ast.Kind) bool {
	if !ast.IsObjectLiteralExpression(n) || len(n.Properties()) != 2 {
		return false
	}
	a, b := n.Properties()[0], n.Properties()[1]
	if ast.IsPropertyAssignment(a) && hasName(a.Name(), "done") {
		a, b = b, a
	}
	value, flag := propertyValue(a, "value"), propertyValue(b, "done")
	return value != nil && hasName(value, key) && flag != nil && flag.Kind == done
}

// The indexed read and the fallback must select elements of the same
// result array. The latter is nonempty and ends with the completion value.
func iteratorRead(n *ast.Node, array, index string) bool {
	if !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindQuestionQuestionToken || !ast.IsElementAccessExpression(op.Left) || !hasName(op.Left.Expression(), array) {
		return false
	}
	access := op.Left.AsElementAccessExpression()
	if access.QuestionDotToken != nil || !ast.IsPostfixUnaryExpression(access.ArgumentExpression) {
		return false
	}
	step := access.ArgumentExpression.AsPostfixUnaryExpression()
	if step.Operator != ast.KindPlusPlusToken || !hasName(step.Operand, index) {
		return false
	}
	last := op.Right
	if ast.IsNonNullExpression(last) {
		last = last.Expression()
	}
	if !factoryCall(last, array, "at", 1) {
		return false
	}
	i, ok := decimalInteger(last.Arguments()[0])
	return ok && i == -1
}
