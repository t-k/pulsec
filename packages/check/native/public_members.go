package main

import (
	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

type publicField struct {
	typ      *ast.Node
	optional bool
}
type publicFields map[string]publicField

func (s publicScope) keys(t *ast.Node, fields publicFields, require bool) (map[string]bool, bool) {
	out := map[string]bool{}
	for _, k := range alternatives(t) {
		if k.Kind != ast.KindLiteralType || !ast.IsStringLiteral(k.AsLiteralTypeNode().Literal) {
			return nil, false
		}
		key := k.AsLiteralTypeNode().Literal.Text()
		if require && fields[key].typ == nil {
			return nil, false
		}
		out[key] = true
	}
	return out, true
}

func (s publicScope) inherit(n *ast.Node) (publicFields, bool) {
	out := publicFields{}
	list := n.AsInterfaceDeclaration().HeritageClauses
	if list == nil {
		return out, true
	}
	bases := ast.GetExtendsHeritageClauseElements(n)
	if len(list.Nodes) != 1 || len(bases) != 1 || !ast.IsTypeReferenceNode(bases[0]) || n.TypeParameterList() != nil {
		return nil, false
	}
	ref := bases[0]
	utility := ""
	if ref.TypeArgumentList() != nil {
		id := ref.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) || ref.TypeArgumentList().HasTrailingComma() {
			return nil, false
		}
		utility = id.Text()
		if s.declarations[utility] != nil || len(s.lib[utility]) == 0 {
			return nil, false
		}
		args := ref.TypeArguments()
		if !(utility == "Partial" && len(args) == 1 || (utility == "Pick" || utility == "Omit") && len(args) == 2) {
			return nil, false
		}
		ref = args[0]
	}
	key := simpleTypeName(ref)
	if !s.resolve(key) || s.resolved[key] == nil || s.declarations[key].TypeParameterList() != nil {
		return nil, false
	}
	src := s.resolved[key]
	var keys map[string]bool
	if utility == "Pick" || utility == "Omit" {
		var ok bool
		keys, ok = s.keys(bases[0].TypeArguments()[1], src, utility == "Pick")
		if !ok {
			return nil, false
		}
	}
	for k, v := range src {
		if v.typ == nil || k == "[string]" && (utility != "" || v.typ.Kind != ast.KindUnknownKeyword) {
			return nil, false
		}
		if utility == "Pick" && !keys[k] || utility == "Omit" && keys[k] {
			continue
		}
		v.optional = v.optional || utility == "Partial"
		out[k] = v
	}
	return out, true
}

func (s publicScope) members(ms []*ast.Node, fields publicFields, iface bool, depth int) bool {
	seen := map[string]bool{}
	for _, m := range ms {
		if m.Type() == nil {
			return false
		}
		if m.Kind == ast.KindCallSignature {
			if len(ms) != 1 || len(fields) != 0 || !s.signature(m, depth) {
				return false
			}
			fields["()"] = publicField{}
			continue
		}
		key := memberKey(m)
		if key == "" || seen[key] {
			return false
		}
		seen[key] = true
		inherited, exists := fields[key]
		switch m.Kind {
		case ast.KindPropertySignature:
			if !ast.IsIdentifier(m.Name()) && !ast.IsStringLiteral(m.Name()) || key == "[string]" || key == "()" || m.Initializer() != nil || m.Modifiers() != nil && !onlyModifier(m, ast.KindReadonlyKeyword) || !s.valid(m.Type(), depth+1) {
				return false
			}
			item := publicField{m.Type(), m.QuestionToken() != nil}
			if exists && (!inherited.optional && item.optional || !s.subtype(item.typ, inherited.typ)) {
				return false
			}
			fields[key] = item
		case ast.KindMethodSignature:
			if !iface || !ast.IsIdentifier(m.Name()) || exists || !s.signature(m, depth) {
				return false
			}
			fields[key] = publicField{}
		case ast.KindIndexSignature:
			if exists || key != "[string]" || m.Modifiers() != nil || !guardParam(m.Parameters()[0]) || m.Type().Kind != ast.KindUnknownKeyword && !(len(ms) == 1 && len(fields) == 0 && m.Type().Kind == ast.KindBooleanKeyword) {
				return false
			}
			fields[key] = publicField{typ: m.Type()}
		default:
			return false
		}
	}
	return true
}

func (s publicScope) signature(fn *ast.Node, depth int) bool {
	if fn.TypeParameterList() != nil || fn.Modifiers() != nil {
		return false
	}
	seen := map[string]bool{}
	optional := false
	for _, p := range fn.Parameters() {
		if !localIdentifier(p.Name()) || seen[p.Name().Text()] || p.Modifiers() != nil || p.Initializer() != nil || p.AsParameterDeclaration().DotDotDotToken != nil || !s.valid(p.Type(), depth+1) {
			return false
		}
		seen[p.Name().Text()] = true
		if p.QuestionToken() != nil {
			optional = true
		} else if optional {
			return false
		}
	}
	return fn.Type().Kind == ast.KindThisType && ast.IsMethodSignatureDeclaration(fn) || s.valid(fn.Type(), depth+1)
}

// For overrides, a member of the parent's union is sufficient. In
// particular string & {} contains every string under strict null checks.
func (s publicScope) subtype(child, parent *ast.Node) bool {
	if parent == nil {
		return false
	}
	if scanner.GetTextOfNode(child) == scanner.GetTextOfNode(parent) {
		return true
	}
	for _, a := range alternatives(child) {
		if !s.contains(parent, a, 0) {
			return false
		}
	}
	return true
}

func (s publicScope) contains(t, a *ast.Node, depth int) bool {
	if depth > 32 || s.budget <= 0 {
		return false
	}
	s.budget--
	if scanner.GetTextOfNode(a) == scanner.GetTextOfNode(t) {
		return true
	}
	switch t.Kind {
	case ast.KindTypeReference:
		if d := s.declarations[simpleTypeName(t)]; d != nil && ast.IsTypeAliasDeclaration(d) {
			return s.contains(d.Type(), a, depth+1)
		}
	case ast.KindUnionType:
		for _, p := range alternatives(t) {
			if s.contains(p, a, depth+1) {
				return true
			}
		}
	case ast.KindParenthesizedType:
		return s.contains(t.Type(), a, depth+1)
	case ast.KindIntersectionType:
		return !t.ForEachChild(func(p *ast.Node) bool { return !s.contains(p, a, depth+1) })
	case ast.KindTypeLiteral:
		return len(t.Members()) == 0 && a.Kind == ast.KindStringKeyword
	case ast.KindStringKeyword:
		return a.Kind == ast.KindLiteralType && ast.IsStringLiteral(a.AsLiteralTypeNode().Literal)
	}
	return false
}
