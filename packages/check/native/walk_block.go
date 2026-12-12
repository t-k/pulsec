package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

type walkBlock struct {
	*walkScope
	vars   map[string]walkKind
	writes map[string]bool
	result walkKind
}

func (b walkBlock) child() walkBlock {
	b.vars = maps.Clone(b.vars)
	return b
}

func (b walkBlock) bind(id *ast.Node, k walkKind) bool {
	if k == 0 || !localIdentifier(id) || b.vars[id.Text()] != 0 || b.links.home.Locals[id.Text()] != nil {
		return false
	}
	switch id.Text() {
	case "Array", "Object", "Boolean", "Error", "Reflect", "Infinity":
		return false
	}
	b.vars[id.Text()] = k
	return true
}

func (b walkBlock) body(n *ast.Node, depth int) bool {
	if !ast.IsBlock(n) {
		return b.accept(b.expr(n, depth))
	}
	stmts := n.Statements()
	return len(stmts) > 0 && ast.IsReturnStatement(stmts[len(stmts)-1]) && b.statement(n, depth)
}

func (b walkBlock) accept(k walkKind) bool {
	return k == b.result || k == walkEmpty && b.result == walkStrings
}

func (b walkBlock) statement(n *ast.Node, depth int) bool {
	if depth > 40 {
		return false
	}
	switch n.Kind {
	case ast.KindBlock:
		inner := b.child()
		for i, stmt := range n.Statements() {
			if (ast.IsReturnStatement(stmt) || ast.IsThrowStatement(stmt)) && i != len(n.Statements())-1 || !inner.statement(stmt, depth+1) {
				return false
			}
		}
		return true
	case ast.KindReturnStatement:
		return n.Expression() != nil && b.accept(b.expr(n.Expression(), depth+1))
	case ast.KindThrowStatement:
		e := n.Expression()
		return e != nil && ast.IsNewExpression(e) && hasName(e.Expression(), "Error") && e.TypeArgumentList() == nil && len(e.Arguments()) == 1 && b.expr(e.Arguments()[0], depth+1) == walkString
	case ast.KindIfStatement:
		c := n.AsIfStatement()
		yes := b.child()
		if !yes.test(c.Expression, depth+1) || !yes.statement(c.ThenStatement, depth+1) {
			return false
		}
		if c.ElseStatement != nil {
			return b.child().statement(c.ElseStatement, depth+1)
		}
		if ast.IsReturnStatement(c.ThenStatement) && ast.IsPrefixUnaryExpression(c.Expression) && c.Expression.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken {
			return b.test(c.Expression.AsPrefixUnaryExpression().Operand, depth+1)
		}
		return true
	case ast.KindVariableStatement:
		return n.Modifiers() == nil && b.declaration(n.AsVariableStatement().DeclarationList, depth+1)
	case ast.KindExpressionStatement:
		return b.expr(n.Expression(), depth+1) == walkVoid
	case ast.KindForOfStatement:
		loop := n.AsForInOrOfStatement()
		if loop.AwaitModifier != nil || !ast.IsVariableDeclarationList(loop.Initializer) || b.expr(loop.Expression, depth+1) != walkIterator {
			return false
		}
		d := dictionaryConst(loop.Initializer)
		if d == nil || d.Type() != nil || d.Initializer() != nil || !ast.IsBlock(loop.Statement) {
			return false
		}
		inner := b.child()
		if !inner.bind(d.Name(), walkNumber) {
			return false
		}
		// Evolving arrays are tracked across the loop by declaration. Reading
		// an empty array with no inferred element type is not supported.
		inner.writes = map[string]bool{}
		if !inner.statement(loop.Statement, depth+1) {
			return false
		}
		for key := range inner.writes {
			if b.vars[key] == walkPending {
				b.vars[key] = walkList
			}
		}
		return true
	}
	return false
}

func (b walkBlock) declaration(list *ast.Node, depth int) bool {
	ds := list.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	k := b.expr(d.Initializer(), depth)
	switch list.Flags & ast.NodeFlagsBlockScoped {
	case ast.NodeFlagsLet:
		if k != walkEmpty {
			return false
		}
		if d.Type() == nil {
			return b.bind(d.Name(), walkPending)
		}
		return b.listType(d.Type()) && b.bind(d.Name(), walkRuleList)
	case ast.NodeFlagsConst:
		if d.Type() != nil {
			return false
		}
		if ast.IsObjectBindingPattern(d.Name()) {
			if k != walkAnswer || len(d.Name().Elements()) == 0 {
				return false
			}
			for _, m := range d.Name().Elements() {
				if !ast.IsBindingElement(m) || m.AsBindingElement().PropertyName != nil || m.Initializer() != nil || m.AsBindingElement().DotDotDotToken != nil || !ast.IsIdentifier(m.Name()) {
					return false
				}
				var v walkKind
				switch m.Name().Text() {
				case b.ok:
					v = walkBool
				case b.hits:
					v = walkHits
					if b.optional {
						v = walkOptional
					}
				}
				if !b.bind(m.Name(), v) {
					return false
				}
			}
			return true
		}
		return k != walkVoid && k != walkEmpty && b.bind(d.Name(), k)
	}
	return false
}

// A test on the right of && sees the facts established by the left.
// Other callers clone the bindings before checking a conditional edge.
func (b walkBlock) test(n *ast.Node, depth int) bool {
	if depth > 40 {
		return false
	}
	if ast.IsBinaryExpression(n) && n.AsBinaryExpression().OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
		op := n.AsBinaryExpression()
		return b.test(op.Left, depth+1) && b.test(op.Right, depth+1)
	}
	k := b.expr(n, depth)
	if k == 0 || k == walkVoid {
		return false
	}
	b.narrow(n, k)
	return true
}

func (b walkBlock) narrow(n *ast.Node, k walkKind) {
	if ast.IsIdentifier(n) && k == walkOptional {
		b.vars[n.Text()] = walkHits
	}
	if plainViewCall(n, 1) && ast.IsIdentifier(n.Arguments()[0]) {
		arg := n.Arguments()[0].Text()
		fn := n.Expression()
		if ast.IsIdentifier(fn) && b.funcs[fn.Text()] == walkRule {
			b.vars[arg] = walkRule
		}
		if memberOf(fn, ast.KindIdentifier) && hasName(fn.Expression(), "Array") && hasName(fn.Name(), "isArray") {
			b.vars[arg] = walkList
		}
	}
}
