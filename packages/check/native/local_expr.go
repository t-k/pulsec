package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b localBlock) expr(n *ast.Node, depth int) localType {
	if n == nil || depth > 48 {
		return 0
	}
	if b.probe {
		return b.probeExpr(n, depth)
	}
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if v := b.vars[n.Text()]; v != nil && !v.pending {
			v.used = true
			return v.kind
		}
	case ast.KindStringLiteral:
		return localString
	case ast.KindNullKeyword:
		return localNull
	case ast.KindNumericLiteral:
		return localNumber
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return localBoolean
	case ast.KindRegularExpressionLiteral:
		if validRegexp(b.program.file, n, b.program.target) {
			return localRegex
		}
	case ast.KindPropertyAccessExpression:
		if memberOf(n, ast.KindCallExpression) && hasName(n.Name(), "length") && sub(n.Expression()) == localList {
			return localNumber
		}
		if !memberOf(n, ast.KindIdentifier) {
			return 0
		}
		v := b.vars[n.Expression().Text()]
		if v == nil || v.pending && !b.loop {
			return 0
		}
		v.used = true
		if v.kind == localObject {
			return v.fields[n.Name().Text()].exclude(localOptional)
		}
		if hasName(n.Name(), "length") && (v.kind == localString || v.kind == localStrings || v.kind == localList) {
			return localNumber
		}
	case ast.KindElementAccessExpression:
		a := n.AsElementAccessExpression()
		if a.QuestionDotToken != nil {
			return 0
		}
		index := sub(a.ArgumentExpression)
		if index == localString && sub(a.Expression) == localStringTable {
			return localString
		}
		if index == localNumber {
			switch sub(a.Expression) {
			case localList:
				return localTree
			case localString, localStrings:
				return localString
			}
		}
	case ast.KindPrefixUnaryExpression:
		op := n.AsPrefixUnaryExpression()
		arg := sub(op.Operand)
		if op.Operator == ast.KindExclamationToken && (arg == localMatch || arg == localBoolean) {
			return localBoolean
		}
		if op.Operator == ast.KindMinusToken && arg == localNumber {
			return localNumber
		}
	case ast.KindBinaryExpression:
		op := n.AsBinaryExpression()
		x, y := sub(op.Left), sub(op.Right)
		if x == 0 || y == 0 {
			return 0
		}
		switch op.OperatorToken.Kind {
		case ast.KindMinusToken:
			if x == localNumber && y == localNumber {
				return localNumber
			}
		case ast.KindPlusToken:
			if x == y && (x == localString || x == localNumber) {
				return x
			}
		case ast.KindGreaterThanToken, ast.KindLessThanToken:
			if x == localNumber && y == localNumber {
				return localBoolean
			}
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			if x == localNumber && y == localNumber && (ast.IsCallExpression(op.Left) || ast.IsPropertyAccessExpression(op.Left)) && (ast.IsNumericLiteral(op.Right) || ast.IsIdentifier(op.Right)) {
				return localBoolean
			}
			if x&y == 0 || !ast.IsStringLiteral(op.Right) {
				return 0
			}
			switch op.Left.Kind {
			case ast.KindIdentifier:
				v := b.vars[op.Left.Text()]
				if v == nil || !v.wide || v.compared {
					return 0
				}
				v.compared = true
			case ast.KindElementAccessExpression, ast.KindCallExpression:
			default:
				return 0
			}
			return localBoolean
		case ast.KindAmpersandAmpersandToken:
			if x == localBoolean && y == localBoolean {
				return localBoolean
			}
		case ast.KindBarBarToken:
			if x == localBoolean && y == localBoolean {
				return localBoolean
			}
			if x.fits(localString|localUndefined) && y == localString && !ast.IsStringLiteral(op.Left) {
				return localString
			}
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if b.program.tree != "" && b.normalize(c) {
			return localList
		}
		if !ast.IsIdentifier(c.Condition) || !sub(c.Condition).fits(localString|localBoolean) {
			return 0
		}
		yes, no := sub(c.WhenTrue), sub(c.WhenFalse)
		if yes != 0 && no != 0 {
			return yes | no
		}
	case ast.KindCallExpression:
		return b.call(n, depth+1)
	}
	return 0
}

func (b localBlock) call(n *ast.Node, depth int) localType {
	if n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
		return 0
	}
	fn, args := n.Expression(), n.Arguments()
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	if ast.IsIdentifier(fn) {
		sig := b.program.functions[fn.Text()]
		if sig.node == nil || sig.param == 0 || sig.rest || len(args) != 1 {
			return 0
		}
		if sig.param == localObject {
			if !objectFits(args[0], sig.fields, depth+1, b.expr) {
				return 0
			}
		} else if !sub(args[0]).fits(sig.param) {
			return 0
		}
		return sig.result
	}
	if !ast.IsPropertyAccessExpression(fn) || fn.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(fn.Name()) {
		return 0
	}
	receiver := fn.Expression()
	key := fn.Name().Text()
	var v *localBinding
	if ast.IsIdentifier(receiver) {
		v = b.vars[receiver.Text()]
	}
	var kind localType
	if v != nil && v.pending {
		if !b.loop || key != "push" && key != "pop" && key != "at" {
			return 0
		}
		kind = localStrings
	} else {
		kind = sub(receiver)
	}
	switch kind {
	case localString:
		switch key {
		case "charCodeAt":
			if len(args) == 1 && sub(args[0]) == localNumber {
				return localNumber
			}
		case "slice":
			if len(args) == 2 && sub(args[0]) == localNumber && sub(args[1]) == localNumber {
				return localString
			}
		case "replace":
			if len(args) == 2 && sub(args[0]).fits(localString|localRegex) && sub(args[1]) == localString {
				return localString
			}
		case "endsWith", "startsWith", "includes":
			if b.program.globals.string2015 && len(args) == 1 && sub(args[0]) == localString {
				return localBoolean
			}
		case "match":
			if len(args) == 1 && sub(args[0]) == localRegex {
				return localMatch
			}
		case "toLowerCase", "trim":
			if len(args) == 0 {
				return localString
			}
		case "split":
			if (len(args) == 1 || len(args) == 2 && sub(args[1]) == localNumber) && sub(args[0]).fits(localRegex|localString) {
				return localStrings
			}
		case "concat":
			for _, arg := range args {
				if sub(arg) != localString {
					return 0
				}
			}
			return localString
		}
	case localRegex:
		if key == "test" && len(args) == 1 && sub(args[0]) == localString {
			return localBoolean
		}
	case localList:
		if len(args) == 1 {
			if key == "map" && sub(args[0]) == localMapper {
				return localList
			}
			if key == "forEach" && sub(args[0]).fits(localMapper|localVisitor) {
				return localVoid
			}
		}
	case localStrings:
		switch key {
		case "indexOf":
			if len(args) == 1 && sub(args[0]) == localString {
				return localNumber
			}
		case "forEach":
			if len(args) == 1 && b.callback(args[0], depth+1, true) {
				return localVoid
			}
		case "filter":
			if len(args) == 1 && b.callback(args[0], depth+1, false) {
				return localStrings
			}
		case "join":
			if len(args) == 0 || len(args) == 1 && sub(args[0]) == localString {
				return localString
			}
		case "push":
			if len(args) == 1 && sub(args[0]) == localString {
				if v != nil {
					v.pending = false
					v.used = true
				}
				return localNumber
			}
		case "pop":
			if len(args) == 0 {
				return localString | localUndefined
			}
		case "at":
			if b.program.globals.array2022 && len(args) == 1 && sub(args[0]) == localNumber {
				return localString | localUndefined
			}
		}
	}
	return 0
}

func objectFits(n *ast.Node, fields localFields, depth int, expr func(*ast.Node, int) localType) bool {
	if !ast.IsObjectLiteralExpression(n) {
		return false
	}
	seen := map[string]bool{}
	for _, m := range n.Properties() {
		var value *ast.Node
		switch m.Kind {
		case ast.KindShorthandPropertyAssignment:
			prop := m.AsShorthandPropertyAssignment()
			if prop.Type != nil || prop.PostfixToken != nil || prop.EqualsToken != nil || prop.ObjectAssignmentInitializer != nil {
				return false
			}
			value = m.Name()
		case ast.KindPropertyAssignment:
			prop := m.AsPropertyAssignment()
			if prop.Type != nil || prop.PostfixToken != nil {
				return false
			}
			value = m.Initializer()
		default:
			return false
		}
		if !ast.IsIdentifier(m.Name()) {
			return false
		}
		k := m.Name().Text()
		if seen[k] || !expr(value, depth+1).fits(fields[k]) {
			return false
		}
		seen[k] = true
	}
	for k, t := range fields {
		if !seen[k] && t&localOptional == 0 {
			return false
		}
	}
	return true
}
