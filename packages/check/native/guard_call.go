package main

import "github.com/microsoft/typescript-go/internal/ast"

// Erasure of the generic first tuple element leaves an unrestricted input.
// The optional second element permits both public arities. The result union
// must cover both a direct predicate and a unary predicate factory.
func (g guardScope) implementation(n *ast.Node) bool {
	g.vars = map[string]bool{}
	if n.Body() == nil || !ast.IsBlock(n.Body()) || len(n.Parameters()) != 1 || n.ParameterList().HasTrailingComma() || !g.bind(n, false) || n.Type() == nil || n.Type().Kind != ast.KindUnionType {
		return false
	}
	p := n.Parameters()[0]
	if p.AsParameterDeclaration().DotDotDotToken == nil || !ast.IsIdentifier(p.Name()) || p.Modifiers() != nil || p.Initializer() != nil || p.QuestionToken() != nil || p.Type() == nil || p.Type().Kind != ast.KindTupleType {
		return false
	}
	args := p.Name().Text()
	if !validBinding(args) || args == "Error" {
		return false
	}
	tuple := p.Type().AsTupleTypeNode().Elements.Nodes
	if len(tuple) != 2 {
		return false
	}
	for i, el := range tuple {
		if el.Kind != ast.KindNamedTupleMember {
			return false
		}
		m := el.AsNamedTupleMember()
		if m.DotDotDotToken != nil || m.Type == nil || (i == 1) != (m.QuestionToken != nil) {
			return false
		}
		if i == 0 && !g.vars[simpleTypeName(m.Type)] || i == 1 && m.Type.Kind != ast.KindAnyKeyword {
			return false
		}
	}
	direct, factory := false, false
	for _, t := range n.Type().AsUnionTypeNode().Types.Nodes {
		if ast.IsParenthesizedTypeNode(t) {
			t = t.Type()
		}
		if t.Kind == ast.KindBooleanKeyword {
			direct = true
			continue
		}
		if !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || len(t.Parameters()) != 1 || !guardParam(t.Parameters()[0]) || t.Parameters()[0].Type().Kind != ast.KindAnyKeyword || t.Type() == nil || t.Type().Kind != ast.KindBooleanKeyword {
			return false
		}
		factory = true
	}
	stmts := n.Body().AsBlock().Statements.Nodes
	if !direct || !factory || len(stmts) != 3 || !ast.IsThrowStatement(stmts[2]) {
		return false
	}
	seen := map[int]bool{}
	for _, stmt := range stmts[:2] {
		if !ast.IsIfStatement(stmt) {
			return false
		}
		branch := stmt.AsIfStatement()
		if branch.ElseStatement != nil || !ast.IsBinaryExpression(branch.Expression) || !ast.IsBlock(branch.ThenStatement) {
			return false
		}
		cond := branch.Expression.AsBinaryExpression()
		if cond.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !tupleLength(cond.Left, args) || !ast.IsNumericLiteral(cond.Right) {
			return false
		}
		size := 0
		switch cond.Right.Text() {
		case "1":
			size = 1
		case "2":
			size = 2
		default:
			return false
		}
		if seen[size] || !g.returnBranch(branch.ThenStatement, args, size) {
			return false
		}
		seen[size] = true
	}
	ex := stmts[2].Expression()
	if ex == nil || !ast.IsNewExpression(ex) || !hasName(ex.Expression(), "Error") || ex.TypeArgumentList() != nil || len(ex.Arguments()) != 1 {
		return false
	}
	msg := ex.Arguments()[0]
	if ast.IsStringLiteral(msg) {
		return true
	}
	if msg.Kind != ast.KindTemplateExpression {
		return false
	}
	for _, span := range msg.AsTemplateExpression().TemplateSpans.Nodes {
		if !tupleLength(span.AsTemplateSpan().Expression, args) {
			return false
		}
	}
	return true
}

func tupleLength(n *ast.Node, args string) bool {
	return memberOf(n, ast.KindIdentifier) && hasName(n.Expression(), args) && hasName(n.Name(), "length")
}

func (g guardScope) returnBranch(block *ast.Node, args string, size int) bool {
	body := block.AsBlock().Statements.Nodes
	if len(body) != 2 || !ast.IsVariableStatement(body[0]) || body[0].Modifiers() != nil || !ast.IsReturnStatement(body[1]) || body[1].Expression() == nil {
		return false
	}
	list := body[0].AsVariableStatement().DeclarationList
	decls := list.AsVariableDeclarationList().Declarations.Nodes
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(decls) != 1 {
		return false
	}
	d := decls[0]
	if d.Initializer() == nil || !hasName(d.Initializer(), args) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || !ast.IsArrayBindingPattern(d.Name()) {
		return false
	}
	elements := d.Name().AsBindingPattern().Elements.Nodes
	if len(elements) != size {
		return false
	}
	var values [2]string
	for i, e := range elements {
		if !ast.IsBindingElement(e) || !ast.IsIdentifier(e.Name()) || e.AsBindingElement().DotDotDotToken != nil || e.AsBindingElement().PropertyName != nil || e.Initializer() != nil {
			return false
		}
		key := e.Name().Text()
		if !validBinding(key) || key == args || key == values[0] {
			return false
		}
		values[i] = key
	}
	result := body[1].Expression()
	if size == 1 {
		if !ast.IsArrowFunction(result) || result.Modifiers() != nil || result.TypeParameterList() != nil || len(result.Parameters()) != 1 {
			return false
		}
		p := result.Parameters()[0]
		if !g.predicate(result.Type(), p) || p.Type().Kind != ast.KindAnyKeyword || p.Name().Text() == values[0] {
			return false
		}
		values[1] = p.Name().Text()
		result = result.Body()
	}
	return g.booleanCall(result, values, args)
}

// Check the imported value at its declaration. The callback supplied by
// the wrapper is an empty, zero-argument function, assignable to a void sink.
func (g guardScope) booleanCall(n *ast.Node, values [2]string, args string) bool {
	if !ast.IsCallExpression(n) || !ast.IsIdentifier(n.Expression()) || n.TypeArgumentList() != nil || len(n.Arguments()) != 3 {
		return false
	}
	key := n.Expression().Text()
	if key == args || key == values[0] || key == values[1] || !hasName(n.Arguments()[0], values[0]) || !hasName(n.Arguments()[1], values[1]) {
		return false
	}
	cb := n.Arguments()[2]
	if !ast.IsArrowFunction(cb) || cb.Modifiers() != nil || cb.TypeParameterList() != nil || len(cb.Parameters()) != 0 || cb.Type() != nil || !ast.IsBlock(cb.Body()) || len(cb.Body().AsBlock().Statements.Nodes) != 0 {
		return false
	}
	d := g.links.resolve(g.links.home, key, true)
	if d == nil || !ast.IsVariableDeclaration(d) || d.Parent.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || d.Type() != nil || d.Initializer() == nil || !ast.IsArrowFunction(d.Initializer()) {
		return false
	}
	fn := d.Initializer()
	if fn.Modifiers() != nil || fn.TypeParameterList() != nil || fn.Type() == nil || fn.Type().Kind != ast.KindBooleanKeyword || len(fn.Parameters()) != 3 {
		return false
	}
	for i, p := range fn.Parameters() {
		if !guardParam(p) {
			return false
		}
		if i < 2 {
			if p.Type().Kind != ast.KindAnyKeyword && p.Type().Kind != ast.KindUnknownKeyword {
				return false
			}
		} else {
			sink := p.Type()
			if !ast.IsFunctionTypeNode(sink) || sink.Type() == nil || sink.Type().Kind != ast.KindVoidKeyword {
				return false
			}
		}
	}
	return true
}
