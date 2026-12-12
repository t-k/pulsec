package main

import "github.com/microsoft/typescript-go/internal/ast"

const (
	parseResult      localType = 1 << 59
	parseFixedLength localType = 1 << 58
)

func (b *parseGroup) check(stmts []*ast.Node) bool {
	if len(stmts) == 0 {
		return false
	}
	for i, n := range stmts {
		switch n.Kind {
		case ast.KindVariableStatement:
			if n.Modifiers() != nil || !b.declare(n.AsVariableStatement().DeclarationList) {
				return false
			}
		case ast.KindIfStatement:
			c := n.AsIfStatement()
			if c.ElseStatement != nil || !b.reject(c.ThenStatement, false) || !b.guard(c.Expression) {
				return false
			}
		case ast.KindTryStatement:
			if !b.attempt(n.AsTryStatement()) {
				return false
			}
		case ast.KindReturnStatement:
			return i == len(stmts)-1 && n.Expression() != nil && b.read(n.Expression()).kind == parseResult
		default:
			return false
		}
	}
	return false
}

func (b *parseGroup) declare(list *ast.Node) bool {
	ds := list.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() {
		return false
	}
	d := ds.Nodes[0]
	if d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	switch list.Flags & ast.NodeFlagsBlockScoped {
	case ast.NodeFlagsLet:
		if d.Type() == nil || d.Initializer() != nil {
			return false
		}
		if simpleTypeName(d.Type()) == "Uint8Array" {
			return b.bind(d.Name(), byteViews, true)
		}
		return d.Type().Kind == ast.KindUnknownKeyword && b.bind(d.Name(), parseUnknown, true)
	case ast.NodeFlagsConst:
		e := d.Initializer()
		if d.Type() != nil || e == nil || !plainViewCall(e, 1) || !memberOf(e.Expression(), ast.KindIdentifier) || !hasName(e.Expression().Name(), "split") || b.read(e.Expression().Expression()).kind != localString || !ast.IsStringLiteral(e.Arguments()[0]) || !ast.IsObjectBindingPattern(d.Name()) {
			return false
		}
		for _, item := range d.Name().Elements() {
			if !ast.IsBindingElement(item) || item.Initializer() != nil || item.AsBindingElement().DotDotDotToken != nil {
				return false
			}
			key := item.AsBindingElement().PropertyName
			if key == nil {
				key = item.Name()
			}
			if hasName(key, "length") {
				if !b.bind(item.Name(), localNumber, false) {
					return false
				}
			} else if !ast.IsNumericLiteral(key) || !b.bind(item.Name(), localString, false) {
				return false
			}
		}
		return len(d.Name().Elements()) > 0
	}
	return false
}

func (b *parseGroup) guard(n *ast.Node) bool {
	if ast.IsBinaryExpression(n) {
		op := n.AsBinaryExpression()
		if op.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken && op.OperatorToken.Kind != ast.KindExclamationEqualsEqualsToken {
			return false
		}
		if ast.IsTypeOfExpression(op.Left) {
			return b.read(op.Left.Expression()).kind == localString && ast.IsStringLiteral(op.Right) && op.Right.Text() == "string"
		}
		slot := b.read(op.Left)
		if slot.kind != localNumber || !ast.IsNumericLiteral(op.Right) {
			return false
		}
		// After rejecting all other lengths, another comparison needs literal compatibility.
		if op.OperatorToken.Kind == ast.KindExclamationEqualsEqualsToken {
			slot.kind = parseFixedLength
			b.vars[op.Left.Text()] = slot
		}
		return true
	}
	if !ast.IsPrefixUnaryExpression(n) || n.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken {
		return false
	}
	call := n.AsPrefixUnaryExpression().Operand
	if ast.IsIdentifier(call) {
		return b.read(call).kind == localString
	}
	if !ast.IsCallExpression(call) || call.AsCallExpression().QuestionDotToken != nil || len(call.Arguments()) != 1 || len(call.TypeArguments()) != 1 || call.TypeArgumentList().HasTrailingComma() || b.external(call.TypeArguments()[0]) != b.output || !objectPredicate(b.schema.function(call.Expression())) {
		return false
	}
	arg := call.Arguments()[0]
	slot := b.read(arg)
	if slot.kind != parseUnknown || slot.mutable {
		return false
	}
	slot.kind = parseResult
	b.vars[arg.Text()] = slot
	return true
}

// A successful try assigns the slot once. Publish it only after checking
// that the exceptional path cannot continue to the subsequent read.
func (b *parseGroup) attempt(t *ast.TryStatement) bool {
	if t.FinallyBlock != nil || t.CatchClause == nil || len(t.TryBlock.Statements()) != 1 {
		return false
	}
	c := t.CatchClause.AsCatchClause()
	v := c.VariableDeclaration
	if v == nil || !hasName(v.Name(), "cause") || v.Type() != nil || v.Initializer() != nil || b.schema.links.home.Locals["cause"] != nil || b.vars["cause"].kind != 0 || !b.reject(c.Block, true) {
		return false
	}
	a := viewAssign(t.TryBlock.Statements()[0])
	if a == nil || !plainViewCall(a.Right, 1) {
		return false
	}
	slot := b.vars[a.Left.Text()]
	if !slot.mutable {
		return false
	}
	arg := a.Right.Arguments()[0]
	switch slot.kind {
	case byteViews:
		fn := b.schema.function(a.Right.Expression())
		if fn == nil || fn.TypeParameterList() != nil || len(fn.Parameters()) != 1 || simpleTypeName(fn.Type()) != "Uint8Array" || ast.GetSourceFileOfNode(fn).Locals["Uint8Array"] != nil || b.read(arg).kind != localString {
			return false
		}
		p := fn.Parameters()[0]
		if !plainParameter(p) || hasName(p.Name(), "this") {
			return false
		}
		accepts := false
		for _, part := range alternatives(p.Type()) {
			accepts = accepts || part.Kind == ast.KindStringKeyword
		}
		if !accepts {
			return false
		}
	case parseUnknown:
		fn := a.Right.Expression()
		if !memberOf(fn, ast.KindIdentifier) || !hasName(fn.Expression(), "JSON") || !hasName(fn.Name(), "parse") || !plainViewCall(arg, 1) || !memberOf(arg.Expression(), ast.KindIdentifier) || !hasName(arg.Expression().Name(), "decode") {
			return false
		}
		bytes := b.read(arg.Arguments()[0])
		if bytes.kind != byteViews || bytes.mutable {
			return false
		}
		l := b.schema.links
		decoder := l.resolve(l.home, arg.Expression().Expression().Text(), true)
		if decoder == nil || !ast.IsVariableDeclaration(decoder) || simpleTypeName(decoder.Type()) != "TextDecoder" || ast.GetSourceFileOfNode(decoder).Locals["TextDecoder"] != nil {
			return false
		}
	default:
		return false
	}
	slot.mutable = false
	b.vars[a.Left.Text()] = slot
	return true
}

func (b *parseGroup) reject(n *ast.Node, cause bool) bool {
	if ast.IsBlock(n) {
		if len(n.Statements()) != 1 {
			return false
		}
		n = n.Statements()[0]
	}
	if !ast.IsThrowStatement(n) {
		return false
	}
	e := n.Expression()
	if e == nil || !ast.IsNewExpression(e) || !ast.IsIdentifier(e.Expression()) || e.TypeArgumentList() != nil || len(e.Arguments()) == 0 || !ast.IsStringLiteral(e.Arguments()[0]) {
		return false
	}
	l := b.schema.links
	d := l.resolve(l.home, e.Expression().Text(), true)
	if !l.stringConstructor(d, b.schema.globals) {
		return false
	}
	if !cause {
		return len(e.Arguments()) == 1
	}
	if len(e.Arguments()) != 2 {
		return false
	}
	obj := e.Arguments()[1]
	if !ast.IsObjectLiteralExpression(obj) || len(obj.Properties()) != 1 {
		return false
	}
	prop := obj.Properties()[0]
	if !ast.IsShorthandPropertyAssignment(prop) || !hasName(prop.Name(), "cause") || prop.AsShorthandPropertyAssignment().ObjectAssignmentInitializer != nil {
		return false
	}
	for range 8 {
		if d == nil || !ast.IsClassDeclaration(d) {
			return false
		}
		for _, m := range d.Members() {
			if ast.IsConstructorDeclaration(m) {
				return len(m.Parameters()) == 2 && causeOptions(m.Parameters()[1])
			}
		}
		d = l.singleBase(d, true)
	}
	return false
}
