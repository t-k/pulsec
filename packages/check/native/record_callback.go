package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
)

func (g *recordGroup) throws(stmt *ast.Node, params map[string]bool) bool {
	if !ast.IsThrowStatement(stmt) || stmt.Expression() == nil {
		return false
	}
	err := stmt.Expression()
	if !ast.IsNewExpression(err) || err.TypeArgumentList() != nil || !ast.IsIdentifier(err.Expression()) || len(err.Arguments()) != 1 || !g.stringConstructor(g.resolve(g.home, err.Expression().Text(), true), g.globals) {
		return false
	}
	msg := err.Arguments()[0]
	if params == nil {
		return ast.IsStringLiteral(msg)
	}
	if !ast.IsTemplateExpression(msg) {
		return false
	}
	for _, span := range msg.AsTemplateExpression().TemplateSpans.Nodes {
		x := span.AsTemplateSpan().Expression
		if !ast.IsIdentifier(x) {
			return false
		}
		if _, exists := params[x.Text()]; !exists {
			return false
		}
		params[x.Text()] = true
	}
	for _, used := range params {
		if !used {
			return false
		}
	}
	return true
}
func (g *recordGroup) failureHandler(fn *ast.Node) bool {
	args := map[string]bool{}
	for _, p := range fn.Parameters() {
		if !guardParam(p) || p.Type().Kind != ast.KindStringKeyword || g.home.Locals[p.Name().Text()] != nil {
			return false
		}
		args[p.Name().Text()] = false
	}
	stmts := fn.Body().AsBlock().Statements.Nodes
	return len(args) == 2 && len(fn.Parameters()) == 2 && len(stmts) == 1 && g.throws(stmts[0], args)
}

func (g *recordGroup) query(fn *ast.Node, queried map[string]bool) bool {
	if len(fn.Parameters()) != 1 || !guardParam(fn.Parameters()[0]) {
		return false
	}
	p := fn.Parameters()[0]
	name := p.Name().Text()
	expr := factoryReturn(fn)
	if expr == nil || g.home.Locals[name] != nil || name == "undefined" {
		return false
	}
	expr = ast.SkipParentheses(expr)
	if target := factoryPredicate(fn); target != nil {
		filter, ok := g.filters[simpleTypeName(target)]
		variants := g.variants[simpleTypeName(p.Type())]
		if !ok || !variants[filter.model] {
			return false
		}
		all := recordTags{}
		for variant := range variants {
			field := g.models[variant].fields[filter.field]
			if field == nil || field.QuestionToken() != nil {
				return false
			}
			values := g.values(field.Type())
			if values == nil {
				return false
			}
			for k := range values {
				all[k] = true
			}
		}
		return recordTests(expr, func(left *ast.Node, right string) bool {
			if !memberOf(left, ast.KindIdentifier) || !hasName(left.Expression(), name) || !hasName(left.Name(), filter.field) || !all[right] {
				return false
			}
			delete(all, right)
			return true
		}, 0)
	}
	if g.failure == "" || p.Type().Kind != ast.KindUnknownKeyword || !ast.IsBinaryExpression(expr) {
		return false
	}
	op := expr.AsBinaryExpression()
	left, call := ast.SkipParentheses(op.Left), op.Right
	if op.OperatorToken.Kind != ast.KindQuestionQuestionToken || !plainViewCall(call, 2) || !hasName(call.Expression(), g.failure) || !ast.IsStringLiteral(call.Arguments()[0]) || !ast.IsStringLiteral(call.Arguments()[1]) || !ast.IsConditionalExpression(left) {
		return false
	}
	c := left.AsConditionalExpression()
	if !ast.IsBinaryExpression(c.Condition) || !ast.IsElementAccessExpression(c.WhenTrue) || !ast.IsIdentifier(c.WhenTrue.Expression()) || !hasName(c.WhenFalse, "undefined") {
		return false
	}
	table := c.WhenTrue.Expression().Text()
	if g.tables[table] == "" || g.tables[table] != simpleTypeName(fn.Type()) || !dictionaryIndex(c.WhenTrue, table, name) {
		return false
	}
	check := c.Condition.AsBinaryExpression()
	queried[table] = true
	return check.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && ast.IsTypeOfExpression(check.Left) && hasName(check.Left.Expression(), name) && ast.IsStringLiteral(check.Right) && check.Right.Text() == "string"
}

func recordTests(n *ast.Node, match func(*ast.Node, string) bool, depth int) bool {
	if depth > 24 || !ast.IsBinaryExpression(n) {
		return false
	}
	b := n.AsBinaryExpression()
	if b.OperatorToken.Kind == ast.KindBarBarToken {
		return recordTests(b.Left, match, depth+1) && recordTests(b.Right, match, depth+1)
	}
	return b.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && ast.IsStringLiteral(b.Right) && match(b.Left, b.Right.Text())
}

// Resolve destructured parameter names against the callback's contextual
// signature. Optional strings need a non-null assertion for required fields.
func (g *recordGroup) callback(want, fn *ast.Node) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.Type() != nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || !ast.IsBlock(fn.Body()) || want.TypeParameterList() != nil || len(want.Parameters()) != 1 || want.Type().Kind != ast.KindTypeLiteral {
		return false
	}
	arrow := fn.AsArrowFunction().EqualsGreaterThanToken
	if arrow == nil || strings.ContainsAny(g.home.Text()[arrow.Pos():arrow.End()], "\r\n\u2028\u2029") {
		return false
	}
	source, p := want.Parameters()[0], fn.Parameters()[0]
	if !guardParam(source) || source.Type().Kind != ast.KindTypeLiteral || !ast.IsObjectBindingPattern(p.Name()) || p.Modifiers() != nil || p.Initializer() != nil || p.Type() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	fields := recordFields(source.Type().Members())
	e := recordEnv{globals: g.globals, vars: map[string]inferredField{}, used: map[string]bool{}}
	for _, item := range p.Name().Elements() {
		if !ast.IsBindingElement(item) || item.Initializer() != nil || item.AsBindingElement().PropertyName != nil || item.AsBindingElement().DotDotDotToken != nil || !localIdentifier(item.Name()) {
			return false
		}
		key := item.Name().Text()
		field := fields[key]
		if field == nil || field.Type().Kind != ast.KindStringKeyword || g.home.Locals[key] != nil || e.vars[key].kind != 0 {
			return false
		}
		e.vars[key] = inferredField{kind: ast.KindStringKeyword, optional: field.QuestionToken() != nil}
	}
	out := recordFields(want.Type().Members())
	stmts := fn.Body().AsBlock().Statements.Nodes
	if len(stmts) == 0 {
		return false
	}
	for i, stmt := range stmts {
		if i < len(stmts)-1 {
			if !ast.IsIfStatement(stmt) {
				return false
			}
			c := stmt.AsIfStatement()
			if c.ElseStatement != nil || !ast.IsBlock(c.ThenStatement) || len(c.ThenStatement.AsBlock().Statements.Nodes) != 1 || !recordTests(c.Expression, func(x *ast.Node, _ string) bool { return e.read(x).kind == ast.KindStringKeyword }, 0) {
				return false
			}
			stmt = c.ThenStatement.AsBlock().Statements.Nodes[0]
			if g.throws(stmt, nil) {
				continue
			}
		}
		if !ast.IsReturnStatement(stmt) || stmt.Expression() == nil || !ast.IsObjectLiteralExpression(stmt.Expression()) || !e.object(out, stmt.Expression(), 0) {
			return false
		}
	}
	for k := range e.vars {
		if !e.used[k] {
			return false
		}
	}
	return true
}
