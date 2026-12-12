package main

import (
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/scanner"
)

// Only relax the escape guard inside leading trivia. The parser has already
// delimited each node, including template spans and nested declarations.
func symbolicText(f *ast.SourceFile) bool {
	text := f.Text()
	if safeModuleText(text) {
		return true
	}
	if len(text) > 1<<16 || !strings.Contains(text, "\\") || !safeModuleText(strings.ReplaceAll(text, "\\", " ")) {
		return false
	}
	next := strings.IndexByte(text, '\\')
	var visit func(*ast.Node) bool
	visit = func(n *ast.Node) bool {
		if n.End() <= next {
			return false
		}
		if n.Pos() > next {
			return true
		}
		start := scanner.GetTokenPosOfNode(n, f, false)
		for next < start {
			next++
			offset := strings.IndexByte(text[next:], '\\')
			if offset < 0 {
				next = len(text)
				return false
			}
			next += offset
		}
		return n.ForEachChild(visit) || next < n.End()
	}
	return !f.AsNode().ForEachChild(visit) && next == len(text)
}

func (s symbolicScope) exportedKey(file *ast.SourceFile, key string) *ast.Node {
	if file == nil || file.Symbol == nil {
		return nil
	}
	sym := file.Symbol.Exports[key]
	if sym == nil || len(sym.Declarations) > 2 {
		return nil
	}
	for _, d := range sym.Declarations {
		if ast.IsVariableDeclaration(d) && d.Parent.Flags&ast.NodeFlagsBlockScoped == ast.NodeFlagsConst && d.Type() == nil && d.Initializer() != nil && s.registrySymbol(file, d.Initializer()) {
			return d
		}
	}
	return nil
}

// Resolve a direct export or a local re-export of an imported symbol.
func (s symbolicScope) importedSymbol(p *compiler.Program, file *ast.SourceFile, key string, augmented map[*ast.SourceFile]bool) *ast.Node {
	if d := s.exportedKey(file, key); d != nil {
		return d
	}
	d := uniqueExport(file, key)
	if d == nil || !ast.IsExportSpecifier(d) || d.AsExportSpecifier().IsTypeOnly {
		return nil
	}
	e := d.Parent.Parent.AsExportDeclaration()
	if e.IsTypeOnly || e.ModuleSpecifier != nil {
		return nil
	}
	local := file.Locals[originalName(d)]
	if local == nil || len(local.Declarations) != 1 {
		return nil
	}
	item := local.Declarations[0]
	if !ast.IsImportSpecifier(item) || item.AsImportSpecifier().IsTypeOnly {
		return nil
	}
	imp := item.Parent.Parent.Parent.AsImportDeclaration()
	if imp.ImportClause.AsImportClause().PhaseModifier != ast.KindUnknown || imp.Attributes != nil {
		return nil
	}
	return s.exportedKey(localTarget(p, file, imp.ModuleSpecifier, augmented), originalName(item))
}

func (s symbolicScope) computedKey(n *ast.Node) *ast.Node {
	expr := n.AsComputedPropertyName().Expression
	if ast.IsIdentifier(expr) {
		return s.computed[expr.Text()]
	}
	if memberOf(expr, ast.KindIdentifier) {
		return s.exportedKey(s.namespaces[expr.Expression().Text()], expr.Name().Text())
	}
	return nil
}

func (s symbolicScope) dictionary(m *ast.Node) bool {
	if m.Kind != ast.KindIndexSignature || m.Modifiers() != nil && !onlyModifier(m, ast.KindReadonlyKeyword) || len(m.Parameters()) != 1 || m.ParameterList().HasTrailingComma() || m.Type() == nil {
		return false
	}
	p := m.Parameters()[0]
	return plainParameter(p) && p.Initializer() == nil && (simpleTypeName(p.Type()) == "PropertyKey" && s.builtin(p.Type()) == -1 || s.strictAliases && p.Type().Kind == ast.KindStringKeyword && validBinding(p.Name().Text())) && s.typ(m.Type()) != 0
}
