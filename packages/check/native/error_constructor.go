package main

import "github.com/microsoft/typescript-go/internal/ast"

func errorAccess(n *ast.Node, key string) bool {
	return n != nil && ast.IsPropertyAccessExpression(n) && n.AsPropertyAccessExpression().QuestionDotToken == nil && hasName(n.Name(), key)
}

func errorThis(n *ast.Node, key string) bool {
	return errorAccess(n, key) && n.Expression().Kind == ast.KindThisKeyword
}

func errorAssign(stmt *ast.Node, key string) *ast.Node {
	if !ast.IsExpressionStatement(stmt) || !ast.IsBinaryExpression(stmt.Expression()) {
		return nil
	}
	op := stmt.Expression().AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindEqualsToken || !errorThis(op.Left, key) {
		return nil
	}
	return op.Right
}

func errorOption(n *ast.Node, key string) *ast.Node {
	if n == nil || n.Kind != ast.KindTypeLiteral || len(n.Members()) != 1 {
		return nil
	}
	m := n.Members()[0]
	if !errorProperty(m, true) || !hasName(m.Name(), key) {
		return nil
	}
	return m.Type()
}

func errorParameter(p *ast.Node) bool {
	return p.Modifiers() == nil && localIdentifier(p.Name()) && p.AsParameterDeclaration().DotDotDotToken == nil
}

func (h *errorSchema) constructor(c *ast.Node, root bool, fields []*ast.Node) bool {
	ps, b := c.Parameters(), c.Body().AsBlock().Statements.Nodes
	if len(ps) < 2 || len(b) == 0 || !ast.IsExpressionStatement(b[0]) || !plainViewCall(b[0].Expression(), 2) || b[0].Expression().Expression().Kind != ast.KindSuperKeyword {
		return false
	}
	seen := map[string]bool{"Error": true, "Function": true}
	for _, p := range ps {
		if !errorParameter(p) || seen[p.Name().Text()] {
			return false
		}
		seen[p.Name().Text()] = true
	}
	args := b[0].Expression().Arguments()
	msg := ps[0]
	if !hasName(args[0], msg.Name().Text()) {
		return false
	}
	if fields != nil {
		return msg.Type() != nil && msg.Type().Kind == ast.KindStringKeyword && msg.QuestionToken() == nil && msg.Initializer() == nil && h.initialized(fields, ps[1:], b[1:], args[1])
	}
	if len(ps) != 2 || ps[1].QuestionToken() == nil || ps[1].Initializer() != nil || !hasName(args[1], ps[1].Name().Text()) {
		return false
	}
	cause := errorOption(ps[1].Type(), "cause")
	if cause == nil || cause.Kind != ast.KindUnknownKeyword {
		return false
	}
	if !root {
		return len(b) == 1 && msg.Type() == nil && msg.QuestionToken() == nil && msg.Initializer() != nil && ast.IsStringLiteral(msg.Initializer())
	}
	if msg.Type() == nil || msg.Type().Kind != ast.KindStringKeyword || msg.QuestionToken() == nil || msg.Initializer() != nil || len(b) < 2 || len(b) > 3 {
		return false
	}
	name := errorAssign(b[1], "name")
	return errorAccess(name, "name") && errorThis(name.Expression(), "constructor") && (len(b) == 2 || errorCapture(b[2]))
}

// A shorthand in the cause object reads a parameter. Each parameter
// must also initialize exactly one identically typed instance field.
func (h *errorSchema) initialized(fields, params, body []*ast.Node, opt *ast.Node) bool {
	if len(params) != len(fields) || len(body) != len(fields) || !ast.IsObjectLiteralExpression(opt) || len(opt.Properties()) != 1 {
		return false
	}
	cause := propertyValue(opt.Properties()[0], "cause")
	if cause == nil || !ast.IsObjectLiteralExpression(cause) || len(cause.Properties()) != len(fields) {
		return false
	}
	vars := map[string]string{}
	for _, p := range params {
		if p.QuestionToken() != nil {
			return false
		}
		typ := h.field(p.Type())
		if v := p.Initializer(); v != nil {
			if !ast.IsStringLiteral(v) {
				return false
			}
			if p.Type() == nil {
				typ = "string"
			} else if typ != "string" && !h.open[typ] {
				return false
			}
		}
		vars[p.Name().Text()] = typ
	}
	for i, f := range fields {
		key := f.Name().Text()
		switch key {
		case "name", "message", "constructor", "stack", "cause", "code", "toString", "valueOf", "toLocaleString", "hasOwnProperty", "propertyIsEnumerable", "isPrototypeOf":
			return false
		}
		prop := cause.Properties()[i]
		if !ast.IsShorthandPropertyAssignment(prop) || !hasName(prop.Name(), key) || vars[key] != h.field(f.Type()) {
			return false
		}
		sh := prop.AsShorthandPropertyAssignment()
		if sh.Type != nil || sh.PostfixToken != nil || sh.EqualsToken != nil || sh.ObjectAssignmentInitializer != nil {
			return false
		}
		rhs := errorAssign(body[i], key)
		if rhs == nil || !hasName(rhs, key) {
			return false
		}
	}
	return true
}

func errorCapture(s *ast.Node) bool {
	if !ast.IsExpressionStatement(s) || !ast.IsCallExpression(s.Expression()) {
		return false
	}
	call := s.Expression()
	if call.AsCallExpression().QuestionDotToken == nil || call.TypeArgumentList() != nil || len(call.Arguments()) != 2 || call.Arguments()[0].Kind != ast.KindThisKeyword || !errorThis(call.Arguments()[1], "constructor") || !errorAccess(call.Expression(), "captureStackTrace") {
		return false
	}
	recv := call.Expression().Expression()
	if !ast.IsParenthesizedExpression(recv) || !ast.IsAsExpression(recv.Expression()) || !hasName(recv.Expression().Expression(), "Error") {
		return false
	}
	fn := errorOption(recv.Expression().Type(), "captureStackTrace")
	if fn == nil || fn.Kind != ast.KindFunctionType || fn.TypeParameterList() != nil || fn.Type().Kind != ast.KindVoidKeyword || len(fn.Parameters()) != 2 {
		return false
	}
	a, b := fn.Parameters()[0], fn.Parameters()[1]
	return guardParam(a) && a.Type().Kind == ast.KindObjectKeyword && errorParameter(b) && a.Name().Text() != b.Name().Text() && b.Initializer() == nil && b.QuestionToken() != nil && simpleTypeName(b.Type()) == "Function"
}

func (h *errorSchema) iterator(m *ast.Node) bool {
	g := h.names.globals
	if !h.names.symbol || !g.asyncIterable || !g.asyncGenerator || !g.unmodified("AsyncIterableIterator") || !g.unmodified("AsyncGenerator") || !g.unmodified("AsyncIterator") || !g.unmodified("AsyncIterable") {
		return false
	}
	id, t, v := m.Name().Expression(), m.Type(), m.Initializer()
	if m.Modifiers() != nil || !errorAccess(id, "asyncIterator") || !hasName(id.Expression(), "Symbol") || t.Kind != ast.KindFunctionType || t.TypeParameterList() != nil || len(t.Parameters()) != 0 {
		return false
	}
	result := t.Type()
	if !ast.IsTypeReferenceNode(result) || !hasName(result.AsTypeReferenceNode().TypeName, "AsyncIterableIterator") || len(result.TypeArguments()) != 1 || h.field(result.TypeArguments()[0]) == "" {
		return false
	}
	return v != nil && ast.IsFunctionExpression(v) && onlyModifier(v, ast.KindAsyncKeyword) && v.AsFunctionExpression().AsteriskToken != nil && v.Name() == nil && v.Type() == nil && v.TypeParameterList() == nil && len(v.Parameters()) == 0 && v.Body() != nil && len(v.Body().AsBlock().Statements.Nodes) == 0
}
