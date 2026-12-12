package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
	"maps"
)

// Narrow only the positive branch. An inferred element belongs to that
// branch and must not resolve references in the negative branch.
func (s ambientSignature) conditional(n *ast.Node) bool {
	c := n.AsConditionalTypeNode()
	if c.CheckType.Kind == ast.KindTypeQuery {
		q := c.CheckType.AsTypeQueryNode()
		return hasName(q.ExprName, "globalThis") && c.CheckType.TypeArgumentList() == nil && s.valid(c.ExtendsType) && s.valid(c.TrueType) && s.valid(c.FalseType)
	}
	if !s.valid(c.CheckType) || !s.valid(c.FalseType) {
		return false
	}
	if (c.CheckType.Kind == ast.KindUnknownKeyword || c.CheckType.Kind == ast.KindTypeLiteral && len(c.CheckType.Members()) == 0) && ast.IsTypeReferenceNode(c.ExtendsType) {
		return s.valid(c.ExtendsType) && s.valid(c.TrueType)
	}
	check := simpleTypeName(c.CheckType)
	if _, ok := s.params[check]; !ok {
		return false
	}
	b := c.ExtendsType
	if b.Kind == ast.KindFunctionType || b.Kind == ast.KindConstructorType || b.Kind == ast.KindParenthesizedType || b.Kind == ast.KindIntersectionType {
		s.params = maps.Clone(s.params)
		return s.callablePattern(b, map[string]bool{}) && s.valid(c.TrueType)
	}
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

// Both signatures have already been resolved in the same parameter scope.
func sameCallable(arg, bound *ast.Node) bool {
	return arg.Kind == bound.Kind && (arg.Kind == ast.KindConstructorType || arg.Kind == ast.KindFunctionType) && scanner.GetTextOfNode(arg) == scanner.GetTextOfNode(bound)
}

func (s ambientSignature) keyUnion(arg *ast.Node) bool {
	key := simpleTypeName(arg)
	if _, shadow := s.params[key]; key == "" || shadow || s.namespace != "" {
		return false
	}
	decls := s.index[key]
	if len(decls) != 1 || !ast.IsTypeAliasDeclaration(decls[0]) || len(decls[0].TypeParameters()) != 0 {
		return false
	}
	t := decls[0].Type()
	return t.Kind == ast.KindUnionType && !t.ForEachChild(func(part *ast.Node) bool {
		return part.Kind != ast.KindStringKeyword && part.Kind != ast.KindNumberKeyword && part.Kind != ast.KindSymbolKeyword
	})
}
