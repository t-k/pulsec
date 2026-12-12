package main

import "github.com/microsoft/typescript-go/internal/ast"

// Verify both assignments before exposing the factory result. In the
// Array.isArray branch the global predicate intersects the value with
// any[]. The scalar branch must fit the array's element type on its own.
type arrayBuilder struct {
	classLinks
	tag, props, key, output, callee, element string
	result                                   *ast.Node
}

func arrayFactory(l classLinks, names standardNames) bool {
	f := l.home
	ns := f.Statements.Nodes
	if len(ns) < 2 || len(ns) > 32 || !ast.IsFunctionDeclaration(ns[len(ns)-1]) || !names.exclude || names.globals == nil || !names.globals.iterable || l.program.Options().NoPropertyAccessFromIndexSignature.IsTrue() || l.program.Options().ExactOptionalPropertyTypes.IsTrue() || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(f.Text()) {
		return false
	}
	fn := ns[len(ns)-1]
	if !onlyModifier(fn, ast.KindExportKeyword) || fn.Name() == nil || !localIdentifier(fn.Name()) || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 3 || fn.Body() == nil || simpleTypeName(fn.Type()) == "" {
		return false
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, locals: map[string]publicBinding{}, exports: map[string]bool{}}
	reserved := map[string]bool{}
	for _, key := range []string{"Array", "ArrayConstructor", "Record", "Function", "Object"} {
		if f.Locals[key] != nil || !names.globals.unmodified(key) {
			return false
		}
		reserved[key] = true
	}
	if !scope.publish(fn.Name().Text()) {
		return false
	}
	for _, n := range ns[:len(ns)-1] {
		if n.Modifiers() != nil {
			return false
		}
		if ast.IsImportDeclaration(n) {
			if !scope.addImport(n.AsImportDeclaration()) {
				return false
			}
		} else if !ast.IsExportDeclaration(n) || n.AsExportDeclaration().ModuleSpecifier == nil || n.AsExportDeclaration().ExportClause == nil || !scope.addExport(n.AsExportDeclaration()) {
			return false
		}
	}
	for k := range scope.locals {
		reserved[k] = true
	}
	fresh := func(id *ast.Node) bool {
		if !localIdentifier(id) || reserved[id.Text()] {
			return false
		}
		reserved[id.Text()] = true
		return true
	}
	if !fresh(fn.Name()) {
		return false
	}
	args := fn.Parameters()
	for i, p := range args {
		if !chainParam(p) || p.Initializer() != nil || (p.QuestionToken() != nil) != (i == 2) || !fresh(p.Name()) {
			return false
		}
	}
	props := recordValue(args[1].Type())
	if !tagUnion(args[0].Type()) || props == nil || props.Kind != ast.KindUnknownKeyword || args[2].Type().Kind != ast.KindStringKeyword {
		return false
	}
	l.used = map[string]bool{}
	b := arrayBuilder{classLinks: l, tag: args[0].Name().Text(), props: args[1].Name().Text(), key: args[2].Name().Text(), result: l.named(fn.Type())}
	if b.result == nil || !ast.IsClassDeclaration(b.result) || b.result.TypeParameterList() != nil {
		return false
	}
	stmts := fn.Body().AsBlock().Statements.Nodes
	if len(stmts) != 4 || !ast.IsVariableStatement(stmts[0]) || stmts[0].Modifiers() != nil || !ast.IsIfStatement(stmts[1]) || !ast.IsReturnStatement(stmts[3]) || stmts[3].Expression() == nil {
		return false
	}
	list := stmts[0].AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if !fresh(d.Name()) || d.Initializer() != nil || d.AsVariableDeclaration().ExclamationToken != nil || simpleTypeName(d.Type()) != simpleTypeName(fn.Type()) {
		return false
	}
	b.output = d.Name().Text()
	if !hasName(stmts[3].Expression(), b.output) || !b.writeKey(classWrite(stmts[2])) || !b.choose(stmts[1].AsIfStatement(), fresh) {
		return false
	}
	for k := range scope.locals {
		if !l.used[k] {
			return false
		}
	}
	return true
}

func tagUnion(t *ast.Node) bool {
	if t.Kind != ast.KindUnionType || ast.GetSourceFileOfNode(t).Locals["Function"] != nil {
		return false
	}
	parts := t.AsUnionTypeNode().Types.Nodes
	return len(parts) == 2 && parts[0].Kind == ast.KindStringKeyword && simpleTypeName(parts[1]) == "Function"
}

func (b arrayBuilder) writeKey(op *ast.BinaryExpression) bool {
	if op == nil || !memberOf(op.Left, ast.KindIdentifier) || !hasName(op.Left.Expression(), b.output) || !hasName(op.Right, b.key) {
		return false
	}
	for _, m := range b.result.Members() {
		if ast.IsPropertyDeclaration(m) && m.Modifiers() == nil && hasName(m.Name(), op.Left.Name().Text()) && m.QuestionToken() != nil && m.Type() != nil && m.Type().Kind == ast.KindStringKeyword {
			return true
		}
	}
	return false
}

func (b *arrayBuilder) choose(c *ast.IfStatement, fresh func(*ast.Node) bool) bool {
	if !ast.IsBinaryExpression(c.Expression) || !ast.IsBlock(c.ThenStatement) || c.ElseStatement == nil || !ast.IsBlock(c.ElseStatement) {
		return false
	}
	test := c.Expression.AsBinaryExpression()
	neg := func(n *ast.Node) bool {
		return ast.IsPrefixUnaryExpression(n) && n.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken
	}
	if test.OperatorToken.Kind != ast.KindBarBarToken || !neg(test.Left) || !neg(test.Right) || !hasName(test.Left.AsPrefixUnaryExpression().Operand, b.props) {
		return false
	}
	paren := test.Right.AsPrefixUnaryExpression().Operand
	if !ast.IsParenthesizedExpression(paren) || !ast.IsBinaryExpression(paren.Expression()) {
		return false
	}
	check := paren.Expression().AsBinaryExpression()
	if check.OperatorToken.Kind != ast.KindInKeyword || !ast.IsStringLiteral(check.Left) || objectMemberName(check.Left.Text()) || !hasName(check.Right, b.props) {
		return false
	}
	yes, no := c.ThenStatement.AsBlock().Statements.Nodes, c.ElseStatement.AsBlock().Statements.Nodes
	if len(yes) != 1 || len(no) != 2 {
		return false
	}
	empty, choice := classWrite(yes[0]), classWrite(no[1])
	if empty == nil || choice == nil || !hasName(empty.Left, b.output) || !hasName(choice.Left, b.output) || !plainViewCall(empty.Right, 3) || !ast.IsIdentifier(empty.Right.Expression()) || !ast.IsConditionalExpression(choice.Right) {
		return false
	}
	b.callee = empty.Right.Expression().Text()
	if !b.signature() || !b.call(empty.Right, 0) {
		return false
	}
	value := indexedConst(no[0])
	if value == nil || value.Type() != nil || !fresh(value.Name()) || value.Initializer() == nil || !ast.IsAsExpression(value.Initializer()) {
		return false
	}
	cast := value.Initializer()
	if !memberOf(cast.Expression(), ast.KindIdentifier) || !hasName(cast.Expression().Expression(), b.props) || cast.Expression().Name().Text() != check.Left.Text() || cast.Type().Kind != ast.KindUnionType {
		return false
	}
	parts := cast.Type().AsUnionTypeNode().Types.Nodes
	if len(parts) != 2 || parts[0].Kind != ast.KindStringKeyword || simpleTypeName(parts[1]) == "" {
		return false
	}
	alias := b.named(parts[1])
	if alias == nil || !ast.IsTypeAliasDeclaration(alias) || alias.TypeParameterList() != nil || alias.Type().Kind != ast.KindIntersectionType || alias.Type().AsIntersectionTypeNode().Types.Nodes[0].Kind != ast.KindStringKeyword {
		return false
	}
	b.element = value.Name().Text()
	expr := choice.Right.AsConditionalExpression()
	return factoryCall(expr.Condition, "Array", "isArray", 1) && hasName(expr.Condition.Arguments()[0], b.element) && b.call(expr.WhenTrue, 1) && b.call(expr.WhenFalse, 2)
}

func (b arrayBuilder) call(n *ast.Node, mode int) bool {
	if !plainViewCall(n, 3) || !hasName(n.Expression(), b.callee) || !hasName(n.Arguments()[0], b.tag) || !hasName(n.Arguments()[1], b.props) {
		return false
	}
	arg := n.Arguments()[2]
	if mode == 1 {
		return hasName(arg, b.element)
	}
	return ast.IsArrayLiteralExpression(arg) && (mode == 0 && len(arg.Elements()) == 0 || mode == 2 && len(arg.Elements()) == 1 && hasName(arg.Elements()[0], b.element))
}

func (b arrayBuilder) signature() bool {
	decl := b.resolve(b.home, b.callee, true)
	if decl == nil || !ast.IsVariableDeclaration(decl) || decl.Type() != nil || decl.Initializer() == nil || !ast.IsArrowFunction(decl.Initializer()) {
		return false
	}
	fn := decl.Initializer()
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 3 || simpleTypeName(fn.Type()) == "" || b.named(fn.Type()) != b.result {
		return false
	}
	args := fn.Parameters()
	for _, p := range args {
		if !plainParameter(p) || hasName(p.Name(), "this") || p.Initializer() != nil {
			return false
		}
	}
	if !tagUnion(args[0].Type()) || simpleTypeName(args[1].Type()) == "" || args[2].Type().Kind != ast.KindArrayType {
		return false
	}
	props := b.named(args[1].Type())
	if props == nil || !ast.IsTypeAliasDeclaration(props) || props.TypeParameterList() != nil || ast.GetSourceFileOfNode(props).Locals["Record"] != nil {
		return false
	}
	rec := recordValue(props.Type())
	item := args[2].Type().AsArrayTypeNode().ElementType
	if rec == nil || rec.Kind != ast.KindAnyKeyword || simpleTypeName(item) == "" {
		return false
	}
	union := b.named(item)
	if union == nil || !ast.IsTypeAliasDeclaration(union) || union.TypeParameterList() != nil || union.Type().Kind != ast.KindUnionType {
		return false
	}
	for _, t := range union.Type().AsUnionTypeNode().Types.Nodes {
		if t.Kind == ast.KindStringKeyword {
			return true
		}
	}
	return false
}
