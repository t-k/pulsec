package main

import (
	"strconv"

	"github.com/microsoft/typescript-go/internal/ast"
)

type indexedEnv struct {
	vars map[string]*indexedType
	read map[string]bool
}

func (e indexedEnv) get(k string) *indexedType {
	e.read[k] = true
	return e.vars[k]
}

func (e indexedEnv) expr(n *ast.Node, depth int) *indexedType {
	if n == nil || depth > 16 {
		return nil
	}
	switch n.Kind {
	case ast.KindIdentifier:
		return e.get(n.Text())
	case ast.KindStringLiteral:
		if indexLiteral(n.Text()) {
			return indexString
		}
	case ast.KindNumericLiteral:
		return indexNumber
	case ast.KindParenthesizedExpression:
		return e.expr(n.Expression(), depth+1)
	case ast.KindElementAccessExpression:
		a := n.AsElementAccessExpression()
		base := e.expr(a.Expression, depth+1)
		if base == nil || a.QuestionDotToken != nil {
			return nil
		}
		key := a.ArgumentExpression
		switch base.kind {
		case ast.KindTypeReference:
			if e.expr(key, depth+1) == indexString {
				return base.parts[0]
			}
		case ast.KindArrayType:
			if e.expr(key, depth+1) == indexNumber {
				return base.parts[0]
			}
		case ast.KindTupleType:
			if ast.IsNumericLiteral(key) {
				i, err := strconv.ParseUint(key.Text(), 10, 31)
				if err == nil && int(i) < len(base.parts) {
					return base.parts[i]
				}
			}
		}
	case ast.KindBinaryExpression:
		b := n.AsBinaryExpression()
		if b.OperatorToken.Kind == ast.KindBarBarToken {
			a := e.expr(b.Left, depth+1)
			if a.present() != nil && a.same(e.expr(b.Right, depth+1)) {
				return a
			}
		}
	case ast.KindCallExpression:
		m := n.Expression()
		if !memberOf(m, ast.KindIdentifier) {
			return nil
		}
		recv := e.get(m.Expression().Text())
		if recv == indexString && hasName(m.Name(), "match") && plainViewCall(n, 1) && e.expr(n.Arguments()[0], depth+1) == indexRegex {
			return &indexedType{ast.KindUnionType, []*indexedType{indexMatch, indexNull}}
		}
		if recv == indexMatch && hasName(m.Name(), "indexOf") && plainViewCall(n, 2) && e.expr(n.Arguments()[0], depth+1) == indexString && e.expr(n.Arguments()[1], depth+1) == indexNumber {
			return indexNumber
		}
	}
	return nil
}

func (e indexedEnv) accepts(n *ast.Node, t *indexedType) bool {
	if n == nil {
		return false
	}
	if t.same(e.expr(n, 0)) {
		return true
	}
	if t.kind == ast.KindUnionType {
		for _, part := range t.parts {
			if e.accepts(n, part) {
				return true
			}
		}
	}
	if !ast.IsArrayLiteralExpression(n) {
		return false
	}
	xs := n.AsArrayLiteralExpression().Elements.Nodes
	if t.kind == ast.KindArrayType {
		return len(xs) == 0
	}
	if t.kind != ast.KindTupleType || len(xs) != len(t.parts) {
		return false
	}
	for i, x := range xs {
		if !e.accepts(x, t.parts[i]) {
			return false
		}
	}
	return true
}

func indexedConst(stmt *ast.Node) *ast.Node {
	if !ast.IsVariableStatement(stmt) || stmt.Modifiers() != nil {
		return nil
	}
	return dictionaryConst(stmt.AsVariableStatement().DeclarationList)
}

// A returning negative guard removes null on the only continuing path.
func (s *indexedScope) callback(fn *ast.Node, env indexedEnv, want *indexedType, param string) bool {
	if !ast.IsArrowFunction(fn) || fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() != nil || len(fn.Parameters()) != 2 || !ast.IsBlock(fn.Body()) {
		return false
	}
	for _, p := range fn.Parameters() {
		if !localIdentifier(p.Name()) || p.Type() != nil || p.Initializer() != nil || p.QuestionToken() != nil || p.Modifiers() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || env.vars[p.Name().Text()] != nil {
			return false
		}
		env.vars[p.Name().Text()] = indexString
	}
	nodes := fn.Body().AsBlock().Statements.Nodes
	for i, stmt := range nodes {
		if ast.IsReturnStatement(stmt) {
			return i == len(nodes)-1 && env.accepts(stmt.Expression(), want)
		}
		if ast.IsIfStatement(stmt) {
			c := stmt.AsIfStatement()
			if c.ElseStatement != nil || !ast.IsBlock(c.ThenStatement) {
				return false
			}
			body := c.ThenStatement.AsBlock().Statements.Nodes
			test := c.Expression
			neg := ast.IsPrefixUnaryExpression(test) && test.AsPrefixUnaryExpression().Operator == ast.KindExclamationToken
			if neg {
				test = test.AsPrefixUnaryExpression().Operand
			}
			if !ast.IsIdentifier(test) || env.get(test.Text()) == nil || len(body) != 1 || !ast.IsReturnStatement(body[0]) || !env.accepts(body[0].Expression(), want) {
				return false
			}
			if neg {
				v := env.vars[test.Text()].present()
				if v == nil {
					return false
				}
				env.vars[test.Text()] = v
			}
			continue
		}
		d := indexedConst(stmt)
		if d == nil || d.Type() != nil || d.Initializer() == nil || env.vars[d.Name().Text()] != nil {
			return false
		}
		v := d.Initializer()
		var typ *indexedType
		if ast.IsAsExpression(v) {
			typ = s.expand(v.Type(), param)
			if !typ.same(env.expr(v.Expression(), 0).present()) {
				return false
			}
		} else {
			typ = env.expr(v, 0)
		}
		if typ == nil {
			return false
		}
		env.vars[d.Name().Text()] = typ
	}
	return false
}

// Leave inherited property names to full property lookup, even if a
// literal reaches the index indirectly through a const binding.
func indexLiteral(key string) bool {
	switch key {
	case "toString", "toLocaleString", "valueOf", "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "__proto__":
		return false
	}
	return true
}
