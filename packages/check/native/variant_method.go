package main

import "github.com/microsoft/typescript-go/internal/ast"

type variantKind uint8

const (
	vInvalid variantKind = iota
	vInput
	vOutput
	vUnknown
	vBool
	vInstance
	vState
	vEmpty
	vFilter
	vUnset
	vOptional
	vFallback
	vUnary
	vPair
	vHandler
	vArgs
	vCases
	vMap
	vSink
	vKey
)

type variantBody struct {
	*variantClass
	vars    map[string]variantKind
	mutable map[string]bool
}

func (b variantBody) bind(id *ast.Node, t variantKind, mutable bool) bool {
	if t == vInvalid || !localIdentifier(id) || b.links.home.Locals[id.Text()] != nil || b.vars[id.Text()] != 0 || hasName(id, "undefined") || hasName(id, "Boolean") {
		return false
	}
	b.vars[id.Text()] = t
	b.mutable[id.Text()] = mutable
	return true
}

func (s *variantClass) result(n *ast.Node) variantKind {
	if n == nil {
		return vInvalid
	}
	if simpleTypeName(n) == s.output {
		return vOutput
	}
	if ast.IsTypeReferenceNode(n) && hasName(n.AsTypeReferenceNode().TypeName, s.class) && variantArgs(n, s.input, s.output) {
		return vInstance
	}
	return vInvalid
}

func (s *variantClass) callback(t *ast.Node) variantKind {
	if t == nil || !ast.IsFunctionTypeNode(t) || t.TypeParameterList() != nil || t.Type() == nil {
		return vInvalid
	}
	ps := t.Parameters()
	for _, p := range ps {
		if !guardParam(p) {
			return vInvalid
		}
	}
	if len(ps) == 1 && simpleTypeName(ps[0].Type()) == s.input {
		if t.Type().Kind == ast.KindUnknownKeyword {
			return vFilter
		}
		if simpleTypeName(t.Type()) == s.output {
			return vUnary
		}
	}
	if len(ps) == 2 && !hasName(ps[0].Name(), ps[1].Name().Text()) && simpleTypeName(ps[1].Type()) == s.input && simpleTypeName(t.Type()) == s.output {
		if simpleTypeName(ps[0].Type()) == s.input {
			return vPair
		}
		if ps[0].Type().Kind == ast.KindUnknownKeyword {
			return vHandler
		}
	}
	return vInvalid
}

func (s *variantClass) method(m *ast.Node) bool {
	b := variantBody{s, map[string]variantKind{}, map[string]bool{}}
	optional := false
	for i, p := range m.Parameters() {
		if p.QuestionToken() != nil || p.Modifiers() != nil {
			return false
		}
		var kind variantKind
		switch {
		case p.AsParameterDeclaration().DotDotDotToken != nil:
			if i+1 != len(m.Parameters()) || p.Initializer() != nil || p.Type() == nil || !ast.IsArrayTypeNode(p.Type()) || p.Type().AsArrayTypeNode().ElementType.Kind != ast.KindAnyKeyword {
				return false
			}
			kind = vArgs
		case p.Initializer() != nil:
			if p.Type() != nil || !hasName(p.Initializer(), s.fallback) {
				return false
			}
			optional = true
			kind = vFallback
		default:
			if optional {
				return false
			}
			kind = s.callback(p.Type())
		}
		if !b.bind(p.Name(), kind, false) {
			return false
		}
	}
	stmts := m.Body().Statements()
	if len(stmts) == 0 {
		return false
	}
	ret := stmts[len(stmts)-1]
	if !ast.IsReturnStatement(ret) || ret.Expression() == nil {
		return false
	}
	want := s.result(m.Type())
	if m.Type() == nil {
		return len(stmts) == 1 && ret.Expression().Kind == ast.KindThisKeyword
	}
	if want == vInvalid {
		return false
	}
	for i, n := range stmts[:len(stmts)-1] {
		switch n.Kind {
		case ast.KindIfStatement:
			c := n.AsIfStatement()
			if i == 0 && memberOf(c.Expression, ast.KindPropertyAccessExpression) && hasName(c.Expression.Name(), s.tag) && b.stateRef(c.Expression.Expression()) {
				r := c.ThenStatement
				if c.ElseStatement != nil || !ast.IsReturnStatement(r) || r.Expression() == nil {
					return false
				}
				if want == vInstance {
					if r.Expression().Kind != ast.KindThisKeyword {
						return false
					}
				} else if !memberOf(r.Expression(), ast.KindPropertyAccessExpression) || !b.stateRef(r.Expression().Expression()) || !hasName(r.Expression().Name(), s.value) {
					return false
				}
			} else if !b.restBranch(c) {
				return false
			}
		case ast.KindVariableStatement:
			if n.Modifiers() != nil || !b.declaration(n.AsVariableStatement().DeclarationList) {
				return false
			}
		default:
			return false
		}
	}
	got := b.expr(ret.Expression(), 0)
	return got == want
}

func (b variantBody) stateRef(n *ast.Node) bool {
	return memberOf(n, ast.KindThisKeyword) && hasName(n.Name(), b.state)
}

func (b variantBody) declaration(list *ast.Node) bool {
	mode := list.Flags & ast.NodeFlagsBlockScoped
	ds := list.AsVariableDeclarationList().Declarations
	if len(ds.Nodes) != 1 || ds.HasTrailingComma() || mode != ast.NodeFlagsConst && mode != ast.NodeFlagsLet {
		return false
	}
	d := ds.Nodes[0]
	if d.Initializer() == nil || d.AsVariableDeclaration().ExclamationToken != nil {
		return false
	}
	t, e := d.Type(), d.Initializer()
	var k variantKind
	if t == nil {
		if ast.IsArrowFunction(e) {
			if !b.sink(e) {
				return false
			}
			k = vSink
		} else {
			k = b.expr(e, 0)
		}
	} else if s := b.callback(t); s != vInvalid && b.anyElement(e) {
		k = s
	} else if ast.IsArrayTypeNode(t) && ast.IsArrayLiteralExpression(e) && len(e.Elements()) == 1 && b.anyElement(e.Elements()[0]) {
		elem := t.AsArrayTypeNode().ElementType
		target := b.links.named(elem)
		if target == nil || !ast.IsTypeAliasDeclaration(target) || len(target.TypeParameters()) != 1 || target.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil || len(elem.TypeArguments()) != 1 || elem.TypeArgumentList().HasTrailingComma() || simpleTypeName(elem.TypeArguments()[0]) != b.input {
			return false
		}
		k = vCases
	} else if v := recordValue(t); v != nil && v.Kind == ast.KindUnknownKeyword && !t.TypeArgumentList().HasTrailingComma() && emptyLiteral(e) {
		k = vMap
	} else if u := alternatives(t); len(u) == 2 && u[0].Kind == ast.KindParenthesizedType && b.callback(u[0].Type()) == vFilter && u[1].Kind == ast.KindUndefinedKeyword && hasName(e, "undefined") {
		k = vUnset
	}
	return b.bind(d.Name(), k, mode == ast.NodeFlagsLet)
}
