package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

// The upper bits are local to this expression evaluator. Shared primitive
// types come from localAnnotation and cannot contain these object tags.
const (
	flowResponse localType = 1 << (15 + iota)
	flowHeaders
	flowStream
	flowUnknown
	flowPromise
	flowJSON
)

type responseFlow struct {
	links                          classLinks
	ctx                            *ast.Node
	globals                        *globalValues
	fields                         localFields
	options, receiver, next        string
	vars                           map[string]localType
	used                           map[string]bool
	inside, called, read, accessed bool
}

func (b *responseFlow) declare(s *ast.Node, top bool) bool {
	if !ast.IsVariableStatement(s) || s.Modifiers() != nil {
		return false
	}
	d := dictionaryConst(s.AsVariableStatement().DeclarationList)
	if d == nil || d.Type() != nil || d.Initializer() == nil {
		return false
	}
	key := d.Name().Text()
	if !b.fresh(key) {
		return false
	}
	var kind localType
	if top {
		if d.Initializer().Kind != ast.KindRegularExpressionLiteral || !b.globals.unmodified("RegExp") || !validRegexp(b.links.home, d.Initializer(), b.links.program.Options().GetEmitScriptTarget()) {
			return false
		}
		kind = localRegex
	} else {
		kind = b.expr(d.Initializer(), 0)
		if kind == 0 || kind == localVoid || kind == flowPromise {
			return false
		}
	}
	b.vars[key] = kind
	b.used[key] = false
	return true
}

func (b *responseFlow) fresh(key string) bool {
	_, exists := b.vars[key]
	_, seen := b.used[key]
	return !exists && !seen && key != "Response" && key != "JSON" && key != "Promise"
}

// A catch that exits the callback leaves only the successful assignment
// reachable. Reject catch bindings, finally blocks and partial assignments.
func (b *responseFlow) attempt(decl, stmt *ast.Node) bool {
	list := decl.AsVariableStatement().DeclarationList
	items := list.AsVariableDeclarationList().Declarations
	if decl.Modifiers() != nil || list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || len(items.Nodes) != 1 || items.HasTrailingComma() || !ast.IsTryStatement(stmt) {
		return false
	}
	d := items.Nodes[0]
	if !localIdentifier(d.Name()) || d.Type() == nil || d.Type().Kind != ast.KindUnknownKeyword || d.Initializer() != nil || d.AsVariableDeclaration().ExclamationToken != nil || !b.fresh(d.Name().Text()) {
		return false
	}
	tr := stmt.AsTryStatement()
	if tr.FinallyBlock != nil || tr.CatchClause == nil {
		return false
	}
	c := tr.CatchClause.AsCatchClause()
	body, catch := tr.TryBlock.AsBlock().Statements.Nodes, c.Block.AsBlock().Statements.Nodes
	if c.VariableDeclaration != nil || len(catch) != 1 || !ast.IsReturnStatement(catch[0]) || catch[0].Expression() != nil || len(body) != 1 || !ast.IsExpressionStatement(body[0]) || !ast.IsBinaryExpression(body[0].Expression()) {
		return false
	}
	x := body[0].Expression().AsBinaryExpression()
	key := d.Name().Text()
	if x.OperatorToken.Kind != ast.KindEqualsToken || !hasName(x.Left, key) || b.expr(x.Right, 0) != flowUnknown {
		return false
	}
	b.vars[key] = flowUnknown
	b.used[key] = false
	return true
}

func (b *responseFlow) block(n *ast.Node, depth int) bool {
	if depth > 16 || !ast.IsBlock(n) {
		return false
	}
	stmts := n.AsBlock().Statements.Nodes
	for i := 0; i < len(stmts); i++ {
		s := stmts[i]
		switch s.Kind {
		case ast.KindVariableStatement:
			if !b.declare(s, false) {
				if i+1 >= len(stmts) || !b.attempt(s, stmts[i+1]) {
					return false
				}
				i++
			}
		case ast.KindExpressionStatement:
			e := s.Expression()
			if ast.IsBinaryExpression(e) {
				x := e.AsBinaryExpression()
				if x.OperatorToken.Kind != ast.KindEqualsToken || !b.writable(x.Left) || b.expr(x.Right, 0) != flowResponse {
					return false
				}
			} else if (!ast.IsCallExpression(e) && !ast.IsAwaitExpression(e)) || b.expr(e, 0) == 0 {
				return false
			}
		case ast.KindIfStatement:
			c := s.AsIfStatement()
			outer := b.vars
			b.vars = maps.Clone(outer)
			if c.ElseStatement != nil || !b.guard(c.Expression, 0) || !b.block(c.ThenStatement, depth+1) {
				return false
			}
			b.vars = outer
		default:
			return false
		}
	}
	return true
}

func (b *responseFlow) guard(n *ast.Node, depth int) bool {
	if depth > 48 {
		return false
	}
	if ast.IsBinaryExpression(n) && n.AsBinaryExpression().OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
		op := n.AsBinaryExpression()
		return b.guard(op.Left, depth+1) && b.guard(op.Right, depth+1)
	}
	if !ast.IsIdentifier(n) && !ast.IsCallExpression(n) {
		return false
	}
	kind := b.expr(n, 0)
	if !kind.fits(localBoolean | localString | localNull | localUndefined) {
		return false
	}
	if ast.IsIdentifier(n) {
		b.vars[n.Text()] = kind.exclude(localNull | localUndefined)
	}
	return true
}

func (b *responseFlow) expr(n *ast.Node, depth int) localType {
	if n == nil || depth > 48 {
		return 0
	}
	sub := func(e *ast.Node) localType { return b.expr(e, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		key := n.Text()
		if v := b.vars[key]; v != 0 {
			b.used[key] = true
			return v
		}
	case ast.KindStringLiteral:
		return localString
	case ast.KindNumericLiteral:
		return localNumber
	case ast.KindPropertyAccessExpression:
		if !ast.IsIdentifier(n.Name()) {
			return 0
		}
		key := n.Name().Text()
		if n.AsPropertyAccessExpression().QuestionDotToken != nil {
			if hasName(n.Expression(), b.options) {
				kind := b.fields[key]
				if kind != 0 {
					b.read = true
					return kind.exclude(localOptional).join(localUndefined)
				}
			}
			return 0
		}
		if b.inside && hasName(n.Expression(), b.receiver) && responseGetter(b.ctx, key) {
			b.accessed = true
			return flowResponse
		}
		if sub(n.Expression()) == flowResponse {
			switch key {
			case "headers":
				return flowHeaders
			case "body":
				if b.globals.unmodified("Body") && b.globals.domInterface("ReadableStream") {
					return flowStream | localNull
				}
			}
		}
	case ast.KindBinaryExpression:
		x := n.AsBinaryExpression()
		a, c := sub(x.Left), sub(x.Right)
		if a == 0 || c == 0 {
			return 0
		}
		switch x.OperatorToken.Kind {
		case ast.KindQuestionQuestionToken:
			if !a.disjoint(localNull|localUndefined) && a.fits(localString|localNumber|localBoolean|localNull|localUndefined) {
				return a.coalesce(localNull|localUndefined, c)
			}
		case ast.KindBarBarToken:
			if !ast.IsStringLiteral(x.Left) && a.fits(localString|localBoolean|localUndefined|localNull) && c.fits(localString|localBoolean|localUndefined|localNull) {
				return a.exclude(localNull | localUndefined).join(c)
			}
		case ast.KindEqualsEqualsEqualsToken:
			if ast.IsCallExpression(x.Left) && a&localString != 0 && ast.IsStringLiteral(x.Right) {
				return localBoolean
			}
		}
	case ast.KindCallExpression:
		return b.call(n, depth+1)
	case ast.KindAwaitExpression:
		if b.inside {
			switch sub(n.Expression()) {
			case flowJSON:
				return flowUnknown
			case flowPromise:
				return localVoid
			}
		}
	case ast.KindNewExpression:
		if hasName(n.Expression(), "Response") && n.TypeArgumentList() == nil && len(n.Arguments()) == 2 && sub(n.Arguments()[0]) == localString && sub(n.Arguments()[1]) == flowResponse && b.globals.domInterface("ResponseInit") {
			return flowResponse
		}
	}
	return 0
}
