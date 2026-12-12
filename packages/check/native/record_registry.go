package main

import "github.com/microsoft/typescript-go/internal/ast"

// Resolve the generic builder's parameter in its own module. The
// contextual Record supplies the result type for the inferred argument.
func (r *recordFactory) builder(id *ast.Node) bool {
	if !ast.IsIdentifier(id) {
		return false
	}
	fn := r.resolve(r.home, id.Text(), true)
	if fn == nil || !ast.IsFunctionDeclaration(fn) || !onlyModifier(fn, ast.KindExportKeyword) || fn.AsFunctionDeclaration().AsteriskToken != nil || len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != 1 {
		return false
	}
	f := ast.GetSourceFileOfNode(fn)
	if f.Locals["Record"] != nil || f.Locals["Omit"] != nil {
		return false
	}
	tp, p := fn.TypeParameters()[0], fn.Parameters()[0]
	k := tp.Name().Text()
	c := tp.AsTypeParameterDeclaration().Constraint
	if tp.Modifiers() != nil || tp.AsTypeParameterDeclaration().DefaultType != nil || k == "Record" || k == "Omit" || k == simpleTypeName(c) || simpleTypeName(c) == "" || r.named(c) != r.base || !guardParam(p) {
		return false
	}
	return omittedField(recordValue(p.Type()), k) == r.omit && simpleTypeName(recordValue(fn.Type())) == k
}

func (r *recordFactory) registry(d *ast.Node) bool {
	v := d.Initializer()
	if simpleTypeName(recordValue(d.Type())) != r.output || d.Type().TypeArgumentList().HasTrailingComma() || !plainViewCall(v, 1) || !r.builder(v.Expression()) || !ast.IsObjectLiteralExpression(v.Arguments()[0]) {
		return false
	}
	return r.entries(v.Arguments()[0])
}

func (r *recordFactory) entries(obj *ast.Node) bool {
	keys := map[string]bool{}
	for _, p := range obj.Properties() {
		if !ast.IsPropertyAssignment(p) || !ast.IsIdentifier(p.Name()) && !ast.IsStringLiteral(p.Name()) {
			return false
		}
		k := p.Name().Text()
		call := recordProperty(p)
		if k == "__proto__" || keys[k] || call == nil {
			return false
		}
		keys[k] = true
		if r.group != nil && ast.IsObjectLiteralExpression(call) {
			if !r.object(r.fields, call, 0) {
				return false
			}
			continue
		}
		if !ast.IsCallExpression(call) || !ast.IsIdentifier(call.Expression()) || call.TypeArgumentList() != nil || call.AsCallExpression().QuestionDotToken != nil {
			return false
		}
		fn := r.makers[call.Expression().Text()]
		if fn == nil || len(call.Arguments()) > len(fn.Parameters()) {
			return false
		}
		for i, param := range fn.Parameters() {
			if i >= len(call.Arguments()) {
				if param.QuestionToken() == nil && param.Initializer() == nil {
					return false
				}
			} else if param.Initializer() != nil {
				if literalKind(call.Arguments()[i]) != ast.KindBooleanKeyword {
					return false
				}
			} else if !r.primitive(param.Type(), call.Arguments()[i]) {
				return false
			}
		}
		r.called[fn.Name().Text()] = true
	}
	return len(keys) > 0
}

func (r *recordFactory) query(fn *ast.Node, table string) bool {
	if !onlyModifier(fn, ast.KindExportKeyword) || fn.Name() == nil || !localIdentifier(fn.Name()) || fn.AsFunctionDeclaration().AsteriskToken != nil || fn.TypeParameterList() != nil || simpleTypeName(fn.Type()) != r.output || len(fn.Parameters()) != 1 || fn.Body() == nil {
		return false
	}
	p := fn.Parameters()[0]
	if !plainParameter(p) || p.Initializer() != nil || !localIdentifier(p.Name()) || p.Type().Kind != ast.KindUnknownKeyword {
		return false
	}
	nodes := fn.Body().AsBlock().Statements.Nodes
	if len(nodes) != 3 || !ast.IsIfStatement(nodes[1]) || !ast.IsReturnStatement(nodes[2]) || nodes[2].Expression() == nil {
		return false
	}
	d := indexedConst(nodes[0])
	if d == nil || d.Type() != nil || d.Initializer() == nil || !ast.IsConditionalExpression(d.Initializer()) {
		return false
	}
	arg, key := p.Name().Text(), d.Name().Text()
	if arg == key || arg == "undefined" || key == "undefined" || r.home.Locals[arg] != nil || r.home.Locals[key] != nil || !hasName(nodes[2].Expression(), key) {
		return false
	}
	c := d.Initializer().AsConditionalExpression()
	if !ast.IsBinaryExpression(c.Condition) || !dictionaryIndex(c.WhenTrue, table, arg) || !hasName(c.WhenFalse, "undefined") {
		return false
	}
	op := c.Condition.AsBinaryExpression()
	if op.OperatorToken.Kind != ast.KindEqualsEqualsEqualsToken || !ast.IsTypeOfExpression(op.Left) || !hasName(op.Left.Expression(), arg) || !ast.IsStringLiteral(op.Right) || op.Right.Text() != "string" {
		return false
	}
	test := nodes[1].AsIfStatement()
	if !ast.IsPrefixUnaryExpression(test.Expression) || test.ElseStatement != nil || !ast.IsBlock(test.ThenStatement) {
		return false
	}
	guard := test.Expression.AsPrefixUnaryExpression()
	body := test.ThenStatement.AsBlock().Statements.Nodes
	if guard.Operator != ast.KindExclamationToken || !hasName(guard.Operand, key) || len(body) != 1 || !ast.IsThrowStatement(body[0]) {
		return false
	}
	err := body[0].Expression()
	if err == nil || !ast.IsNewExpression(err) || err.TypeArgumentList() != nil || !ast.IsIdentifier(err.Expression()) || len(err.Arguments()) != 1 || !r.stringConstructor(r.resolve(r.home, err.Expression().Text(), true), r.globals) {
		return false
	}
	msg := err.Arguments()[0]
	if ast.IsStringLiteral(msg) {
		return true
	}
	if !ast.IsTemplateExpression(msg) {
		return false
	}
	for _, span := range msg.AsTemplateExpression().TemplateSpans.Nodes {
		if !hasName(span.AsTemplateSpan().Expression, arg) {
			return false
		}
	}
	return true
}
