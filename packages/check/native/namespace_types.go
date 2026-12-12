package main

import "github.com/microsoft/typescript-go/internal/ast"

type namespaceTypes struct {
	*namespaceGraph
	param string
	width int
	used  bool
}

// A positive width bounds the number of alternatives produced by a
// string type. Zero denotes another valid type. Negative means unknown.
const templateLimit = 100000

func (s *namespaceTypes) typ(t *ast.Node, depth int) int {
	if t == nil || depth > 40 || s.budget <= 0 {
		return -1
	}
	s.budget--
	switch t.Kind {
	case ast.KindStringKeyword:
		return 1
	case ast.KindBooleanKeyword, ast.KindNumberKeyword, ast.KindUndefinedKeyword, ast.KindVoidKeyword, ast.KindUnknownKeyword, ast.KindAnyKeyword:
		return 0
	case ast.KindLiteralType:
		if ast.IsStringLiteral(t.AsLiteralTypeNode().Literal) {
			return 1
		}
	case ast.KindTypeLiteral:
		if s.param == "" && s.object(t.Members(), nil, depth) != nil {
			return 0
		}
	case ast.KindParenthesizedType:
		return s.typ(t.Type(), depth+1)
	case ast.KindUnionType:
		total := 0
		all := true
		for _, v := range alternatives(t) {
			w := s.typ(v, depth+1)
			if w < 0 || total+w >= templateLimit {
				return -1
			}
			total += w
			all = all && w > 0
		}
		if all {
			return total
		}
		return 0
	case ast.KindIntersectionType:
		parts := t.AsIntersectionTypeNode().Types.Nodes
		if len(parts) == 2 && s.imports[simpleTypeName(parts[0])] != nil && s.typ(parts[0], depth+1) >= 0 && s.typ(parts[1], depth+1) > 0 {
			return 0
		}
	case ast.KindTemplateLiteralType:
		product := 1
		for _, span := range t.AsTemplateLiteralTypeNode().TemplateSpans.Nodes {
			w := s.typ(span.Type(), depth+1)
			if w <= 0 || w > (templateLimit-1)/product {
				return -1
			}
			product *= w
		}
		return product
	case ast.KindFunctionType:
		if t.TypeParameterList() != nil || len(t.Parameters()) != 1 || !guardParam(t.Parameters()[0]) || t.Type().Kind != ast.KindVoidKeyword {
			return -1
		}
		if s.typ(t.Parameters()[0].Type(), depth+1) >= 0 {
			return 0
		}
	case ast.KindTypeReference:
		return s.reference(t, depth+1)
	}
	return -1
}
func (s *namespaceTypes) reference(t *ast.Node, depth int) int {
	id := t.AsTypeReferenceNode().TypeName
	args := t.TypeArguments()
	if !ast.IsIdentifier(id) || t.TypeArgumentList() != nil && (len(args) == 0 || t.TypeArgumentList().HasTrailingComma()) {
		return -1
	}
	name := id.Text()
	if name == s.param {
		if len(args) != 0 {
			return -1
		}
		s.used = true
		return s.width
	}
	if s.decls[name] != nil {
		s.usedNames[name] = true
		if len(args) == 0 {
			return s.resolve(name, 0)
		}
		if len(args) == 1 {
			if w := s.typ(args[0], depth+1); w > 0 {
				return s.resolve(name, w)
			}
		}
		return -1
	}
	if d := s.imports[name]; d != nil {
		if len(args) != len(d.TypeParameters()) {
			return -1
		}
		for _, arg := range args {
			if s.typ(arg, depth+1) < 0 {
				return -1
			}
		}
		s.usedNames[name] = true
		return 0
	}
	if s.home.Locals[name] != nil {
		return -1
	}
	switch name {
	case "Function":
		if len(args) == 0 && s.names.function {
			return 0
		}
	case "Promise", "ReadonlyArray":
		if len(args) == 1 && s.names.globals.unmodified(name) && s.typ(args[0], depth+1) >= 0 {
			return 0
		}
	default:
		g := s.names.globals
		if len(args) == 0 && g.domInterface(name) {
			hasInterface := false
			for _, d := range g.dom[name].Declarations {
				if ast.IsInterfaceDeclaration(d) {
					if !defaultedType(d) {
						return -1
					}
					hasInterface = true
				}
			}
			if hasInterface {
				return 0
			}
		}
	}
	return -1
}
