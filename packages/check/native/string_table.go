package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// An indexed access over all keys of the same literal covers every value.
// No string union needs to be materialized to prove the Record assignment.
func tableSourceType(alias *ast.Node, name string) bool {
	t := alias.Type()
	if t.Kind != ast.KindIndexedAccessType {
		return false
	}
	a := t.AsIndexedAccessTypeNode()
	if !isKeyOf(a.IndexType) || a.ObjectType.Kind != ast.KindParenthesizedType {
		return false
	}
	for _, q := range []*ast.Node{a.ObjectType.Type(), a.IndexType.AsTypeOperatorNode().Type} {
		if q.Kind != ast.KindTypeQuery || q.TypeArgumentList() != nil || !hasName(q.AsTypeQueryNode().ExprName, name) {
			return false
		}
	}
	return true
}

func tableConst(n *ast.Node) *ast.Node {
	if !ast.IsVariableStatement(n) || n.Modifiers() != nil {
		return nil
	}
	d := dictionaryConst(n.AsVariableStatement().DeclarationList)
	if d == nil || !publicName(d.Name().Text()) || d.Initializer() == nil {
		return nil
	}
	return d
}

func stringTable(p localProgram, nodes []*ast.Node) bool {
	if len(nodes) != 6 || !ast.IsExportDeclaration(nodes[2]) || nodes[2].Modifiers() != nil || nodes[2].AsExportDeclaration().ModuleSpecifier != nil || !ast.IsTypeAliasDeclaration(nodes[3]) || !onlyModifier(nodes[3], ast.KindExportKeyword) || nodes[3].TypeParameterList() != nil || !p.globals.unmodified("Record") || p.file.Locals["Record"] != nil || p.file.Locals["undefined"] != nil {
		return false
	}
	alias, source, table := nodes[3], tableConst(nodes[4]), tableConst(nodes[5])
	if source == nil || table == nil || source.Type() != nil || !tableSourceType(alias, source.Name().Text()) || !hasName(table.Initializer(), source.Name().Text()) || simpleTypeName(recordValue(table.Type())) != alias.Name().Text() {
		return false
	}
	literal := source.Initializer()
	if !ast.IsAsExpression(literal) || !ast.IsConstAssertion(literal) || literal.Type().TypeArgumentList() != nil || !ast.IsObjectLiteralExpression(literal.Expression()) || len(literal.Expression().Properties()) == 0 {
		return false
	}
	keys := map[string]bool{}
	for _, prop := range literal.Expression().Properties() {
		if !plainDataField(prop) || !ast.IsIdentifier(prop.Name()) && !ast.IsStringLiteral(prop.Name()) || !ast.IsStringLiteral(prop.Initializer()) || keys[prop.Name().Text()] || prop.Name().Text() == "__proto__" {
			return false
		}
		keys[prop.Name().Text()] = true
	}
	exports := exportScope{locals: map[string]publicBinding{}, exports: map[string]bool{}}
	if !exports.bind(table.Name(), true) || !exports.bind(alias.Name(), false) || !exports.publish(alias.Name().Text()) || !exports.addExport(nodes[2].AsExportDeclaration()) || !exports.locals[table.Name().Text()].used {
		return false
	}
	for i, n := range nodes[:2] {
		if !ast.IsVariableStatement(n) || !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		d := dictionaryConst(n.AsVariableStatement().DeclarationList)
		fn := forwardArrow(d)
		if fn == nil || !exports.bind(d.Name(), true) || !exports.publish(d.Name().Text()) || !ast.IsBlock(fn.Body()) || localAnnotation(fn.Type()) != localString|localUndefined || len(fn.Parameters()) != 2-i {
			return false
		}
		arg := fn.Parameters()[0]
		if !guardParam(arg) || arg.Type().Kind != ast.KindStringKeyword || arg.Name().Text() == table.Name().Text() {
			return false
		}
		b := localBlock{program: p, vars: map[string]*localBinding{}, result: localString | localUndefined}
		if !b.bind(arg.Name(), &localBinding{kind: localString}) {
			return false
		}
		body := fn.Body().AsBlock().Statements.Nodes
		if i == 0 {
			dict := fn.Parameters()[1]
			value := recordValue(dict.Type())
			if !plainParameter(dict) || !validBinding(dict.Name().Text()) || dict.Name().Text() == table.Name().Text() || dict.Initializer() == nil || !hasName(dict.Initializer(), table.Name().Text()) || value == nil || value.Kind != ast.KindStringKeyword || !b.bind(dict.Name(), &localBinding{kind: localStringTable}) || !b.lookupTable(body) {
				return false
			}
		} else {
			if !b.bind(table.Name(), &localBinding{kind: localStringTable}) || !b.reverseTable(body) {
				return false
			}
		}
		if !b.usedSince(nil) {
			return false
		}
	}
	return true
}

func (b localBlock) lookupTable(body []*ast.Node) bool {
	if len(body) != 5 || !ast.IsIfStatement(body[2]) || !ast.IsReturnStatement(body[4]) || body[4].Expression() == nil || !ast.IsConditionalExpression(body[4].Expression()) {
		return false
	}
	re, match, value := tableConst(body[0]), tableConst(body[1]), tableConst(body[3])
	if re == nil || match == nil || value == nil || re.Initializer().Kind != ast.KindRegularExpressionLiteral {
		return false
	}
	f := b.program.file
	start := scanner.GetTokenPosOfNode(re.Initializer(), f, false)
	if !safeModuleText(f.Text()[:start]+f.Text()[re.Initializer().End():]) || !b.declaration(body[0]) || !b.declaration(body[1]) || b.vars[match.Name().Text()].kind != localMatch {
		return false
	}
	guard := body[2].AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsPrefixUnaryExpression(guard.Expression) || !ast.IsBlock(guard.ThenStatement) {
		return false
	}
	neg := guard.Expression.AsPrefixUnaryExpression()
	then := guard.ThenStatement.AsBlock().Statements.Nodes
	if neg.Operator != ast.KindExclamationToken || !hasName(neg.Operand, match.Name().Text()) || len(then) != 1 || !ast.IsReturnStatement(then[0]) || then[0].Expression() != nil {
		return false
	}
	b.vars[match.Name().Text()].kind = localStrings
	if !b.declaration(body[3]) || b.vars[value.Name().Text()].kind != localString {
		return false
	}
	c := body[4].Expression().AsConditionalExpression()
	if !ast.IsBinaryExpression(c.Condition) || !hasName(c.WhenFalse, "undefined") || !hasName(c.WhenTrue, value.Name().Text()) {
		return false
	}
	test := c.Condition.AsBinaryExpression()
	return test.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && ast.IsTypeOfExpression(test.Left) && hasName(test.Left.Expression(), value.Name().Text()) && ast.IsStringLiteral(test.Right) && test.Right.Text() == "string" && b.expr(c.WhenTrue, 0) == localString
}

func (b localBlock) reverseTable(body []*ast.Node) bool {
	if len(body) != 2 || tableConst(body[0]) == nil || !ast.IsCallExpression(tableConst(body[0]).Initializer()) || !b.declaration(body[0]) || body[1].Kind != ast.KindForInStatement {
		return false
	}
	loop := body[1].AsForInOrOfStatement()
	key := dictionaryConst(loop.Initializer)
	if key == nil || key.Type() != nil || key.Initializer() != nil || loop.AwaitModifier != nil || b.expr(loop.Expression, 0) != localStringTable || !b.bind(key.Name(), &localBinding{kind: localString}) || !ast.IsBlock(loop.Statement) {
		return false
	}
	stmts := loop.Statement.AsBlock().Statements.Nodes
	if len(stmts) != 2 || tableConst(stmts[0]) == nil || !ast.IsElementAccessExpression(tableConst(stmts[0]).Initializer()) || !b.declaration(stmts[0]) || !ast.IsIfStatement(stmts[1]) {
		return false
	}
	guard := stmts[1].AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsBlock(guard.ThenStatement) || !b.tableComparison(guard.Expression, 0) {
		return false
	}
	then := guard.ThenStatement.AsBlock().Statements.Nodes
	return len(then) == 1 && ast.IsReturnStatement(then[0]) && then[0].Expression() != nil && hasName(then[0].Expression(), key.Name().Text())
}

// Compare broad strings only. Literal-to-literal comparisons can be
// diagnosed as disjoint even when both operands have the same base type.
func (b localBlock) tableComparison(n *ast.Node, depth int) bool {
	if depth > 24 || !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	if op.OperatorToken.Kind == ast.KindBarBarToken {
		return b.tableComparison(op.Left, depth+1) && b.tableComparison(op.Right, depth+1)
	}
	if op.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsIdentifier(op.Right) || !ast.IsIdentifier(op.Left) && !ast.IsCallExpression(op.Left) {
		return false
	}
	return b.expr(op.Left, 0) == localString && b.expr(op.Right, 0) == localString
}
