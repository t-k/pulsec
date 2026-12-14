package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/bundled"
	"github.com/microsoft/typescript-go/internal/checker"
)

// lintFile is read-only. Its caller owns the file-specific checker for this traversal.
func lintFile(c *checker.Checker, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
	walkRules(func() *checker.Checker { return c }, lintOptions{}, file, debugger, floating, report)
}

func walkRules(acquire func() *checker.Checker, fast lintOptions, file *ast.SourceFile, debugger, floating bool, report func(node *ast.Node, rule, message string)) {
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
			if floating && floatingPromise(acquire, fast, node.AsExpressionStatement().Expression) {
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

func floatingPromise(acquire func() *checker.Checker, fast lintOptions, node *ast.Node) bool {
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
			return floatingPromise(acquire, fast, expr.Left) || floatingPromise(acquire, fast, expr.Right)
		}
	case ast.KindConditionalExpression:
		expr := node.AsConditionalExpression()
		return floatingPromise(acquire, fast, expr.WhenTrue) || floatingPromise(acquire, fast, expr.WhenFalse)
	}
	if fast.syntax && plainExpression(node) {
		return false
	}
	c := acquire()
	if fast.calls && ast.IsCallExpression(node) && plainReturn(c, node.AsCallExpression().Expression) {
		return false
	}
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
		return floatingPromise(acquire, fast, receiver)
	}
	args := node.Arguments()
	return len(args) <= handler || len(c.GetCallSignatures(c.GetTypeAtLocation(args[handler]))) == 0
}

// 引数推論で型引数が変わっても、クラスとインターフェイスのプロパティ名は変わらない。
// 全オーバーロードで戻り値が確定するときだけ呼び出し全体の型解決を省く。
func plainReturn(c *checker.Checker, callee *ast.Node) bool {
	if !ast.IsIdentifier(callee) {
		return false
	}
	t := c.GetTypeAtLocation(callee)
	if t.Flags()&checker.TypeFlagsObject == 0 {
		return false
	}
	sigs := c.GetCallSignatures(t)
	for _, sig := range sigs {
		d := sig.Declaration()
		if d == nil || !ast.IsFunctionDeclaration(d) || d.AsFunctionDeclaration().Type == nil {
			return false
		}
		r := c.GetReturnTypeOfSignature(sig)
		if r.Flags()&checker.TypeFlagsVoid != 0 {
			continue
		}
		if r.Flags()&checker.TypeFlagsObject == 0 || c.IsArrayType(r) || r.IsTupleType() {
			return false
		}
		target := r
		if r.ObjectFlags()&checker.ObjectFlagsReference != 0 {
			target = r.Target()
		}
		if target == nil || target.ObjectFlags()&checker.ObjectFlagsClassOrInterface == 0 || c.GetPropertyOfType(r, "then") != nil {
			return false
		}
	}
	return len(sigs) > 0
}

type lintOptions struct {
	calls, syntax bool
}

// 組み込み型にthenが追加され得るプロジェクトでは構文だけで判定しない。
func standardLintGlobals(files []*ast.SourceFile) bool {
	for _, f := range files {
		if !bundled.IsBundled(f.FileName()) && (!ast.IsExternalModule(f) || len(f.ModuleAugmentations) != 0 || f.IsJS()) {
			return false
		}
	}
	return true
}

func plainExpression(node *ast.Node) bool {
	node = ast.SkipParentheses(node)
	switch node.Kind {
	case ast.KindPostfixUnaryExpression, ast.KindPrefixUnaryExpression, ast.KindTemplateExpression, ast.KindRegularExpressionLiteral, ast.KindArrowFunction, ast.KindFunctionExpression,
		ast.KindVoidExpression, ast.KindTypeOfExpression, ast.KindDeleteExpression, ast.KindNullKeyword, ast.KindTrueKeyword, ast.KindFalseKeyword, ast.KindNumericLiteral, ast.KindBigIntLiteral, ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return true
	case ast.KindBinaryExpression:
		return ast.IsBitwiseOperatorOrHigher(node.AsBinaryExpression().OperatorToken.Kind)
	case ast.KindObjectLiteralExpression:
		for _, prop := range node.AsObjectLiteralExpression().Properties.Nodes {
			if ast.IsSpreadAssignment(prop) {
				return false
			}
			name := prop.Name()
			if name == nil || ast.IsComputedPropertyName(name) || name.Text() == "then" {
				return false
			}
		}
		return true
	case ast.KindArrayLiteralExpression:
		for _, elem := range node.AsArrayLiteralExpression().Elements.Nodes {
			if !plainExpression(elem) {
				return false
			}
		}
		return true
	}
	return false
}
