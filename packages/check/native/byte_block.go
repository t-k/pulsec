package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

type byteBlock struct {
	scope  byteScope
	vars   map[string]*localBinding
	result localType
	fields localFields
	async  bool
	owner  string
}

func (b byteBlock) bind(id *ast.Node, t localType, mutable bool) bool {
	if t == 0 || !localIdentifier(id) || !b.scope.available(id.Text()) || b.vars[id.Text()] != nil {
		return false
	}
	b.vars[id.Text()] = &localBinding{kind: t, mutable: mutable}
	return true
}
func (b byteBlock) allUsed() bool {
	for _, v := range b.vars {
		if !v.used {
			return false
		}
	}
	return true
}

func (b byteBlock) body(n *ast.Node) bool {
	if !ast.IsBlock(n) {
		return b.expr(n, 0).fits(b.result)
	}
	stmts := n.AsBlock().Statements.Nodes
	if len(stmts) == 1 && ast.IsTryStatement(stmts[0]) {
		tr := stmts[0].AsTryStatement()
		if tr.FinallyBlock != nil || tr.CatchClause == nil || !b.failure(tr.CatchClause.AsCatchClause()) {
			return false
		}
		stmts = tr.TryBlock.AsBlock().Statements.Nodes
	}
	if len(stmts) == 0 {
		return false
	}
	end := len(stmts)
	if b.result != localVoid {
		end--
	}
	for _, s := range stmts[:end] {
		if b.owner != "" {
			if !b.bufferStatement(s, 0) {
				return false
			}
			continue
		}
		switch s.Kind {
		case ast.KindVariableStatement:
			if s.Modifiers() != nil || !b.declarations(s.AsVariableStatement().DeclarationList, false) {
				return false
			}
		case ast.KindIfStatement:
			if !b.earlyExit(s.AsIfStatement()) {
				return false
			}
		case ast.KindTryStatement:
			if !b.attemptMatch(s.AsTryStatement()) {
				return false
			}
		case ast.KindForStatement:
			if !b.loop(s.AsForStatement()) {
				return false
			}
		default:
			return false
		}
	}
	if b.result == localVoid {
		return true
	}
	ret := stmts[len(stmts)-1]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil {
		return false
	}
	if b.fields != nil {
		return objectFits(ret.Expression(), b.fields, 0, b.expr)
	}
	t := b.expr(ret.Expression(), 0)
	return t == byteNever || t.fits(b.result)
}

func (b byteBlock) failure(c *ast.CatchClause) bool {
	g := b.scope.globals
	if !g.errorOptions || !g.unmodified("TypeError") || !g.unmodified("TypeErrorConstructor") || !g.unmodified("ErrorOptions") {
		return false
	}
	d := c.VariableDeclaration
	stmts := c.Block.AsBlock().Statements.Nodes
	if d == nil || d.Type() != nil || d.Initializer() != nil || !hasName(d.Name(), "cause") || !b.scope.available("cause") || b.vars["cause"] != nil || len(stmts) != 1 || !ast.IsThrowStatement(stmts[0]) {
		return false
	}
	e := stmts[0].Expression()
	if e == nil || !ast.IsNewExpression(e) || !hasName(e.Expression(), "TypeError") || e.TypeArgumentList() != nil || len(e.Arguments()) != 2 {
		return false
	}
	msg, opts := e.Arguments()[0], e.Arguments()[1]
	if !ast.IsIdentifier(msg) || !ast.IsObjectLiteralExpression(opts) || len(opts.Properties()) != 1 {
		return false
	}
	if _, ok := b.scope.constants[msg.Text()]; !ok || b.scope.functions[msg.Text()].fn != nil {
		return false
	}
	b.scope.constants[msg.Text()] = true
	prop := opts.Properties()[0]
	return ast.IsShorthandPropertyAssignment(prop) && hasName(prop.Name(), "cause") && prop.AsShorthandPropertyAssignment().ObjectAssignmentInitializer == nil
}

func (b byteBlock) declarations(list *ast.Node, loop bool) bool {
	if list == nil || !ast.IsVariableDeclarationList(list) {
		return false
	}
	ds := list.AsVariableDeclarationList().Declarations
	flags := list.Flags & ast.NodeFlagsBlockScoped
	if flags != ast.NodeFlagsLet && (loop || flags != ast.NodeFlagsConst) || ds.HasTrailingComma() || len(ds.Nodes) == 0 {
		return false
	}
	for _, d := range ds.Nodes {
		if d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || d.Initializer() == nil {
			return false
		}
		t := b.expr(d.Initializer(), 0)
		if loop && t != localNumber || !b.bind(d.Name(), t, flags == ast.NodeFlagsLet) {
			return false
		}
	}
	return true
}

func (b byteBlock) loop(f *ast.ForStatement) bool {
	outer := b.vars
	b.vars = maps.Clone(outer)
	if !b.declarations(f.Initializer, true) || f.Condition == nil || !ast.IsBinaryExpression(f.Condition) || !ast.IsBlock(f.Statement) {
		return false
	}
	x := f.Condition.AsBinaryExpression()
	if (x.OperatorToken.Kind != ast.KindLessThanToken && x.OperatorToken.Kind != ast.KindLessThanEqualsToken) || b.expr(x.Left, 0) != localNumber || b.expr(x.Right, 0) != localNumber || !b.step(f.Incrementor, 0) {
		return false
	}
	for _, s := range f.Statement.AsBlock().Statements.Nodes {
		if b.owner != "" {
			if !b.bufferStatement(s, 1) {
				return false
			}
			continue
		}
		if !ast.IsExpressionStatement(s) || !ast.IsBinaryExpression(s.Expression()) {
			return false
		}
		op := s.Expression().AsBinaryExpression()
		switch op.OperatorToken.Kind {
		case ast.KindPlusEqualsToken:
			if !ast.IsIdentifier(op.Left) || b.vars[op.Left.Text()] == nil || b.expr(op.Left, 0) != localString || !b.vars[op.Left.Text()].mutable || b.expr(op.Right, 0) != localString {
				return false
			}
		case ast.KindEqualsToken:
			if !ast.IsElementAccessExpression(op.Left) || b.expr(op.Left, 0) != localNumber || b.expr(op.Right, 0) != localNumber {
				return false
			}
		default:
			return false
		}
	}
	for k, v := range b.vars {
		if outer[k] == nil && !v.used {
			return false
		}
	}
	return true
}

func (b byteBlock) step(n *ast.Node, depth int) bool {
	if n == nil || depth > 16 {
		return false
	}
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		if op.OperatorToken.Kind == ast.KindPlusEqualsToken && ast.IsIdentifier(op.Left) {
			v := b.vars[op.Left.Text()]
			return v != nil && v.mutable && b.expr(op.Left, 0) == localNumber && b.expr(op.Right, 0) == localNumber
		}
		return op.OperatorToken.Kind == ast.KindCommaToken && b.step(op.Left, depth+1) && b.step(op.Right, depth+1)
	}
	if !ast.IsPostfixUnaryExpression(n) {
		return false
	}
	x := n.AsPostfixUnaryExpression()
	if !ast.IsIdentifier(x.Operand) {
		return false
	}
	v := b.vars[x.Operand.Text()]
	return v != nil && v.mutable && b.expr(x.Operand, 0) == localNumber
}
