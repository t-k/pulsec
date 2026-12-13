package main

import "github.com/microsoft/typescript-go/internal/ast"

func (b chunkBlock) expr(n *ast.Node, depth int) localType {
	if n == nil || depth > 32 {
		return 0
	}
	sub := func(x *ast.Node) localType { return b.expr(x, depth+1) }
	switch n.Kind {
	case ast.KindIdentifier:
		if v := b.vars[n.Text()]; v != nil {
			v.used = true
			return b.kind(n.Text())
		}
		if v := b.scope.base.values[n.Text()]; v != nil {
			v.used = true
			return v.kind
		}
		if hasName(n, "undefined") {
			return localUndefined
		}
	case ast.KindNumericLiteral:
		return localNumber
	case ast.KindStringLiteral:
		return localString
	case ast.KindNullKeyword:
		return localNull
	case ast.KindAwaitExpression:
		if !b.async {
			return 0
		}
		t := sub(n.Expression())
		switch t {
		case byteBuffer.join(chunkBufferPromise), chunkBufferPromise:
			return byteBuffer
		case chunkVoidPromise:
			return localVoid
		case byteTextTask:
			return localString.join(localNull)
		}
	case ast.KindPropertyAccessExpression:
		if n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), "byteLength") && verifiedMemberAccess(uint64(sub(n.Expression())), uint64(byteBuffer.join(byteViews))) {
			return localNumber
		}
	case ast.KindNewExpression:
		if len(n.Arguments()) != 1 {
			return 0
		}
		arg := n.Arguments()[0]
		t := sub(arg)
		if hasName(n.Expression(), "ArrayBuffer") && n.TypeArgumentList() == nil && t == localNumber {
			return byteBuffer
		}
		if hasName(n.Expression(), "Uint8Array") {
			isNever := t == 0 && b.isNeverBinding(arg)
			if t == localNumber || verifiedArgAssignable(uint64(t), uint64(byteBuffer), isNever) && (t != 0 || isNever) {
				if n.TypeArgumentList() == nil || (t == byteBuffer || isNever) && simpleTypeName(providerArgForCreation(n)) == "ArrayBuffer" {
					return byteView
				}
			}
		}
	case ast.KindBinaryExpression:
		x := n.AsBinaryExpression()
		t, u := sub(x.Left), sub(x.Right)
		if t == localNumber && u == localNumber {
			switch x.OperatorToken.Kind {
			case ast.KindAsteriskToken:
				return localNumber
			case ast.KindEqualsEqualsEqualsToken, ast.KindExclamationEqualsEqualsToken:
				if memberOf(x.Left, ast.KindIdentifier) && hasName(x.Left.Name(), "byteLength") || ast.IsIdentifier(x.Left) && b.vars[x.Left.Text()] != nil && b.vars[x.Left.Text()].mutable {
					return localBoolean
				}
			}
		}
		return byteOperator(x.OperatorToken.Kind, t, u)
	case ast.KindCallExpression:
		if n.TypeArgumentList() == nil && n.AsCallExpression().QuestionDotToken == nil {
			return b.call(n, depth)
		}
	}
	return 0
}

func providerArgForCreation(n *ast.Node) *ast.Node {
	if len(n.TypeArguments()) != 1 || n.TypeArgumentList().HasTrailingComma() {
		return nil
	}
	return n.TypeArguments()[0]
}

func (b chunkBlock) call(n *ast.Node, depth int) localType {
	fn, args := n.Expression(), n.Arguments()
	sub := func(e *ast.Node) localType { return b.expr(e, depth+1) }
	if ast.IsIdentifier(fn) {
		name := fn.Text()
		sig, global := b.scope.sigs[name]
		if !global {
			if b.vars[name] == nil {
				return 0
			}
			sig = b.callbacks[name]
			if sig.values == nil && b.kind(name) == chunkBufferCallback && len(args) == 1 && sub(args[0]) == byteView {
				b.vars[name].used = true
				return byteBuffer.join(chunkBufferPromise)
			}
		}
		if sig.values == nil || len(args) != len(sig.values) {
			return 0
		}
		for i, arg := range args {
			if !verifiedArgAssignable(uint64(sub(arg)), uint64(sig.values[i]), false) {
				return 0
			}
		}
		if global {
			sig.used = true
			b.scope.sigs[name] = sig
		} else {
			b.vars[name].used = true
		}
		if sig.async {
			switch sig.result {
			case localVoid:
				return chunkVoidPromise
			case byteBuffer:
				return chunkBufferPromise
			case localString.join(localNull):
				return byteTextTask
			}
			return 0
		}
		return sig.result
	}
	if !ast.IsPropertyAccessExpression(fn) || fn.AsPropertyAccessExpression().QuestionDotToken != nil || !ast.IsIdentifier(fn.Name()) {
		return 0
	}
	recv := fn.Expression()
	switch fn.Name().Text() {
	case "getReader":
		if len(args) == 0 && verifiedMemberAccess(uint64(sub(recv)), uint64(chunkStream)) {
			return chunkReader
		}
	case "min", "max":
		if len(args) == 2 && hasName(recv, "Math") && sub(args[0]) == localNumber && sub(args[1]) == localNumber {
			return localNumber
		}
	case "subarray", "slice":
		if (len(args) == 1 || len(args) == 2) && verifiedMemberAccess(uint64(sub(recv)), uint64(byteView)) && sub(args[0]) == localNumber && (len(args) == 1 || sub(args[1]) == localNumber) {
			return byteView
		}
	case "set":
		if (len(args) == 1 || len(args) == 2) && verifiedMemberAccess(uint64(sub(recv)), uint64(byteView)) && sub(args[0]) == byteView && (len(args) == 1 || sub(args[1]) == localNumber) {
			return localVoid
		}
	case "join":
		if len(args) == 1 && ast.IsStringLiteral(args[0]) && b.mapBytes(recv, depth+1) {
			return localString
		}
	}
	return 0
}

// The callback shape is checked because the standard Function.call signature
// can erase the element type of Array.prototype.map.
func (b chunkBlock) mapBytes(call *ast.Node, depth int) bool {
	g := b.scope.base.globals
	if !g.stringPadding || !plainViewCall(call, 2) || !memberOf(call.Expression(), ast.KindPropertyAccessExpression) || !hasName(call.Expression().Name(), "call") {
		return false
	}
	method := call.Expression().Expression()
	if !memberOf(method, ast.KindPropertyAccessExpression) || !hasName(method.Name(), "map") || !memberOf(method.Expression(), ast.KindIdentifier) || !hasName(method.Expression().Name(), "prototype") || !hasName(method.Expression().Expression(), "Array") || b.expr(call.Arguments()[0], depth+1) != byteView {
		return false
	}
	fn := call.Arguments()[1]
	if !walkArrow(fn, 1) || fn.Type() != nil || !(taskBlock{file: b.scope.base.links.home}).arrow(fn) {
		return false
	}
	p := fn.Parameters()[0]
	pad := fn.Body()
	if !plainViewCall(pad, 2) || !ast.IsNumericLiteral(pad.Arguments()[0]) || !ast.IsStringLiteral(pad.Arguments()[1]) || !memberOf(pad.Expression(), ast.KindCallExpression) || !hasName(pad.Expression().Name(), "padStart") {
		return false
	}
	format := pad.Expression().Expression()
	return plainViewCall(format, 1) && ast.IsNumericLiteral(format.Arguments()[0]) && memberOf(format.Expression(), ast.KindIdentifier) && hasName(format.Expression().Name(), "toString") && hasName(format.Expression().Expression(), p.Name().Text())
}
