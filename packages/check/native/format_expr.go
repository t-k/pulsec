package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b formatScope) expr(n *ast.Node, depth int) localType {
	if n == nil || depth > 32 {
		return 0
	}
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if k := b.vars[n.Text()]; k != 0 {
			b.reads[n.Text()] = true
			return k
		}
	case ast.KindNumericLiteral:
		if _, ok := decimalInteger(n); ok {
			return localNumber
		}
	case ast.KindStringLiteral:
		return localString
	case ast.KindParenthesizedExpression:
		return sub(n.Expression())
	case ast.KindArrayLiteralExpression:
		if len(n.Elements()) == 0 {
			return 0
		}
		for _, e := range n.Elements() {
			if sub(e) != localString {
				return 0
			}
		}
		return localStrings
	case ast.KindPropertyAccessExpression:
		if memberOf(n, ast.KindIdentifier) && hasName(n.Expression(), b.enum) && b.members[n.Name().Text()] {
			b.reads[b.enum] = true
			return localString
		}
		if b.ctx != nil && memberOf(n, ast.KindPropertyAccessExpression) && hasName(n.Name(), "status") && memberOf(n.Expression(), ast.KindIdentifier) && hasName(n.Expression().Expression(), b.context) && responseGetter(b.ctx, n.Expression().Name().Text()) {
			return localNumber
		}
	case ast.KindTemplateExpression:
		for _, span := range n.AsTemplateExpression().TemplateSpans.Nodes {
			if !sub(span.AsTemplateSpan().Expression).fits(localString | localNumber | localBoolean) {
				return 0
			}
		}
		return localString
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if sub(c.Condition) != localBoolean {
			return 0
		}
		yes := sub(c.WhenTrue)
		if yes == sub(c.WhenFalse) {
			return yes
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		x, y := sub(op.Left), sub(op.Right)
		if x == localNumber && y == localNumber {
			switch op.OperatorToken.Kind {
			case ast.KindLessThanToken, ast.KindGreaterThanToken:
				return localBoolean
			case ast.KindSlashToken, ast.KindMinusToken, ast.KindPlusToken, ast.KindBarToken, ast.KindAsteriskToken:
				return localNumber
			}
		}
		if op.OperatorToken.Kind == ast.KindPlusToken && x.fits(localString|localNumber) && y.fits(localString|localNumber) && (x == localString || y == localString) {
			return localString
		}
	case ast.KindCallExpression:
		if !plainViewCall(n, len(n.Arguments())) {
			return 0
		}
		fn, args := n.Expression(), n.Arguments()
		if ast.IsIdentifier(fn) {
			if sig, ok := b.funcs[fn.Text()]; ok && len(args) == len(sig.args) {
				for i, arg := range args {
					if sub(arg) != sig.args[i] {
						return 0
					}
				}
				b.reads[fn.Text()] = true
				return sig.result
			}
			if b.ctx != nil && len(args) == 1 && b.environment(fn, args[0]) {
				return localBoolean
			}
			return 0
		}
		if factoryCall(n, "Date", "now", 0) {
			return localNumber
		}
		if factoryCall(n, "Math", "round", 1) && sub(args[0]) == localNumber {
			return localNumber
		}
		if !memberOf(fn, ast.KindIdentifier) {
			return 0
		}
		k := sub(fn.Expression())
		switch fn.Name().Text() {
		case "slice":
			if k == localString && len(args) == 1 && sub(args[0]) == localNumber {
				return localString
			}
		case "indexOf":
			if k == localString && len(args) == 2 && sub(args[0]) == localString && sub(args[1]) == localNumber {
				return localNumber
			}
		case "replace":
			if k == localString && len(args) == 2 && ast.IsRegularExpressionLiteral(args[0]) && validRegexp(b.home, args[0], b.program.Options().GetEmitScriptTarget()) && sub(args[1]) == localString {
				return localString
			}
		case "join":
			if k == localStrings && len(args) == 1 && sub(args[0]) == localString {
				return localString
			}
		case "map":
			if k != localStrings || len(args) != 1 || !walkArrow(args[0], 1) || args[0].Type() != nil || !(taskBlock{file: b.home}).arrow(args[0]) {
				return 0
			}
			child := b.child()
			p := args[0].Parameters()[0].Name()
			if child.bindValue(p, localString) && child.expr(args[0].Body(), depth+1) == localString && child.reads[p.Text()] {
				return localStrings
			}
		}
	}
	return 0
}
