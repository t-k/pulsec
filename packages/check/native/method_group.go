package main

import (
	"maps"

	"github.com/microsoft/typescript-go/internal/ast"
)

func (s symbolicScope) declareSymbol(n *ast.Node) bool {
	if !onlyModifier(n, ast.KindDeclareKeyword) || !s.names.symbol {
		return false
	}
	list := n.AsVariableStatement().DeclarationList
	ds := list.AsVariableDeclarationList().Declarations.Nodes
	if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 {
		return false
	}
	d := ds[0]
	if d.Initializer() != nil || d.AsVariableDeclaration().ExclamationToken != nil || d.Type() == nil || d.Type().Kind != ast.KindTypeOperator || !ast.IsIdentifier(d.Name()) || !validBinding(d.Name().Text()) {
		return false
	}
	op := d.Type().AsTypeOperatorNode()
	key := d.Name().Text()
	if op.Operator != ast.KindUniqueKeyword || op.Type.Kind != ast.KindSymbolKeyword || s.symbols[key] || s.decls[key] != nil || s.namespaces[key] != nil {
		return false
	}
	s.symbols[key] = true
	return true
}

func (s symbolicScope) registrySymbol(file *ast.SourceFile, n *ast.Node) bool {
	if !s.names.symbol || file.Locals["Symbol"] != nil || !ast.IsCallExpression(n) || n.TypeArgumentList() != nil || len(n.Arguments()) != 1 || !ast.IsStringLiteral(n.Arguments()[0]) {
		return false
	}
	fn := n.Expression()
	return memberOf(fn, ast.KindIdentifier) && hasName(fn.Expression(), "Symbol") && hasName(fn.Name(), "for")
}

// Each overload introduces its own scope. Validate a constraint before
// exposing its parameter to later constraints and argument types.
func (s symbolicScope) method(n *ast.Node) bool {
	if n.Modifiers() != nil || n.Type() == nil || n.Kind == ast.KindMethodSignature && n.QuestionToken() != nil {
		return false
	}
	s.vars = maps.Clone(s.vars)
	s.delayed = true
	if n.TypeParameterList() != nil && len(n.TypeParameters()) == 0 {
		return false
	}
	for _, p := range n.TypeParameters() {
		t := p.AsTypeParameterDeclaration()
		if p.Modifiers() != nil && !onlyModifier(p, ast.KindConstKeyword) || t.DefaultType != nil {
			return false
		}
		facts := factValid
		if t.Constraint != nil {
			if s.typ(t.Constraint) == 0 {
				return false
			}
			if t.Constraint.Kind == ast.KindStringKeyword {
				facts |= factString | factKey
			}
			if arrayBound(t.Constraint) {
				facts |= factArray
			}
		}
		if !s.bind(p.Name(), facts) {
			return false
		}
	}
	return s.argumentsValid(n) && s.typ(n.Type()) != 0
}

func (s symbolicScope) argumentsValid(n *ast.Node) bool {
	seen := map[string]bool{}
	for i, p := range n.Parameters() {
		if !ast.IsIdentifier(p.Name()) || p.Type() == nil || p.Initializer() != nil || p.Modifiers() != nil || p.QuestionToken() != nil {
			return false
		}
		key := p.Name().Text()
		if !validBinding(key) || seen[key] {
			return false
		}
		seen[key] = true
		if p.AsParameterDeclaration().DotDotDotToken != nil {
			if i != len(n.Parameters())-1 || n.ParameterList().HasTrailingComma() || !s.restArgument(p.Type()) {
				return false
			}
		} else if s.typ(p.Type()) == 0 {
			return false
		}
	}
	return true
}

func (s symbolicScope) restArgument(n *ast.Node) bool {
	if n.Kind != ast.KindTupleType {
		return s.typ(n)&factArray != 0
	}
	spread := false
	for _, el := range n.AsTupleTypeNode().Elements.Nodes {
		if el.Kind != ast.KindNamedTupleMember {
			return false
		}
		part := el.AsNamedTupleMember()
		if part.QuestionToken != nil || part.Type == nil {
			return false
		}
		facts := s.typ(part.Type)
		if facts == 0 {
			return false
		}
		if part.DotDotDotToken != nil {
			if spread || facts&factArray == 0 {
				return false
			}
			spread = true
		}
	}
	return true
}
