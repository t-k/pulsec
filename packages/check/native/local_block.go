package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

type localBinding struct {
	kind                   localType
	fields                 localFields
	mutable, used, pending bool
	wide, compared         bool
}
type localBlock struct {
	program localProgram
	vars    map[string]*localBinding
	result  localType
	loop    bool
	probe   bool
	depth   int
}

func localIdentifier(id *ast.Node) bool {
	return ast.IsIdentifier(id) && id.Text() != "await" && (validBinding(id.Text()) || ast.IsContextualKeyword(scanner.StringToToken(id.Text())))
}

func (b localBlock) bind(id *ast.Node, v *localBinding) bool {
	if !localIdentifier(id) || b.probe && id.Text() == "globalThis" || b.vars[id.Text()] != nil || b.program.functions[id.Text()].node != nil {
		return false
	}
	if _, imported := b.program.links.used[id.Text()]; imported {
		return false
	}
	b.vars[id.Text()] = v
	return true
}

func (b localBlock) declaration(n *ast.Node) bool {
	if n.Modifiers() != nil {
		return false
	}
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	flags := list.Flags & ast.NodeFlagsBlockScoped
	if flags != ast.NodeFlagsConst && flags != ast.NodeFlagsLet || len(ds) != 1 {
		return false
	}
	d := ds[0]
	v := d.Initializer()
	if v == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	if b.probe && (flags != ast.NodeFlagsConst || d.Type() != nil) {
		return false
	}
	if b.probe && ast.IsObjectBindingPattern(d.Name()) {
		return b.runtimeBindings(d.Name(), v)
	}
	binding := &localBinding{mutable: flags == ast.NodeFlagsLet}
	if ast.IsArrayLiteralExpression(v) && len(v.AsArrayLiteralExpression().Elements.Nodes) == 0 {
		if binding.mutable {
			return false
		}
		binding.kind = localStrings
		binding.pending = d.Type() == nil
		if !binding.pending && localAnnotation(d.Type()) != localStrings {
			return false
		}
	} else {
		binding.kind = b.expr(v, 0)
		if binding.kind == 0 || binding.kind == localObject || d.Type() != nil && localAnnotation(d.Type()) != binding.kind {
			return false
		}
	}
	binding.wide = binding.mutable && ast.IsStringLiteral(v)
	return b.bind(d.Name(), binding)
}

func (b localBlock) block(n *ast.Node, outer bool) bool {
	if b.depth > 24 || !ast.IsBlock(n) {
		return false
	}
	b.depth++
	nodes := n.AsBlock().Statements.Nodes
	if outer && (len(nodes) == 0 || !ast.IsReturnStatement(nodes[len(nodes)-1])) {
		return false
	}
	var parent map[string]*localBinding
	for i, stmt := range nodes {
		if b.probe && !ast.IsVariableStatement(stmt) && !ast.IsReturnStatement(stmt) && !ast.IsIfStatement(stmt) {
			return false
		}
		switch stmt.Kind {
		case ast.KindVariableStatement:
			if !outer && parent == nil {
				parent = b.vars
				b.vars = maps.Clone(parent)
			}
			if !b.declaration(stmt) {
				return false
			}
		case ast.KindThrowStatement:
			if i != len(nodes)-1 || !b.exception(stmt.Expression()) {
				return false
			}
		case ast.KindReturnStatement:
			if b.loop || i != len(nodes)-1 {
				return false
			}
			result := localUndefined
			if stmt.Expression() != nil {
				result = b.expr(stmt.Expression(), 0)
			}
			if !result.fits(b.result) {
				return false
			}
		case ast.KindIfStatement:
			if !b.branch(stmt) {
				return false
			}
		case ast.KindForOfStatement:
			if !outer || !b.forOf(stmt) {
				return false
			}
		case ast.KindExpressionStatement:
			e := stmt.Expression()
			if ast.IsBinaryExpression(e) {
				op := e.AsBinaryExpression()
				if !ast.IsIdentifier(op.Left) {
					return false
				}
				v := b.vars[op.Left.Text()]
				if v == nil || !v.mutable || (op.OperatorToken.Kind != ast.KindEqualsToken && !(op.OperatorToken.Kind == ast.KindPlusEqualsToken && v.kind == localString)) || b.expr(op.Right, 0) != v.kind {
					return false
				}
			} else if !ast.IsCallExpression(e) || b.expr(e, 0) == 0 {
				return false
			}
		default:
			return false
		}
	}
	return parent == nil || b.usedSince(parent)
}

func (b localBlock) branch(n *ast.Node) bool {
	for count := 0; count < 24; count++ {
		c := n.AsIfStatement()
		if b.expr(c.Expression, 0) != localBoolean || !b.block(c.ThenStatement, false) {
			return false
		}
		// Failure of an equality test against a literal does not give
		// the else branch a positive literal type. This also holds for
		// the leftmost test in a conjunction.
		first := c.Expression
		for ast.IsBinaryExpression(first) && first.AsBinaryExpression().OperatorToken.Kind == ast.KindAmpersandAmpersandToken {
			first = first.AsBinaryExpression().Left
		}
		if ast.IsBinaryExpression(first) {
			op := first.AsBinaryExpression()
			if op.OperatorToken.Kind == ast.KindEqualsEqualsEqualsToken && ast.IsIdentifier(op.Left) {
				b.vars[op.Left.Text()].compared = false
			}
		}
		if c.ElseStatement == nil {
			return true
		}
		if !ast.IsIfStatement(c.ElseStatement) {
			return b.block(c.ElseStatement, false)
		}
		n = c.ElseStatement
	}
	return false
}

func (b localBlock) forOf(n *ast.Node) bool {
	loop := n.AsForInOrOfStatement()
	if loop.AwaitModifier != nil || !ast.IsVariableDeclarationList(loop.Initializer) || loop.Initializer.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || b.expr(loop.Expression, 0) != localStrings {
		return false
	}
	ds := loop.Initializer.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	v := &localBinding{kind: localString, wide: true}
	if d.Initializer() != nil || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || !b.bind(d.Name(), v) {
		return false
	}
	b.loop = true
	ok := b.block(loop.Statement, false) && v.used
	delete(b.vars, d.Name().Text())
	return ok
}
