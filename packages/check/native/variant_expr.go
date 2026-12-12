package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b variantBody) expr(n *ast.Node, depth int) variantKind {
	if n == nil || depth > 32 {
		return vInvalid
	}
	sub := func(v *ast.Node) variantKind { return b.expr(v, depth+1) }
	switch n.Kind {
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return vBool
	case ast.KindThisKeyword:
		return vInstance
	case ast.KindIdentifier:
		if n.Text() == b.inactive {
			return vEmpty
		}
		return b.vars[n.Text()]
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindPropertyAccessExpression:
		if memberOf(n, ast.KindThisKeyword) && hasName(n.Name(), b.item) {
			return vInput
		}
		if memberOf(n, ast.KindIdentifier) {
			file := b.namespaces[n.Expression().Text()]
			if file == nil {
				return vInvalid
			}
			sym := file.Symbol.Exports[n.Name().Text()]
			if sym == nil {
				return vInvalid
			}
			for _, d := range sym.Declarations {
				if ast.IsVariableDeclaration(d) && d.Parent.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsConst && d.Type() == nil && d.Initializer() != nil && ast.IsStringLiteral(d.Initializer()) {
					return vKey
				}
			}
		}
	case ast.KindCallExpression:
		if n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
			return vInvalid
		}
		fn, args := n.Expression(), n.Arguments()
		if memberOf(fn, ast.KindThisKeyword) && len(args) == 0 {
			m := b.methods[fn.Name().Text()]
			if m == nil {
				return vInvalid
			}
			for _, p := range m.Parameters() {
				if p.Initializer() == nil {
					return vInvalid
				}
			}
			return b.result(m.Type())
		}
		if memberOf(fn, ast.KindIdentifier) && hasName(fn.Name(), "some") && sub(fn.Expression()) == vCases && len(args) == 1 && b.some(args[0]) {
			return vBool
		}
		if !ast.IsIdentifier(fn) {
			return vInvalid
		}
		if fn.Text() == "Boolean" && len(args) == 1 && sub(args[0]) == vUnknown {
			return vBool
		}
		switch b.vars[fn.Text()] {
		case vFilter:
			if len(args) == 1 && sub(args[0]) == vInput {
				return vUnknown
			}
		case vFallback, vUnary:
			if len(args) == 1 && sub(args[0]) == vInput {
				return vOutput
			}
		case vPair, vHandler:
			if len(args) == 2 && sub(args[1]) == vInput {
				first := sub(args[0])
				if first == vInput || b.vars[fn.Text()] == vHandler && first == vUnknown {
					return vOutput
				}
			}
		}
	case ast.KindNewExpression:
		if !hasName(n.Expression(), b.class) || len(n.Arguments()) != 2 || sub(n.Arguments()[0]) != vInput {
			return vInvalid
		}
		explicit := n.TypeArgumentList() != nil
		if explicit && !variantArgs(n, b.input, b.output) {
			return vInvalid
		}
		v := n.Arguments()[1]
		if ast.IsConditionalExpression(v) {
			if b.buildState(v, explicit, depth+1) {
				return vInstance
			}
		} else if sub(v) == vState {
			return vInstance
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if b.buildState(n, false, depth+1) {
			return vState
		}
		if ast.IsIdentifier(c.Condition) && b.vars[c.Condition.Text()] == vOptional {
			id := c.Condition.Text()
			if !b.mutable[id] || c.WhenFalse.Kind != ast.KindTrueKeyword || !plainViewCall(c.WhenTrue, 1) || !hasName(c.WhenTrue.Expression(), "Boolean") {
				return vInvalid
			}
			call := c.WhenTrue.Arguments()[0]
			if plainViewCall(call, 1) && hasName(call.Expression(), id) && sub(call.Arguments()[0]) == vInput {
				return vBool
			}
		} else if sub(c.Condition) == vBool && sub(c.WhenTrue) == vUnknown && sub(c.WhenFalse) == vInput {
			return vUnknown
		} else if ast.IsBinaryExpression(c.Condition) {
			test := c.Condition.AsBinaryExpression()
			if test.OperatorToken.Kind == ast.KindInKeyword && sub(test.Left) == vKey && sub(test.Right) == vMap && sub(c.WhenFalse) == vMap && ast.IsElementAccessExpression(c.WhenTrue) {
				x := c.WhenTrue.AsElementAccessExpression()
				if x.QuestionDotToken == nil && sub(x.Expression) == vMap && sub(x.ArgumentExpression) == vKey {
					return vUnknown
				}
			}
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		if op.OperatorToken.Kind == ast.KindAmpersandAmpersandToken && sub(op.Left) == vBool && sub(op.Right) == vBool {
			return vBool
		}
	}
	return vInvalid
}

// Without a contextual type, a mutable property widens true to boolean.
// Require a const assertion before carrying the object through a local.
func (b variantBody) buildState(n *ast.Node, contextual bool, depth int) bool {
	c := n.AsConditionalExpression()
	if !ast.IsObjectLiteralExpression(c.WhenTrue) || !hasName(c.WhenFalse, b.inactive) || b.expr(c.Condition, depth) != vBool {
		return false
	}
	props := c.WhenTrue.Properties()
	if len(props) != 2 {
		return false
	}
	tag, value := propertyValue(props[0], b.tag), propertyValue(props[1], b.value)
	if tag == nil || value == nil {
		return false
	}
	if ast.IsAsExpression(tag) && simpleTypeName(tag.Type()) == "const" {
		tag = tag.Expression()
	} else if !contextual {
		return false
	}
	return tag.Kind == ast.KindTrueKeyword && b.expr(value, depth) == vOutput
}
