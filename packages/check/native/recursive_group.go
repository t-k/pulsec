package main

import (
	"strconv"

	"github.com/microsoft/typescript-go/internal/ast"
)

// Resolve a public type that is the type of a same-named string or symbol constant.
func (s symbolicScope) namespaceKey(n *ast.Node) bool {
	if !ast.IsTypeReferenceNode(n) || n.TypeArgumentList() != nil {
		return false
	}
	id := n.AsTypeReferenceNode().TypeName
	if id.Kind != ast.KindQualifiedName {
		return false
	}
	q := id.AsQualifiedName()
	if !ast.IsIdentifier(q.Left) || !ast.IsIdentifier(q.Right) {
		return false
	}
	target := s.namespaces[q.Left.Text()]
	if target == nil || s.vars[q.Left.Text()].facts != 0 {
		return false
	}
	name := q.Right.Text()
	sym := target.Symbol.Exports[name]
	if sym == nil || len(sym.Declarations) != 2 {
		return false
	}
	value, alias := sym.Declarations[0], sym.Declarations[1]
	if ast.IsTypeAliasDeclaration(value) {
		value, alias = alias, value
	}
	return ast.IsVariableDeclaration(value) && value.Parent.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsConst && value.Type() == nil && value.Initializer() != nil && (ast.IsStringLiteral(value.Initializer()) || s.registrySymbol(target, value.Initializer())) && ast.IsTypeAliasDeclaration(alias) && alias.TypeParameterList() == nil && alias.Type().Kind == ast.KindTypeQuery && alias.Type().TypeArgumentList() == nil && hasName(alias.Type().AsTypeQueryNode().ExprName, name)
}

func (s symbolicScope) tupleRecord(n *ast.Node) *ast.Node {
	d := s.decls[simpleTypeName(n)]
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.Parent != s.current.Parent || d.TypeParameterList() != nil || !ast.IsTypeReferenceNode(d.Type()) {
		return nil
	}
	t := d.Type()
	if !hasName(t.AsTypeReferenceNode().TypeName, "Record") || s.builtin(t) != 2 {
		return nil
	}
	a := t.TypeArguments()
	if len(a) != 2 || a[0].Kind != ast.KindStringKeyword || a[1].Kind != ast.KindTupleType {
		return nil
	}
	return a[1]
}

func (s symbolicScope) extractedRecord(bound, arg *ast.Node) bool {
	return s.tupleRecord(bound) != nil && ast.IsTypeReferenceNode(arg) && s.builtin(arg) == 2 && hasName(arg.AsTypeReferenceNode().TypeName, "Extract") && len(arg.TypeArguments()) == 2 && simpleTypeName(arg.TypeArguments()[1]) == simpleTypeName(bound)
}

func (s symbolicScope) tupleSlot(obj, index *ast.Node) bool {
	if obj.Kind != ast.KindIndexedAccessType || index.Kind != ast.KindLiteralType {
		return false
	}
	lit := index.AsLiteralTypeNode().Literal
	if lit.Kind != ast.KindNumericLiteral {
		return false
	}
	slot, err := strconv.Atoi(lit.Text())
	if err != nil || slot < 0 {
		return false
	}
	a := obj.AsIndexedAccessTypeNode()
	v := s.vars[simpleTypeName(a.ObjectType)]
	if v.record == nil || !ast.IsTypeAliasDeclaration(v.record) {
		return false
	}
	tuple := v.record.Type().TypeArguments()[1].AsTupleTypeNode().Elements.Nodes
	return slot < len(tuple)
}

// A pattern may infer a constrained parameter without spelling its bound.
// Keep literal unions for indexing dispatch objects, and otherwise publish
// only facts justified by the parameter's declaration.
func (s symbolicScope) inferConstructor(d, n *ast.Node, inferred map[string]typeVariable) bool {
	args, params := n.TypeArguments(), d.TypeParameters()
	if len(args) == 0 || len(args) > len(params) {
		return false
	}
	for i, p := range params {
		t := p.AsTypeParameterDeclaration()
		if i >= len(args) {
			if t.DefaultType == nil {
				return false
			}
			continue
		}
		arg := args[i]
		if t.Constraint == nil {
			if !s.pattern(arg, false, inferred) {
				return false
			}
			continue
		}
		if arg.Kind == ast.KindAnyKeyword && s.closed && ast.IsInterfaceDeclaration(d) && s.nonBottom != nil && s.nonBottom(t.Constraint) {
			continue
		}
		// An explicit infer bound must itself satisfy the constructor bound.
		// Leave this relation to the general checker until both can be compared.
		if arg.Kind != ast.KindInferType || arg.AsInferTypeNode().TypeParameter.AsTypeParameterDeclaration().Constraint != nil || !s.pattern(arg, false, inferred) {
			return false
		}
		id := arg.AsInferTypeNode().TypeParameter.Name().Text()
		v := inferred[id]
		if t.Constraint.Kind == ast.KindStringKeyword {
			v.facts |= factKey
		}
		if name := simpleTypeName(t.Constraint); name != "" {
			file := ast.GetSourceFileOfNode(d)
			for _, other := range params {
				if other.Name().Text() == name {
					return false
				}
			}
			if sym := file.Locals[name]; sym != nil && len(sym.Declarations) == 1 {
				a := sym.Declarations[0]
				if ast.IsTypeAliasDeclaration(a) && a.TypeParameterList() == nil && a.Type().Kind == ast.KindUnionType {
					for _, part := range a.Type().AsUnionTypeNode().Types.Nodes {
						if part.Kind != ast.KindLiteralType || !ast.IsStringLiteral(part.AsLiteralTypeNode().Literal) {
							return false
						}
						v.literals = append(v.literals, part.AsLiteralTypeNode().Literal.Text())
					}
					v.facts |= factKey
				}
			}
		}
		inferred[id] = v
	}
	if s.closed {
		s.edges[s.current] = append(s.edges[s.current], d)
	}
	return true
}

func (s symbolicScope) dispatch(obj, index *ast.Node) bool {
	if obj.Kind != ast.KindTypeLiteral {
		return false
	}
	keys := s.vars[simpleTypeName(index)].literals
	if len(keys) == 0 {
		return false
	}
	fields := map[string]bool{}
	for _, m := range obj.Members() {
		if !ast.IsIdentifier(m.Name()) {
			return false
		}
		fields[m.Name().Text()] = true
	}
	for _, key := range keys {
		if !fields[key] {
			return false
		}
	}
	return true
}

func plainAlias(d *ast.Node) bool {
	if d.Type().Kind == ast.KindTypeLiteral {
		return true
	}
	if d.Type().Kind != ast.KindIntersectionType {
		return false
	}
	return !d.Type().ForEachChild(func(t *ast.Node) bool {
		if t.Kind == ast.KindTypeLiteral {
			return false
		}
		for _, p := range d.TypeParameters() {
			if simpleTypeName(t) == p.Name().Text() {
				return false
			}
		}
		return true
	})
}

// A tuple test can depend on several parameters at once. Require a
// corresponding tuple pattern for every operand to defer its branches.
func (s symbolicScope) deferredTuple(c *ast.ConditionalTypeNode) bool {
	if c.CheckType.Kind != ast.KindTupleType || c.ExtendsType.Kind != ast.KindTupleType {
		return false
	}
	left, right := c.CheckType.AsTupleTypeNode().Elements.Nodes, c.ExtendsType.AsTupleTypeNode().Elements.Nodes
	if len(left) == 0 || len(left) != len(right) {
		return false
	}
	for i, v := range left {
		if s.vars[simpleTypeName(v)].facts == 0 || !arrayBound(right[i]) {
			return false
		}
	}
	return true
}
