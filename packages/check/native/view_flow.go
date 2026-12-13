package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

func promised(n *ast.Node) *ast.Node {
	if n != nil && ast.IsTypeReferenceNode(n) && hasName(n.AsTypeReferenceNode().TypeName, "Promise") && len(n.TypeArguments()) == 1 {
		return n.TypeArguments()[0]
	}
	return nil
}

// An optional callback may return a value directly or via a promise.
// Preserve null until the guard for each individual tuple slot succeeds.
func (s *byteScope) callbackType(n *ast.Node) bool {
	if s.callback != "" || !onlyModifier(n, ast.KindExportKeyword) || !validBinding(n.Name().Text()) || !s.available(n.Name().Text()) || n.TypeParameterList() != nil {
		return false
	}
	fn := n.Type()
	if !ast.IsFunctionTypeNode(fn) || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || hasName(p.Name(), "this") || p.Initializer() != nil || p.Type().Kind != ast.KindStringKeyword {
		return false
	}
	var direct, async localType
	for _, t := range alternatives(fn.Type()) {
		if a := promised(t); a != nil {
			if localAnnotation(a) != localString|localNull {
				return false
			}
			async = localString | localNull
		} else {
			v := localAnnotation(t)
			if v == 0 {
				return false
			}
			direct = direct.join(v)
		}
	}
	if async == 0 || direct != async {
		return false
	}
	for _, key := range []string{"Promise", "PromiseConstructor", "PromiseLike", "Awaited", "Array"} {
		if !s.globals.unmodified(key) {
			return false
		}
	}
	s.callback = n.Name().Text()
	return true
}

func (s byteScope) viewArrow(stmt *ast.Node, key string, fn *ast.Node) bool {
	if !ast.IsBlock(fn.Body()) || fn.TypeParameterList() != nil || len(fn.Parameters()) == 0 || len(fn.Parameters()) > 4 || !s.globals.array2022 {
		return false
	}
	sig := byteSignature{fn: fn, required: len(fn.Parameters()), async: onlyModifier(fn, ast.KindAsyncKeyword)}
	if !sig.async && fn.Modifiers() != nil || stmt.Modifiers() != nil && !onlyModifier(stmt, ast.KindExportKeyword) {
		return false
	}
	t := fn.Type()
	if sig.async {
		if !s.globals.unmodified("Promise") {
			return false
		}
		t = promised(t)
		if t == nil {
			return false
		}
	}
	sig.result = localAnnotation(t)
	if !sig.async && simpleTypeName(promised(t)) == "FormData" && s.globals.domInterface("FormData") && s.globals.unmodified("Promise") {
		sig.result = byteFormPromise
	}
	if !(sig.async && sig.result == localString|localNull) && sig.result != localBoolean && sig.result != localString && sig.result != byteFormPromise {
		return false
	}
	for i, p := range fn.Parameters() {
		if !localIdentifier(p.Name()) || p.Modifiers() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil {
			return false
		}
		v := byteAnnotation(p.Type())
		if p.QuestionToken() != nil {
			if i != len(fn.Parameters())-1 || s.callback == "" || simpleTypeName(p.Type()) != s.callback {
				return false
			}
			v = byteCallback | localUndefined
			sig.required--
		} else if kind := s.viewAliasType(p.Type()); kind != 0 {
			v = kind
		} else if v != localString && v != byteBuffer {
			return false
		}
		sig.params = append(sig.params, v)
	}
	if stmt.Modifiers() == nil {
		s.constants[key] = false
	}
	s.functions[key] = sig
	return true
}

func (b byteBlock) awaitAll(list *ast.Node) bool {
	if !b.async || b.scope.callback == "" {
		return false
	}
	ds := list.AsVariableDeclarationList().Declarations
	d := ds.Nodes[0]
	if ds.HasTrailingComma() || d.Type() != nil || d.Initializer() == nil || !ast.IsAwaitExpression(d.Initializer()) {
		return false
	}
	e := d.Initializer().Expression()
	if !plainViewCall(e, 1) || !memberOf(e.Expression(), ast.KindIdentifier) || !hasName(e.Expression().Expression(), "Promise") || !hasName(e.Expression().Name(), "all") || !ast.IsArrayLiteralExpression(e.Arguments()[0]) {
		return false
	}
	slots, items := d.Name().Elements(), e.Arguments()[0].Elements()
	if len(slots) == 0 || len(items) != len(slots) {
		return false
	}
	for _, call := range items {
		if !plainViewCall(call, 1) || !ast.IsIdentifier(call.Expression()) || b.expr(call.Expression(), 0) != byteCallback || b.expr(call.Arguments()[0], 0) != localString {
			return false
		}
	}
	for _, slot := range slots {
		if !ast.IsBindingElement(slot) || slot.Initializer() != nil || slot.AsBindingElement().DotDotDotToken != nil || slot.AsBindingElement().PropertyName != nil || !b.bind(slot.Name(), localString|localNull, false) {
			return false
		}
	}
	return true
}

// Check contravariance of the callback parameter in the exporting file.
// A single string constituent suffices for the entire input union.
func (s byteScope) stringFallback(key string) bool {
	d := s.external(key)
	if d == nil || !ast.IsVariableDeclaration(d) || d.Type() != nil || dictionaryConst(d.Parent) != d || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return false
	}
	fn := d.Initializer()
	if !onlyModifier(fn, ast.KindAsyncKeyword) || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || localAnnotation(promised(fn.Type())) != localString|localNull {
		return false
	}
	file := ast.GetSourceFileOfNode(fn)
	p := fn.Parameters()[0]
	if !plainParameter(p) || p.Initializer() != nil || file.Locals["Promise"] != nil {
		return false
	}
	t := p.Type()
	if name := simpleTypeName(t); name != "" {
		a := s.links.resolve(file, name, false)
		if a == nil || !ast.IsTypeAliasDeclaration(a) || a.TypeParameterList() != nil {
			return false
		}
		t = a.Type()
	}
	for _, part := range alternatives(t) {
		if part.Kind == ast.KindStringKeyword {
			return true
		}
	}
	return false
}

func (b byteBlock) viewGuard(c *ast.IfStatement) bool {
	if c.ElseStatement != nil || !ast.IsBlock(c.ThenStatement) {
		return false
	}
	items := c.ThenStatement.AsBlock().Statements.Nodes
	if len(items) == 0 {
		return false
	}
	if ast.IsPrefixUnaryExpression(c.Expression) && len(items) == 1 && ast.IsExpressionStatement(items[0]) && ast.IsBinaryExpression(items[0].Expression()) {
		op := c.Expression.AsPrefixUnaryExpression()
		x := items[0].Expression().AsBinaryExpression()
		if op.Operator != ast.KindExclamationToken || !ast.IsIdentifier(op.Operand) || x.OperatorToken.Kind != ast.KindEqualsToken || !hasName(x.Left, op.Operand.Text()) || !ast.IsIdentifier(x.Right) {
			return false
		}
		v := b.vars[op.Operand.Text()]
		if v == nil || !v.mutable || v.kind != byteCallback|localUndefined || !b.scope.stringFallback(x.Right.Text()) {
			return false
		}
		v.kind = byteCallback
		v.used = true
		return true
	}
	if !ast.IsBinaryExpression(c.Expression) {
		return false
	}
	x := c.Expression.AsBinaryExpression()
	if x.OperatorToken.Kind == ast.KindInstanceOfKeyword {
		if !ast.IsIdentifier(x.Left) || !hasName(x.Right, "ArrayBuffer") || b.expr(x.Left, 0) != byteBuffer || len(items) != 2 || !ast.IsVariableStatement(items[0]) || !ast.IsReturnStatement(items[1]) {
			return false
		}
		branch := b
		branch.vars = maps.Clone(b.vars)
		if !branch.bufferStatement(items[0], 1) || !branch.expr(items[1].Expression(), 0).fits(b.result) {
			return false
		}
		for k, v := range branch.vars {
			if b.vars[k] == nil && !v.used {
				return false
			}
		}
		b.vars[x.Left.Text()].kind = byteNever
		return true
	}
	if b.scope.callback == "" || len(items) != 1 || !ast.IsReturnStatement(items[0]) || items[0].Expression() == nil || items[0].Expression().Kind != ast.KindFalseKeyword || b.result != localBoolean {
		return false
	}
	keys := map[string]bool{}
	if !b.rejectNull(c.Expression, keys, 0) {
		return false
	}
	for key := range keys {
		b.vars[key].kind = localString
	}
	return true
}

func (b byteBlock) rejectNull(n *ast.Node, keys map[string]bool, depth int) bool {
	if depth > 32 || !ast.IsBinaryExpression(n) {
		return false
	}
	op := n.AsBinaryExpression()
	id := op.Left
	switch op.OperatorToken.Kind {
	case ast.KindBarBarToken:
		return b.rejectNull(op.Left, keys, depth+1) && b.rejectNull(op.Right, keys, depth+1)
	case ast.KindEqualsEqualsToken:
		if op.Right.Kind != ast.KindNullKeyword {
			return false
		}
	case ast.KindExclamationEqualsEqualsToken:
		if !ast.IsTypeOfExpression(id) || !ast.IsStringLiteral(op.Right) || op.Right.Text() != "string" {
			return false
		}
		id = id.Expression()
	default:
		return false
	}
	if !ast.IsIdentifier(id) || b.expr(id, 0) != localString|localNull {
		return false
	}
	keys[id.Text()] = true
	return true
}
