package main

import "github.com/microsoft/typescript-go/internal/ast"

func walkArrayKind(k walkKind) bool {
	return k == walkList || k == walkRuleList || k == walkStrings || k == walkKeys
}

func (b walkBlock) expr(n *ast.Node, depth int) walkKind {
	if n == nil || depth > 40 {
		return 0
	}
	sub := func(v *ast.Node) walkKind { return b.expr(v, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if n.Text() == "Infinity" {
			return walkNumber
		}
		if k := b.vars[n.Text()]; k != walkPending {
			return k
		}
	case ast.KindStringLiteral, ast.KindNoSubstitutionTemplateLiteral:
		return walkString
	case ast.KindNumericLiteral:
		return walkNumber
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return walkBool
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindArrayLiteralExpression:
		if len(n.Elements()) == 0 {
			return walkEmpty
		}
	case ast.KindAsExpression:
		if sub(n.Expression()) == walkUnknown && b.protocol(n.Type()) == walkRule {
			return walkRule
		}
	case ast.KindPropertyAccessExpression:
		if n.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(n.Name()) {
			return 0
		}
		k := sub(n.Expression())
		if walkArrayKind(k) && hasName(n.Name(), "length") {
			return walkNumber
		}
		if k == walkAPI && hasName(n.Name(), b.tag) {
			return walkTag
		}
	case ast.KindElementAccessExpression:
		e := n.AsElementAccessExpression()
		if e.QuestionDotToken != nil || e.ArgumentExpression == nil {
			return 0
		}
		switch sub(e.Expression) {
		case walkRule:
			key := b.symbol(b.links.home, e.ArgumentExpression)
			if key != nil && key == b.method {
				return walkMethod
			}
			if key != nil && key == b.flag {
				return walkFlag
			}
		case walkAny:
			if sub(e.ArgumentExpression) == walkKey {
				return walkAny
			}
		case walkList:
			if sub(e.ArgumentExpression) == walkNumber {
				return walkAny
			}
		case walkRuleList:
			if sub(e.ArgumentExpression) == walkNumber {
				return walkRule
			}
		case walkHits:
			if sub(e.ArgumentExpression) == walkString {
				return walkAny
			}
		}
	case ast.KindPrefixUnaryExpression:
		x := n.AsPrefixUnaryExpression()
		k := sub(x.Operand)
		if x.Operator == ast.KindExclamationToken && k != 0 && k != walkVoid {
			return walkBool
		}
		if x.Operator == ast.KindMinusToken && k == walkNumber {
			return walkNumber
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if sub(c.Condition) != walkBool {
			return 0
		}
		a, z := sub(c.WhenTrue), sub(c.WhenFalse)
		if a == z && (a == walkNumber || a == walkBool) {
			return a
		}
		if a == walkEmpty && z == walkList {
			return walkList
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		a := sub(op.Left)
		if a == 0 {
			return 0
		}
		switch op.OperatorToken.Kind {
		case ast.KindAmpersandAmpersandToken:
			yes := b.child()
			yes.narrow(op.Left, a)
			right := yes.expr(op.Right, depth+1)
			if (a == walkBool || a == walkRule) && right == walkBool {
				return walkBool
			}
			if a == walkUnknown && right == walkBool {
				return walkUnknown
			}
			if a == walkBool && right == walkFlag {
				return walkFlag
			}
		case ast.KindBarBarToken:
			if a == walkBool && sub(op.Right) == walkBool {
				return walkBool
			}
		case ast.KindQuestionQuestionToken:
			if a == walkMaybeStrings && sub(op.Right) == walkEmpty {
				return walkStrings
			}
		case ast.KindInKeyword:
			if a == walkKey && sub(op.Right) == walkAny {
				return walkBool
			}
		case ast.KindEqualsEqualsEqualsToken:
			if a == walkNumber && sub(op.Right) == walkNumber {
				return walkBool
			}
			if a == walkTag && ast.IsStringLiteral(op.Right) {
				for _, t := range alternatives(b.tags.Type()) {
					if t.AsLiteralTypeNode().Literal.Text() == op.Right.Text() {
						return walkBool
					}
				}
			}
		case ast.KindLessThanToken, ast.KindGreaterThanToken:
			if a == walkNumber && sub(op.Right) == walkNumber {
				return walkBool
			}
		case ast.KindPlusToken:
			if a == walkNumber && sub(op.Right) == walkNumber {
				return walkNumber
			}
		}
	case ast.KindCallExpression:
		return b.call(n, depth+1)
	}
	return 0
}
