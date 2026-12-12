package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

// Keep inferred object fields separate from contextual literals. Only
// contextual tuples retain positional literal types during construction.
type inferredField struct {
	kind     ast.Kind
	fields   map[string]inferredField
	tuple    *ast.Node
	optional bool
	source   *ast.Node
}

type recordEnv struct {
	group   *recordGroup
	globals *globalValues
	vars    map[string]inferredField
	used    map[string]bool
}

func recordScalar(t *ast.Node) ast.Kind {
	if t == nil {
		return 0
	}
	switch t.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword:
		return t.Kind
	case ast.KindLiteralType:
		return literalKind(t.AsLiteralTypeNode().Literal)
	case ast.KindUnionType:
		var k ast.Kind
		for _, p := range alternatives(t) {
			if p.Kind != ast.KindLiteralType {
				return 0
			}
			v := literalKind(p.AsLiteralTypeNode().Literal)
			if v == 0 || k != 0 && k != v {
				return 0
			}
			k = v
		}
		return k
	}
	return 0
}
func literalKind(x *ast.Node) ast.Kind {
	switch x.Kind {
	case ast.KindNumericLiteral:
		return ast.KindNumberKeyword
	case ast.KindStringLiteral:
		return ast.KindStringKeyword
	case ast.KindTrueKeyword, ast.KindFalseKeyword:
		return ast.KindBooleanKeyword
	}
	return 0
}

func (e recordEnv) primitive(t, n *ast.Node) bool {
	kind := literalKind(n)
	if kind == 0 {
		return false
	}
	if kind == t.Kind {
		return true
	}
	if alias := e.domUnion(t); alias != nil {
		t = alias
	}
	for _, part := range alternatives(t) {
		if part.Kind != ast.KindLiteralType {
			continue
		}
		x := part.AsLiteralTypeNode().Literal
		if x.Kind == n.Kind && (kind == ast.KindBooleanKeyword || x.Text() == n.Text()) {
			return true
		}
	}
	return false
}

func (e recordEnv) read(n *ast.Node) inferredField {
	if !ast.IsIdentifier(n) {
		return inferredField{}
	}
	key := n.Text()
	e.used[key] = true
	return e.vars[key]
}

func (e recordEnv) narrow(test *ast.Node) (recordEnv, bool) {
	v := e.read(test)
	if v.kind != ast.KindNumberKeyword && v.kind != ast.KindBooleanKeyword {
		return e, false
	}
	e.vars = maps.Clone(e.vars)
	v.optional = false
	e.vars[test.Text()] = v
	return e, true
}

func (e recordEnv) scalar(n *ast.Node) inferredField {
	if ast.IsIdentifier(n) {
		return e.read(n)
	}
	if ast.IsTemplateExpression(n) {
		for _, span := range n.AsTemplateExpression().TemplateSpans.Nodes {
			x := e.read(span.AsTemplateSpan().Expression)
			if x.kind != ast.KindNumberKeyword && x.kind != ast.KindStringKeyword {
				return inferredField{}
			}
		}
		return inferredField{kind: ast.KindStringKeyword}
	}
	if ast.IsConditionalExpression(n) {
		c := n.AsConditionalExpression()
		if _, ok := e.narrow(c.Condition); ok && ast.IsStringLiteral(c.WhenTrue) && ast.IsStringLiteral(c.WhenFalse) {
			return inferredField{kind: ast.KindStringKeyword}
		}
	}
	return inferredField{kind: literalKind(n)}
}

func recordProperty(p *ast.Node) *ast.Node {
	if !ast.IsPropertyAssignment(p) && !ast.IsShorthandPropertyAssignment(p) || p.Modifiers() != nil {
		return nil
	}
	if ast.IsShorthandPropertyAssignment(p) {
		sh := p.AsShorthandPropertyAssignment()
		if sh.Type == nil && sh.PostfixToken == nil && sh.EqualsToken == nil && sh.ObjectAssignmentInitializer == nil {
			return p.Name()
		}
	}
	if ast.IsPropertyAssignment(p) && p.AsPropertyAssignment().Type == nil && p.AsPropertyAssignment().PostfixToken == nil {
		return p.Initializer()
	}
	return nil
}

func (e recordEnv) infer(n *ast.Node) inferredField {
	if !ast.IsObjectLiteralExpression(n) {
		return e.scalar(n)
	}
	fields := map[string]inferredField{}
	for _, p := range n.Properties() {
		v := recordProperty(p)
		if v == nil || !ast.IsIdentifier(p.Name()) {
			return inferredField{}
		}
		key := p.Name().Text()
		value := e.scalar(v)
		if key == "__proto__" || fields[key].kind != 0 || value.kind == 0 || value.optional || value.fields != nil || value.tuple != nil {
			return inferredField{}
		}
		fields[key] = value
	}
	return inferredField{kind: ast.KindObjectLiteralExpression, fields: fields}
}

func recordFields(ms []*ast.Node) map[string]*ast.Node {
	result := map[string]*ast.Node{}
	for _, m := range ms {
		if !errorProperty(m, true) && !errorProperty(m, false) || m.Name().Text() == "__proto__" || result[m.Name().Text()] != nil {
			return nil
		}
		result[m.Name().Text()] = m
	}
	return result
}

func (e recordEnv) object(fields map[string]*ast.Node, n *ast.Node, depth int) bool {
	if fields == nil || depth > 12 {
		return false
	}
	seen := map[string]bool{}
	add := func(v inferredField) bool {
		if v.fields == nil {
			return false
		}
		for key, value := range v.fields {
			m := fields[key]
			if seen[key] || m == nil || value.optional || m.Type().Kind != value.kind {
				return false
			}
			seen[key] = true
		}
		return true
	}
	if ast.IsIdentifier(n) {
		if !add(e.read(n)) {
			return false
		}
	} else if ast.IsObjectLiteralExpression(n) {
		for _, p := range n.Properties() {
			if ast.IsSpreadAssignment(p) {
				if !add(e.read(p.Expression())) {
					return false
				}
				continue
			}
			value := recordProperty(p)
			if value == nil || !ast.IsIdentifier(p.Name()) {
				return false
			}
			key := p.Name().Text()
			m := fields[key]
			if seen[key] || m == nil || !e.fits(m.Type(), value, depth+1) {
				return false
			}
			seen[key] = true
		}
	} else {
		return false
	}
	for key, m := range fields {
		if m.QuestionToken() == nil && !seen[key] {
			return false
		}
	}
	return true
}

func (e recordEnv) fits(t, n *ast.Node, depth int) bool {
	if depth > 12 || n == nil || t == nil {
		return false
	}
	if ast.IsNonNullExpression(n) {
		v := e.read(n.Expression())
		return v.kind == ast.KindStringKeyword && t.Kind == ast.KindStringKeyword
	}
	if ast.IsConditionalExpression(n) {
		c := n.AsConditionalExpression()
		yes, ok := e.narrow(c.Condition)
		return ok && yes.fits(t, c.WhenTrue, depth+1) && e.fits(t, c.WhenFalse, depth+1)
	}
	if t.Kind == ast.KindTypeOperator && t.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
		t = t.AsTypeOperatorNode().Type
	}
	if g := e.group; g != nil {
		if fields := g.refinements[t]; fields != nil {
			return ast.IsObjectLiteralExpression(n) && e.object(fields, n, depth+1)
		}
		if ast.IsFunctionTypeNode(t) {
			return g.callback(t, n)
		}
		if allowed := g.tags[simpleTypeName(t)]; allowed != nil && ast.GetSourceFileOfNode(t) == g.home {
			if ast.IsStringLiteral(n) {
				return allowed[n.Text()]
			}
			v := e.read(n)
			if v.source == nil || v.optional {
				return false
			}
			values := g.values(v.source)
			for k := range values {
				if !allowed[k] {
					return false
				}
			}
			return values != nil
		}
		if stringOrUndefined(t) {
			if hasName(n, "undefined") && e.vars["undefined"].kind == 0 {
				return true
			}
			t = alternatives(t)[0]
		}
	}
	switch t.Kind {
	case ast.KindTypeLiteral:
		return e.object(recordFields(t.Members()), n, depth+1)
	case ast.KindArrayType:
		if !ast.IsArrayLiteralExpression(n) {
			return false
		}
		for _, item := range n.AsArrayLiteralExpression().Elements.Nodes {
			if !e.fits(t.AsArrayTypeNode().ElementType, item, depth+1) {
				return false
			}
		}
		return true
	case ast.KindTupleType:
		if ast.IsIdentifier(n) {
			return e.sameRecordTuple(t, e.read(n).tuple)
		}
		if !ast.IsArrayLiteralExpression(n) {
			return false
		}
		items := n.AsArrayLiteralExpression().Elements.Nodes
		parts := t.AsTupleTypeNode().Elements.Nodes
		if len(items) > len(parts) {
			return false
		}
		for i, p := range parts {
			optional := false
			if p.Kind == ast.KindNamedTupleMember {
				if p.AsNamedTupleMember().DotDotDotToken != nil {
					return false
				}
				optional = p.QuestionToken() != nil
				p = p.Type()
			}
			if i >= len(items) {
				if !optional {
					return false
				}
				continue
			}
			if !e.fits(p, items[i], depth+1) {
				return false
			}
		}
		return true
	}
	if literalKind(n) != 0 {
		return e.primitive(t, n)
	}
	v := e.scalar(n)
	return !v.optional && v.kind != 0 && v.kind == t.Kind
}

func (e recordEnv) domUnion(t *ast.Node) *ast.Node {
	name := simpleTypeName(t)
	if name == "" || ast.GetSourceFileOfNode(t).Locals[name] != nil || !e.globals.unmodified(name) {
		return nil
	}
	sym := e.globals.dom[name]
	if sym == nil || len(sym.Declarations) != 1 || !ast.IsTypeAliasDeclaration(sym.Declarations[0]) || sym.Declarations[0].TypeParameterList() != nil {
		return nil
	}
	body := sym.Declarations[0].Type()
	if body.Kind != ast.KindUnionType || recordScalar(body) != ast.KindStringKeyword {
		return nil
	}
	return body
}

func (e recordEnv) sameRecordTuple(want, got *ast.Node) bool {
	if got == nil || got.Kind != ast.KindTupleType {
		return false
	}
	a, b := want.AsTupleTypeNode().Elements.Nodes, got.AsTupleTypeNode().Elements.Nodes
	if len(a) != len(b) {
		return false
	}
	for i, x := range a {
		if x.Kind == ast.KindNamedTupleMember {
			if x.QuestionToken() != nil || x.AsNamedTupleMember().DotDotDotToken != nil {
				return false
			}
			x = x.Type()
		}
		if b[i].Kind == ast.KindStringKeyword && (x.Kind == ast.KindStringKeyword || stringOrUndefined(x)) {
			continue
		}
		if x.Kind != ast.KindArrayType || b[i].Kind != ast.KindArrayType {
			return false
		}
		left, right := x.AsArrayTypeNode().ElementType, b[i].AsArrayTypeNode().ElementType
		switch left.Kind {
		case ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindStringKeyword:
			if left.Kind != right.Kind {
				return false
			}
		default:
			union := e.domUnion(left)
			if union == nil || union != e.domUnion(right) {
				return false
			}
		}
	}
	return true
}

func stringOrUndefined(t *ast.Node) bool {
	parts := alternatives(t)
	return len(parts) == 2 && parts[0].Kind == ast.KindStringKeyword && parts[1].Kind == ast.KindUndefinedKeyword
}
