package main

import "github.com/microsoft/typescript-go/internal/ast"

// Only admit constraints whose full requirements can be represented.
func boundFact(n *ast.Node) typeFact {
	if n == nil {
		return factValid
	}
	switch n.Kind {
	case ast.KindAnyKeyword, ast.KindUnknownKeyword:
		return factValid
	case ast.KindObjectKeyword:
		return factValid | factObject
	case ast.KindBooleanKeyword:
		return factValid | factBool
	case ast.KindNumberKeyword:
		return factValid | factNumber
	case ast.KindTypeOperator:
		op := n.AsTypeOperatorNode()
		if op.Operator == ast.KindReadonlyKeyword && op.Type.Kind == ast.KindArrayType {
			return boundFact(op.Type).exclude(factMutable)
		}
	case ast.KindArrayType:
		switch n.AsArrayTypeNode().ElementType.Kind {
		case ast.KindAnyKeyword, ast.KindUnknownKeyword:
			return factValid | factArray | factMutable
		case ast.KindBooleanKeyword:
			return factValid | factArray | factMutable | factBoolArray
		}
	}
	return 0
}

func (s symbolicScope) builtin(n *ast.Node) int {
	id := n.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) || s.decls[id.Text()] != nil || s.namespaces[id.Text()] != nil {
		return 0
	}
	if _, ok := s.vars[id.Text()]; ok {
		return 0
	}
	if s.closed && s.names.utilities && s.names.globals.unmodified(id.Text()) {
		switch id.Text() {
		case "Record", "Pick":
			return 2
		case "Iterable":
			if s.names.globals.iterable {
				return 1
			}
		case "ReadonlyArray":
			return 1
		}
		if s.builtinAlias(id.Text()) {
			return -1
		}
	}
	if s.names.utilities {
		switch id.Text() {
		case "Extract", "Exclude", "Omit":
			return 2
		case "Error", "PropertyKey":
			return -1
		case "Readonly":
			return 1
		}
	}
	if s.names.collection {
		switch id.Text() {
		case "Map":
			return 2
		case "Set":
			return 1
		}
	}
	return 0
}

func (s symbolicScope) reference(n *ast.Node) typeFact {
	id := n.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) {
		if s.namespaceKey(n) {
			if s.namespaceString(n) {
				return factValid | factKey | factString
			}
			return factValid | factKey
		}
		return 0
	}
	name := id.Text()
	if v, ok := s.vars[name]; ok {
		if n.TypeArgumentList() != nil {
			return 0
		}
		return v.facts
	}
	args := n.TypeArguments()
	if arity := s.builtin(n); arity == -1 {
		if n.TypeArgumentList() == nil {
			if s.closed && name == "PropertyKey" {
				return factValid | factKey
			}
			return factValid
		}
		return 0
	} else if arity > 0 {
		if len(args) != arity {
			return 0
		}

		if name == "Pick" && !s.vars[simpleTypeName(args[1])].indexes(simpleTypeName(args[0])) {
			return 0
		}

		var first, last typeFact
		for i, arg := range args {
			last = s.typ(arg)
			if i == 0 {
				first = last
			}
			if last == 0 {
				return 0
			}
		}
		if name == "Omit" && !s.keySet(args[1]) && !(s.closed && last&factKey != 0) {
			return 0
		}
		if name == "Record" && first&factKey == 0 && !(s.strictAliases && args[0].Kind == ast.KindNeverKeyword) {
			return 0
		}
		if name == "Exclude" {
			return factValid | first&factKey
		}
		if name == "Extract" {
			return last | first&factKey
		}
		return factValid
	}
	d := s.decls[name]
	if s.strictAliases && d != nil && len(d.TypeParameters()) == 0 && n.TypeArgumentList() == nil && recursiveContainer(n, s.current) {
		return factValid
	}
	if d == nil || ast.IsVariableDeclaration(d) || s.closed && d == s.current && (!s.delayed || len(d.TypeParameters()) == 0) || !s.closed && !s.delayed && d.Parent == s.current.Parent && d.Pos() >= s.current.Pos() {
		return 0
	}
	// Record only resolved references: an infer binding in a true branch
	// may have the same spelling as an unrelated module declaration.
	dependent := len(d.TypeParameters()) > 0 && s.dependent(n)
	if s.closed && d != s.current && !(s.delayed && len(s.current.TypeParameters()) > 0 && dependent) {
		s.edges[s.current] = append(s.edges[s.current], d)
	}
	if ast.IsTypeAliasDeclaration(d) && len(d.TypeParameters()) != 0 && !dependent && !s.concreteAlias(d, 0) {
		return 0
	}
	params := d.TypeParameters()
	if len(args) > len(params) || len(args) == 0 && n.TypeArgumentList() != nil {
		return 0
	}
	for i, p := range params {
		t := p.AsTypeParameterDeclaration()
		if i >= len(args) {
			if t.DefaultType == nil {
				return 0
			}
			continue
		}
		arg := args[i]
		f := s.typ(arg)
		if f == 0 {
			return 0
		}
		if s.closed && t.Constraint != nil && t.Constraint.Kind == ast.KindStringKeyword && (f&factString != 0 || arg.Kind == ast.KindNeverKeyword) {
			continue
		}
		if s.closed && d.Parent == s.current.Parent {
			if union := s.unionBound(t.Constraint); union != nil && s.unionMember(union, arg) {
				continue
			}
			if protocol := s.protocolBound(t.Constraint); protocol != nil && s.constructs(arg, protocol, 0) {
				continue
			}
		}
		if s.closed && d.Parent == s.current.Parent && s.extractedRecord(t.Constraint, arg) {
			continue
		}
		if s.satisfiesInterface(d, t.Constraint, arg) {
			continue
		}
		if isKeyOf(t.Constraint) {
			if d.Parent == s.current.Parent && s.forwardsKeys(t.Constraint, arg) {
				continue
			}
			key := simpleTypeName(t.Constraint.AsTypeOperatorNode().Type)
			found := false
			for j := 0; j < i; j++ {
				if params[j].Name().Text() == key && s.vars[simpleTypeName(arg)].indexes(simpleTypeName(args[j])) {
					found = true
					break
				}
			}
			if !found {
				return 0
			}
		} else if need := s.bound(t.Constraint); need == 0 || f&need != need {
			return 0
		}
	}
	if ast.IsInterfaceDeclaration(d) {
		return factValid
	}
	return factValid | s.aliasFacts(d)
}
