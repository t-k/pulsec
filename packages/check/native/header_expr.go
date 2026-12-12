package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"strings"
)

func (b *headerFlow) body(ns []*ast.Node) bool {
	if len(ns) != 5 || !ast.IsVariableStatement(ns[0]) || ns[0].Modifiers() != nil || !ast.IsIfStatement(ns[1]) {
		return false
	}
	list := ns[0].AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if !b.reserve(d.Name()) || d.Initializer() == nil || !ast.IsConditionalExpression(d.Initializer()) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	b.id = d.Name().Text()
	init := d.Initializer().AsConditionalExpression()
	if !hasName(init.Condition, b.header) || !hasName(init.WhenFalse, "undefined") || !b.readHeader(init.WhenTrue) {
		return false
	}
	g := ns[1].AsIfStatement()
	if g.ElseStatement != nil || !ast.IsBlock(g.ThenStatement) || len(g.ThenStatement.Statements()) != 1 || !b.invalid(g.Expression) {
		return false
	}
	op := classWrite(g.ThenStatement.Statements()[0])
	if op == nil || !hasName(op.Left, b.id) || !plainViewCall(op.Right, 1) || !hasName(op.Right.Expression(), b.generate) || !hasName(op.Right.Arguments()[0], b.context) {
		return false
	}
	if !b.writeVariable(ns[2]) || !b.writeHeader(ns[3]) || !ast.IsExpressionStatement(ns[4]) || !ast.IsAwaitExpression(ns[4].Expression()) {
		return false
	}
	next := ns[4].Expression().Expression()
	return plainViewCall(next, 0) && hasName(next.Expression(), b.next)
}

// The leftmost falsy check narrows the value to string for each remaining
// operand. On the true branch a generator replaces it with a string.
func (b *headerFlow) invalid(n *ast.Node) bool {
	text := b.home.Text()
	if len(text) > 1<<16 || strings.Contains(text, "///") || strings.Contains(text, "@jsx") || strings.Contains(text, "@ts-") {
		return false
	}
	end := len(text)
	for ast.IsBinaryExpression(n) && n.AsBinaryExpression().OperatorToken.Kind == ast.KindBarBarToken {
		op := n.AsBinaryExpression()
		n = op.Left
		x := op.Right
		if ast.IsBinaryExpression(x) {
			cmp := x.AsBinaryExpression()
			if cmp.OperatorToken.Kind != ast.KindGreaterThanToken || !memberOf(cmp.Left, ast.KindIdentifier) || !hasName(cmp.Left.Expression(), b.id) || !hasName(cmp.Left.Name(), "length") || !hasName(cmp.Right, b.limit) {
				return false
			}
			b.limit = ""
			continue
		}
		if !plainViewCall(x, 1) || !memberOf(x.Expression(), ast.KindRegularExpressionLiteral) || !hasName(x.Expression().Name(), "test") || !hasName(x.Arguments()[0], b.id) {
			return false
		}
		re := x.Expression().Expression()
		if !validRegexp(b.home, re, b.program.Options().GetEmitScriptTarget()) || hasEscapeOrSeparator(text[re.End():end]) {
			return false
		}
		end = re.Pos()
	}
	return b.limit == "" && !hasEscapeOrSeparator(text[:end]) && ast.IsPrefixUnaryExpression(n) && n.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken && hasName(n.AsPrefixUnaryExpression().Operand, b.id)
}
