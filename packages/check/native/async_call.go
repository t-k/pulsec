package main

import "github.com/microsoft/typescript-go/internal/ast"

// A cast from an optional result to a more precise result is allowed
// when the asserted object is assignable back to the original type.
func (s *asyncSchema) resultOverlap(source *ast.Node) bool {
	from, to := s.annotation(source).decl, s.annotation(s.result).decl
	if from == nil || to == nil || !ast.IsInterfaceDeclaration(from) || !ast.IsInterfaceDeclaration(to) || from.AsInterfaceDeclaration().HeritageClauses != nil || to.AsInterfaceDeclaration().HeritageClauses != nil {
		return false
	}
	matched := false
	for _, p := range from.Members() {
		if !ast.IsPropertySignatureDeclaration(p) || !ast.IsIdentifier(p.Name()) {
			return false
		}
		found := false
		for _, q := range to.Members() {
			if !ast.IsPropertySignatureDeclaration(q) || !ast.IsIdentifier(q.Name()) {
				return false
			}
			if p.Name().Text() != q.Name().Text() {
				continue
			}
			if p.QuestionToken() == nil && q.QuestionToken() != nil || !s.accepts(s.annotation(p.Type()), s.annotation(q.Type())) {
				return false
			}
			found, matched = true, true
		}
		if !found && p.QuestionToken() == nil {
			return false
		}
	}
	return matched
}

func (s *asyncSchema) function(id *ast.Node) *ast.Node {
	if !ast.IsIdentifier(id) {
		return nil
	}
	d := s.links.resolve(s.links.home, id.Text(), true)
	if d == nil || !ast.IsFunctionDeclaration(d) || d.Type() == nil || d.AsFunctionDeclaration().AsteriskToken != nil {
		return nil
	}
	return d
}

func (s *asyncSchema) callbackAlias(n *ast.Node) *ast.Node {
	parts := alternatives(n)
	if len(parts) != 2 || !s.same(parts[0], s.value) {
		return nil
	}
	d := s.annotation(parts[1]).decl
	if d == nil || !ast.IsTypeAliasDeclaration(d) || !ast.IsFunctionTypeNode(d.Type()) {
		return nil
	}
	return d
}

func (s *asyncSchema) acceptsFactory(want, actual *ast.Node) bool {
	alias := s.callbackAlias(want)
	if alias == nil {
		return false
	}
	cast := ast.IsAsExpression(actual)
	if cast && s.callbackAlias(actual.Type()) != alias {
		return false
	}
	fn := alias.Type()
	if fn.TypeParameterList() != nil || len(fn.Parameters()) != 2 {
		return false
	}
	for _, p := range fn.Parameters() {
		if !plainParameter(p) {
			return false
		}
	}
	h := fn.Parameters()[0].Type()
	if !s.same(h, s.header) && (!cast || !s.accepts(s.annotation(h), s.annotation(s.header))) {
		return false
	}
	if !s.same(fn.Parameters()[1].Type(), s.doc) {
		return false
	}
	r := alternatives(fn.Type())
	return len(r) == 2 && s.same(appliedTo(r[0], "Promise"), s.value) && s.same(r[1], s.value)
}

func (s *asyncSchema) functionArgument(id, want *ast.Node) bool {
	fn := s.function(id)
	if fn == nil || !ast.IsFunctionTypeNode(want) || fn.TypeParameterList() != nil || want.TypeParameterList() != nil || len(fn.Parameters()) != len(want.Parameters()) || !s.same(fn.Type(), want.Type()) {
		return false
	}
	for i, p := range fn.Parameters() {
		q := want.Parameters()[i]
		if !plainParameter(p) || !plainParameter(q) || !s.same(p.Type(), q.Type()) {
			return false
		}
	}
	return true
}

type asyncBinding struct {
	typ                     *ast.Node
	optional, used, factory bool
}
type asyncBody struct {
	*asyncSchema
	vars map[string]*asyncBinding
}

func (b asyncBody) use(id *ast.Node) *asyncBinding {
	if !ast.IsIdentifier(id) {
		return nil
	}
	v := b.vars[id.Text()]
	if v != nil {
		v.used = true
	}
	return v
}

func (b asyncBody) argument(n, p *ast.Node, depth int) bool {
	want := p.Type()
	if want == nil {
		return false
	}
	if ast.IsCallExpression(n) {
		return b.same(b.call(n, depth+1), want)
	}
	id := n
	if ast.IsAsExpression(n) {
		id = n.Expression()
	}
	v := b.use(id)
	if v == nil {
		return ast.IsIdentifier(n) && b.functionArgument(n, want)
	}
	if v.factory {
		return b.acceptsFactory(want, n)
	}
	if id != n || v.optional && p.QuestionToken() == nil && p.Initializer() == nil {
		return false
	}
	if b.same(v.typ, want) {
		return true
	}
	if want.Kind == ast.KindUnionType {
		for _, part := range alternatives(want) {
			if b.same(v.typ, part) {
				return true
			}
		}
	}
	_, ok := b.pick(want, v.typ)
	return ok
}

func (b asyncBody) call(n *ast.Node, depth int) *ast.Node {
	if depth > 24 || !ast.IsCallExpression(n) || n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil {
		return nil
	}
	fn := b.function(n.Expression())
	if fn == nil || fn.TypeParameterList() != nil || len(n.Arguments()) > len(fn.Parameters()) {
		return nil
	}
	for i, p := range fn.Parameters() {
		if !ast.IsIdentifier(p.Name()) || p.AsParameterDeclaration().DotDotDotToken != nil || hasName(p.Name(), "this") {
			return nil
		}
		if i >= len(n.Arguments()) {
			if p.QuestionToken() == nil && p.Initializer() == nil {
				return nil
			}
		} else if !b.argument(n.Arguments()[i], p, depth) {
			return nil
		}
	}
	return fn.Type()
}

func (b asyncBody) predicate(n *ast.Node) bool {
	if !ast.IsCallExpression(n) || n.TypeArgumentList() != nil || n.AsCallExpression().QuestionDotToken != nil || len(n.Arguments()) != 1 {
		return false
	}
	fn := b.function(n.Expression())
	v := b.use(n.Arguments()[0])
	if v == nil || !b.same(v.typ, b.input) || b.annotation(v.typ).kind != classNamed {
		return false
	}
	return objectPredicate(fn)
}

func objectPredicate(fn *ast.Node) bool {
	if fn == nil || len(fn.TypeParameters()) != 1 || len(fn.Parameters()) != 1 || !ast.IsTypePredicateNode(fn.Type()) {
		return false
	}
	tp, p := fn.TypeParameters()[0], fn.Parameters()[0]
	def := tp.AsTypeParameterDeclaration().DefaultType
	pred := fn.Type().AsTypePredicateNode()
	return def != nil && def.Kind == ast.KindObjectKeyword && tp.AsTypeParameterDeclaration().Constraint == nil && plainParameter(p) && p.Type().Kind == ast.KindUnknownKeyword && pred.AssertsModifier == nil && hasName(pred.ParameterName, p.Name().Text()) && simpleTypeName(pred.Type) == tp.Name().Text()
}

func (b asyncBody) guard(stmt *ast.Node) bool {
	c := stmt.AsIfStatement()
	if c.ElseStatement != nil || !ast.IsPrefixUnaryExpression(c.Expression) || c.Expression.AsPrefixUnaryExpression().Operator != ast.KindExclamationToken {
		return false
	}
	test := c.Expression.AsPrefixUnaryExpression().Operand
	then := c.ThenStatement
	if ast.IsBlock(then) {
		list := then.AsBlock().Statements.Nodes
		if len(list) != 1 {
			return false
		}
		then = list[0]
	}
	if !ast.IsThrowStatement(then) || then.Expression() == nil {
		return false
	}
	e := then.Expression()
	if ast.IsIdentifier(test) {
		v, err := b.use(test), b.use(e)
		if v == nil || err == nil || !v.optional || err.typ.Kind != ast.KindUnknownKeyword {
			return false
		}
		v.optional = false
		return true
	}
	return b.predicate(test) && ast.IsNewExpression(e) && ast.IsIdentifier(e.Expression()) && e.TypeArgumentList() == nil && len(e.Arguments()) == 1 && ast.IsStringLiteral(e.Arguments()[0]) && b.links.stringConstructor(b.links.resolve(b.links.home, e.Expression().Text(), true), b.globals)
}
