package main

import "github.com/microsoft/typescript-go/internal/ast"

func (s symbolicScope) bound(n *ast.Node) typeFact {
	if n != nil && n.Kind == ast.KindArrayType && simpleTypeName(n.AsArrayTypeNode().ElementType) == "PropertyKey" && s.names.utilities {
		if ast.GetSourceFileOfNode(n).Locals["PropertyKey"] != nil {
			return 0
		}
		for parent := n.Parent; parent != nil; parent = parent.Parent {
			if ast.IsTypeAliasDeclaration(parent) || ast.IsInterfaceDeclaration(parent) {
				for _, p := range parent.TypeParameters() {
					if p.Name().Text() == "PropertyKey" {
						return 0
					}
				}
			}
		}
		return factValid | factMutable | factArray | factKeyArray
	}
	return boundFact(n)
}

// The meet identity describes paths without an exit. Require at least
// one returning branch before publishing a fact. Mutual cycles decline.
const noExit typeFact = ^typeFact(0)

func (s symbolicScope) aliasFacts(d *ast.Node) typeFact {
	if result, ok := s.results[d]; ok {
		return result
	}
	if len(s.results) >= 128 {
		return 0
	}
	s.results[d] = 0
	result := s.resultFacts(d, d.Type(), 0)
	if result == noExit {
		return 0
	}
	s.results[d] = result
	return result
}

func shadows(n *ast.Node, name string) bool {
	if n.Kind == ast.KindInferType {
		return n.AsInferTypeNode().TypeParameter.Name().Text() == name
	}
	return n.ForEachChild(func(child *ast.Node) bool { return shadows(child, name) })
}

// A conditional result must satisfy the bound on every returning branch.
// Follow transparent aliases, but do not unfold a recursive instantiation.
func (s symbolicScope) resultFacts(d, n *ast.Node, depth int) typeFact {
	if depth >= 48 {
		return 0
	}
	switch n.Kind {
	case ast.KindConditionalType:
		c := n.AsConditionalTypeNode()
		return s.resultFacts(d, c.TrueType, depth+1).intersect(s.resultFacts(d, c.FalseType, depth+1))
	case ast.KindTypeOperator:
		if s.closed && isKeyOf(n) {
			return factKey
		}
	case ast.KindNeverKeyword:
		return noExit
	case ast.KindTupleType, ast.KindArrayType:
		return factArray | factMutable
	case ast.KindLiteralType:
		if k := n.AsLiteralTypeNode().Literal.Kind; k == ast.KindTrueKeyword || k == ast.KindFalseKeyword {
			return factBool
		}
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return 0
		}
		for child, parent := n, n.Parent; parent != nil && parent != d; child, parent = parent, parent.Parent {
			if parent.Kind == ast.KindConditionalType && shadows(parent.AsConditionalTypeNode().ExtendsType, id.Text()) {
				c := parent.AsConditionalTypeNode()
				if s.closed && child == c.TrueType && tupleCapture(c.ExtendsType, id.Text()) {
					return factArray | factMutable
				}
				return 0
			}
		}
		for _, p := range d.TypeParameters() {
			if id.Text() == p.Name().Text() {
				return boundFact(p.AsTypeParameterDeclaration().Constraint).intersect(factArray | factMutable | factBool)
			}
		}
		if d.Name().Text() == id.Text() {
			return noExit
		}
		// Direct references may name a local alias or a directly imported one.
		file := ast.GetSourceFileOfNode(d)
		var target *ast.Node
		if d.Parent == s.current.Parent {
			target = s.decls[id.Text()]
		} else if sym := file.Locals[id.Text()]; sym != nil && len(sym.Declarations) == 1 {
			target = sym.Declarations[0]
		}
		if target != nil && ast.IsTypeAliasDeclaration(target) {
			return s.aliasFacts(target)
		}
	}
	return 0
}
