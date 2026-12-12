package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/core"
)

// Resolve contract members by declaration identity. Only the base class
// contributes inherited fields, and its declaration must precede each use.
type errorSchema struct {
	names           standardNames
	target          *ast.SourceFile
	namespace, base string
	aliases         map[string]bool
	open            map[string]bool
	classes         map[string]bool
	contracts       map[string][]*ast.Node
	used            bool
}

func errorHierarchy(l classLinks, names standardNames) bool {
	f, g := l.home, names.globals
	ns := f.Statements.Nodes
	if len(ns) < 3 || !ast.IsImportDeclaration(ns[0]) || !strings.Contains(f.Text(), "extends Error") || !names.function || g == nil || !g.errorOptions || !g.string2015 || !g.emptyErrorBase() || !g.unmodified("ErrorConstructor") || !g.unmodified("Object") || !g.unmodified("ErrorOptions") || l.program.Options().Target < core.ScriptTargetES2022 || l.program.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext || !safeModuleText(f.Text()) || len(f.Diagnostics()) != 0 || len(f.DiagnosticDirectives()) != 0 {
		return false
	}
	for _, key := range []string{"Error", "Function", "Symbol", "AsyncIterableIterator"} {
		if f.Locals[key] != nil {
			return false
		}
	}
	imp := ns[0].AsImportDeclaration()
	if ns[0].Modifiers() != nil || imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil {
		return false
	}
	c := imp.ImportClause.AsImportClause()
	if c.PhaseModifier != ast.KindTypeKeyword || c.NamedBindings == nil || !ast.IsNamespaceImport(c.NamedBindings) || !publicName(c.NamedBindings.Name().Text()) {
		return false
	}
	scope := exportScope{program: l.program, file: f, augmented: l.augmented, node: true}
	h := errorSchema{names: names, target: scope.target(imp.ModuleSpecifier, true), namespace: c.NamedBindings.Name().Text(), open: map[string]bool{}, aliases: map[string]bool{}, classes: map[string]bool{}, contracts: map[string][]*ast.Node{}}
	if h.target == nil {
		return false
	}
	seen := map[string]bool{h.namespace: true}
	for _, d := range ns[1:] {
		if !ast.IsClassDeclaration(d) && !ast.IsInterfaceDeclaration(d) && !ast.IsTypeAliasDeclaration(d) || d.Name() == nil || d.TypeParameterList() != nil || !onlyModifier(d, ast.KindExportKeyword) {
			return false
		}
		key := d.Name().Text()
		if !publicName(key) || seen[key] {
			return false
		}
		seen[key] = true
		if ast.IsTypeAliasDeclaration(d) && errorStringUnion(d.Type()) {
			h.aliases[key] = true
			for _, v := range alternatives(d.Type()) {
				if openErrorString(v) {
					h.open[key] = true
				}
			}
		}
	}
	for _, d := range ns[1:] {
		key := d.Name().Text()
		switch d.Kind {
		case ast.KindInterfaceDeclaration:
			if d.AsInterfaceDeclaration().HeritageClauses != nil || len(d.Members()) == 0 {
				return false
			}
			fields := map[string]bool{}
			for _, m := range d.Members() {
				if !errorProperty(m, false) || !publicName(m.Name().Text()) || fields[m.Name().Text()] || h.field(m.Type()) == "" {
					return false
				}
				fields[m.Name().Text()] = true
			}
			h.contracts[key] = d.Members()
		case ast.KindClassDeclaration:
			if !h.class(d) {
				return false
			}
			h.classes[key] = true
		case ast.KindTypeAliasDeclaration:
			if !h.aliases[key] {
				for _, part := range alternatives(d.Type()) {
					if !h.variant(part) {
						return false
					}
				}
			}
		}
	}
	return h.base != "" && h.used
}

func errorProperty(m *ast.Node, optional bool) bool {
	return ast.IsPropertySignatureDeclaration(m) && m.Modifiers() == nil && ast.IsIdentifier(m.Name()) && m.Type() != nil && (m.QuestionToken() != nil) == optional && m.Initializer() == nil
}

func errorLiteral(n *ast.Node) bool {
	return n.Kind == ast.KindLiteralType && ast.IsStringLiteral(n.AsLiteralTypeNode().Literal)
}

func openErrorString(n *ast.Node) bool {
	if n.Kind != ast.KindParenthesizedType || n.Type().Kind != ast.KindIntersectionType {
		return false
	}
	p := n.Type().AsIntersectionTypeNode().Types.Nodes
	return len(p) == 2 && p[0].Kind == ast.KindStringKeyword && p[1].Kind == ast.KindTypeLiteral && len(p[1].Members()) == 0
}

func errorStringUnion(n *ast.Node) bool {
	for _, v := range alternatives(n) {
		if !errorLiteral(v) && !openErrorString(v) {
			return false
		}
	}
	return true
}

func (h *errorSchema) variant(n *ast.Node) bool {
	if n.Kind != ast.KindParenthesizedType || n.Type().Kind != ast.KindIntersectionType {
		return h.classes[simpleTypeName(n)]
	}
	p := n.Type().AsIntersectionTypeNode().Types.Nodes
	if len(p) != 2 || !h.classes[simpleTypeName(p[0])] || p[1].Kind != ast.KindTypeLiteral || len(p[1].Members()) != 1 {
		return false
	}
	m := p[1].Members()[0]
	return errorProperty(m, false) && hasName(m.Name(), "code") && errorLiteral(m.Type())
}

func (h *errorSchema) field(n *ast.Node) string {
	if n == nil {
		return ""
	}
	if n.Kind == ast.KindStringKeyword {
		return "string"
	}
	if key := simpleTypeName(n); h.aliases[key] {
		return key
	}
	if !ast.IsTypeReferenceNode(n) || n.TypeArgumentList() != nil || n.AsTypeReferenceNode().TypeName.Kind != ast.KindQualifiedName {
		return ""
	}
	q := n.AsTypeReferenceNode().TypeName.AsQualifiedName()
	if !hasName(q.Left, h.namespace) || !publicExport(h.target, q.Right.Text(), true) || !defaultedType(uniqueExport(h.target, q.Right.Text())) {
		return ""
	}
	h.used = true
	return h.namespace + "." + q.Right.Text()
}

func (h *errorSchema) class(d *ast.Node) bool {
	root := h.base == ""
	base := h.base
	if root {
		base = "Error"
	}
	ex, impl := ast.GetExtendsHeritageClauseElements(d), ast.GetImplementsHeritageClauseElements(d)
	clauses := d.AsClassDeclaration().HeritageClauses
	if len(ex) != 1 || !ast.IsExpressionWithTypeArguments(ex[0]) || !hasName(ex[0].Expression(), base) || ex[0].TypeArgumentList() != nil || len(impl) > 1 || len(clauses.Nodes) != 1+len(impl) || clauses.Nodes[0].AsHeritageClause().Token != ast.KindExtendsKeyword {
		return false
	}
	var fields []*ast.Node
	contract := ""
	if len(impl) == 1 {
		contract = simpleTypeName(impl[0])
		fields = h.contracts[contract]
		if root || fields == nil {
			return false
		}
	}
	var ctor *ast.Node
	var static, instance, cause, iterator bool
	index := 0
	for _, m := range d.Members() {
		if plainConstructor(m) {
			if ctor != nil {
				return false
			}
			ctor = m
			continue
		}
		if !ast.IsPropertyDeclaration(m) || m.AsPropertyDeclaration().PostfixToken != nil || m.Type() == nil {
			return false
		}
		switch {
		case hasName(m.Name(), "code"):
			p := alternatives(m.Type())
			if len(p) != 2 || !h.aliases[simpleTypeName(p[0])] || !openErrorString(p[1]) || m.Initializer() == nil || !ast.IsStringLiteral(m.Initializer()) {
				return false
			}
			mods := m.Modifiers()
			if root && mods == nil || !root && onlyModifier(m, ast.KindOverrideKeyword) {
				if instance {
					return false
				}
				instance = true
			} else if root && onlyModifier(m, ast.KindStaticKeyword) || !root && mods != nil && len(mods.Nodes) == 2 && mods.Nodes[0].Kind == ast.KindStaticKeyword && mods.Nodes[1].Kind == ast.KindOverrideKeyword {
				if static {
					return false
				}
				static = true
			} else {
				return false
			}
		case hasName(m.Name(), "cause"):
			if cause || contract == "" || !onlyModifier(m, ast.KindDeclareKeyword) || m.Initializer() != nil || simpleTypeName(m.Type()) != contract {
				return false
			}
			cause = true
		case ast.IsComputedPropertyName(m.Name()):
			if root || iterator || !h.iterator(m) {
				return false
			}
			iterator = true
		default:
			if index >= len(fields) || m.Modifiers() != nil || m.Initializer() != nil || !hasName(m.Name(), fields[index].Name().Text()) || h.field(m.Type()) != h.field(fields[index].Type()) {
				return false
			}
			index++
		}
	}
	if !static || !instance || index != len(fields) || cause != (fields != nil) {
		return false
	}
	if root {
		h.base = d.Name().Text()
	}
	if ctor == nil {
		return !root && fields == nil
	}
	return h.constructor(ctor, root, fields)
}
