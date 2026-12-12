package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/checker"
)

// lintFile is read-only. Its caller owns the file-specific checker for this traversal.
func lintFile(c *checker.Checker, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
	walkRules(func() *checker.Checker { return c }, file, debugger, floating, report)
}

func walkRules(acquire func() *checker.Checker, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
	if !floating && (!debugger || !strings.Contains(file.Text(), "debugger")) {
		return
	}
	var visit ast.Visitor
	visit = func(node *ast.Node) bool {
		switch node.Kind {
		case ast.KindDebuggerStatement:
			if debugger {
				report(node, "no-debugger", "Unexpected debugger statement.")
			}
		case ast.KindExpressionStatement:
			if floating && floatingPromise(acquire, node.AsExpressionStatement().Expression) {
				report(node, "no-floating-promises", "Handle this promise or explicitly discard it with void.")
			}
		}
		return node.ForEachChild(visit)
	}
	file.ForEachChild(visit)
}

// Match structural thenables as well as lib.d.ts Promise instances. Check
// each union constituent because a nullable promise can still be dropped.
func lintThenable(c *checker.Checker, node *ast.Node, t *checker.Type) bool {
	if t.IsUnion() {
		for _, part := range t.Types() {
			if lintThenable(c, node, part) {
				return true
			}
		}
		return false
	}
	if t.Flags()&(checker.TypeFlagsAnyOrUnknown|checker.TypeFlagsNever|checker.TypeFlagsVoid|checker.TypeFlagsNullable) != 0 {
		return false
	}
	symbol := c.GetPropertyOfType(t, "then")
	if symbol == nil {
		return false
	}
	for _, sig := range c.GetCallSignatures(c.GetTypeOfSymbolAtLocation(symbol, node)) {
		params := sig.Parameters()
		if len(params) != 0 {
			handler := c.GetNonNullableType(c.GetTypeOfSymbolAtLocation(params[0], node))
			if len(c.GetCallSignatures(handler)) > 0 {
				return true
			}
		}
	}
	return false
}

func lintPromiseCollection(c *checker.Checker, node *ast.Node, t *checker.Type) bool {
	if t.IsUnion() {
		for _, part := range t.Types() {
			if lintPromiseCollection(c, node, part) {
				return true
			}
		}
		return false
	}
	if c.IsArrayType(t) || t.IsTupleType() {
		for _, element := range c.GetTypeArguments(t) {
			if lintThenable(c, node, element) {
				return true
			}
		}
	}
	return false
}

func floatingPromise(acquire func() *checker.Checker, node *ast.Node) bool {
	node = ast.SkipParentheses(node)
	switch node.Kind {
	case ast.KindVoidExpression, ast.KindTypeOfExpression, ast.KindDeleteExpression,
		ast.KindNullKeyword, ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindNumericLiteral,
		ast.KindBigIntLiteral, ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return false
	case ast.KindBinaryExpression:
		expr := node.AsBinaryExpression()
		op := expr.OperatorToken.Kind
		if ast.IsAssignmentOperator(op) {
			return false
		}
		switch op {
		case ast.KindCommaToken, ast.KindBarBarToken, ast.KindAmpersandAmpersandToken, ast.KindQuestionQuestionToken:
			return floatingPromise(acquire, expr.Left) || floatingPromise(acquire, expr.Right)
		}
	case ast.KindConditionalExpression:
		expr := node.AsConditionalExpression()
		return floatingPromise(acquire, expr.WhenTrue) || floatingPromise(acquire, expr.WhenFalse)
	}
	c := acquire()
	t := c.GetTypeAtLocation(node)
	if lintPromiseCollection(c, node, t) {
		return true
	}
	if !lintThenable(c, node, t) {
		return false
	}
	if !ast.IsCallExpression(node) {
		return true
	}
	call := node.AsCallExpression()
	if !ast.IsPropertyAccessExpression(call.Expression) {
		return true
	}
	method := call.Expression.AsPropertyAccessExpression()
	name := call.Expression.Name().Text()
	handler := 0
	switch name {
	case "then":
		handler = 1
	case "catch", "finally":
	default:
		return true
	}
	receiver := method.Expression
	if !lintThenable(c, receiver, c.GetTypeAtLocation(receiver)) {
		return true
	}
	if name == "finally" {
		return floatingPromise(acquire, receiver)
	}
	args := node.Arguments()
	return len(args) <= handler || len(c.GetCallSignatures(c.GetTypeAtLocation(args[handler]))) == 0
}
