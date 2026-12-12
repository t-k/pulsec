package main

import (
	"path"
	"strings"

	"github.com/microsoft/typescript-go/internal/ast"
	"github.com/microsoft/typescript-go/internal/compiler"
	"github.com/microsoft/typescript-go/internal/scanner"
	"github.com/microsoft/typescript-go/internal/tspath"
)

// Only publish a signature after validating the whole module. Source files
// normally arrive dependency first. Cycles and out-of-order edges decline.
type shapeModules map[*ast.SourceFile]*shapeScope

func (checked shapeModules) verify(p *compiler.Program, f *ast.SourceFile) bool {
	text := f.Text()
	if len(text) > 1<<16 || strings.Contains(text, "@") || hasEscapeOrSeparator(text) || strings.Contains(text, "///") || len(f.Diagnostics()) != 0 || len(f.ModuleAugmentations) != 0 {
		return false
	}
	s := newShapeScope()
	start := 0
	for _, stmt := range f.Statements.Nodes {
		if !ast.IsImportDeclaration(stmt) {
			break
		}
		imp := stmt.AsImportDeclaration()
		if stmt.Modifiers() != nil || imp.Attributes != nil || imp.ImportClause == nil || imp.ImportClause.Name() != nil || !ast.IsStringLiteral(imp.ModuleSpecifier) {
			return false
		}
		clause := imp.ImportClause.AsImportClause()
		if clause.NamedBindings == nil || !ast.IsNamedImports(clause.NamedBindings) || clause.PhaseModifier != ast.KindUnknown && clause.PhaseModifier != ast.KindTypeKeyword {
			return false
		}
		src := checked[localTarget(p, f, imp.ModuleSpecifier, nil)]
		if src == nil {
			return false
		}
		for _, id := range clause.NamedBindings.AsNamedImports().Elements.Nodes {
			item := id.AsImportSpecifier()
			if !ast.IsIdentifier(id.Name()) || item.IsTypeOnly && clause.PhaseModifier == ast.KindTypeKeyword {
				return false
			}
			local := id.Name().Text()
			orig := local
			if item.PropertyName != nil {
				if !ast.IsIdentifier(item.PropertyName) {
					return false
				}
				orig = item.PropertyName.Text()
			}
			if !s.importName(src, orig, local, item.IsTypeOnly || clause.PhaseModifier == ast.KindTypeKeyword) {
				return false
			}
		}
		start = stmt.End()
	}
	body := text[start:]
	if strings.Contains(body, "/") || !s.check(body, true) {
		return false
	}
	checked[f] = s
	return true
}

func validBinding(name string) bool {
	return name != "eval" && name != "arguments" && scanner.StringToToken(name) == ast.KindUnknown
}

func (s *shapeScope) importName(src *shapeScope, orig, local string, typeOnly bool) bool {
	if _, exists := s.exports[local]; exists || !src.exports[orig] || strings.HasPrefix(local, "__") || !validBinding(local) {
		return false
	}
	s.exports[local] = false
	if typ := src.aliases[orig]; typ != nil {
		s.aliases[local] = typ
		return true
	}
	if t, ok := src.generic[orig]; ok {
		s.generic[local] = t
		return true
	}
	if typeOnly {
		return false
	}
	if v := src.values[orig]; v != nil {
		s.values[local] = v
		return true
	}
	if fn, ok := src.funcs[orig]; ok {
		s.funcs[local] = fn
		return true
	}
	return false
}

func localTarget(p *compiler.Program, f *ast.SourceFile, specifier *ast.Node, augmented map[*ast.SourceFile]bool) *ast.SourceFile {
	return resolvedLocalTarget(p, f, specifier, augmented, false)
}

func resolvedLocalTarget(p *compiler.Program, f *ast.SourceFile, specifier *ast.Node, augmented map[*ast.SourceFile]bool, declarations bool) *ast.SourceFile {
	if specifier == nil || !ast.IsStringLiteral(specifier) {
		return nil
	}
	spec := specifier.Text()
	if !strings.HasPrefix(spec, "./") && !strings.HasPrefix(spec, "../") {
		return nil
	}
	mod := p.GetResolvedModuleFromModuleSpecifier(f, specifier)
	if mod == nil || mod.IsExternalLibraryImport || len(mod.ResolutionDiagnostics) != 0 || mod.OriginalPath != "" {
		return nil
	}
	want := path.Join(path.Dir(f.FileName()), spec)
	switch path.Ext(want) {
	case ".ts":
		if !(declarations && tspath.IsDeclarationFileName(want)) && !p.Options().GetAllowImportingTsExtensions() {
			return nil
		}
	case ".js":
		want = strings.TrimSuffix(want, ".js") + ".ts"
	case "":
		if mod.ResolvedFileName == want+"/index.ts" {
			want += "/index.ts"
		} else {
			want += ".ts"
		}
	default:
		return nil
	}
	if mod.ResolvedFileName != want || want == f.FileName() || !declarations && tspath.IsDeclarationFileName(want) {
		return nil
	}
	target := p.GetSourceFile(want)
	if target == nil || augmented[target] || target.Symbol == nil || !ast.IsExternalModule(target) || len(target.Diagnostics()) != 0 || len(target.BindDiagnostics()) != 0 {
		return nil
	}
	for _, stmt := range target.Statements.Nodes {
		if ast.IsExportAssignment(stmt) && stmt.AsExportAssignment().IsExportEquals {
			return nil
		}
	}
	return target
}

func originalName(spec *ast.Node) string {
	var prop *ast.Node
	if ast.IsImportSpecifier(spec) {
		prop = spec.AsImportSpecifier().PropertyName
	} else {
		prop = spec.AsExportSpecifier().PropertyName
	}
	if prop == nil {
		prop = spec.Name()
	}
	if !ast.IsIdentifier(prop) || strings.HasPrefix(prop.Text(), "__") {
		return ""
	}
	return prop.Text()
}

func directExport(target *ast.SourceFile, name string, typeOnly bool) bool {
	sym := target.Symbol.Exports[name]
	if sym == nil || sym.Flags&ast.SymbolFlagsAlias != 0 {
		return false
	}
	if typeOnly {
		return sym.Flags&(ast.SymbolFlagsType|ast.SymbolFlagsNamespace) != 0
	}
	return sym.Flags&ast.SymbolFlagsValue != 0
}

func namedExport(p *compiler.Program, origin, target *ast.SourceFile, name string, typeOnly bool, augmented map[*ast.SourceFile]bool) bool {
	if directExport(target, name, typeOnly) {
		return true
	}
	sym := target.Symbol.Exports[name]
	if sym == nil || sym.Flags&ast.SymbolFlagsAlias == 0 || len(sym.Declarations) != 1 {
		return false
	}
	spec := sym.Declarations[0]
	if !ast.IsExportSpecifier(spec) {
		return false
	}
	d := spec.Parent.Parent.AsExportDeclaration()
	if d.Attributes != nil || !typeOnly && (d.IsTypeOnly || spec.AsExportSpecifier().IsTypeOnly) {
		return false
	}
	source := d.ModuleSpecifier
	key := originalName(spec)
	if source == nil {
		// A local export may itself name an imported binding.
		for _, stmt := range target.Statements.Nodes {
			if !ast.IsImportDeclaration(stmt) {
				continue
			}
			imp := stmt.AsImportDeclaration()
			if imp.ImportClause == nil || imp.Attributes != nil {
				continue
			}
			c := imp.ImportClause.AsImportClause()
			if c.PhaseModifier != ast.KindUnknown || c.NamedBindings == nil || !ast.IsNamedImports(c.NamedBindings) {
				continue
			}
			for _, item := range c.NamedBindings.AsNamedImports().Elements.Nodes {
				if item.Name().Text() == key && !item.AsImportSpecifier().IsTypeOnly {
					source = imp.ModuleSpecifier
					key = originalName(item)
					break
				}
			}
			if source != nil {
				break
			}
		}
	}
	next := localTarget(p, target, source, augmented)
	return next != nil && next != origin && key != "" && directExport(next, key, typeOnly)
}
