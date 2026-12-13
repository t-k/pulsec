package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b byteBlock) expr(n *ast.Node, depth int) localType {
	if n == nil || depth > 48 {
		return 0
	}
	sub := func(e *ast.Node) localType { return b.expr(e, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if n.Text() == "undefined" && b.fields != nil {
			return localUndefined
		}
		v := b.vars[n.Text()]
		if v == nil {
			v = b.scope.values[n.Text()]
		}
		if v != nil && !v.pending {
			v.used = true
			return v.kind
		}
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return localBoolean
	case ast.KindAwaitExpression:
		if b.async {
			switch sub(n.Expression()) {
			case byteDigest:
				return byteBuffer
			case byteTextTask:
				return localString | localNull
			}
		}
	case ast.KindNullKeyword:
		return localNull
	case ast.KindStringLiteral:
		return localString
	case ast.KindNumericLiteral:
		return localNumber
	case ast.KindPropertyAccessExpression:
		if b.scope.recordFields != nil && memberOf(n, ast.KindIdentifier) && sub(n.Expression()) == byteRecord {
			return b.scope.recordFields[n.Name().Text()].exclude(localOptional)
		}
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "byteLength") && sub(n.Expression()).fits(byteBuffer|byteDataView) {
			return localNumber
		}
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "headers") && sub(n.Expression()) == byteRequest {
			return byteHeaders
		}
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "length") && sub(n.Expression()).fits(localString|byteViews) {
			return localNumber
		}
	case ast.KindElementAccessExpression:
		e := n.AsElementAccessExpression()
		if e.QuestionDotToken == nil && sub(e.ArgumentExpression) == localNumber {
			t := sub(e.Expression)
			if t.fits(byteViews) {
				return localNumber
			}
			if t == localMatch {
				return localString
			}
		}
	case ast.KindBinaryExpression:
		x := n.AsBinaryExpression()
		a, c := sub(x.Left), sub(x.Right)
		if (x.OperatorToken.Kind == ast.KindBarBarToken || x.OperatorToken.Kind == ast.KindQuestionQuestionToken) && a == localString|localNull && c == localString {
			return localString
		}
		switch x.OperatorToken.Kind {
		case ast.KindAmpersandAmpersandToken, ast.KindBarBarToken:
			if a == localBoolean && c == localBoolean {
				return localBoolean
			}
		case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
			wide := ast.IsCallExpression(x.Left) || ast.IsPropertyAccessExpression(x.Left) || ast.IsIdentifier(x.Left) && b.vars[x.Left.Text()] != nil && b.vars[x.Left.Text()].mutable
			if a == c && (a == byteBuffer || a == localNumber && wide) {
				return localBoolean
			}
		}
		return byteOperator(x.OperatorToken.Kind, a, c)
	case ast.KindNewExpression:
		if b.owner != "" && n.TypeArgumentList() == nil {
			if hasName(n.Expression(), "DataView") && len(n.Arguments()) == 1 && sub(n.Arguments()[0]) == byteBuffer && b.scope.globals.unmodified("DataView") && b.scope.globals.unmodified("DataViewConstructor") {
				return byteDataView
			}
			if hasName(n.Expression(), "TextDecoder") && len(n.Arguments()) == 1 && ast.IsStringLiteral(n.Arguments()[0]) && b.scope.globals.constructible("TextDecoder") && b.scope.globals.unmodified("AllowSharedBufferSource") {
				return byteDecoder
			}
			if hasName(n.Expression(), "Response") && len(n.Arguments()) == 2 && sub(n.Arguments()[0]) == byteBuffer && b.responseOptions(n.Arguments()[1], depth+1) {
				return flowResponse
			}
		}
		if len(n.Arguments()) != 1 {
			return 0
		}
		a := sub(n.Arguments()[0])
		if hasName(n.Expression(), "ArrayBuffer") && n.TypeArgumentList() == nil && a == localNumber {
			return byteBuffer
		}
		if !hasName(n.Expression(), "Uint8Array") {
			return 0
		}
		if n.TypeArgumentList() != nil {
			if len(n.TypeArguments()) != 1 || simpleTypeName(n.TypeArguments()[0]) != "ArrayBuffer" || a != byteBuffer {
				return 0
			}
			return byteView
		}
		switch a {
		case localNumber, byteBuffer:
			return byteView
		case byteBufferLike:
			return byteViews
		}
	case ast.KindConditionalExpression:
		c := n.AsConditionalExpression()
		if (ast.IsIdentifier(c.Condition) || ast.IsBinaryExpression(c.Condition)) && sub(c.Condition) == localBoolean {
			left, right := sub(c.WhenTrue), sub(c.WhenFalse)
			if left != 0 && right != 0 {
				return left | right
			}
			return 0
		}
		if !ast.IsBinaryExpression(c.Condition) {
			return 0
		}
		op := c.Condition.AsBinaryExpression()
		if !ast.IsTypeOfExpression(op.Left) || !ast.IsIdentifier(op.Left.Expression()) || !ast.IsStringLiteral(op.Right) || op.Right.Text() != "string" {
			return 0
		}
		id := op.Left.Expression()
		full := sub(id)
		if !full.fits(localString|byteViews) || full&localString == 0 || full&byteViews == 0 {
			return 0
		}
		yes, no := localString, full.exclude(localString)
		switch op.OperatorToken.Kind {
		case ast.KindExclamationEqualsEqualsToken:
			yes, no = no, yes
		case ast.KindEqualsEqualsEqualsToken:
		default:
			return 0
		}
		v := b.vars[id.Text()]
		v.kind = yes
		left := sub(c.WhenTrue)
		v.kind = no
		right := sub(c.WhenFalse)
		v.kind = full
		if left != 0 && right != 0 {
			return left | right
		}
	case ast.KindCallExpression:
		if b.scope.inputAlias != "" && plainViewCall(n, 1) && memberOf(n.Expression(), ast.KindCallExpression) && hasName(n.Expression().Name(), "join") && b.mappedString(n, depth) {
			return localString
		}
		if len(n.Arguments()) == 0 && n.TypeArgumentList() == nil && n.AsCallExpression().QuestionDotToken == nil && memberOf(n.Expression(), ast.KindIdentifier) && hasName(n.Expression().Name(), "formData") && sub(n.Expression().Expression()) == flowResponse {
			return byteFormPromise
		}
		if n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil || len(n.Arguments()) < 1 || len(n.Arguments()) > 3 {
			return 0
		}
		fn, args := n.Expression(), n.Arguments()
		if ast.IsIdentifier(fn) {
			key := fn.Text()
			if key == "atob" || key == "btoa" {
				if len(args) == 1 && sub(args[0]) == localString && b.scope.globals.stringCodec(key) {
					return localString
				}
				return 0
			}
			sig := b.scope.signature(key)
			if sig.params != nil && sig.async && sig.result == localString|localNull && len(args) == len(sig.params) {
				for i, a := range args {
					if !sub(a).fits(sig.params[i]) {
						return 0
					}
				}
				return byteTextTask
			}
			if sig.params != nil {
				return b.invoke(sig, args, depth)
			}
			if sig.fn != nil && sub(args[0]).fits(sig.input) && (len(args) == 1 || sig.flag && (args[1].Kind == ast.KindTrueKeyword || args[1].Kind == ast.KindFalseKeyword)) {
				return sig.result
			}
			return 0
		}
		if !ast.IsPropertyAccessExpression(fn) || fn.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(fn.Name()) {
			return 0
		}
		recv, key := fn.Expression(), fn.Name().Text()
		if key == "digest" && len(args) == 2 && b.scope.inputAlias != "" && b.recordDigest(recv, args, depth) {
			return byteDigest
		}
		if len(args) > 2 {
			return 0
		}
		if b.owner != "" {
			if v := b.bufferMethod(recv, key, args, depth); v != 0 {
				return v
			}
		}
		if len(args) == 2 && key == "max" && hasName(recv, "Math") && b.scope.globals.unmodified("Math") && sub(args[0]) == localNumber && sub(args[1]) == localNumber {
			return localNumber
		}
		if len(args) == 2 {
			if key == "replace" && sub(recv) == localString && args[0].Kind == ast.KindRegularExpressionLiteral && b.scope.globals.unmodified("RegExp") && validRegexp(b.scope.links.home, args[0], b.scope.links.program.Options().GetEmitScriptTarget()) && (ast.IsStringLiteral(args[1]) || byteReplacement(args[1]) || byteCaseMap(args[1])) {
				return localString
			}
			return 0
		}
		arg := sub(args[0])
		switch key {
		case "exec":
			if arg == localString && sub(recv) == localRegex {
				return localMatch | localNull
			}
		case "get":
			if arg == localString && sub(recv) == byteHeaders {
				return localString | localNull
			}
		case "getUint8":
			if arg == localNumber && sub(recv) == byteDataView {
				return localNumber
			}
		case "charCodeAt":
			if sub(recv) == localString && arg == localNumber {
				return localNumber
			}
		case "fromCharCode":
			if hasName(recv, "String") && arg == localNumber {
				return localString
			}
		case "encode", "decode":
			if !ast.IsIdentifier(recv) {
				return 0
			}
			if key == "encode" && arg == localString && sub(recv) == byteEncoder {
				return byteView
			}
			if key == "decode" && arg.fits(byteViews|byteBuffer) && sub(recv) == byteDecoder {
				return localString
			}
			d := b.scope.external(recv.Text())
			if d == nil || !ast.IsVariableDeclaration(d) {
				return 0
			}
			name := simpleTypeName(d.Type())
			g := b.scope.globals
			if name == "TextEncoder" && key == "encode" && arg == localString && g.constructible(name) {
				return byteView
			}
			if name == "TextDecoder" && key == "decode" && arg.fits(byteViews) && g.constructible(name) && g.unmodified("AllowSharedBufferSource") {
				return localString
			}
		}
	}
	return 0
}

// The replacer receives the matched text. Only accept a fresh string
// dictionary indexed by that same argument with a string fallback.
func byteReplacement(n *ast.Node) bool {
	if !ast.IsArrowFunction(n) || n.Modifiers() != nil || n.Type() != nil || n.TypeParameterList() != nil || len(n.Parameters()) != 1 || !ast.IsBinaryExpression(n.Body()) {
		return false
	}
	p := n.Parameters()[0]
	if !localIdentifier(p.Name()) || p.Type() != nil || p.Modifiers() != nil || p.Initializer() != nil || p.QuestionToken() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
		return false
	}
	op := n.Body().AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindQuestionQuestionToken || !hasName(op.Right, p.Name().Text()) || !ast.IsElementAccessExpression(op.Left) {
		return false
	}
	e := op.Left.AsElementAccessExpression()
	if e.QuestionDotToken != nil || !hasName(e.ArgumentExpression, p.Name().Text()) || !ast.IsParenthesizedExpression(e.Expression) || !ast.IsObjectLiteralExpression(e.Expression.Expression()) {
		return false
	}
	seen := map[string]bool{}
	for _, m := range e.Expression.Expression().Properties() {
		if !ast.IsPropertyAssignment(m) || !ast.IsStringLiteral(m.Initializer()) || (!ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name())) {
			return false
		}
		key := m.Name().Text()
		if seen[key] || key == "__proto__" {
			return false
		}
		seen[key] = true
	}
	return len(seen) > 0
}
