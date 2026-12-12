package main

import "github.com/microsoft/typescript-go/internal/ast"

// Intrinsic declarations are defined by the language, including their arity.
func intrinsicAlias(n *ast.Node) bool {
	switch n.Name().Text() {
	case "BuiltinIteratorReturn":
		return len(n.TypeParameters()) == 0
	case "Uppercase", "Lowercase", "Capitalize", "Uncapitalize", "NoInfer":
		return len(n.TypeParameters()) == 1
	}
	return false
}

func (s ambientSignature) predicate(fn *ast.Node) bool {
	pred := fn.Type().AsTypePredicateNode()
	if pred.AssertsModifier == nil && pred.ParameterName.Kind == ast.KindThisType {
		if pred.Type != nil && pred.Type.Kind == ast.KindIndexedAccessType && ast.IsInterfaceDeclaration(fn.Parent) {
			return s.valid(pred.Type) && s.indexedBound(pred.Type.AsIndexedAccessTypeNode(), fn.Parent.Name().Text())
		}
		return s.arrayPredicate(fn)
	}
	if pred.AssertsModifier != nil || !ast.IsIdentifier(pred.ParameterName) || !s.valid(pred.Type) {
		return false
	}
	for _, p := range fn.Parameters() {
		if !ast.IsIdentifier(p.Name()) || p.Name().Text() != pred.ParameterName.Text() {
			continue
		}
		if p.AsParameterDeclaration().DotDotDotToken != nil {
			return false
		}
		if p.Type().Kind == ast.KindAnyKeyword || p.Type().Kind == ast.KindUnknownKeyword {
			return true
		}
		target := simpleTypeName(p.Type())
		if target == "" {
			return false
		}
		asserted := simpleTypeName(pred.Type)
		return asserted == target || simpleTypeName(s.params[asserted]) == target
	}
	return false
}

// Resolve the object parameter of K extends keyof T at the call site.
// A literal key must be declared by the actual interface, including merges.
func (s ambientSignature) literalKey(arg, bound *ast.Node, params, args []*ast.Node) bool {
	if arg.Kind != ast.KindLiteralType || bound.Kind != ast.KindTypeOperator {
		return false
	}
	lit := arg.AsLiteralTypeNode().Literal
	op := bound.AsTypeOperatorNode()
	if !ast.IsStringLiteral(lit) || op.Operator != ast.KindKeyOfKeyword {
		return false
	}
	for i, p := range params {
		if i >= len(args) || simpleTypeName(op.Type) != p.Name().Text() {
			continue
		}
		key := simpleTypeName(args[i])
		if _, shadow := s.params[key]; key == "" || shadow {
			return false
		}
		if s.index[s.namespace+key] != nil {
			key = s.namespace + key
		}
		for _, decl := range s.index[key] {
			if !ast.IsInterfaceDeclaration(decl) {
				return false
			}
			for _, field := range decl.Members() {
				if ast.IsPropertySignatureDeclaration(field) && ast.IsIdentifier(field.Name()) && field.Name().Text() == lit.Text() {
					return true
				}
			}
		}
	}
	return false
}
