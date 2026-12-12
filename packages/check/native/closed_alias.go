package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"maps"
)

// Collect the whole declaration group before resolving forward references.
// Eager alias edges are checked separately from deferred conditional branches.
func (s symbolicScope) closedDeclarations(nodes []*ast.Node) bool {
	s.symbols = map[string]bool{}
	exported, generic := false, false
	for _, n := range nodes {
		if ast.IsVariableStatement(n) {
			if !s.declareSymbol(n) {
				return false
			}
			continue
		}
		if !ast.IsTypeAliasDeclaration(n) && !ast.IsInterfaceDeclaration(n) {
			return false
		}
		if n.Modifiers() != nil {
			if !onlyModifier(n, ast.KindExportKeyword) {
				return false
			}
			exported = true
		}
		generic = generic || len(n.TypeParameters()) > 0
		if !s.add(n.Name(), n) {
			return false
		}
	}
	if !exported || !generic {
		return false
	}
	s.edges = map[*ast.Node][]*ast.Node{}
	for _, n := range nodes {
		if ast.IsVariableStatement(n) {
			continue
		}
		s.current = n
		s.vars = map[string]typeVariable{}
		if ast.IsInterfaceDeclaration(n) && n.AsInterfaceDeclaration().HeritageClauses != nil {
			return false
		}
		if ast.IsInterfaceDeclaration(n) && n.TypeParameterList() != nil && len(n.TypeParameters()) == 0 {
			return false
		}
		optional := false
		for _, param := range n.TypeParameters() {
			t := param.AsTypeParameterDeclaration()
			if param.Modifiers() != nil {
				return false
			}
			need := s.bound(t.Constraint)
			var keys []*ast.Node
			if need == 0 && t.Constraint != nil {
				c := t.Constraint
				switch {
				case c.Kind == ast.KindStringKeyword:
					need = factValid | factKey | factString
				case s.unionBound(c) != nil || s.protocolBound(c) != nil:
					if s.typ(c) == 0 {
						return false
					}
				case s.tupleRecord(c) != nil:
					s.edges[n] = append(s.edges[n], s.decls[simpleTypeName(c)])
				case isKeyOf(c) && s.keySet(c) || s.importedKeys(c) != nil:
					keys = []*ast.Node{c}
				case c.Kind == ast.KindLiteralType && c.AsLiteralTypeNode().Literal.Kind == ast.KindTrueKeyword:
				case simpleTypeName(c) != "" && s.decls[simpleTypeName(c)] != nil && ast.IsInterfaceDeclaration(s.decls[simpleTypeName(c)]):
					s.edges[n] = append(s.edges[n], s.decls[simpleTypeName(c)])
				default:
					return false
				}
				if need == 0 {
					need = factValid
				}
			}
			if def := t.DefaultType; def != nil {
				optional = true
				if !s.defaultFits(n, t.Constraint, def, need) {
					return false
				}
			} else if optional {
				return false
			}
			if !s.bind(param.Name(), need) {
				return false
			}
			v := typeVariable{facts: need, keys: keys, record: s.decls[simpleTypeName(t.Constraint)]}
			if d := s.unionBound(t.Constraint); d != nil {
				v.record = nil
				v.boundDecl = d
			}
			s.vars[param.Name().Text()] = v
		}
		if ast.IsInterfaceDeclaration(n) {
			if !s.fields(n, nil) {
				return false
			}
			continue
		}
		if s.typ(n.Type()) == 0 {
			return false
		}
	}
	seen := map[*ast.Node]bool{}
	for _, n := range nodes {
		if !s.acyclic(n, seen, 0) {
			return false
		}
	}
	return true
}

func (s symbolicScope) signature(n *ast.Node, inferred map[string]typeVariable) bool {
	if n.Type() == nil {
		return false
	}
	if n.TypeParameterList() != nil {
		if len(n.TypeParameters()) == 0 {
			return false
		}
		s.vars = maps.Clone(s.vars)
		for _, p := range n.TypeParameters() {
			t := p.AsTypeParameterDeclaration()
			if p.Modifiers() != nil || t.Constraint != nil || t.DefaultType != nil || !s.bind(p.Name(), factValid) {
				return false
			}
		}
	}
	check := func(x *ast.Node) bool {
		if inferred != nil {
			return s.pattern(x, false, inferred)
		}
		return s.typ(x) != 0
	}
	if len(n.Parameters()) > 1 {
		return inferred == nil && n.Type().Kind != ast.KindTypePredicate && s.argumentsValid(n) && check(n.Type())
	}
	var arg *ast.Node
	if len(n.Parameters()) == 1 {
		arg = n.Parameters()[0]
		if s.strictAliases && arg.AsParameterDeclaration().DotDotDotToken != nil {
			return inferred == nil && !n.ParameterList().HasTrailingComma() && arg.Modifiers() == nil && ast.IsIdentifier(arg.Name()) && validBinding(arg.Name().Text()) && arg.Initializer() == nil && arg.QuestionToken() == nil && arg.Type() != nil && arg.Type().Kind == ast.KindArrayType && check(arg.Type()) && n.Type().Kind != ast.KindTypePredicate && check(n.Type())
		}
		if !plainParameter(arg) || arg.Initializer() != nil || !validBinding(arg.Name().Text()) || !check(arg.Type()) {
			return false
		}
	}
	if n.Type().Kind != ast.KindTypePredicate {
		return check(n.Type())
	}
	pred := n.Type().AsTypePredicateNode()
	if arg == nil || pred.AssertsModifier != nil || !hasName(pred.ParameterName, arg.Name().Text()) || pred.Type == nil || !check(pred.Type) {
		return false
	}
	if arg.Type().Kind == ast.KindAnyKeyword {
		return true
	}
	return simpleTypeName(arg.Type()) != "" && ast.IsTypeReferenceNode(pred.Type) && s.builtin(pred.Type) == 2 && hasName(pred.Type.AsTypeReferenceNode().TypeName, "Extract") && simpleTypeName(pred.Type.TypeArguments()[1]) == simpleTypeName(arg.Type())
}

// A required interface property remains readable through an intersection.
func (s symbolicScope) readable(obj *ast.Node, key string) bool {
	if obj.Kind == ast.KindParenthesizedType {
		return s.readable(obj.Type(), key)
	}
	if obj.Kind == ast.KindIntersectionType {
		return obj.ForEachChild(func(part *ast.Node) bool { return s.readable(part, key) })
	}
	d := s.vars[simpleTypeName(obj)].record
	if d != nil && ast.IsInterfaceDeclaration(d) {
		for _, m := range d.Members() {
			if ast.IsPropertySignatureDeclaration(m) && hasName(m.Name(), key) {
				return true
			}
		}
	}
	return false
}

func (s symbolicScope) builtinAlias(name string) bool {
	if !s.closed || !s.names.utilities || s.names.globals == nil || !s.names.globals.unmodified(name) {
		return false
	}
	switch name {
	case "Date", "RegExp", "Function":
		return true
	case "Generator":
		return s.names.globals.generator
	}
	return false
}

func (s symbolicScope) tagField(m *ast.Node) bool {
	if !s.closed || !s.names.symbol || !s.names.globals.tag || s.decls["Symbol"] != nil || !ast.IsPropertySignatureDeclaration(m) || !ast.IsComputedPropertyName(m.Name()) || !onlyModifier(m, ast.KindReadonlyKeyword) || m.Initializer() != nil || m.Type() == nil || m.Type().Kind != ast.KindStringKeyword {
		return false
	}
	expr := m.Name().AsComputedPropertyName().Expression
	return memberOf(expr, ast.KindIdentifier) && hasName(expr.Expression(), "Symbol") && hasName(expr.Name(), "toStringTag")
}

// Only a tuple rest capture contributes an array guarantee.
func tupleCapture(n *ast.Node, name string) bool {
	if n.Kind == ast.KindTypeOperator && n.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword {
		n = n.AsTypeOperatorNode().Type
	}
	if n.Kind != ast.KindTupleType {
		return false
	}
	for _, el := range n.AsTupleTypeNode().Elements.Nodes {
		if el.Kind == ast.KindRestType && el.Type().Kind == ast.KindInferType && el.Type().AsInferTypeNode().TypeParameter.Name().Text() == name {
			return true
		}
	}
	return false
}

// The expression checker handles direct self references. Decline any
// mutual recursion, including cycles through a non-generic conditional.
func (s symbolicScope) acyclic(d *ast.Node, seen map[*ast.Node]bool, depth int) bool {
	if depth >= 64 {
		return false
	}
	if ok, found := seen[d]; found {
		return ok
	}
	seen[d] = false
	for _, other := range s.edges[d] {
		if !s.acyclic(other, seen, depth+1) {
			return false
		}
	}
	seen[d] = true
	return true
}

// A generic argument alone cannot defer a test: the alias may ignore it.
// Follow a directly tested variable, its indexed access, or a distributive
// conditional whose operand is the supplied parameter.
func (s symbolicScope) deferredTest(n *ast.Node) bool {
	if n.Kind == ast.KindIndexedAccessType {
		n = n.AsIndexedAccessTypeNode().ObjectType
	}
	if s.vars[simpleTypeName(n)].facts != 0 {
		return true
	}
	if !ast.IsTypeReferenceNode(n) || len(n.TypeArguments()) != 1 || !ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) {
		return false
	}
	d := s.decls[n.AsTypeReferenceNode().TypeName.Text()]
	if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != 1 {
		return false
	}
	body := d.Type()
	param := d.TypeParameters()[0].Name().Text()
	arg := n.TypeArguments()[0]
	if body.Kind == ast.KindIndexedAccessType {
		return simpleTypeName(body.AsIndexedAccessTypeNode().ObjectType) == param && s.vars[simpleTypeName(arg)].facts != 0
	}
	if body.Kind != ast.KindConditionalType {
		return false
	}
	check := body.AsConditionalTypeNode().CheckType
	if check.Kind == ast.KindParenthesizedType {
		check = check.Type()
	}
	if check.Kind == ast.KindConditionalType {
		check = check.AsConditionalTypeNode().CheckType
	}
	if arg.Kind == ast.KindConditionalType {
		arg = arg.AsConditionalTypeNode().CheckType
	}
	return simpleTypeName(check) == param && s.vars[simpleTypeName(arg)].facts != 0
}
