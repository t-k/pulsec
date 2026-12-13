package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

func isKeyOf(n *ast.Node) bool {
	return n != nil && n.Kind == ast.KindTypeOperator && n.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword
}
func keysFor(n *ast.Node, name string) bool {
	if n == nil || name == "" {
		return false
	}
	if n.Kind == ast.KindIntersectionType {
		return n.ForEachChild(func(item *ast.Node) bool { return keysFor(item, name) })
	}
	return isKeyOf(n) && simpleTypeName(n.AsTypeOperatorNode().Type) == name
}

func (s symbolicScope) pattern(n *ast.Node, rest bool, inferred map[string]typeVariable) bool {
	if s.depth >= 64 {
		return false
	}
	s.depth++
	switch n.Kind {
	case ast.KindIntersectionType:
		if s.closed {
			return !n.ForEachChild(func(part *ast.Node) bool { return !s.pattern(part, false, inferred) })
		}
	case ast.KindFunctionType:
		if s.closed {
			return s.signature(n, inferred)
		}
	case ast.KindTypeLiteral:
		return s.fields(n, inferred)
	case ast.KindInferType:
		t := n.AsInferTypeNode().TypeParameter
		f := factValid
		if rest {
			f = f.join(factArray | factMutable)
		}
		name := t.Name().Text()
		if _, exists := s.vars[name]; exists && !s.closed || inferred[name].facts != 0 || !validBinding(name) {
			return false
		}
		var record *ast.Node
		if c := t.AsTypeParameterDeclaration().Constraint; c != nil {
			record = s.interfaceBound(c)
			if rest || record == nil || name == simpleTypeName(c) {
				return false
			}
			s.edges[s.current] = append(s.edges[s.current], record)
		}
		inferred[name] = typeVariable{facts: f, record: record}
		return true
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if op.Operator == ast.KindReadonlyKeyword {
			return arrayBound(op.Type) && s.pattern(op.Type, false, inferred)
		}
	case ast.KindArrayType:
		return s.pattern(n.AsArrayTypeNode().ElementType, false, inferred)
	case ast.KindParenthesizedType:
		return s.pattern(n.Type(), rest, inferred)
	case ast.KindTupleType:
		seen := false
		for _, el := range n.AsTupleTypeNode().Elements.Nodes {
			if el.Kind == ast.KindRestType {
				if seen {
					return false
				}
				seen = true
				el = el.Type()
				if s.closed && el.Kind == ast.KindParenthesizedType && arrayBound(el.Type()) && el.Type().Kind == ast.KindTypeOperator {
					if !s.pattern(el, false, inferred) {
						return false
					}
					continue
				}
				if el.Kind != ast.KindInferType && el.Kind != ast.KindAnyKeyword && el.Kind != ast.KindArrayType {
					return false
				}
				if !s.pattern(el, true, inferred) {
					return false
				}
			} else if !s.pattern(el, false, inferred) {
				return false
			}
		}
		return true
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if s.closed && hasName(id, "Record") && s.names.utilities && s.names.globals.unmodified("Record") && s.decls["Record"] == nil && s.namespaces["Record"] == nil && s.vars["Record"].facts == 0 {
			a := n.TypeArguments()
			if s.strictAliases && len(a) == 2 && a[0].Kind != ast.KindInferType && a[0].Kind != ast.KindAnyKeyword {
				return s.typ(n) != 0
			}
			return len(a) == 2 && (a[0].Kind == ast.KindInferType || a[0].Kind == ast.KindAnyKeyword) && s.pattern(a[0], false, inferred) && s.pattern(a[1], false, inferred)
		}
		if ast.IsIdentifier(id) {
			if d := s.decls[id.Text()]; d != nil && s.vars[id.Text()].facts == 0 && (ast.IsInterfaceDeclaration(d) || s.closed && ast.IsTypeAliasDeclaration(d) && (d.Type().Kind == ast.KindTypeLiteral || s.interfaceWrapper(d))) && len(n.TypeArguments()) > 0 {
				return s.inferConstructor(d, n, inferred)
			}
			if d := s.decls[id.Text()]; d != nil && ast.IsInterfaceDeclaration(d) && len(n.TypeArguments()) == len(d.TypeParameters()) {
				if s.closed {
					s.edges[s.current] = append(s.edges[s.current], d)
				}
				for i, arg := range n.TypeArguments() {
					if d.TypeParameters()[i].AsTypeParameterDeclaration().Constraint != nil || !s.pattern(arg, false, inferred) {
						return false
					}
				}
				return true
			}
		}
		if arity := s.builtin(n); arity > 0 && id.Text() != "Record" && id.Text() != "Omit" && id.Text() != "Pick" {
			if len(n.TypeArguments()) != arity {
				return false
			}
			for _, arg := range n.TypeArguments() {
				if !s.pattern(arg, false, inferred) {
					return false
				}
			}
			return true
		}
	}
	return s.typ(n) != 0
}

func (s symbolicScope) typ(n *ast.Node) typeFact {
	if n == nil || s.depth >= 64 {
		return 0
	}
	s.depth++
	switch n.Kind {
	case ast.KindTypeQuery:
		q := n.AsTypeQueryNode()
		if s.closed && n.Parent == s.current && ast.IsTypeAliasDeclaration(s.current) && n.TypeArgumentList() == nil && ast.IsIdentifier(q.ExprName) && s.symbols[q.ExprName.Text()] {
			return factValid | factKey
		}
	case ast.KindFunctionType:
		if s.closed && s.signature(n, nil) {
			return factValid | factObject
		}
	case ast.KindTemplateLiteralType:
		if !s.closed {
			return 0
		}
		for _, span := range n.AsTemplateLiteralTypeNode().TemplateSpans.Nodes {
			if s.typ(span.Type())&factString == 0 {
				return 0
			}
		}
		return factValid | factKey | factString
	case ast.KindStringKeyword:
		return factValid | factKey | factString
	case ast.KindSymbolKeyword:
		return factValid | factKey
	case ast.KindBigIntKeyword, ast.KindObjectKeyword, ast.KindAnyKeyword, ast.KindVoidKeyword, ast.KindUndefinedKeyword, ast.KindUnknownKeyword, ast.KindNeverKeyword:
		return factValid
	case ast.KindBooleanKeyword:
		return factValid | factBool
	case ast.KindNumberKeyword:
		return factValid | factNumber | factKey
	case ast.KindLiteralType:
		switch n.AsLiteralTypeNode().Literal.Kind {
		case ast.KindTrueKeyword, ast.KindFalseKeyword:
			return factValid | factBool
		case ast.KindNumericLiteral:
			return factValid | factNumber | factKey
		case ast.KindStringLiteral:
			return factValid | factKey | factString
		case ast.KindNullKeyword:
			return factValid
		}
	case ast.KindTypeLiteral:
		if !s.fields(n, nil) {
			return 0
		}
		if len(n.Members()) > 0 {
			return factValid | factObject
		}
		if len(n.Members()) == 0 {
			return factValid
		}
	case ast.KindParenthesizedType:
		return s.typ(n.Type())
	case ast.KindUnionType, ast.KindIntersectionType:
		result := ^typeFact(0)
		n.ForEachChild(func(item *ast.Node) bool { result = result.intersect(s.typ(item)); return result == 0 })
		return result
	case ast.KindArrayType:
		element := s.typ(n.AsArrayTypeNode().ElementType)
		if element == 0 {
			return 0
		}
		f := factValid | factArray | factMutable
		if element&factKey != 0 {
			f = f.join(factKeyArray)
		}
		if element&factBool != 0 {
			f = f.join(factBoolArray)
		}
		return f
	case ast.KindTupleType:
		result := factValid | factArray | factMutable | factBoolArray | factKeyArray
		seen := false
		for _, el := range n.AsTupleTypeNode().Elements.Nodes {
			if el.Kind == ast.KindRestType {
				if !s.variadic(el.Type()) {
					if seen {
						return 0
					}
					seen = true
				}
				f := s.typ(el.Type())
				if f&factArray == 0 && el.Type().Kind != ast.KindAnyKeyword {
					return 0
				}
				if f&factKeyArray == 0 {
					result = result.exclude(factKeyArray)
				}
				if f&factBoolArray == 0 {
					result = result.exclude(factBoolArray)
				}
			} else {
				f := s.typ(el)
				if f == 0 {
					return 0
				}
				if f&factKey == 0 {
					result = result.exclude(factKeyArray)
				}
				if f&factBool == 0 {
					result = result.exclude(factBoolArray)
				}
			}
		}
		return result
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if isKeyOf(n) && s.typ(op.Type) != 0 {
			return factValid | factKey
		}
		if op.Operator == ast.KindReadonlyKeyword && (op.Type.Kind == ast.KindTupleType || op.Type.Kind == ast.KindArrayType) {
			return s.typ(op.Type).exclude(factMutable)
		}
	case ast.KindTypeReference:
		return s.reference(n)
	case ast.KindConditionalType:
		return s.branch(n.AsConditionalTypeNode())
	case ast.KindMappedType:
		m := n.AsMappedTypeNode()
		c := m.TypeParameter.AsTypeParameterDeclaration().Constraint
		if c == nil || m.Members != nil && len(m.Members.Nodes) != 0 || !s.keySet(c) && !(s.closed && s.typ(c)&factKey != 0) {
			return 0
		}
		s.vars = maps.Clone(s.vars)
		if !s.bind(m.TypeParameter.Name(), factValid) {
			return 0
		}
		s.vars[m.TypeParameter.Name().Text()] = typeVariable{facts: factValid | factKey, keys: s.mappedKeys(c)}
		if m.NameType != nil && !s.remap(m.NameType, m.TypeParameter.Name().Text()) {
			return 0
		}
		if s.typ(m.Type) != 0 {
			return factValid | factObject
		}
	case ast.KindIndexedAccessType:
		a := n.AsIndexedAccessTypeNode()
		objFacts := s.typ(a.ObjectType)
		if objFacts == 0 || s.typ(a.IndexType) == 0 {
			return 0
		}
		if s.closed && objFacts&factArray != 0 && a.IndexType.Kind == ast.KindNumberKeyword {
			return factValid
		}
		if s.dispatch(a.ObjectType, a.IndexType) || s.closed && s.tupleSlot(a.ObjectType, a.IndexType) {
			return factValid
		}
		if a.ObjectType.Kind == ast.KindMappedType {
			bound := a.ObjectType.AsMappedTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint
			if a.ObjectType.AsMappedTypeNode().NameType == nil && sameKeys(bound, a.IndexType) {
				return factValid
			}
		}
		if s.closed && a.IndexType.Kind == ast.KindLiteralType && ast.IsStringLiteral(a.IndexType.AsLiteralTypeNode().Literal) {
			key := a.IndexType.AsLiteralTypeNode().Literal.Text()
			if key == "length" && objFacts&factArray != 0 {
				return factValid | factNumber
			}
			if s.readable(a.ObjectType, key) {
				return factValid
			}
		}
		obj := simpleTypeName(a.ObjectType)
		v, ok := s.vars[obj]
		if !ok {
			return 0
		}
		key := s.vars[simpleTypeName(a.IndexType)]
		if s.closed && v.record != nil && ast.IsTypeAliasDeclaration(v.record) && s.namespaceKey(a.IndexType) {
			return factValid
		}
		if s.strictAliases {
			for _, bound := range key.keys {
				if simpleTypeName(s.filteredKeys(bound)) == obj {
					return factValid
				}
			}
		}
		if key.indexes(obj) || keysFor(a.IndexType, obj) || v.facts&factArray != 0 && (key.facts&factNumber != 0 || a.IndexType.Kind == ast.KindNumberKeyword) {
			return factValid
		}
	}
	return 0
}

func (s symbolicScope) keySet(n *ast.Node) bool {
	if n.Kind == ast.KindIntersectionType {
		return !n.ForEachChild(func(item *ast.Node) bool { return !s.keySet(item) })
	}
	if !isKeyOf(n) {
		return false
	}
	_, ok := s.vars[simpleTypeName(n.AsTypeOperatorNode().Type)]
	return ok
}

func (v typeVariable) indexes(obj string) bool {
	for _, k := range v.keys {
		if keysFor(k, obj) {
			return true
		}
	}
	return false
}

func (s symbolicScope) remap(n *ast.Node, param string) bool {
	if n.Kind != ast.KindConditionalType {
		return false
	}
	c := n.AsConditionalTypeNode()
	if s.strictAliases && c.TrueType.Kind == ast.KindNeverKeyword && simpleTypeName(c.FalseType) == param {
		if filterSymbol(n, param) {
			return true
		}
		if c.ExtendsType.Kind == ast.KindLiteralType && c.ExtendsType.AsLiteralTypeNode().Literal.Kind == ast.KindTrueKeyword {
			return s.typ(c.CheckType) != 0
		}
	}
	return simpleTypeName(c.CheckType) == param && s.keySet(c.ExtendsType) && c.TrueType.Kind == ast.KindNeverKeyword && simpleTypeName(c.FalseType) == param
}

func sameKeys(a, b *ast.Node) bool {
	if isKeyOf(a) && isKeyOf(b) {
		key := simpleTypeName(a.AsTypeOperatorNode().Type)
		return key != "" && key == simpleTypeName(b.AsTypeOperatorNode().Type)
	}
	if a.Kind != ast.KindIntersectionType || b.Kind != ast.KindIntersectionType {
		return false
	}
	left, right := a.AsIntersectionTypeNode().Types.Nodes, b.AsIntersectionTypeNode().Types.Nodes
	if len(left) != len(right) {
		return false
	}
	for i, k := range left {
		if !sameKeys(k, right[i]) {
			return false
		}
	}
	return true
}

func (s symbolicScope) fields(n *ast.Node, inferred map[string]typeVariable) bool {
	if s.strictAliases && inferred != nil && len(n.Members()) == 1 && ast.IsMethodSignatureDeclaration(n.Members()[0]) {
		m := n.Members()[0]
		return ast.IsIdentifier(m.Name()) && m.Modifiers() == nil && m.QuestionToken() == nil && m.TypeParameterList() == nil && len(m.Parameters()) == 0 && s.signature(m, inferred)
	}
	if len(n.Members()) == 1 && s.tagField(n.Members()[0]) {
		return true
	}
	seen := map[string]bool{}
	methods := map[string]bool{}
	var computed map[*ast.Node]bool
	if s.closed && inferred == nil && len(n.Members()) == 1 && s.dictionary(n.Members()[0]) {
		return true
	}
	// The outer object is constructed before its members are resolved.
	// A nested literal in a constraint or indexed access provides no such guard.
	if s.closed && inferred == nil && ast.IsTypeAliasDeclaration(s.current) && n == s.current.Type() {
		s.delayed = true
	}
	for _, m := range n.Members() {
		if s.closed && inferred == nil && (m.Kind == ast.KindMethodSignature || m.Kind == ast.KindPropertySignature) && ast.IsComputedPropertyName(m.Name()) {
			key := s.computedKey(m.Name())
			if key == nil || computed[key] {
				return false
			}
			if computed == nil {
				computed = map[*ast.Node]bool{}
			}
			computed[key] = true
			if m.Kind == ast.KindMethodSignature {
				if !s.method(m) {
					return false
				}
			} else if m.Modifiers() != nil || m.Initializer() != nil || s.typ(m.Type()) == 0 {
				return false
			}
			continue
		}
		if s.closed && inferred == nil && (m.Kind == ast.KindMethodSignature || m.Kind == ast.KindCallSignature) {
			if m.Kind == ast.KindMethodSignature {
				if !ast.IsIdentifier(m.Name()) || seen[m.Name().Text()] {
					return false
				}
				methods[m.Name().Text()] = true
			}
			if !s.method(m) {
				return false
			}
			continue
		}
		if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Type() == nil || m.Modifiers() != nil || m.Initializer() != nil || methods[m.Name().Text()] || seen[m.Name().Text()] {
			return false
		}
		seen[m.Name().Text()] = true
		if inferred != nil {
			if !s.pattern(m.Type(), false, inferred) {
				return false
			}
		} else if s.typ(m.Type()) == 0 {
			return false
		}
	}
	return true
}

// Only one unbounded rest element is allowed. Type parameter spreads and
// deferred conditional results are variadic until the tuple is instantiated.
func (s symbolicScope) variadic(n *ast.Node) bool {
	if _, ok := s.vars[simpleTypeName(n)]; ok {
		return true
	}
	if ast.IsTypeReferenceNode(n) && ast.IsIdentifier(n.AsTypeReferenceNode().TypeName) {
		d := s.decls[n.AsTypeReferenceNode().TypeName.Text()]
		return d != nil && ast.IsTypeAliasDeclaration(d) && d.Type().Kind == ast.KindConditionalType && s.dependent(n)
	}
	return false
}
