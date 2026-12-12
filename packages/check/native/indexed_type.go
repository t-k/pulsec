package main

import "github.com/microsoft/typescript-go/internal/ast"

// Each alias is instantiated with the same free parameter. Bound the
// expanded tree, including repetitions through different aliases.
type indexedScope struct {
	classLinks
	budget int
}
type indexedType struct {
	kind  ast.Kind
	parts []*indexedType
}

var (
	indexString = &indexedType{kind: ast.KindStringKeyword}
	indexNumber = &indexedType{kind: ast.KindNumberKeyword}
	indexParam  = &indexedType{kind: ast.KindTypeParameter}
	indexRegex  = &indexedType{kind: ast.KindRegularExpressionLiteral}
	indexNull   = &indexedType{kind: ast.KindNullKeyword}
	indexMatch  = &indexedType{kind: ast.KindArrayType, parts: []*indexedType{indexString}}
)

func (s *indexedScope) expand(n *ast.Node, param string) *indexedType {
	s.budget--
	if n == nil || s.budget < 0 {
		return nil
	}
	var children []*ast.Node
	switch n.Kind {
	case ast.KindStringKeyword:
		return indexString
	case ast.KindNumberKeyword:
		return indexNumber
	case ast.KindLiteralType:
		if n.AsLiteralTypeNode().Literal.Kind == ast.KindNullKeyword {
			return indexNull
		}
		return nil
	case ast.KindArrayType:
		children = []*ast.Node{n.AsArrayTypeNode().ElementType}
	case ast.KindTupleType:
		children = n.AsTupleTypeNode().Elements.Nodes
	case ast.KindUnionType:
		children = alternatives(n)
	case ast.KindTypeReference:
		file := ast.GetSourceFileOfNode(n)
		if param != "" && simpleTypeName(n) == param {
			return indexParam
		}
		if n.TypeArgumentList() != nil && n.TypeArgumentList().HasTrailingComma() {
			return nil
		}
		if simpleTypeName(n) == "RegExp" && file.Locals["RegExp"] == nil {
			return indexRegex
		}
		if body := recordValue(n); body != nil && file.Locals["Record"] == nil {
			children = []*ast.Node{body}
			break
		}
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return nil
		}
		var d *ast.Node
		if file == s.home {
			sym := file.Locals[id.Text()]
			if sym == nil || len(sym.Declarations) != 1 {
				return nil
			}
			if a := sym.Declarations[0]; ast.IsTypeAliasDeclaration(a) {
				d = a
			}
		}
		if d == nil {
			d = s.named(n)
		}
		if d == nil || !ast.IsTypeAliasDeclaration(d) {
			return nil
		}
		if d.TypeParameterList() == nil && n.TypeArgumentList() == nil {
			return s.expand(d.Type(), "")
		}
		key := delegateParam(d)
		if key == "" || key == "Record" || key == "RegExp" || param == "" || len(n.TypeArguments()) != 1 || simpleTypeName(n.TypeArguments()[0]) != param {
			return nil
		}
		return s.expand(d.Type(), key)
	default:
		return nil
	}
	if len(children) == 0 || len(children) > 16 {
		return nil
	}
	result := &indexedType{kind: n.Kind}
	for _, c := range children {
		v := s.expand(c, param)
		if v == nil {
			return nil
		}
		result.parts = append(result.parts, v)
	}
	return result
}
func (t *indexedType) same(other *indexedType) bool {
	if t == nil || other == nil || t.kind != other.kind || len(t.parts) != len(other.parts) {
		return false
	}
	for i, c := range t.parts {
		if !c.same(other.parts[i]) {
			return false
		}
	}
	return true
}
func (t *indexedType) present() *indexedType {
	if t != nil && t.kind == ast.KindUnionType && len(t.parts) == 2 && t.parts[1] == indexNull {
		return t.parts[0]
	}
	return nil
}

func (t *indexedType) usesParam() bool {
	if t == nil {
		return false
	}
	if t == indexParam {
		return true
	}
	for _, p := range t.parts {
		if p.usesParam() {
			return true
		}
	}
	return false
}
