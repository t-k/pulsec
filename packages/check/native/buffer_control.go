package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

func (b byteBlock) checkBuffer(sig byteSignature) bool {
	if ast.IsFunctionDeclaration(sig.fn) {
		b.owner = sig.fn.Name().Text()
	}
	b.async = sig.async
	for i, p := range sig.fn.Parameters() {
		if !b.bind(p.Name(), sig.params[i], true) {
			return false
		}
	}
	return b.body(sig.fn.Body()) && b.allUsed()
}

func (b byteBlock) bufferStatement(n *ast.Node, depth int) bool {
	if depth > 16 {
		return false
	}
	switch n.Kind {
	case ast.KindVariableStatement:
		if n.Modifiers() != nil {
			return false
		}
		list := n.AsVariableStatement().DeclarationList
		if b.scope.inputAlias != "" && len(list.AsVariableDeclarationList().Declarations.Nodes) == 1 && list.AsVariableDeclarationList().Declarations.Nodes[0].Type() != nil {
			return b.viewDeclaration(list)
		}
		if list.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsConst && len(list.AsVariableDeclarationList().Declarations.Nodes) == 1 && ast.IsArrayBindingPattern(list.AsVariableDeclarationList().Declarations.Nodes[0].Name()) {
			return b.awaitAll(list)
		}
		if d := dictionaryConst(list); d != nil && d.Type() == nil && d.Initializer() != nil && ast.IsArrayLiteralExpression(d.Initializer()) && len(d.Initializer().Elements()) == 0 {
			return b.bind(d.Name(), byteChunks, false)
		}
		return b.declarations(list, false)
	case ast.KindWhileStatement:
		if depth != 0 {
			return false
		}
		w := n.AsWhileStatement()
		if !ast.IsPostfixUnaryExpression(w.Expression) || !b.step(w.Expression, 0) || !ast.IsBlock(w.Statement) {
			return false
		}
		stmts := w.Statement.AsBlock().Statements.Nodes
		if len(stmts) != 1 || !ast.IsIfStatement(stmts[0]) || !ast.IsBinaryExpression(stmts[0].AsIfStatement().Expression) {
			return false
		}
		return b.bufferStatement(stmts[0], depth+1)
	case ast.KindIfStatement:
		c := n.AsIfStatement()
		if depth == 0 && b.scope.inputAlias != "" && b.viewBranch(c) {
			return true
		}
		if depth == 0 && b.viewGuard(c) {
			return true
		}
		if c.ElseStatement != nil {
			return false
		}
		if ast.IsPropertyAccessExpression(c.Expression) {
			return b.featureGuard(c)
		}
		if !b.test(c.Expression, 0) {
			return false
		}
		then := c.ThenStatement
		if ast.IsThrowStatement(then) {
			return b.throw(then)
		}
		if !ast.IsBlock(then) {
			return false
		}
		items := then.AsBlock().Statements.Nodes
		for i, stmt := range items {
			if ast.IsReturnStatement(stmt) {
				return i == len(items)-1 && b.result != localVoid && b.expr(stmt.Expression(), 0).fits(b.result)
			}
			if ast.IsThrowStatement(stmt) {
				return i == len(items)-1 && b.throw(stmt)
			}
			if !ast.IsExpressionStatement(stmt) && !ast.IsIfStatement(stmt) || !b.bufferStatement(stmt, depth+1) {
				return false
			}
		}
		return true
	case ast.KindForOfStatement:
		f := n.AsForInOrOfStatement()
		if depth != 0 || f.AwaitModifier != nil || f.Initializer == nil || !ast.IsBlock(f.Statement) || b.expr(f.Expression, 0) != byteBatch {
			return false
		}
		d := dictionaryConst(f.Initializer)
		if d == nil || d.Type() != nil || d.Initializer() != nil {
			return false
		}
		b.vars = maps.Clone(b.vars)
		if !b.bind(d.Name(), byteViews, false) {
			return false
		}
		for _, s := range f.Statement.AsBlock().Statements.Nodes {
			if !ast.IsExpressionStatement(s) || !b.bufferStatement(s, depth+1) {
				return false
			}
		}
		return b.vars[d.Name().Text()].used
	case ast.KindForStatement:
		return depth == 0 && b.loop(n.AsForStatement())
	case ast.KindExpressionStatement:
		e := n.Expression()
		if ast.IsCallExpression(e) {
			if b.pushChunk(n, e) {
				return true
			}
			return b.expr(e, 0) == localVoid
		}
		if !ast.IsBinaryExpression(e) {
			return false
		}
		op := e.AsBinaryExpression()
		if ast.IsElementAccessExpression(op.Left) {
			return op.OperatorToken.Kind == ast.KindEqualsToken && b.expr(op.Left, 0) == localNumber && b.expr(op.Right, 0) == localNumber
		}
		if !ast.IsIdentifier(op.Left) {
			return false
		}
		v := b.vars[op.Left.Text()]
		if v == nil || !v.mutable {
			return false
		}
		switch op.OperatorToken.Kind {
		case ast.KindBarEqualsToken:
			return v.kind == localNumber && b.expr(op.Left, 0) == localNumber && b.expr(op.Right, 0) == localNumber
		case ast.KindPlusEqualsToken:
			return (v.kind == localNumber || v.kind == localString) && b.expr(op.Left, 0) == b.expr(op.Right, 0)
		case ast.KindEqualsToken:
			return v.kind == localString && b.expr(op.Right, 0) == localString
		}
	}
	return false
}

func (b byteBlock) test(n *ast.Node, depth int) bool {
	if depth > 32 {
		return false
	}
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		switch op.OperatorToken.Kind {
		case ast.KindAmpersandAmpersandToken, ast.KindBarBarToken:
			return b.test(op.Left, depth+1) && b.test(op.Right, depth+1)
		case ast.KindEqualsEqualsEqualsToken:
			if ast.IsTypeOfExpression(op.Left) {
				return b.expr(op.Left.Expression(), 0) == localString && ast.IsStringLiteral(op.Right) && op.Right.Text() == "string"
			}
		}
	}
	return b.expr(n, 0) == localBoolean
}

func (b byteBlock) throw(n *ast.Node) bool {
	e := n.Expression()
	if e == nil || !ast.IsNewExpression(e) || e.TypeArgumentList() != nil || !ast.IsIdentifier(e.Expression()) || len(e.Arguments()) != 1 {
		return false
	}
	name := e.Expression().Text()
	g := b.scope.globals
	if name != "TypeError" && name != "RangeError" || !g.unmodified(name) || !g.unmodified(name+"Constructor") {
		return false
	}
	msg := e.Arguments()[0]
	if ast.IsTemplateExpression(msg) {
		for _, s := range msg.AsTemplateExpression().TemplateSpans.Nodes {
			if !b.expr(s.AsTemplateSpan().Expression, 0).fits(localNumber | localString) {
				return false
			}
		}
		return true
	}
	return b.expr(msg, 0) == localString
}
