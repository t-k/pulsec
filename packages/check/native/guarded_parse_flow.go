package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

const parseUnknown localType = 1 << 60

type parseSlot struct {
	kind     localType
	mutable  bool
	property string
}
type parseFlow struct {
	schema *asyncSchema
	result string
	vars   map[string]parseSlot
	reads  map[string]bool
}

func (b parseFlow) bind(id *ast.Node, t localType, mutable bool) bool {
	if !localIdentifier(id) || t == 0 || id.Text() == "TypeError" || b.schema.links.home.Locals[id.Text()] != nil {
		return false
	}
	k := id.Text()
	if _, exists := b.reads[k]; exists {
		return false
	}
	b.vars[k] = parseSlot{kind: t, mutable: mutable}
	b.reads[k] = false
	return true
}

func (b parseFlow) read(n *ast.Node) parseSlot {
	if !ast.IsIdentifier(n) {
		return parseSlot{}
	}
	v := b.vars[n.Text()]
	if v.kind != 0 {
		b.reads[n.Text()] = true
	}
	return v
}

func (b parseFlow) text(n *ast.Node) bool {
	return ast.IsStringLiteral(n) || b.read(n).kind == localString
}

func (b parseFlow) declaration(n *ast.Node) bool {
	if n.Modifiers() != nil {
		return false
	}
	list := n.AsVariableStatement().DeclarationList
	if list.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsLet {
		ds := list.AsVariableDeclarationList().Declarations
		if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
			return false
		}
		d := ds.Nodes[0]
		return d.Type() != nil && d.Type().Kind == ast.KindUnknownKeyword && d.Initializer() == nil && b.bind(d.Name(), parseUnknown, true)
	}
	d := dictionaryConst(list)
	if d == nil || d.Type() != nil || d.Initializer() == nil {
		return false
	}
	e := d.Initializer()
	if b.text(e) {
		return b.bind(d.Name(), localString, false)
	}
	if !plainViewCall(e, 1) || !memberOf(e.Expression(), ast.KindIdentifier) || !hasName(e.Expression().Name(), "split") || b.read(e.Expression().Expression()).kind != localString || !b.text(e.Arguments()[0]) {
		return false
	}
	return b.bind(d.Name(), localStrings, false)
}

func (b parseFlow) assign(n *ast.Node) bool {
	if !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindEqualsToken {
		return false
	}
	dst, src := op.Left, op.Right
	if ast.IsArrayLiteralExpression(dst) {
		if len(dst.Elements()) != 1 || b.read(src).kind != localStrings {
			return false
		}
		dst = dst.Elements()[0]
	} else if memberOf(src, ast.KindIdentifier) {
		v := b.read(src.Expression())
		if v.kind != localObject || v.property == "" || !hasName(src.Name(), v.property) {
			return false
		}
	} else if b.read(src).kind == 0 {
		return false
	}
	if !ast.IsIdentifier(dst) {
		return false
	}
	v := b.vars[dst.Text()]
	// A write to a narrowed slot would invalidate a fact held by the
	// parent block. Delegate until the parent can track those writes.
	return v.mutable && v.kind == parseUnknown
}

func (b parseFlow) length(n *ast.Node, depth int) bool {
	if depth > 24 || !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	if op.OperatorToken.Kind == ast.KindBarBarToken {
		return b.length(op.Left, depth+1) && b.length(op.Right, depth+1)
	}
	return op.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && memberOf(op.Left, ast.KindIdentifier) && hasName(op.Left.Name(), "length") && b.read(op.Left.Expression()).kind == localStrings && ast.IsNumericLiteral(op.Right)
}

// Only propagate a branch's facts past a conditional when the other edge
// terminates. A successful property test applies to that receiver alone.
func (b parseFlow) branch(c *ast.IfStatement, depth int) (bool, bool) {
	if !ast.IsBinaryExpression(c.Expression) {
		return false, false
	}
	yes, no := b, b
	yes.vars, no.vars = maps.Clone(b.vars), maps.Clone(b.vars)
	op := c.Expression.AsBinaryExpression()
	key := ""
	if !b.length(c.Expression, 0) {
		switch op.OperatorToken.Kind {
		case ast.KindInKeyword:
			v := b.read(op.Right)
			if v.kind != localObject || !ast.IsStringLiteral(op.Left) {
				return false, false
			}
			v.property = op.Left.Text()
			yes.vars[op.Right.Text()] = v
		default:
			test := op
			if op.OperatorToken.Kind == ast.KindAmpersandAmpersandToken || op.OperatorToken.Kind == ast.KindBarBarToken {
				if !ast.IsBinaryExpression(op.Left) {
					return false, false
				}
				test = op.Left.AsBinaryExpression()
			}
			if !ast.IsTypeOfExpression(test.Left) || !ast.IsStringLiteral(test.Right) {
				return false, false
			}
			id := test.Left.Expression()
			v := b.read(id)
			if v.kind == 0 {
				return false, false
			}
			key = id.Text()
			positive := test.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken
			if !positive && test.OperatorToken.Kind != ast.KindExclamationEqualsEqualsToken {
				return false, false
			}
			var match localType
			switch test.Right.Text() {
			case "string":
				match = localString
			case "object":
				match = localObject
			default:
				return false, false
			}
			if v.kind == parseUnknown {
				if match != localString {
					return false, false
				}
			} else if !v.kind.fits(localString|localObject) || v.kind&match == 0 {
				return false, false
			}
			if test != op {
				if positive {
					if op.OperatorToken.Kind != ast.KindAmpersandAmpersandToken || !hasName(op.Right, key) {
						return false, false
					}
				} else if op.OperatorToken.Kind != ast.KindBarBarToken || !ast.IsPrefixUnaryExpression(op.Right) || op.Right.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken || !hasName(op.Right.AsPrefixUnaryExpression().Operand, key) {
					return false, false
				}
			}
			hit, miss := v, v
			hit.kind = match
			if test == op && v.kind != parseUnknown {
				miss.kind = miss.kind.exclude(match)
			}
			if !positive {
				hit, miss = miss, hit
			}
			yes.vars[key], no.vars[key] = hit, miss
		}
	}
	a, ok := yes.statement(c.ThenStatement, depth+1)
	if !ok {
		return false, false
	}
	other := false
	if c.ElseStatement != nil {
		other, ok = no.statement(c.ElseStatement, depth+1)
		if !ok {
			return false, false
		}
	}
	if key != "" && a != other {
		if a {
			b.vars[key] = no.vars[key]
		} else {
			b.vars[key] = yes.vars[key]
		}
	}
	return a && other, true
}

func (b parseFlow) statement(n *ast.Node, depth int) (bool, bool) {
	if depth > 32 {
		return false, false
	}
	switch n.Kind {
	case ast.KindBlock:
		return b.block(n.Statements(), depth+1)
	case ast.KindIfStatement:
		return b.branch(n.AsIfStatement(), depth)
	case ast.KindThrowStatement:
		e := n.Expression()
		return true, e != nil && ast.IsNewExpression(e) && hasName(e.Expression(), "TypeError") && e.TypeArgumentList() == nil && len(e.Arguments()) == 1 && b.text(e.Arguments()[0])
	case ast.KindExpressionStatement:
		return false, b.assign(n.Expression())
	case ast.KindEmptyStatement:
		return false, true
	}
	return false, false
}

func (b parseFlow) block(stmts []*ast.Node, depth int) (bool, bool) {
	for i, n := range stmts {
		if ast.IsVariableStatement(n) {
			if !b.declaration(n) {
				return false, false
			}
			continue
		}
		exits, ok := b.statement(n, depth)
		if !ok || exits {
			return exits, ok && i == len(stmts)-1
		}
	}
	return false, true
}
