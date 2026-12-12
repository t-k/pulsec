package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"maps"
)

// Narrow only the positive branch. An inferred element belongs to that
// branch and must not resolve references in the negative branch.
func (s ambientSignature) conditional(n *ast.Node) bool {
	c := n.AsConditionalTypeNode()
	if !s.valid(c.CheckType) || !s.valid(c.FalseType) {
		return false
	}
	check := simpleTypeName(c.CheckType)
	if _, ok := s.params[check]; !ok {
		return false
	}
	b := c.ExtendsType
	if ast.IsTypeReferenceNode(b) && len(b.TypeArguments()) == 1 && b.TypeArguments()[0].Kind == ast.KindInferType {
		ref := b.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(ref) {
			return false
		}
		if _, shadow := s.params[ref.Text()]; shadow || s.namespace != "" {
			return false
		}
		decls := s.index[ref.Text()]
		if len(decls) == 0 {
			return false
		}
		for _, d := range decls {
			if !ast.IsInterfaceDeclaration(d) || len(d.TypeParameters()) != 1 || d.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil {
				return false
			}
		}
		param := b.TypeArguments()[0].AsInferTypeNode().TypeParameter
		if _, shadow := s.params[param.Name().Text()]; shadow || !s.bind([]*ast.Node{param}) {
			return false
		}
	} else {
		if !s.valid(b) {
			return false
		}
		if b.Kind == ast.KindTypeOperator && b.AsTypeOperatorNode().Operator == ast.KindKeyOfKeyword {
			s.params = maps.Clone(s.params)
			s.params[check] = b
		}
	}
	return s.valid(c.TrueType)
}

func numericLiteral(n *ast.Node) bool {
	if n.Kind != ast.KindLiteralType {
		return false
	}
	lit := n.AsLiteralTypeNode().Literal
	if lit.Kind == ast.KindPrefixUnaryExpression {
		p := lit.AsPrefixUnaryExpression()
		return p.Operator == ast.KindMinusToken && ast.IsNumericLiteral(p.Operand)
	}
	return ast.IsNumericLiteral(lit)
}

// A lookup into a tuple of numeric literals preserves a number bound
// when the index is itself a type parameter constrained to number.
func (s ambientSignature) numericLookup(a *ast.IndexedAccessTypeNode) bool {
	if a.ObjectType.Kind != ast.KindTupleType {
		return false
	}
	bound := s.params[simpleTypeName(a.IndexType)]
	if bound == nil || bound.Kind != ast.KindNumberKeyword {
		return false
	}
	for _, elem := range a.ObjectType.AsTupleTypeNode().Elements.Nodes {
		if !numericLiteral(elem) {
			return false
		}
	}
	return true
}

func (s ambientSignature) recordLookup(a *ast.IndexedAccessTypeNode) bool {
	if a.IndexType.Kind != ast.KindConditionalType || !s.valid(a.IndexType) || !s.valid(a.ObjectType) {
		return false
	}
	c := a.IndexType.AsConditionalTypeNode()
	for _, arm := range []*ast.Node{c.TrueType, c.FalseType} {
		if arm.Kind != ast.KindLiteralType || !ast.IsStringLiteral(arm.AsLiteralTypeNode().Literal) {
			return false
		}
		found := false
		for _, field := range a.ObjectType.Members() {
			if ast.IsPropertySignatureDeclaration(field) && hasName(field.Name(), arm.AsLiteralTypeNode().Literal.Text()) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}
