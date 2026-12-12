package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/scanner"
)

type publicGraph struct {
	external     *qualifiedScope
	lib          ambientIndex
	declarations map[string]*ast.Node
	pending      map[string]bool
	resolved     map[string]publicFields
	budget       int
}

type publicScope struct {
	*publicGraph
	params map[string]bool
}

// Keep user declarations out of the default library index. A module is
// closed only when all references resolve within it or to library types.
func publicTypes(f *ast.SourceFile, lib ambientIndex) bool {
	nodes := f.Statements.Nodes
	if len(nodes) == 0 || len(nodes) > 128 || len(f.Imports()) != 0 || len(f.Diagnostics()) != 0 || len(f.BindDiagnostics()) != 0 || len(f.CommentDirectives) != 0 || len(f.DiagnosticDirectives()) != 0 || !safeModuleText(strings.ReplaceAll(f.Text(), "]\\\n", "]\n")) {
		return false
	}
	g := publicGraph{lib: lib, declarations: map[string]*ast.Node{}, pending: map[string]bool{}, resolved: map[string]publicFields{}, budget: 8192}
	for _, n := range nodes {
		if !onlyModifier(n, ast.KindExportKeyword) || !ast.IsTypeAliasDeclaration(n) && !ast.IsInterfaceDeclaration(n) {
			return false
		}
		name := n.Name().Text()
		if !publicName(name) || g.declarations[name] != nil {
			return false
		}
		g.declarations[name] = n
	}
	for _, n := range nodes {
		if !g.resolve(n.Name().Text()) {
			return false
		}
	}
	return true
}
func publicName(name string) bool {
	return validBinding(name) && !strings.HasPrefix(name, "__") && name != "globalThis"
}

func (g *publicGraph) resolve(name string) bool {
	if _, ok := g.resolved[name]; ok {
		return true
	}
	n := g.declarations[name]
	if n == nil || g.pending[name] {
		return false
	}
	g.pending[name] = true
	s := publicScope{publicGraph: g, params: map[string]bool{}}
	if !s.bind(n) {
		return false
	}
	var fields publicFields
	if ast.IsInterfaceDeclaration(n) {
		var ok bool
		fields, ok = s.inherit(n)
		if !ok || !s.members(n.Members(), fields, true, 0) {
			return false
		}
	} else if n.Type().Kind == ast.KindTypeLiteral {
		fields = publicFields{}
		if !s.members(n.Type().Members(), fields, false, 0) {
			return false
		}
	} else if !s.valid(n.Type(), 0) {
		return false
	}
	for key, used := range s.params {
		if !used && (g.external == nil || !strings.HasPrefix(key, "_")) {
			return false
		}
	}
	delete(g.pending, name)
	g.resolved[name] = fields
	return true
}

func (s publicScope) bind(n *ast.Node) bool {
	optional := false
	if n.TypeParameterList() != nil && len(n.TypeParameters()) == 0 {
		return false
	}
	// A local type parameter can shadow an unrelated library name.
	// Reserve the supported builtins so forward references
	// cannot accidentally resolve to global declarations.
	for _, p := range n.TypeParameters() {
		name := p.Name().Text()
		switch name {
		case "Date", "Array", "Extract", "Omit", "Partial", "Pick", "Promise", "Uint8Array":
			return false
		}
	}
	for _, p := range n.TypeParameters() {
		name := p.Name().Text()
		t := p.AsTypeParameterDeclaration()
		if _, exists := s.params[name]; exists || !publicName(name) || s.declarations[name] != nil || s.external != nil && (s.external.imports[name] != nil || name == "Function") || p.Modifiers() != nil {
			return false
		}
		if t.Constraint != nil && !s.valid(t.Constraint, 0) {
			return false
		}
		if t.DefaultType != nil {
			optional = true
			if !s.valid(t.DefaultType, 0) || t.Constraint != nil && scanner.GetTextOfNode(t.Constraint) != scanner.GetTextOfNode(t.DefaultType) {
				return false
			}
		} else if optional {
			return false
		}
		s.params[name] = false
	}
	return true
}

func (s publicScope) valid(t *ast.Node, depth int) bool {
	if t == nil || depth > 48 || s.budget <= 0 {
		return false
	}
	s.budget--
	sub := func(n *ast.Node) bool { return s.valid(n, depth+1) }
	switch t.Kind {
	case ast.KindStringKeyword, ast.KindNumberKeyword, ast.KindBooleanKeyword, ast.KindUnknownKeyword, ast.KindNeverKeyword, ast.KindObjectKeyword, ast.KindAnyKeyword, ast.KindUndefinedKeyword:
		return true
	case ast.KindLiteralType:
		return ast.IsStringLiteral(t.AsLiteralTypeNode().Literal) || t.AsLiteralTypeNode().Literal.Kind == ast.KindNullKeyword
	case ast.KindArrayType:
		return sub(t.AsArrayTypeNode().ElementType)
	case ast.KindParenthesizedType:
		return sub(t.Type())
	case ast.KindUnionType, ast.KindIntersectionType, ast.KindTupleType:
		return !t.ForEachChild(func(child *ast.Node) bool { return !sub(child) })
	case ast.KindTypeLiteral:
		return s.members(t.Members(), publicFields{}, false, depth+1)
	case ast.KindTypeReference:
		return s.reference(t, depth+1)
	case ast.KindConditionalType:
		return s.condition(t, depth+1)
	}
	return false
}

func (s publicScope) reference(t *ast.Node, depth int) bool {
	id := t.AsTypeReferenceNode().TypeName
	if s.external != nil && id.Kind == ast.KindQualifiedName {
		return t.TypeArgumentList() == nil && s.external.qualified(id.AsQualifiedName())
	}
	if !ast.IsIdentifier(id) || t.TypeArgumentList() != nil && (len(t.TypeArguments()) == 0 || t.TypeArgumentList().HasTrailingComma()) {
		return false
	}
	name := id.Text()
	if _, ok := s.params[name]; ok {
		s.params[name] = true
		return t.TypeArgumentList() == nil
	}
	if n := s.declarations[name]; n != nil {
		return (n.TypeParameterList() == nil || s.external != nil && defaultedType(n)) && t.TypeArgumentList() == nil && s.resolve(name)
	}
	if s.external != nil {
		return t.TypeArgumentList() == nil && s.external.simple(name, t)
	}
	if len(s.lib[name]) == 0 {
		return false
	}
	args := t.TypeArguments()
	switch name {
	case "Uint8Array", "Date":
		return len(args) == 0 && (ambientSignature{index: s.lib}).reference(t)
	case "Array", "Promise":
		return len(args) == 1 && s.valid(args[0], depth)
	case "Extract":
		return len(args) == 2 && s.valid(args[0], depth) && s.valid(args[1], depth)
	case "Pick", "Omit":
		if len(args) != 2 || !s.valid(args[0], depth) {
			return false
		}
		_, ok := s.keys(args[1], s.resolved[simpleTypeName(args[0])], name == "Pick")
		return ok
	}
	return false
}
