package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

type contractScope struct {
	types        map[string]*ast.Node
	owner        *ast.Node
	param        string
	used, record bool
}

// Declaration modules may export literal data alongside an interface and
// its result aliases. A signature can refer forward to a result alias;
// aliases themselves can only depend on earlier aliases.
func contractModule(f *ast.SourceFile, names standardNames, target core.ScriptTarget) bool {
	nodes := f.Statements.Nodes
	if names.globals == nil || len(nodes) == 0 || len(nodes) > 128 || len(f.Diagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || len(f.Text()) > 1<<16 || strings.Contains(f.Text(), "///") || strings.Contains(f.Text(), "@jsx") {
		return false
	}
	s := contractScope{record: names.exclude && f.Locals["Record"] == nil && names.globals.unmodified("Record"), types: map[string]*ast.Node{}}
	hasValue := false
	for _, n := range nodes {
		if !onlyModifier(n, ast.KindExportKeyword) {
			return false
		}
		switch n.Kind {
		case ast.KindVariableStatement:
			if !names.globals.validateConst(f, n, target) {
				return false
			}
			hasValue = true
		case ast.KindClassDeclaration:
			if !names.exclude || !names.globals.emptyErrorBase() || f.Locals["Error"] != nil || n.Name() == nil || !validBinding(n.Name().Text()) || n.TypeParameterList() != nil || len(n.Members()) != 0 {
				return false
			}
			clauses := n.AsClassDeclaration().HeritageClauses
			if clauses == nil || len(clauses.Nodes) != 1 {
				return false
			}
			bases := ast.GetExtendsHeritageClauseElements(n)
			if len(bases) != 1 || !ast.IsExpressionWithTypeArguments(bases[0]) || !hasName(bases[0].Expression(), "Error") || bases[0].TypeArgumentList() != nil {
				return false
			}
			hasValue = true
		case ast.KindInterfaceDeclaration, ast.KindTypeAliasDeclaration:
			key := n.Name().Text()
			if !validBinding(key) || s.types[key] != nil || len(n.TypeParameters()) > 1 || n.TypeParameterList() != nil && len(n.TypeParameters()) == 0 {
				return false
			}
			s.types[key] = n
		default:
			return false
		}
	}
	if !hasValue {
		return false
	}
	for _, d := range s.types {
		s.owner = d
		s.param = ""
		s.used = false
		if len(d.TypeParameters()) == 1 {
			p := d.TypeParameters()[0]
			t := p.AsTypeParameterDeclaration()
			s.param = p.Name().Text()
			if !validBinding(s.param) || s.param == "Record" || s.types[s.param] != nil || p.Modifiers() != nil || t.Constraint != nil || t.DefaultType != nil {
				return false
			}
		}
		if ast.IsInterfaceDeclaration(d) {
			if d.AsInterfaceDeclaration().HeritageClauses != nil || !s.members(d.Members()) {
				return false
			}
		} else if !s.valid(d.Type(), 0) {
			return false
		}
		if s.param != "" && !s.used {
			return false
		}
	}
	return true
}

func (s *contractScope) members(members []*ast.Node) bool {
	seen := map[string]bool{}
	for _, m := range members {
		if !ast.IsPropertySignatureDeclaration(m) && !ast.IsMethodSignatureDeclaration(m) || m.Modifiers() != nil || !ast.IsIdentifier(m.Name()) || seen[m.Name().Text()] || !s.valid(m.Type(), 0) {
			return false
		}
		seen[m.Name().Text()] = true
		if ast.IsPropertySignatureDeclaration(m) {
			if m.Initializer() != nil {
				return false
			}
			continue
		}
		if m.TypeParameterList() != nil {
			return false
		}
		params := map[string]bool{}
		for _, p := range m.Parameters() {
			if !plainParameter(p) || !validBinding(p.Name().Text()) || params[p.Name().Text()] || p.Initializer() != nil || !s.valid(p.Type(), 0) {
				return false
			}
			params[p.Name().Text()] = true
		}
	}
	return true
}

func (s *contractScope) valid(n *ast.Node, depth int) bool {
	if n == nil || depth >= 32 {
		return false
	}
	switch n.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindVoidKeyword, ast.KindUnknownKeyword:
		return true
	case ast.KindArrayType:
		return s.valid(n.AsArrayTypeNode().ElementType, depth+1)
	case ast.KindTupleType, ast.KindUnionType:
		return !n.ForEachChild(func(item *ast.Node) bool { return !s.valid(item, depth+1) })
	case ast.KindTypeReference:
		id := n.AsTypeReferenceNode().TypeName
		if !ast.IsIdentifier(id) {
			return false
		}
		name := id.Text()
		if name == s.param {
			s.used = true
			return n.TypeArgumentList() == nil
		}
		d := s.types[name]
		args := n.TypeArguments()
		if d == nil {
			return name == "Record" && s.record && len(args) == 2 && args[0].Kind == ast.KindStringKeyword && s.valid(args[1], depth+1)
		}
		if !ast.IsTypeAliasDeclaration(d) || ast.IsTypeAliasDeclaration(s.owner) && d.Pos() >= s.owner.Pos() || len(args) != len(d.TypeParameters()) {
			return false
		}
		if len(args) == 0 {
			return n.TypeArgumentList() == nil
		}
		return s.valid(args[0], depth+1)
	}
	return false
}
