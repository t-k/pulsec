package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b taskBlock) executor(n *ast.Node) bool {
	if b.param == "" || !hasName(n.Expression(), "Promise") || len(n.TypeArguments()) != 1 || simpleTypeName(n.TypeArguments()[0]) != b.param || n.TypeArgumentList().HasTrailingComma() || len(n.Arguments()) != 1 {
		return false
	}
	fn := n.Arguments()[0]
	if !walkArrow(fn, 1) || !b.arrow(fn) || fn.Type() != nil || !ast.IsParenthesizedExpression(fn.Body()) {
		return false
	}
	x := fn.Body().Expression()
	if !ast.IsBinaryExpression(x) {
		return false
	}
	op := x.AsBinaryExpression()
	k := fn.Parameters()[0].Name().Text()
	return op.OperatorToken.Kind == ast.KindEqualsToken && hasName(op.Right, k) && !hasName(op.Left, k) && b.read(op.Left) == taskResolve|taskOptional
}
func (b taskBlock) value(n *ast.Node, depth int) taskType {
	if depth > 12 {
		return 0
	}
	sub := func(x *ast.Node) taskType { return b.value(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		return b.read(n)
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindNewExpression:
		if b.executor(n) {
			return taskPromise
		}
	case ast.KindAsExpression:
		k := taskType(verifiedExclude(uint64(b.read(n.Expression())), uint64(taskOptional)))
		if k == taskNumber && n.Type().Kind == ast.KindNumberKeyword || k == taskPromise && simpleTypeName(taskArg(n.Type(), "Promise")) == b.param {
			return k
		}
	case ast.KindPropertyAccessExpression:
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "size") && b.read(n.Expression()) == taskSet {
			return taskNumber
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		// Distinct numeric literal types can have an empty intersection.
		if op.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && !hasName(op.Right, "Infinity") {
			return 0
		}
		switch op.OperatorToken.Kind {
		case ast.KindGreaterThanEqualsToken, ast.KindGreaterThanToken, ast.KindEqualsEqualsEqualsToken:
			if sub(op.Left) == taskNumber && sub(op.Right) == taskNumber {
				return taskBool
			}
		}
	}
	return 0
}
func (b taskBlock) effect(x *ast.Node, allowTimer bool) bool {
	if !ast.IsCallExpression(x) || !plainViewCall(x, len(x.Arguments())) {
		return false
	}
	fn, args := x.Expression(), x.Arguments()
	if ast.IsPropertyAccessExpression(fn) && fn.AsPropertyAccessExpression().QuestionDotToken == nil && b.read(fn.Expression()) == taskSet {
		return (hasName(fn.Name(), "add") || hasName(fn.Name(), "delete")) && len(args) == 1 && b.read(args[0]) == taskObject
	}
	if allowTimer && hasName(fn, "setTimeout") && (len(args) == 1 || len(args) == 2) && walkArrow(args[0], 0) && args[0].Type() == nil && b.arrow(args[0]) {
		return (len(args) == 1 || b.read(args[1]) == taskNumber) && b.effect(args[0].Body(), false)
	}
	switch b.read(fn) {
	case taskResolve:
		return allowTimer && len(args) == 1 && b.read(args[0]) == taskResult
	case taskFunction:
		return hasName(fn, b.self) && b.arity == 3 && len(args) == 3 && b.read(args[0]) == taskThunk && taskType(verifiedExclude(uint64(b.read(args[1])), uint64(taskOptional))) == taskPromise && taskType(verifiedExclude(uint64(b.read(args[2])), uint64(taskOptional))) == taskResolve
	}
	return false
}
