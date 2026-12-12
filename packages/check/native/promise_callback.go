package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"strings"
)

func (s *raceScope) arrow(fn *ast.Node) bool {
	tok := fn.AsArrowFunction().EqualsGreaterThanToken
	return tok != nil && !strings.ContainsAny(s.home.Text()[tok.Pos():tok.End()], "\r\n\u2028\u2029") && ast.IsBlock(fn.Body()) && len(fn.Body().Statements()) == 1
}

func (s *raceScope) callback(fn *ast.Node) bool {
	ret := fn.Body().Statements()[0]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil || !ast.IsFunctionExpression(ret.Expression()) {
		return false
	}
	cb := ret.Expression()
	if !onlyModifier(cb, ast.KindAsyncKeyword) || cb.Type() != nil || cb.TypeParameterList() != nil || cb.AsFunctionExpression().AsteriskToken != nil || len(cb.Parameters()) != 2 || cb.Name() != nil && !hasName(cb.Name(), fn.Parent.Name().Text()) {
		return false
	}
	for _, p := range cb.Parameters() {
		if !errorParameter(p) || p.Type() != nil || p.QuestionToken() != nil || p.Initializer() != nil || !s.reserve(p.Name()) {
			return false
		}
	}
	s.context, s.next = cb.Parameters()[0].Name().Text(), cb.Parameters()[1].Name().Text()
	body := cb.Body().Statements()
	if len(body) != 3 || !ast.IsVariableStatement(body[0]) || body[0].Modifiers() != nil || !ast.IsTryStatement(body[2]) {
		return false
	}
	list := body[0].AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || ds.HasTrailingComma() || len(ds.Nodes) != 1 {
		return false
	}
	timer := ds.Nodes[0]
	types := alternatives(timer.Type())
	if !s.reserve(timer.Name()) || timer.Initializer() != nil || timer.AsVariableDeclaration().ExclamationToken != nil || len(types) != 2 || types[0].Kind != ast.KindNumberKeyword || types[1].Kind != ast.KindUndefinedKeyword {
		return false
	}
	d := indexedConst(body[1])
	if d == nil || !s.reserve(d.Name()) || d.Type() != nil || d.Initializer() == nil {
		return false
	}
	s.timer, s.waiting = timer.Name().Text(), d.Name().Text()
	return s.executor(d.Initializer()) && s.finally(body[2].AsTryStatement())
}

func (s *raceScope) executor(n *ast.Node) bool {
	if !ast.IsNewExpression(n) || !hasName(n.Expression(), "Promise") || len(n.TypeArguments()) != 1 || n.TypeArguments()[0].Kind != ast.KindVoidKeyword || len(n.Arguments()) != 1 {
		return false
	}
	exec := n.Arguments()[0]
	if !walkArrow(exec, 2) || exec.Type() != nil || !s.arrow(exec) {
		return false
	}
	unused, reject := exec.Parameters()[0].Name(), exec.Parameters()[1].Name()
	if !strings.HasPrefix(unused.Text(), "_") || !s.reserve(unused) || !s.reserve(reject) {
		return false
	}
	op := classWrite(exec.Body().Statements()[0])
	if op == nil || !hasName(op.Left, s.timer) || !ast.IsAsExpression(op.Right) || op.Right.Type().Kind != ast.KindNumberKeyword {
		return false
	}
	cast := op.Right.Expression()
	if !ast.IsAsExpression(cast) || cast.Type().Kind != ast.KindUnknownKeyword {
		return false
	}
	start := cast.Expression()
	if !plainViewCall(start, 2) || !hasName(start.Expression(), "setTimeout") || !hasName(start.Arguments()[1], s.delay) {
		return false
	}
	task := start.Arguments()[0]
	if !walkArrow(task, 0) || task.Type() != nil || !s.arrow(task) {
		return false
	}
	stmt := task.Body().Statements()[0]
	if !ast.IsExpressionStatement(stmt) {
		return false
	}
	call := stmt.Expression()
	if !plainViewCall(call, 1) || !hasName(call.Expression(), reject.Text()) || !ast.IsConditionalExpression(call.Arguments()[0]) {
		return false
	}
	choice := call.Arguments()[0].AsConditionalExpression()
	if !ast.IsBinaryExpression(choice.Condition) || !hasName(choice.WhenFalse, s.reason) || !plainViewCall(choice.WhenTrue, 1) || !hasName(choice.WhenTrue.Expression(), s.reason) || !hasName(choice.WhenTrue.Arguments()[0], s.context) {
		return false
	}
	test := choice.Condition.AsBinaryExpression()
	return test.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && test.Left.Kind == ast.KindTypeOfExpression && hasName(test.Left.Expression(), s.reason) && ast.IsStringLiteral(test.Right) && test.Right.Text() == "function"
}

// The executor assignment cannot establish definite assignment across
// closures. Only the guard in finally removes undefined.
func (s *raceScope) finally(t *ast.TryStatement) bool {
	if t.CatchClause != nil || t.FinallyBlock == nil || len(t.TryBlock.Statements()) != 1 || len(t.FinallyBlock.Statements()) != 1 {
		return false
	}
	wait, cleanup := t.TryBlock.Statements()[0], t.FinallyBlock.Statements()[0]
	if !ast.IsExpressionStatement(wait) || !ast.IsAwaitExpression(wait.Expression()) || !ast.IsIfStatement(cleanup) {
		return false
	}
	race := wait.Expression().Expression()
	if !factoryCall(race, "Promise", "race", 1) || !ast.IsArrayLiteralExpression(race.Arguments()[0]) {
		return false
	}
	items := race.Arguments()[0].Elements()
	if len(items) != 2 || !plainViewCall(items[0], 0) || !hasName(items[0].Expression(), s.next) || !hasName(items[1], s.waiting) {
		return false
	}
	guard := cleanup.AsIfStatement()
	if guard.ElseStatement != nil || !ast.IsBinaryExpression(guard.Expression) || !ast.IsBlock(guard.ThenStatement) || len(guard.ThenStatement.Statements()) != 1 {
		return false
	}
	cond := guard.Expression.AsBinaryExpression()
	if cond.OperatorToken.Kind != ast.KindExclamationEqualsEqualsToken || !hasName(cond.Left, s.timer) || !hasName(cond.Right, "undefined") {
		return false
	}
	stop := guard.ThenStatement.Statements()[0]
	if !ast.IsExpressionStatement(stop) || !plainViewCall(stop.Expression(), 1) {
		return false
	}
	return hasName(stop.Expression().Expression(), "clearTimeout") && hasName(stop.Expression().Arguments()[0], s.timer)
}
