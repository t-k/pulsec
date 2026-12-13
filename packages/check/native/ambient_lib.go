package main

import (
	"maps"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

func hasName(n *ast.Node, name string) bool {
	return ast.IsIdentifier(n) && n.Text() == name
}

func onlyModifier(n *ast.Node, k ast.Kind) bool {
	return n.Modifiers() != nil && len(n.Modifiers().Nodes) == 1 && n.Modifiers().Nodes[0].Kind == k
}

func localIdentifier(id *ast.Node) bool {
	return ast.IsIdentifier(id) && id.Text() != "await" && (validBinding(id.Text()) || ast.IsContextualKeyword(scanner.StringToToken(id.Text())))
}

func alternatives(n *ast.Node) []*ast.Node {
	if n == nil {
		return nil
	}
	if n.Kind == ast.KindUnionType {
		return n.AsUnionTypeNode().Types.Nodes
	}
	return []*ast.Node{n}
}

func plainParameter(n *ast.Node) bool {
	return ast.IsIdentifier(n.Name()) && n.Modifiers() == nil && n.QuestionToken() == nil && n.AsParameterDeclaration().DotDotDotToken == nil && n.Type() != nil
}

func guardParam(p *ast.Node) bool {
	return plainParameter(p) && p.Initializer() == nil && validBinding(p.Name().Text())
}

func hasEscapeOrSeparator(text string) bool {
	return strings.Contains(text, "\\") || strings.Contains(text, "\u2028") || strings.Contains(text, "\u2029")
}

func safeModuleText(text string) bool {
	if len(text) > 1<<16 || hasEscapeOrSeparator(text) || strings.Contains(text, "///") || strings.Contains(text, "@ts-") || strings.Contains(text, "@jsx") {
		return false
	}
	return true
}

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

// Resolve the key set before binding a mapped variable. Preserve its
// original keyof operand so an index on a different object is rejected.
func (s ambientSignature) mapped(m *ast.MappedTypeNode) bool {
	p := m.TypeParameter
	c := p.AsTypeParameterDeclaration().Constraint
	if c == nil || m.NameType != nil || m.Members != nil && len(m.Members.Nodes) != 0 {
		return false
	}
	if !isKeyOf(c) {
		c = s.params[simpleTypeName(c)]
	}
	if !isKeyOf(c) || !s.valid(c) {
		return false
	}
	name := p.Name().Text()
	if _, shadow := s.params[name]; shadow {
		return false
	}
	s.params = maps.Clone(s.params)
	s.params[name] = c
	return s.valid(m.Type)
}

// Excluding keys only removes members of the original key set. Check
// the declaration and its substitution, including which object owns it.
func (s ambientSignature) subsetKeys(arg, bound *ast.Node, params, args []*ast.Node) bool {
	if !isKeyOf(bound) || !ast.IsTypeReferenceNode(arg) || len(arg.TypeArguments()) != 2 || s.namespace != "" {
		return false
	}
	id := arg.AsTypeReferenceNode().TypeName
	if !ast.IsIdentifier(id) {
		return false
	}
	if _, shadow := s.params[id.Text()]; shadow {
		return false
	}
	ds := s.index[id.Text()]
	if len(ds) != 1 || !ast.IsTypeAliasDeclaration(ds[0]) || len(ds[0].TypeParameters()) != 2 || ds[0].Type().Kind != ast.KindConditionalType {
		return false
	}
	a, b := ds[0].TypeParameters()[0].Name().Text(), ds[0].TypeParameters()[1].Name().Text()
	c := ds[0].Type().AsConditionalTypeNode()
	if simpleTypeName(c.CheckType) != a || simpleTypeName(c.ExtendsType) != b || c.TrueType.Kind != ast.KindNeverKeyword || simpleTypeName(c.FalseType) != a {
		return false
	}
	for i, p := range params {
		if i < len(args) && p.Name().Text() == simpleTypeName(bound.AsTypeOperatorNode().Type) {
			return keysFor(arg.TypeArguments()[0], simpleTypeName(args[i]))
		}
	}
	return false
}

// Infer bindings belong to the successful branch. Parameter names on
// callable types are values, so only their annotations participate here.
func (s *ambientSignature) callablePattern(n *ast.Node, seen map[string]bool) bool {
	switch n.Kind {
	case ast.KindParenthesizedType:
		return s.callablePattern(n.Type(), seen)
	case ast.KindInferType:
		p := n.AsInferTypeNode().TypeParameter
		k := p.Name().Text()
		if seen[k] || p.AsTypeParameterDeclaration().Constraint != nil {
			return false
		}
		if _, exists := s.params[k]; exists && k != "_" {
			return false
		}
		seen[k] = true
		s.params[k] = nil
		return true
	case ast.KindIntersectionType:
		return !n.ForEachChild(func(part *ast.Node) bool { return !s.callablePattern(part, seen) })
	case ast.KindTypeLiteral:
		for _, m := range n.Members() {
			if !ast.IsMethodSignatureDeclaration(m) || !s.index.propertyKey(m.Name()) || !s.callablePattern(m, seen) {
				return false
			}
		}
		return true
	case ast.KindFunctionType, ast.KindConstructorType, ast.KindMethodSignature:
		if len(n.TypeParameters()) != 0 {
			return false
		}
		for _, p := range n.Parameters() {
			if p.Type() == nil || !s.callablePattern(p.Type(), seen) {
				return false
			}
		}
		return n.Type() != nil && s.callablePattern(n.Type(), seen)
	}
	return s.valid(n)
}

func (s ambientSignature) arrayPredicate(fn *ast.Node) bool {
	pred := fn.Type().AsTypePredicateNode()
	owner := fn.Parent
	if !ast.IsInterfaceDeclaration(owner) || len(owner.TypeParameters()) != 1 || !s.valid(pred.Type) {
		return false
	}
	elt := pred.Type
	readonly := elt.Kind == ast.KindTypeOperator && elt.AsTypeOperatorNode().Operator == ast.KindReadonlyKeyword
	if readonly {
		elt = elt.AsTypeOperatorNode().Type
	}
	if elt.Kind != ast.KindArrayType {
		return false
	}
	target := owner.TypeParameters()[0].Name().Text()
	if simpleTypeName(s.params[simpleTypeName(elt.AsArrayTypeNode().ElementType)]) != target {
		return false
	}
	for _, m := range owner.Members() {
		if m.Kind == ast.KindIndexSignature && len(m.Parameters()) == 1 && m.Parameters()[0].Type().Kind == ast.KindNumberKeyword && simpleTypeName(m.Type()) == target && readonly == ast.HasSyntacticModifier(m, ast.ModifierFlagsReadonly) {
			return true
		}
	}
	return false
}

func numericProperty(m, parent, base, ref *ast.Node) bool {
	if m.Kind == ast.KindCallSignature || m.Kind == ast.KindConstructSignature {
		return true
	}
	if ast.IsIdentifier(m.Name()) {
		return true
	}
	if !ast.IsNumericLiteral(m.Name()) || !ast.IsPropertySignatureDeclaration(m) || m.QuestionToken() != nil || m.Type() == nil {
		return false
	}
	for i, p := range base.TypeParameters() {
		if p.Name().Text() == simpleTypeName(parent.Type()) && i < len(ref.TypeArguments()) {
			return scanner.GetTextOfNode(m.Type()) == scanner.GetTextOfNode(ref.TypeArguments()[i])
		}
	}
	return false
}

func (s ambientSignature) covariant(child, parent *ast.Node) bool {
	if child.Kind != parent.Kind || child.Type() == nil || parent.Type() == nil || s.namespace != "" {
		return false
	}
	if child.Kind == ast.KindPropertySignature {
		if child.QuestionToken() != nil || !ast.HasSyntacticModifier(child, ast.ModifierFlagsReadonly) || !ast.HasSyntacticModifier(parent, ast.ModifierFlagsReadonly) {
			return false
		}
	} else if child.Kind == ast.KindCallSignature || child.Kind == ast.KindConstructSignature {
		if len(child.TypeParameters()) != 0 || len(parent.TypeParameters()) != 0 || len(child.Parameters()) != len(parent.Parameters()) {
			return false
		}
		for i, p := range child.Parameters() {
			if scanner.GetTextOfNode(p) != scanner.GetTextOfNode(parent.Parameters()[i]) {
				return false
			}
		}
	} else {
		return false
	}
	from, to := simpleTypeName(child.Type()), simpleTypeName(parent.Type())
	if from == "" || to == "" {
		return false
	}
	if _, shadow := s.params[from]; shadow {
		return false
	}
	ds := s.index[from]
	if len(ds) != 1 || !ast.IsInterfaceDeclaration(ds[0]) {
		return false
	}
	bases := ast.GetExtendsHeritageClauseElements(ds[0])
	return len(bases) == 1 && simpleTypeName(bases[0]) == to
}

// An untyped function method is covered by a compatible overload. The
// inherited rest parameter must accept any array of arguments.
func broadMethod(m, parent *ast.Node) bool {
	if !ast.IsMethodSignatureDeclaration(m) || !ast.IsMethodSignatureDeclaration(parent) || m.QuestionToken() != nil || parent.Type() == nil || parent.Type().Kind != ast.KindAnyKeyword || len(parent.TypeParameters()) != 0 {
		return false
	}
	capacity := 0
	for i, p := range parent.Parameters() {
		if i == 0 && hasName(p.Name(), "this") && simpleTypeName(p.Type()) == "Function" {
			continue
		}
		if p.AsParameterDeclaration().DotDotDotToken != nil {
			if p.Type().Kind != ast.KindArrayType || p.Type().AsArrayTypeNode().ElementType.Kind != ast.KindAnyKeyword {
				return false
			}
		} else if p.Type().Kind != ast.KindAnyKeyword {
			return false
		} else if p.QuestionToken() == nil {
			capacity++
		}
	}
	for i, p := range m.Parameters() {
		if i == 0 && hasName(p.Name(), "this") {
			continue
		}
		if p.AsParameterDeclaration().DotDotDotToken == nil && p.QuestionToken() == nil {
			capacity--
		}
	}
	return capacity >= 0
}

// Each inherited call signature must have a witness in the merged child.
func (s ambientSignature) coversCall(child, parent *ast.Node) bool {
	for _, d := range s.index[s.namespace+child.Name().Text()] {
		if !ast.IsInterfaceDeclaration(d) {
			return false
		}
		for _, m := range d.Members() {
			if m.Kind == parent.Kind && s.covariant(m, parent) {
				return true
			}
		}
	}
	return false
}
