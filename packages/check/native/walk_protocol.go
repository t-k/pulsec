package main

import "github.com/microsoft/typescript-go/internal/ast"

// Follow a computed member to its unique symbol. A same-named export
// from another module does not grant access to the member.
func (s *walkScope) symbol(file *ast.SourceFile, n *ast.Node) *ast.Node {
	var key, local string
	if ast.IsIdentifier(n) {
		local = n.Text()
	} else if memberOf(n, ast.KindIdentifier) {
		local, key = n.Expression().Text(), n.Name().Text()
	} else {
		return nil
	}
	sym := file.Locals[local]
	if sym == nil || len(sym.Declarations) != 1 {
		return nil
	}
	d := sym.Declarations[0]
	var imp *ast.ImportDeclaration
	if key == "" && ast.IsImportSpecifier(d) {
		key = originalName(d)
		imp = d.Parent.Parent.Parent.AsImportDeclaration()
	} else if key != "" && ast.IsNamespaceImport(d) {
		imp = d.Parent.Parent.AsImportDeclaration()
	} else {
		return nil
	}
	l := s.links
	target := localTarget(l.program, file, imp.ModuleSpecifier, l.augmented)
	if target == nil {
		return nil
	}
	return s.symbols.importedSymbol(l.program, target, key, l.augmented)
}

func (s *walkScope) protocol(t *ast.Node) walkKind {
	if t == nil || !ast.IsTypeReferenceNode(t) || len(t.TypeArguments()) != 4 || t.TypeArgumentList().HasTrailingComma() {
		return 0
	}
	d := s.links.named(t)
	if d == nil || !ast.IsInterfaceDeclaration(d) || len(d.TypeParameters()) != 5 || len(d.Members()) != 2 || d.AsInterfaceDeclaration().HeritageClauses != nil {
		return 0
	}
	if s.rule == nil {
		if !s.describe(d) {
			return 0
		}
		s.rule = d
	}
	args := t.TypeArguments()
	if s.rule != d || args[0].Kind != ast.KindUnknownKeyword || args[1].Kind != ast.KindUnknownKeyword || simpleTypeName(args[3]) == "" || s.links.named(args[3]) != s.options {
		return 0
	}
	if simpleTypeName(args[2]) != "" && s.links.named(args[2]) == s.tags {
		return walkRule
	}
	if args[2].Kind == ast.KindLiteralType && s.symbols.unionMember(s.tags, args[2]) {
		return walkSpecific
	}
	return 0
}

func (s *walkScope) describe(d *ast.Node) bool {
	ps := d.TypeParameters()
	if ps[4].AsTypeParameterDeclaration().DefaultType == nil {
		return false
	}
	for i, p := range ps {
		c := p.AsTypeParameterDeclaration().Constraint
		if i == 2 || i == 3 {
			if simpleTypeName(c) == "" {
				return false
			}
			bound := s.links.named(c)
			if bound == nil || !ast.IsTypeAliasDeclaration(bound) || bound.TypeParameterList() != nil {
				return false
			}
			if i == 2 {
				s.tags = bound
			} else {
				s.options = bound
			}
		} else if c != nil {
			return false
		}
	}
	if s.tags.Type().Kind != ast.KindUnionType {
		return false
	}
	for _, part := range alternatives(s.tags.Type()) {
		if part.Kind != ast.KindLiteralType || !ast.IsStringLiteral(part.AsLiteralTypeNode().Literal) {
			return false
		}
	}
	file := ast.GetSourceFileOfNode(d)
	for _, m := range d.Members() {
		if m.Name() == nil || !ast.IsComputedPropertyName(m.Name()) || m.Type() == nil {
			return false
		}
		key := s.symbol(file, m.Name().AsComputedPropertyName().Expression)
		if key == nil {
			return false
		}
		switch m.Kind {
		case ast.KindMethodSignature:
			if m.QuestionToken() != nil || m.TypeParameterList() != nil || len(m.Parameters()) != 0 || !ast.IsTypeReferenceNode(m.Type()) || len(m.Type().TypeArguments()) != len(ps) {
				return false
			}
			for i, a := range m.Type().TypeArguments() {
				if simpleTypeName(a) != ps[i].Name().Text() {
					return false
				}
			}
			s.method = key
			if !s.describeAPI(s.links.named(m.Type())) {
				return false
			}
		case ast.KindPropertySignature:
			if m.Type().Kind != ast.KindBooleanKeyword {
				return false
			}
			s.flag = key
		default:
			return false
		}
	}
	return s.method != nil && s.flag != nil && s.method != s.flag
}

func (s *walkScope) describeAPI(d *ast.Node) bool {
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.Type().Kind != ast.KindTypeLiteral || len(d.TypeParameters()) != 5 {
		return false
	}
	ps := d.TypeParameters()
	for _, m := range d.Type().Members() {
		if !ast.IsPropertySignatureDeclaration(m) || !ast.IsIdentifier(m.Name()) || m.Type() == nil {
			return false
		}
		k, t := m.Name().Text(), m.Type()
		if simpleTypeName(t) == ps[2].Name().Text() {
			s.tag = k
			continue
		}
		if !ast.IsFunctionTypeNode(t) {
			return false
		}
		if t.TypeParameterList() == nil && len(t.Parameters()) == 0 && localAnnotation(t.Type()) == localStrings {
			s.keys = k
			continue
		}
		if m.QuestionToken() != nil || len(t.TypeParameters()) != 1 || len(t.Parameters()) != 1 || !plainParameter(t.Parameters()[0]) || t.TypeParameters()[0].AsTypeParameterDeclaration().Constraint != nil {
			return false
		}
		parts := alternatives(t.Parameters()[0].Type())
		if len(parts) != 2 || simpleTypeName(parts[0]) != t.TypeParameters()[0].Name().Text() || simpleTypeName(parts[1]) != ps[0].Name().Text() || simpleTypeName(t.Type()) == "" {
			return false
		}
		result := s.links.named(t.Type())
		if result == nil || !ast.IsTypeAliasDeclaration(result) || result.Type().Kind != ast.KindTypeLiteral || result.TypeParameterList() != nil || ast.GetSourceFileOfNode(result).Locals["Record"] != nil {
			return false
		}
		for _, field := range result.Type().Members() {
			if !ast.IsPropertySignatureDeclaration(field) || !ast.IsIdentifier(field.Name()) || field.Type() == nil {
				return false
			}
			if field.Type().Kind == ast.KindBooleanKeyword && field.QuestionToken() == nil {
				s.ok = field.Name().Text()
			} else if v := recordValue(field.Type()); v != nil && v.Kind == ast.KindAnyKeyword {
				s.hits = field.Name().Text()
				s.optional = field.QuestionToken() != nil
			} else {
				return false
			}
		}
		s.apply = k
	}
	return s.apply != "" && s.keys != "" && s.tag != "" && s.ok != "" && s.hits != ""
}

func (s *walkScope) listType(t *ast.Node) bool {
	if t == nil || !ast.IsArrayTypeNode(t) {
		return false
	}
	item := t.AsArrayTypeNode().ElementType
	if simpleTypeName(item) == "" {
		return false
	}
	d := s.links.named(item)
	if d == nil || !ast.IsTypeAliasDeclaration(d) || d.TypeParameterList() != nil || s.rule == nil || s.links.named(d.Type()) != s.rule || len(d.Type().TypeArguments()) != 5 {
		return false
	}
	for _, a := range d.Type().TypeArguments() {
		if a.Kind != ast.KindAnyKeyword {
			return false
		}
	}
	return true
}
