package main

import (
	"strconv"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// Test one default against a finite union. Every branch must also be
// numeric, even after finding a member, since the field flows to number.
type numberUnion struct {
	classLinks
	value int64
	memo  map[*ast.Node]numberMembership
}

type numberMembership uint8

const (
	invalidNumber numberMembership = iota
	absentNumber
	presentNumber
)

// Restrict arithmetic to exactly representable decimal integers. Inspect
// the original token to avoid rounding or accepting legacy octal syntax.
func decimalInteger(n *ast.Node) (int64, bool) {
	if n == nil {
		return 0, false
	}
	negative := n.Kind == ast.KindPrefixUnaryExpression && n.AsPrefixUnaryExpression().Operator == ast.KindMinusToken
	if negative {
		n = n.AsPrefixUnaryExpression().Operand
	}
	if !ast.IsNumericLiteral(n) {
		return 0, false
	}
	f := ast.GetSourceFileOfNode(n)
	raw := f.Text()[scanner.GetTokenPosOfNode(n, f, false):n.End()]
	if len(raw) > 1 && raw[0] == '0' {
		return 0, false
	}
	v, err := strconv.ParseInt(raw, 10, 32)
	if negative {
		v = -v
	}
	return v, err == nil
}

func (s numberUnion) alias(d *ast.Node, depth int) numberMembership {
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil {
		return invalidNumber
	}
	if result, ok := s.memo[d]; ok {
		return result
	}
	s.memo[d] = invalidNumber
	result := s.contains(d.Type(), depth+1)
	s.memo[d] = result
	return result
}

func (s numberUnion) contains(n *ast.Node, depth int) numberMembership {
	if depth > 48 {
		return invalidNumber
	}
	switch n.Kind {
	case ast.KindLiteralType:
		value, ok := decimalInteger(n.AsLiteralTypeNode().Literal)
		if !ok {
			return invalidNumber
		}
		if value == s.value {
			return presentNumber
		}
		return absentNumber
	case ast.KindUnionType:
		result := absentNumber
		for _, part := range alternatives(n) {
			switch s.contains(part, depth+1) {
			case invalidNumber:
				return invalidNumber
			case presentNumber:
				result = presentNumber
			}
		}
		return result
	case ast.KindParenthesizedType:
		return s.contains(n.Type(), depth+1)
	case ast.KindTypeReference:
		if simpleTypeName(n) != "" {
			return s.alias(s.named(n), depth)
		}
		if !hasName(n.AsTypeReferenceNode().TypeName, "Exclude") || len(n.TypeArguments()) != 2 || ast.GetSourceFileOfNode(n).Locals["Exclude"] != nil {
			return invalidNumber
		}
		left := s.contains(n.TypeArguments()[0], depth+1)
		right := s.contains(n.TypeArguments()[1], depth+1)
		if left == invalidNumber || right == invalidNumber {
			return invalidNumber
		}
		if right == presentNumber {
			return absentNumber
		}
		return left
	}
	return invalidNumber
}
