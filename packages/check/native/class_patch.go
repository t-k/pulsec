package main

import "github.com/microsoft/typescript-go/internal/ast"

// A truthy guard applies only to the tested tuple slot. Keep the narrowed
// view local to the copy and require the write back to use the same slot.
func (b classBody) patch(stmt *ast.IfStatement) bool {
	if stmt.ElseStatement != nil || !ast.IsBlock(stmt.ThenStatement) || !ast.IsBinaryExpression(stmt.Expression) || !b.classGlobals.unmodified("Object") || b.links.program.Options().NoPropertyAccessFromIndexSignature.IsTrue() {
		return false
	}
	cond := stmt.Expression.AsBinaryExpression()
	if cond.OperatorToken.Kind != ast.KindAmpersandAmpersandToken || !b.flagTest(cond.Right, 0) || !ast.IsElementAccessExpression(cond.Left) {
		return false
	}
	slot := cond.Left.AsElementAccessExpression()
	if !ast.IsIdentifier(slot.Expression) || !ast.IsNumericLiteral(slot.ArgumentExpression) || slot.QuestionDotToken != nil {
		return false
	}
	typ := b.expr(cond.Left, 0)
	if typ.kind != classNamed || !typ.optional || typ.promise || !ast.IsInterfaceDeclaration(typ.decl) {
		return false
	}
	matches := func(n *ast.Node) bool {
		if !ast.IsElementAccessExpression(n) {
			return false
		}
		e := n.AsElementAccessExpression()
		return e.QuestionDotToken == nil && hasName(e.Expression, slot.Expression.Text()) && ast.IsNumericLiteral(e.ArgumentExpression) && e.ArgumentExpression.Text() == slot.ArgumentExpression.Text()
	}
	nodes := stmt.ThenStatement.AsBlock().Statements.Nodes
	if len(nodes) < 3 {
		return false
	}
	d := indexedConst(nodes[0])
	if d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsObjectLiteralExpression(d.Initializer()) || b.vars[d.Name().Text()] != nil || b.links.home.Locals[d.Name().Text()] != nil {
		return false
	}
	props := d.Initializer().Properties()
	if len(props) != 1 || !ast.IsSpreadAssignment(props[0]) || !matches(props[0].Expression()) {
		return false
	}
	fields := b.openProperties(typ.decl)
	if fields == nil {
		return false
	}
	for _, n := range nodes[1 : len(nodes)-1] {
		if !ast.IsIfStatement(n) {
			return false
		}
		guard := n.AsIfStatement()
		if guard.ElseStatement != nil || !b.flagTest(guard.Expression, 0) {
			return false
		}
		op := classWrite(guard.ThenStatement)
		if op == nil || !ast.IsPropertyAccessExpression(op.Left) || op.Left.AsPropertyAccessExpression().QuestionDotToken != nil || !hasName(op.Left.Expression(), d.Name().Text()) || !ast.IsIdentifier(op.Left.Name()) || objectMemberName(op.Left.Name().Text()) || fields[op.Left.Name().Text()] || !ast.IsCallExpression(op.Right) || b.call(op.Right, 0) != (classType{kind: classUnknown}) {
			return false
		}
	}
	write := classWrite(nodes[len(nodes)-1])
	return write != nil && matches(write.Left) && hasName(write.Right, d.Name().Text())
}

func classWrite(n *ast.Node) *ast.BinaryExpression {
	if !ast.IsExpressionStatement(n) || !ast.IsBinaryExpression(n.Expression()) {
		return nil
	}
	x := n.Expression().AsBinaryExpression()
	if x.OperatorToken.Kind != ast.KindEqualsToken {
		return nil
	}
	return x
}

func (b classBody) flagTest(n *ast.Node, depth int) bool {
	if depth > 16 {
		return false
	}
	if ast.IsParenthesizedExpression(n) {
		return b.flagTest(n.Expression(), depth+1)
	}
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		return op.OperatorToken.Kind == ast.KindBarBarToken && b.flagTest(op.Left, depth+1) && b.flagTest(op.Right, depth+1)
	}
	return b.field(n) != nil && b.expr(n, 0) == (classType{kind: classBool})
}

func objectMemberName(key string) bool {
	switch key {
	case "constructor", "__proto__", "valueOf", "toString", "toLocaleString", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable":
		return true
	}
	return false
}

// Only fresh keys of an unrestricted string index can receive unknown.
// Include all inherited declarations in the exclusion set.
func (b classBody) openProperties(d *ast.Node) map[string]bool {
	fields := map[string]bool{}
	index := false
	for range 8 {
		if d == nil || !ast.IsInterfaceDeclaration(d) || d.TypeParameterList() != nil {
			return nil
		}
		for _, m := range d.Members() {
			if ast.IsPropertySignatureDeclaration(m) && ast.IsIdentifier(m.Name()) {
				fields[m.Name().Text()] = true
				continue
			}
			if index || !ast.IsIndexSignatureDeclaration(m) || m.Modifiers() != nil || m.Type() == nil || m.Type().Kind != ast.KindUnknownKeyword || len(m.Parameters()) != 1 || !plainParameter(m.Parameters()[0]) || m.Parameters()[0].Type().Kind != ast.KindStringKeyword {
				return nil
			}
			index = true
		}
		if d.AsInterfaceDeclaration().HeritageClauses == nil && index {
			return fields
		}
		bases := ast.GetExtendsHeritageClauseElements(d)
		if len(bases) != 1 || !ast.IsTypeReferenceNode(bases[0]) || bases[0].TypeArgumentList() != nil {
			return nil
		}
		d = b.namedType(bases[0])
	}
	return nil
}

func (s *classModel) tupleInitializer(t classType, n *ast.Node) bool {
	if !ast.IsArrayLiteralExpression(n) || len(n.Elements()) != 1 || !ast.IsNonNullExpression(n.Elements()[0]) || !hasName(n.Elements()[0].Expression(), "undefined") || s.links.home.Locals["undefined"] != nil {
		return false
	}
	slots := t.tuple()
	if len(slots) == 0 {
		return false
	}
	for _, slot := range slots[1:] {
		if slot.QuestionToken() == nil {
			return false
		}
	}
	return true
}

func classLiteralArgument(typ, arg *ast.Node) bool {
	if typ == nil || typ.Kind != ast.KindUnionType || !ast.IsStringLiteral(arg) {
		return false
	}
	match := false
	for _, part := range typ.AsUnionTypeNode().Types.Nodes {
		if part.Kind != ast.KindLiteralType || !ast.IsStringLiteral(part.AsLiteralTypeNode().Literal) {
			return false
		}
		match = match || part.AsLiteralTypeNode().Literal.Text() == arg.Text()
	}
	return match
}
