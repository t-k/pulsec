package main

import "github.com/microsoft/typescript-go/internal/ast"

type factoryOperator uint8

const (
	factoryInvalid factoryOperator = iota
	factoryProjection
	factoryDefault
	factoryArrayElement
	factorySetElement
	factoryMapKey
	factoryMapValue
	factoryRecordKey
	factoryRecordValue
	factoryConstructor
)

func (s *factoryScope) builtinType(key string) bool {
	names := s.symbols.names
	if s.links.home.Locals[key] != nil || !names.globals.unmodified(key) {
		return false
	}
	switch key {
	case "Array", "Record", "ReturnType", "NoInfer":
		return names.exclude
	case "Set", "Map":
		return names.collection
	}
	return false
}

func (s *factoryScope) aliasOperator(d *ast.Node, seen map[*ast.Node]bool) factoryOperator {
	ps := d.TypeParameters()
	if len(ps) == 0 && factoryConstructorType(d) {
		return factoryConstructor
	}
	if len(ps) == 0 || len(ps) > 4 {
		return factoryInvalid
	}
	vars := map[string]bool{}
	optional := false
	for _, p := range ps {
		key := p.Name().Text()
		param := p.AsTypeParameterDeclaration()
		if vars[key] || !publicName(key) || s.links.home.Locals[key] != nil || p.Modifiers() != nil || param.Constraint != nil {
			return factoryInvalid
		}
		if param.DefaultType != nil {
			if param.DefaultType.Kind != ast.KindUnknownKeyword && param.DefaultType.Kind != ast.KindNeverKeyword {
				return factoryInvalid
			}
			optional = true
		} else if optional {
			return factoryInvalid
		}
		vars[key] = true
	}
	t := d.Type()
	if t.Kind != ast.KindConditionalType {
		if s.project(t, vars, seen, 0) {
			return factoryProjection
		}
		return factoryInvalid
	}
	c := t.AsConditionalTypeNode()
	first := ps[0].Name().Text()
	if len(ps) == 2 && !optional && simpleTypeName(singleTuple(c.CheckType)) == first && singleTuple(c.ExtendsType) != nil && singleTuple(c.ExtendsType).Kind == ast.KindNeverKeyword && simpleTypeName(c.TrueType) == ps[1].Name().Text() && simpleTypeName(c.FalseType) == first {
		return factoryDefault
	}
	if optional || len(ps) != 1 || simpleTypeName(c.CheckType) != first || c.FalseType.Kind != ast.KindNeverKeyword {
		return factoryInvalid
	}
	return s.capture(c.ExtendsType, simpleTypeName(c.TrueType), first)
}

func singleTuple(t *ast.Node) *ast.Node {
	if t.Kind != ast.KindTupleType || len(t.AsTupleTypeNode().Elements.Nodes) != 1 {
		return nil
	}
	return t.AsTupleTypeNode().Elements.Nodes[0]
}

// Derive the selected component from the inference site, independent of
// the spelling of either the alias or the inferred variable.
func (s *factoryScope) capture(t *ast.Node, result, input string) factoryOperator {
	if !publicName(result) || result == input {
		return factoryInvalid
	}
	var op factoryOperator
	var v *ast.Node
	switch t.Kind {
	case ast.KindTypeOperator:
		a := t.AsTypeOperatorNode()
		if a.Operator != ast.KindReadonlyKeyword || !ast.IsArrayTypeNode(a.Type) || !s.builtinType("Array") {
			return factoryInvalid
		}
		v = a.Type.AsArrayTypeNode().ElementType
		if v.Kind == ast.KindParenthesizedType {
			v = v.Type()
		}
		op = factoryArrayElement
	case ast.KindTypeReference:
		id := t.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) || id.Text() == input || !s.builtinType(id.Text()) || t.TypeArgumentList() == nil || t.TypeArgumentList().HasTrailingComma() {
			return factoryInvalid
		}
		args := t.TypeArguments()
		switch id.Text() {
		case "Set":
			if len(args) != 1 {
				return factoryInvalid
			}
			v, op = args[0], factorySetElement
		case "Map", "Record":
			if len(args) != 2 {
				return factoryInvalid
			}
			if args[1].Kind == ast.KindAnyKeyword {
				v, op = args[0], factoryMapKey
				if id.Text() == "Record" {
					op = factoryRecordKey
				}
			} else if args[0].Kind == ast.KindAnyKeyword {
				v, op = args[1], factoryMapValue
				if id.Text() == "Record" {
					op = factoryRecordValue
				}
			}
		}
	}
	if v == nil || v.Kind != ast.KindInferType {
		return factoryInvalid
	}
	p := v.AsInferTypeNode().TypeParameter
	if p.AsTypeParameterDeclaration().Constraint != nil || !hasName(p.Name(), result) {
		return factoryInvalid
	}
	return op
}

func (s *factoryScope) project(t *ast.Node, vars map[string]bool, seen map[*ast.Node]bool, depth int) bool {
	if depth > 20 {
		return false
	}
	if t.Kind == ast.KindUnknownKeyword || t.Kind == ast.KindNeverKeyword {
		return true
	}
	if !ast.IsTypeReferenceNode(t) {
		return false
	}
	id := t.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) {
		return false
	}
	if vars[id.Text()] {
		return t.TypeArgumentList() == nil
	}
	if t.TypeArgumentList() == nil || t.TypeArgumentList().HasTrailingComma() {
		return false
	}
	args := t.TypeArguments()
	if id.Text() == "NoInfer" && s.builtinType("NoInfer") {
		return len(args) == 1 && s.project(args[0], vars, seen, depth+1)
	}
	if id.Text() == "ReturnType" && s.builtinType("ReturnType") {
		if len(args) != 1 || args[0].Kind != ast.KindIndexedAccessType {
			return false
		}
		a := args[0].AsIndexedAccessTypeNode()
		key := simpleTypeName(a.IndexType)
		if key == "" || vars[key] || !s.symbolType(a.IndexType) || !s.project(a.ObjectType, vars, seen, depth+1) {
			return false
		}
		d := s.links.named(a.ObjectType)
		return d != nil && ast.IsTypeAliasDeclaration(d) && s.links.named(d.Type()) == s.rule
	}
	d := s.links.named(t)
	if d == nil || !ast.IsTypeAliasDeclaration(d) || len(d.TypeParameters()) != len(args) || !separateAlias(s.links.program, s.links.home, ast.GetSourceFileOfNode(d), d.Type(), s.links.augmented, seen, 0) {
		return false
	}
	for i, arg := range args {
		if d.TypeParameters()[i].AsTypeParameterDeclaration().Constraint != nil || !s.project(arg, vars, seen, depth+1) {
			return false
		}
	}
	return true
}

// A value declaration alone cannot be used in an indexed access type.
// Verify the paired type alias queries the same unique symbol.
func (s *factoryScope) symbolType(t *ast.Node) bool {
	id := t.AsTypeReferenceNode().TypeName
	variable := s.symbol(s.links.home, id)
	if variable == nil || variable != s.method {
		return false
	}
	file := ast.GetSourceFileOfNode(variable)
	key := variable.Name().Text()
	for _, d := range file.Symbol.Exports[key].Declarations {
		if ast.IsTypeAliasDeclaration(d) && d.TypeParameterList() == nil && d.Type().Kind == ast.KindTypeQuery && d.Type().TypeArgumentList() == nil && hasName(d.Type().AsTypeQueryNode().ExprName, key) {
			return true
		}
	}
	return false
}
