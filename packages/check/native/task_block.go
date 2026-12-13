package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b taskBlock) declare(d *ast.Node) bool {
	v := d.Initializer()
	if v == nil {
		return false
	}
	if t := taskArg(d.Type(), "Set"); t != nil {
		return t.Kind == ast.KindTypeLiteral && len(t.Members()) == 0 && ast.IsNewExpression(v) && hasName(v.Expression(), "Set") && v.TypeArgumentList() == nil && len(v.Arguments()) == 0 && b.bind(d.Name(), taskSet)
	}
	if d.Type() != nil {
		return false
	}
	if ast.IsArrowFunction(v) {
		// Install the declared signature before checking recursive calls.
		return b.param == "" && onlyModifier(v, ast.KindAsyncKeyword) && b.arrow(v) && b.bind(d.Name(), taskFunction) && b.child().parameters(v)
	}
	if emptyLiteral(v) {
		return b.bind(d.Name(), taskObject)
	}
	return ast.IsAwaitExpression(v) && plainViewCall(v.Expression(), 0) && b.read(v.Expression().Expression()) == taskThunk && b.bind(d.Name(), taskResult)
}
func (b taskBlock) output(x *ast.Node) bool {
	if x == nil {
		return false
	}
	if b.param != "" {
		k := b.value(x, 0)
		return k == taskPromise || k == taskResult
	}
	if !ast.IsObjectLiteralExpression(x) || len(x.Properties()) != 1 {
		return false
	}
	p := x.Properties()[0]
	v := recordProperty(p)
	if v == nil || !hasName(p.Name(), b.member) {
		return false
	}
	if ast.IsIdentifier(v) {
		return b.read(v) == taskFunction
	}
	if !ast.IsArrowFunction(v) || !onlyModifier(v, ast.KindAsyncKeyword) || !b.arrow(v) || v.TypeParameterList() != nil || v.Type() != nil || len(v.Parameters()) != 1 {
		return false
	}
	a := v.Parameters()[0]
	return errorParameter(a) && a.Type() == nil && a.Initializer() == nil && a.QuestionToken() == nil && plainViewCall(v.Body(), 0) && hasName(v.Body().Expression(), a.Name().Text())
}
func (b taskBlock) block(n *ast.Node, depth int) bool {
	ok, returns := b.statements(n, depth)
	return ok && returns
}
func (b taskBlock) statements(n *ast.Node, depth int) (bool, bool) {
	if !ast.IsBlock(n) || depth > 16 {
		return false, false
	}
	done := false
	for _, s := range n.Statements() {
		if done {
			return false, false
		}
		switch s.Kind {
		case ast.KindVariableStatement:
			if d := indexedConst(s); d == nil || !b.declare(d) {
				return false, false
			}
		case ast.KindReturnStatement:
			if !b.output(s.Expression()) {
				return false, false
			}
			done = true
		case ast.KindExpressionStatement:
			x := s.Expression()
			if ast.IsBinaryExpression(x) {
				op := x.AsBinaryExpression()
				k := b.read(op.Left)
				if op.OperatorToken.Kind != ast.KindBarBarEqualsToken || verifiedDisjoint(uint64(k), uint64(taskOptional)) || taskType(verifiedExclude(uint64(k), uint64(taskOptional))) != b.value(op.Right, 0) {
					return false, false
				}
				b.vars[op.Left.Text()] = taskType(verifiedExclude(uint64(k), uint64(taskOptional)))
			} else if !b.effect(x, true) {
				return false, false
			}
		case ast.KindIfStatement:
			c := s.AsIfStatement()
			yes := b.child()
			k := b.value(c.Expression, 0)
			if !verifiedDisjoint(uint64(k), uint64(taskOptional)) && ast.IsIdentifier(c.Expression) {
				yes.vars[c.Expression.Text()] = taskType(verifiedExclude(uint64(k), uint64(taskOptional)))
			} else if k != taskBool {
				return false, false
			}
			ok, y := yes.statements(c.ThenStatement, depth+1)
			if !ok {
				return false, false
			}
			if c.ElseStatement != nil {
				ok, z := b.child().statements(c.ElseStatement, depth+1)
				if !ok {
					return false, false
				}
				done = y && z
			}
		default:
			return false, false
		}
	}
	return true, done
}
