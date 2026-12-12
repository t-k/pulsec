package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

// Keep the imported constituent opaque. Only use the type as a whole,
// or narrow it with a runtime predicate before accessing any members.
func (s *byteScope) viewAlias(n *ast.Node) bool {
	if n.Modifiers() != nil || n.TypeParameterList() != nil || !validBinding(n.Name().Text()) || !s.available(n.Name().Text()) {
		return false
	}
	key := n.Name().Text()
	switch n.Type().Kind {
	case ast.KindTypeLiteral:
		if s.recordAlias != "" {
			return false
		}
		fields := primitiveFields(n.Type())
		if len(fields) == 0 {
			return false
		}
		for _, kind := range fields {
			if kind != localString {
				return false
			}
		}
		s.recordFields = fields
		s.recordAlias = key
	case ast.KindUnionType:
		if s.inputAlias != "" || !s.globals.unmodified("ArrayBufferView") {
			return false
		}
		var text, buffer, view bool
		for _, part := range alternatives(n.Type()) {
			switch part.Kind {
			case ast.KindStringKeyword:
				text = true
			case ast.KindNumberKeyword, ast.KindBooleanKeyword:
			default:
				switch name := simpleTypeName(part); name {
				case "ArrayBuffer":
					buffer = true
				case "ArrayBufferView":
					view = true
				default:
					if _, ok := s.links.used[name]; !ok {
						return false
					}
					decl := s.links.named(part)
					if decl == nil || !ast.IsTypeAliasDeclaration(decl) || decl.TypeParameterList() != nil {
						return false
					}
				}
			}
		}
		if !text || !view || !buffer {
			return false
		}
		s.inputAlias = key
	default:
		return false
	}
	if s.aliasUse == nil {
		s.aliasUse = map[string]bool{}
	}
	s.aliasUse[key] = false
	return true
}

func (s byteScope) viewAliasType(n *ast.Node) localType {
	name := simpleTypeName(n)
	if name == "" {
		return 0
	}
	switch name {
	case s.recordAlias:
		s.aliasUse[name] = true
		return byteRecord
	case s.inputAlias:
		s.aliasUse[name] = true
		return byteInput
	}
	return 0
}

func (b byteBlock) viewDeclaration(list *ast.Node) bool {
	ds := list.AsVariableDeclarationList().Declarations
	d := ds.Nodes[0]
	if ds.HasTrailingComma() || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	if list.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsConst {
		return b.scope.viewAliasType(d.Type()) == byteRecord && d.Initializer() != nil && objectFits(d.Initializer(), b.scope.recordFields, 0, b.expr) && b.bind(d.Name(), byteRecord, false)
	}
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsLet || d.Initializer() != nil || !ast.IsUnionTypeNode(d.Type()) {
		return false
	}
	a := alternatives(d.Type())
	if len(a) != 2 || simpleTypeName(a[0]) != "ArrayBufferView" || simpleTypeName(a[1]) != "ArrayBuffer" || !b.bind(d.Name(), byteSource, true) {
		return false
	}
	b.vars[d.Name().Text()].pending = true
	return true
}

func viewAssign(n *ast.Node) *ast.BinaryExpression {
	if !ast.IsExpressionStatement(n) || !ast.IsBinaryExpression(n.Expression()) {
		return nil
	}
	x := n.Expression().AsBinaryExpression()
	if x.OperatorToken.Kind != ast.KindEqualsToken || !ast.IsIdentifier(x.Left) {
		return nil
	}
	return x
}

// Definite assignment is a property of both outgoing paths. Do not
// publish the joined type until the second branch has also succeeded.
func (b byteBlock) viewBranch(c *ast.IfStatement) bool {
	if !ast.IsBinaryExpression(c.Expression) || !ast.IsBlock(c.ThenStatement) {
		return false
	}
	op := c.Expression.AsBinaryExpression()
	body := c.ThenStatement.AsBlock().Statements.Nodes
	if op.OperatorToken.Kind == ast.KindAmpersandAmpersandToken && hasName(op.Left, "crypto") && memberOf(op.Right, ast.KindIdentifier) && hasName(op.Right.Expression(), "crypto") && hasName(op.Right.Name(), "subtle") {
		if c.ElseStatement != nil || len(body) == 0 || !b.scope.globals.cryptoBinding() {
			return false
		}
		branch := b
		branch.vars = maps.Clone(b.vars)
		for _, n := range body[:len(body)-1] {
			if !ast.IsVariableStatement(n) || !branch.bufferStatement(n, 1) {
				return false
			}
		}
		last := body[len(body)-1]
		if !ast.IsReturnStatement(last) || !branch.expr(last.Expression(), 0).fits(b.result) {
			return false
		}
		for key, v := range branch.vars {
			if b.vars[key] == nil && !v.used {
				return false
			}
		}
		return true
	}
	if op.OperatorToken.Kind != ast.KindBarBarToken || len(body) != 1 || c.ElseStatement == nil || !ast.IsBlock(c.ElseStatement) || !plainViewCall(op.Left, 1) || !memberOf(op.Left.Expression(), ast.KindIdentifier) || !hasName(op.Left.Expression().Expression(), "ArrayBuffer") || !hasName(op.Left.Expression().Name(), "isView") || !ast.IsBinaryExpression(op.Right) {
		return false
	}
	id := op.Left.Arguments()[0]
	rhs := op.Right.AsBinaryExpression()
	if !ast.IsIdentifier(id) || rhs.OperatorToken.Kind != ast.KindInstanceOfKeyword || !hasName(rhs.Left, id.Text()) || !hasName(rhs.Right, "ArrayBuffer") || b.expr(id, 0) != byteInput {
		return false
	}
	set := viewAssign(body[0])
	if set == nil || !hasName(set.Right, id.Text()) {
		return false
	}
	target := b.vars[set.Left.Text()]
	if target == nil || !target.pending || target.kind != byteSource {
		return false
	}
	other := c.ElseStatement.AsBlock().Statements.Nodes
	if len(other) == 2 {
		if !b.stringify(other[0], id.Text()) {
			return false
		}
		other = other[1:]
	}
	if len(other) != 1 {
		return false
	}
	convert := viewAssign(other[0])
	if convert == nil || !hasName(convert.Left, set.Left.Text()) || !plainViewCall(convert.Right, 1) || !memberOf(convert.Right.Expression(), ast.KindNewExpression) || !hasName(convert.Right.Expression().Name(), "encode") {
		return false
	}
	ctor, arg := convert.Right.Expression().Expression(), convert.Right.Arguments()[0]
	if !hasName(ctor.Expression(), "TextEncoder") || ctor.TypeArgumentList() != nil || len(ctor.Arguments()) != 0 || !b.scope.globals.constructible("TextEncoder") || !plainViewCall(arg, 1) || !hasName(arg.Expression(), "String") || !hasName(arg.Arguments()[0], id.Text()) {
		return false
	}
	target.pending = false
	return true
}

func (b byteBlock) stringify(n *ast.Node, key string) bool {
	if !ast.IsIfStatement(n) || !b.scope.globals.unmodified("JSON") {
		return false
	}
	c := n.AsIfStatement()
	if c.ElseStatement != nil || !ast.IsBinaryExpression(c.Expression) || !ast.IsBlock(c.ThenStatement) {
		return false
	}
	x := c.Expression.AsBinaryExpression()
	stmts := c.ThenStatement.AsBlock().Statements.Nodes
	if len(stmts) != 1 || x.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsTypeOfExpression(x.Left) || !hasName(x.Left.Expression(), key) || !ast.IsStringLiteral(x.Right) || x.Right.Text() != "object" {
		return false
	}
	set := viewAssign(stmts[0])
	if set == nil || !hasName(set.Left, key) || !plainViewCall(set.Right, 1) || !hasName(set.Right.Arguments()[0], key) {
		return false
	}
	fn := set.Right.Expression()
	return memberOf(fn, ast.KindIdentifier) && hasName(fn.Expression(), "JSON") && hasName(fn.Name(), "stringify")
}
