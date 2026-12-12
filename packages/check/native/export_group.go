package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/core"
)

type publicBinding struct {
	value bool
	used  bool
}

type exportScope struct {
	program   *compiler.Program
	file      *ast.SourceFile
	augmented map[*ast.SourceFile]bool
	node      bool
	locals    map[string]publicBinding
	exports   map[string]bool
	star      bool
}

// Validate a module that combines imports and re-exports with literal
// metadata or a default object. Only direct, unambiguous bindings qualify.
func exportGroup(p *compiler.Program, f *ast.SourceFile, augmented map[*ast.SourceFile]bool, node bool) bool {
	nodes := f.Statements.Nodes
	if len(nodes) < 2 || len(nodes) > 128 || len(f.Diagnostics()) != 0 || len(f.ModuleAugmentations) != 0 || !safeModuleText(f.Text()) || node && p.GetEmitModuleFormatOfFile(f) != core.ModuleKindESNext {
		return false
	}
	if !ast.IsImportDeclaration(nodes[0]) && !ast.IsExportDeclaration(nodes[0]) {
		return false
	}
	hasValue := false
	for _, n := range nodes {
		switch n.Kind {
		case ast.KindVariableStatement, ast.KindExportAssignment:
			hasValue = true
		case ast.KindImportDeclaration, ast.KindExportDeclaration:
		default:
			return false
		}
	}
	if !hasValue {
		return false
	}
	s := exportScope{program: p, file: f, augmented: augmented, node: node, locals: map[string]publicBinding{}, exports: map[string]bool{}}
	for _, n := range nodes {
		switch n.Kind {
		case ast.KindImportDeclaration:
			if n.Modifiers() != nil || !s.addImport(n.AsImportDeclaration()) {
				return false
			}
		case ast.KindExportDeclaration:
			if n.Modifiers() != nil || !s.addExport(n.AsExportDeclaration()) {
				return false
			}
		case ast.KindVariableStatement:
			if !onlyModifier(n, ast.KindExportKeyword) {
				return false
			}
			list := n.AsVariableStatement().DeclarationList
			ds := list.AsVariableDeclarationList().Declarations.Nodes
			if list.Flags&ast.NodeFlagsBlockScoped != ast.NodeFlagsConst || len(ds) != 1 {
				return false
			}
			d := ds[0]
			if !ast.IsIdentifier(d.Name()) || !validBinding(d.Name().Text()) || !s.publish(d.Name().Text()) || d.Type() != nil || d.AsVariableDeclaration().ExclamationToken != nil || d.Initializer() == nil || !simpleConstant(d.Initializer(), 0) {
				return false
			}
			if _, ok := s.locals[d.Name().Text()]; ok {
				return false
			}
		case ast.KindExportAssignment:
			e := n.AsExportAssignment()
			if n.Modifiers() != nil || e.IsExportEquals || e.Type != nil || !s.publish("default") || !s.object(e.Expression) {
				return false
			}
		}
	}
	for _, b := range s.locals {
		if !b.used {
			return false
		}
	}
	return true
}

func (s *exportScope) target(spec *ast.Node, typeOnly bool) *ast.SourceFile {
	if spec == nil || !ast.IsStringLiteral(spec) {
		return nil
	}
	if s.node && !strings.HasSuffix(spec.Text(), ".js") && !(typeOnly && strings.HasSuffix(spec.Text(), ".d.ts")) {
		return nil
	}
	target := resolvedLocalTarget(s.program, s.file, spec, s.augmented, typeOnly)
	if target == nil || s.node && s.program.GetEmitModuleFormatOfFile(target) != core.ModuleKindESNext {
		return nil
	}
	return target
}

func (s *exportScope) publish(name string) bool {
	if name == "" || strings.HasPrefix(name, "__") || s.exports[name] {
		return false
	}
	s.exports[name] = true
	return true
}

func (s *exportScope) bind(id *ast.Node, value bool) bool {
	if !ast.IsIdentifier(id) || !validBinding(id.Text()) || strings.HasPrefix(id.Text(), "__") || s.exports[id.Text()] {
		return false
	}
	if _, exists := s.locals[id.Text()]; exists {
		return false
	}
	s.locals[id.Text()] = publicBinding{value: value}
	return true
}

func (s *exportScope) use(name string, requireValue bool) bool {
	b, ok := s.locals[name]
	if !ok || requireValue && !b.value {
		return false
	}
	b.used = true
	s.locals[name] = b
	return true
}

func publicExport(target *ast.SourceFile, name string, typeOnly bool) bool {
	return directExport(target, name, typeOnly) && target.Symbol.Exports[name].Flags&ast.SymbolFlagsConstEnum == 0
}

func (s *exportScope) addImport(imp *ast.ImportDeclaration) bool {
	if imp.ImportClause == nil || imp.ImportClause.Name() != nil || imp.Attributes != nil {
		return false
	}
	c := imp.ImportClause.AsImportClause()
	typeOnly := c.PhaseModifier == ast.KindTypeKeyword
	if c.NamedBindings == nil || !typeOnly && c.PhaseModifier != ast.KindUnknown {
		return false
	}
	target := s.target(imp.ModuleSpecifier, typeOnly)
	if target == nil {
		return false
	}
	if ast.IsNamespaceImport(c.NamedBindings) {
		return !typeOnly && s.bind(c.NamedBindings.Name(), true)
	}
	if !ast.IsNamedImports(c.NamedBindings) {
		return false
	}
	items := c.NamedBindings.AsNamedImports().Elements.Nodes
	if len(items) == 0 {
		return false
	}
	for _, item := range items {
		own := item.AsImportSpecifier().IsTypeOnly
		name := originalName(item)
		if typeOnly && own || name == "" || !publicExport(target, name, typeOnly || own) || !s.bind(item.Name(), !typeOnly && !own) {
			return false
		}
	}
	return true
}

func (s *exportScope) addExport(d *ast.ExportDeclaration) bool {
	if d.Attributes != nil {
		return false
	}
	var target *ast.SourceFile
	if d.ModuleSpecifier != nil {
		target = s.target(d.ModuleSpecifier, d.IsTypeOnly)
		if target == nil {
			return false
		}
	}
	if d.ExportClause == nil {
		if target == nil || !d.IsTypeOnly || s.star || target.Symbol.Exports[ast.InternalSymbolNameExportStar] != nil {
			return false
		}
		s.star = true
		return true
	}
	if !ast.IsNamedExports(d.ExportClause) {
		return false
	}
	items := d.ExportClause.AsNamedExports().Elements.Nodes
	if len(items) == 0 {
		return false
	}
	for _, item := range items {
		e := item.AsExportSpecifier()
		name := originalName(item)
		if name == "" || e.IsTypeOnly && d.IsTypeOnly || !ast.IsIdentifier(item.Name()) || !s.publish(item.Name().Text()) {
			return false
		}
		typeOnly := d.IsTypeOnly || e.IsTypeOnly
		if target != nil {
			if !publicExport(target, name, typeOnly) {
				return false
			}
		} else if !s.use(name, s.node && !typeOnly) {
			return false
		}
	}
	return true
}

func (s *exportScope) object(n *ast.Node) bool {
	if !ast.IsObjectLiteralExpression(n) || len(n.Properties()) == 0 {
		return false
	}
	seen := map[string]bool{}
	for _, item := range n.Properties() {
		if item.Modifiers() != nil {
			return false
		}
		var id *ast.Node
		switch item.Kind {
		case ast.KindPropertyAssignment:
			if prop := item.AsPropertyAssignment(); prop.Type != nil || prop.PostfixToken != nil {
				return false
			}
			id = item.Initializer()
		case ast.KindShorthandPropertyAssignment:
			sh := item.AsShorthandPropertyAssignment()
			if sh.Type != nil || sh.PostfixToken != nil || sh.EqualsToken != nil || sh.ObjectAssignmentInitializer != nil {
				return false
			}
			id = item.Name()
		default:
			return false
		}
		if !ast.IsIdentifier(item.Name()) || seen[item.Name().Text()] || strings.HasPrefix(item.Name().Text(), "__") || !ast.IsIdentifier(id) || !s.use(id.Text(), true) {
			return false
		}
		seen[item.Name().Text()] = true
	}
	return true
}
